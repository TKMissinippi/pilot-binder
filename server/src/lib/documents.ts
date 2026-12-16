// Document intake and retrieval, independent of where documents end up.
//
// 1. stage(): the upload is checked (size, real file type from its first bytes), hashed, encrypted with the
//    master key and written to <dataDir>/staging/<id>.pbe. The pilot gets "received" straight away, even if
//    SharePoint is slow or down.
// 2. flush(): the staged file is sent to the configured store (SharePoint in production). Failures are kept
//    and retried by a job every few minutes; administrators are told if a file is stuck.
//    With SharePoint as primary, the encrypted staged file then becomes the server's backup copy
//    (<dataDir>/mirror/<id>.pbe). With the local store, the local store itself is the copy.
// 3. read(): from the primary store, decrypted if needed and checked against its SHA-256. If SharePoint
//    cannot be reached or its copy fails the check, the server copy is used instead.
// Writes only ever go one way: app -> store. The database is the source of truth (ids, sizes, checksums);
// the nightly reconcile (reconcile.ts) compares all three and repairs or flags any difference.
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { encryptBuffer, decryptBuffer, sha256 } from '../security/crypto.js';
import type { DocumentStore } from '../storage/types.js';
import { safeName } from '../storage/types.js';
import { pdfActiveContent } from './scan.js';

export const ALLOWED_MIME = new Map([
  ['application/pdf', [0x25, 0x50, 0x44, 0x46]],     // %PDF
  ['image/jpeg', [0xff, 0xd8, 0xff]],
  ['image/png', [0x89, 0x50, 0x4e, 0x47]],
]);
export const MAX_BYTES = 25 * 1024 * 1024;
export const STUCK_AFTER_ATTEMPTS = 5;

export class UploadError extends Error { statusCode = 400; }
/** Asked for a file removed by a permanent delete after the keeping period. */
export class ErasedError extends Error { statusCode = 410; }

/** Checks the file's first bytes, not just its name or the browser's claim. */
export function sniffMime(buf: Buffer): string | null {
  for (const [mime, sig] of ALLOWED_MIME) if (sig.every((b, i) => buf[i] === b)) return mime;
  return null;
}
const EXT: Record<string, string> = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' };

export interface DocRow {
  id: number; pilot_id: number; section_id: number | null; filename: string; mime: string; size: number; sha256: string;
  store: 'local' | 'sharepoint'; state: 'staged' | 'stored'; storage_ref: string; remote_path: string | null; remote_url: string | null;
  encrypted: number; stored_size: number | null; mirrored: number; verified_at: string | null; attempts: number; last_error: string | null; uploaded_by: number; created_at: string; stored_at: string | null;
}

export function makeDocuments(deps: { db: DB; dataDir: string; key: Buffer; store: DocumentStore }) {
  const { db, key, store } = deps;
  const stagingDir = path.resolve(deps.dataDir, 'staging');
  fs.mkdirSync(stagingDir, { recursive: true });
  const mirrorDir = path.resolve(deps.dataDir, 'mirror');
  fs.mkdirSync(mirrorDir, { recursive: true });
  const stagedPath = (id: number) => path.join(stagingDir, `${id}.pbe`);
  const mirrorPath = (id: number) => path.join(mirrorDir, `${id}.pbe`);
  const keepMirror = store.kind === 'sharepoint';
  const flushing = new Set<number>();

  function folderFor(d: Pick<DocRow, 'pilot_id' | 'section_id'>) {
    const pilot = db.prepare('SELECT folder FROM pilots WHERE id = ?').get(d.pilot_id) as { folder: string };
    const section = d.section_id ? (db.prepare('SELECT num, name FROM sections WHERE id = ?').get(d.section_id) as { num: string; name: string }) : null;
    return [safeName(pilot.folder), section ? safeName(`${section.num} ${section.name}`) : '00 Unsorted'];
  }

  /** The file checks on their own (size, real type, PDF active content), so callers can run them before other checks. */
  function screen(data: Buffer): string {
    if (data.length === 0) throw new UploadError('The file is empty.');
    if (data.length > MAX_BYTES) throw new UploadError('Files must be 25 MB or smaller.');
    const mime = sniffMime(data);
    if (!mime) throw new UploadError('Only PDF, JPEG and PNG files are accepted.');
    if (mime === 'application/pdf') {
      const active = pdfActiveContent(data);
      if (active.length) throw Object.assign(new UploadError('This PDF contains scripts, attachments or other active content, so it was not accepted. Print it to PDF (or scan the paper copy) and send that instead.'), { active });
    }
    return mime;
  }

  function stage(o: { pilotId: number; sectionId: number | null; filename: string; data: Buffer; uploadedBy: number }) {
    const mime = screen(o.data);
    let name = safeName(path.basename(o.filename || 'document'));
    if (!name.toLowerCase().endsWith(EXT[mime])) name = name.replace(/\.[a-z0-9]{1,5}$/i, '') + EXT[mime];
    return db.transaction(() => {
      const info = db.prepare(`INSERT INTO documents (pilot_id, section_id, filename, mime, size, sha256, store, state, encrypted, uploaded_by, created_at)
        VALUES (?,?,?,?,?,?,?, 'staged', 1, ?, ?)`)
        .run(o.pilotId, o.sectionId, name, mime, o.data.length, sha256(o.data), store.kind, o.uploadedBy, nowIso());
      const id = Number(info.lastInsertRowid);
      db.prepare("INSERT INTO document_text (document_id, state) VALUES (?, 'pending')").run(id); // read in the background (doctext.ts)
      fs.writeFileSync(stagedPath(id), encryptBuffer(key, o.data), { mode: 0o600 });
      return { id, mime, size: o.data.length, filename: name };
    })();
  }

  async function flush(id: number): Promise<boolean> {
    if (flushing.has(id)) return false;
    const d = db.prepare("SELECT * FROM documents WHERE id = ? AND state = 'staged' AND id NOT IN (SELECT document_id FROM erased_documents)").get(id) as DocRow | undefined;
    if (!d) return true;
    flushing.add(id);
    try {
      const plain = decryptBuffer(key, fs.readFileSync(stagedPath(id)));
      if (sha256(plain) !== d.sha256) throw new Error(`Staged document ${id} failed its integrity check`);
      const bytes = store.appEncrypts ? encryptBuffer(key, plain) : plain;
      // The store never overwrites a file. After a restore the database hands out again the ids the replaced data
      // had used, and that data's files are still in the store: a document sent again under the same name (the
      // pilot resending what was lost) would find its place taken and wait in staging for ever. It is stored
      // beside the old file, under a name of its own.
      const put = (filename: string) => store.put({ folder: folderFor(d), filename, data: bytes, mime: d.mime });
      const res = await put(`${id}-${d.filename}`).catch((e) => {
        if ((e as { code?: string }).code !== 'EEXIST' && (e as { status?: number }).status !== 409) throw e;
        return put(`${id}-${d.sha256.slice(0, 8)}-${d.filename}`);
      });
      if (keepMirror) fs.renameSync(stagedPath(id), mirrorPath(id));
      db.prepare(`UPDATE documents SET state = 'stored', storage_ref = ?, remote_path = ?, remote_url = ?, encrypted = ?, stored_size = ?, mirrored = ?, stored_at = ?, last_error = NULL WHERE id = ?`)
        .run(res.ref, res.remotePath ?? null, res.url ?? null, store.appEncrypts ? 1 : 0, bytes.length, keepMirror ? 1 : 0, nowIso(), id);
      if (!keepMirror) fs.rmSync(stagedPath(id), { force: true });
      return true;
    } catch (e) {
      db.prepare('UPDATE documents SET attempts = attempts + 1, last_error = ? WHERE id = ?').run(String((e as Error).message).slice(0, 500), id);
      return false;
    } finally {
      flushing.delete(id);
    }
  }

  async function flushPending(limit = 50) {
    const ids = (db.prepare("SELECT id FROM documents WHERE state = 'staged' AND id NOT IN (SELECT document_id FROM erased_documents) ORDER BY id LIMIT ?").all(limit) as { id: number }[]).map((r) => r.id);
    let ok = 0;
    for (const id of ids) if (await flush(id)) ok++;
    return { tried: ids.length, stored: ok, stuck: stuck() };
  }

  function stuck() {
    return db.prepare("SELECT id, pilot_id, filename, attempts, last_error, created_at FROM documents WHERE state = 'staged' AND id NOT IN (SELECT document_id FROM erased_documents) AND attempts >= ?").all(STUCK_AFTER_ATTEMPTS) as Pick<DocRow, 'id' | 'pilot_id' | 'filename' | 'attempts' | 'last_error' | 'created_at'>[];
  }

  /** The primary store's copy, checked. Throws if it is missing or does not match. */
  async function readPrimary(d: DocRow): Promise<Buffer> {
    if (d.store !== store.kind) throw new Error(`Document ${d.id} is in the ${d.store} store but this server is configured for ${store.kind}.`);
    const raw = await store.get(d.storage_ref);
    const plain = d.encrypted ? decryptBuffer(key, raw) : raw;
    if (sha256(plain) !== d.sha256) throw new Error(`Document ${d.id} failed its integrity check in ${store.kind}`);
    return plain;
  }
  /** The server's backup copy, checked. Null if there is none. */
  function readMirror(d: DocRow): Buffer | null {
    if (!d.mirrored || !fs.existsSync(mirrorPath(d.id))) return null;
    const plain = decryptBuffer(key, fs.readFileSync(mirrorPath(d.id)));
    return sha256(plain) === d.sha256 ? plain : null;
  }

  async function read(id: number) {
    const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocRow | undefined;
    if (!d) return null;
    const erased = db.prepare('SELECT erased_at FROM erased_documents WHERE document_id = ?').get(id) as { erased_at: string } | undefined;
    if (erased) throw new ErasedError(`This file was permanently deleted on ${erased.erased_at.slice(0, 10)}, after the records keeping period.`);
    let plain: Buffer;
    let source: 'staging' | 'primary' | 'mirror' = 'primary';
    if (d.state === 'staged') {
      plain = decryptBuffer(key, fs.readFileSync(stagedPath(id)));
      source = 'staging';
      if (sha256(plain) !== d.sha256) throw new Error(`Document ${id} failed its integrity check`);
    } else {
      try {
        plain = await readPrimary(d);
      } catch (e) {
        const m = readMirror(d);
        if (!m) throw e;
        plain = m;
        source = 'mirror';
      }
    }
    return { ...d, data: plain, source };
  }

  /** Offboarding: move the pilot's folder to the archive area. Nothing is deleted. */
  async function archivePilot(pilotId: number) {
    const pilot = db.prepare('SELECT folder FROM pilots WHERE id = ?').get(pilotId) as { folder: string };
    await flushPendingFor(pilotId);
    const remap = await store.archiveFolder(safeName(pilot.folder));
    if (remap) {
      const rows = db.prepare("SELECT id, storage_ref FROM documents WHERE pilot_id = ? AND state = 'stored' AND store = ?").all(pilotId, store.kind) as { id: number; storage_ref: string }[];
      const upd = db.prepare('UPDATE documents SET storage_ref = ? WHERE id = ?');
      db.transaction(() => { for (const r of rows) upd.run(remap(r.storage_ref), r.id); })();
    }
  }
  async function flushPendingFor(pilotId: number) {
    const ids = (db.prepare("SELECT id FROM documents WHERE pilot_id = ? AND state = 'staged' AND id NOT IN (SELECT document_id FROM erased_documents)").all(pilotId) as { id: number }[]).map((r) => r.id);
    for (const id of ids) await flush(id);
  }

  /** Permanent delete after the keeping period (lib/removal.ts): every copy of one file, wherever it is held. The
   *  document row stays (its checksum is part of the records' trail); erased_documents says the file is gone. */
  async function removeFiles(d: Pick<DocRow, 'id' | 'state' | 'store' | 'storage_ref'>) {
    fs.rmSync(stagedPath(d.id), { force: true });
    fs.rmSync(mirrorPath(d.id), { force: true });
    if (d.state === 'stored' && d.storage_ref && d.store === store.kind) await store.removeItem(d.storage_ref);
  }

  return { removeFiles, screen, stage, flush, flushPending, stuck, read, readPrimary, readMirror, archivePilot, store, mirrorPath, keepMirror, folderFor };
}
export type Documents = ReturnType<typeof makeDocuments>;
