// Nightly backups with a tested restore.
//
//   <backupDir>/snapshots/<stamp>/binder.db.pbe   the whole database (itself encrypted, db/encrypt.ts), AES-256-GCM encrypted
//   <backupDir>/snapshots/<stamp>/manifest.json   what the snapshot holds, with an HMAC so it cannot be edited unnoticed
//   <backupDir>/docs/<id>.pbe                      the server's encrypted copy of each document, shared by all
//                                                  snapshots (documents never change, so each is copied once);
//                                                  docs/<id>-<checksum>.pbe when a restore made the id be used again
//
// verifyBackup() is a real restore into a scratch folder: decrypt, open, SQLite integrity check, audit-chain
// check, and every document decrypted and compared with its SHA-256. The nightly job runs it on every new
// snapshot and the result is shown on the admin dashboard. Hourly snapshots (database only changes; documents
// are shared) get the quick form of the same check, which skips decrypting every document.
//
//   <backupDir>/snapshots/<stamp>/settings.pbe     the server's own settings (pilot-binder.env without the master key, and
//                                                  the certificate files it names), encrypted, so a rebuilt server can be
//                                                  set up again without hunting for them
//
// Kept: every snapshot from the last 48 hours, the last one of each day for keepDays, the last one of each month
// for keepMonths (Transport Canada training records: 3 years at least), and always the newest 7.
// lib/offsite.ts copies each snapshot to a second place (another machine, or SharePoint). The master key is NOT in the backup: keep a copy
// of it somewhere else (see docs/OPERATIONS.md), or the backups cannot be read.
import { breathe } from './pace.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { changeKey, copyDb, openCopy, openFile } from '../db/encrypt.js';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { encryptBuffer, decryptBuffer, sha256 } from '../security/crypto.js';
import { verifyAuditChain, auditHead, useAuditKey } from '../security/audit.js';

export interface Manifest {
  format: 1; createdAt: string; stamp: string; dbFile: string; dbSha256: string; storage: string;
  // plainSha: the document's own SHA-256 (as the database has it), so a later backup can tell whether docs/<id>.pbe
  // still holds this document. Older manifests do not have it.
  docs: { id: number; file: string; sha256: string; origin: 'mirror' | 'files' | 'staging'; ref: string; plainSha?: string }[];
  counts: Record<string, number>; auditHead: { id: number; hash: string; mac?: string } | null; hmac?: string;
  settingsFile?: string; settingsSha256?: string;
  hourly?: boolean; // a between-nightlies database snapshot
}

/** Environment settings worth having back after losing the server. Never the master key itself. */
const SETTINGS_FILES = ['PB_TLS_CERT', 'PB_TLS_KEY', 'PB_ENTRA_CERT_KEY_FILE', 'PB_GRAPH_CERT_KEY_FILE'];
export function collectServerSettings(env: NodeJS.ProcessEnv = process.env): Buffer {
  const vars = Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith('PB_') && k !== 'PB_MASTER_KEY' && v !== undefined).sort());
  const files: Record<string, { path: string; base64: string }> = {};
  for (const k of SETTINGS_FILES) {
    const f = env[k];
    if (f && fs.existsSync(f) && fs.statSync(f).size < 1_000_000) files[k] = { path: f, base64: fs.readFileSync(f).toString('base64') };
  }
  return Buffer.from(JSON.stringify({ takenAt: nowIso(), note: 'PTR server settings. The master key is not here: get it from the password vault.', vars, files }, null, 1));
}

const hmacKey = (key: Buffer) => crypto.createHmac('sha256', key).update('pilot-binder backup manifest v1').digest();
const sign = (key: Buffer, m: Omit<Manifest, 'hmac'>) => crypto.createHmac('sha256', hmacKey(key)).update(JSON.stringify(m)).digest('hex');
export const stampNow = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const writeAtomic = (file: string, data: Buffer | string) => { fs.writeFileSync(`${file}.part`, data, { mode: 0o600 }); fs.renameSync(`${file}.part`, file); };

export async function createBackup(db: DB, o: { dataDir: string; backupDir: string; key: Buffer; storage: string; keepDays: number; keepMonths?: number; serverSettings?: Buffer; hourly?: boolean }) {
  const snapsDir = path.join(o.backupDir, 'snapshots');
  const docsDir = path.join(o.backupDir, 'docs');
  fs.mkdirSync(snapsDir, { recursive: true }); fs.mkdirSync(docsDir, { recursive: true });
  let stamp = stampNow();
  // Two snapshots in the same second (an hourly one and a manual one) would share a folder name.
  while (fs.existsSync(path.join(snapsDir, stamp))) { await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + 5)); stamp = stampNow(); }
  const work = path.join(o.dataDir, 'tmp');
  fs.mkdirSync(work, { recursive: true });
  const dbCopy = path.join(work, `backup-${stamp}.db`);
  try {
    await copyDb(db, o.key, dbCopy); // consistent online copy, even while the app is writing
    // Everything the manifest says about the data (documents, row counts, audit head) is read from that copy, not
    // the live database: people keep saving while the documents are copied, and a manifest that mixed the two
    // failed its own trial restore ("row counts"), found by the stress test.
    const snap = openFile(dbCopy, o.key, { readonly: true });
    let rows: any[]; let counts: Record<string, number>; let head: { id: number; hash: string; mac?: string } | undefined;
    try {
      rows = snap.prepare('SELECT id, state, store, storage_ref, mirrored, sha256 FROM documents ORDER BY id').all() as any[];
      counts = Object.fromEntries(['users', 'pilots', 'training_items', 'records', 'documents', 'audit_log'].map((t) => [t, (snap.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n]));
      head = auditHead(snap) ?? undefined;
    } finally { snap.close(); }
    const enc = encryptBuffer(o.key, fs.readFileSync(dbCopy));
    const tmpSnap = path.join(snapsDir, `.tmp-${stamp}`);
    fs.mkdirSync(tmpSnap, { recursive: true });
    writeAtomic(path.join(tmpSnap, 'binder.db.pbe'), enc);

    const docs: Manifest['docs'] = [];
    let copied = 0, bytes = enc.length;
    // Document copies never change once written, so a copy the previous snapshot already checksummed is not read
    // again (an hourly snapshot would otherwise read every document every hour). The nightly trial restore still
    // reads and decrypts every one, so a copy damaged on disk is caught within a day.
    const known = new Map<string, string>();
    const prevById = new Map<number, Manifest['docs'][number]>();
    const plainOfFile = new Map<string, string>();
    const prevStamp = listSnapshots(o.backupDir).at(-1);
    if (prevStamp) {
      try {
        for (const d of (JSON.parse(fs.readFileSync(path.join(snapsDir, prevStamp, 'manifest.json'), 'utf8')) as Manifest).docs) {
          known.set(d.file, d.sha256); prevById.set(d.id, d);
          if (d.plainSha) plainOfFile.set(d.file, d.plainSha);
        }
      } catch { /* read them all */ }
    }
    // Which backup file holds this document. Normally docs/<id>.pbe. After a restore, the database hands out again
    // the ids of documents that were in the replaced data, and their copies are still in docs/: a new document with
    // the same id gets a name of its own (docs/<id>-<checksum>.pbe), so it is backed up and the old copy is not
    // taken for it.
    const plainShaOf = (file: string): string | null => {
      if (plainOfFile.has(file)) return plainOfFile.get(file)!;
      try { return sha256(decryptBuffer(o.key, fs.readFileSync(path.join(o.backupDir, file)))); } catch { return null; }
    };
    const fileFor = (id: number, plain: string): string => {
      const prev = prevById.get(id);
      if (prev?.plainSha === plain && fs.existsSync(path.join(o.backupDir, prev.file))) return prev.file;
      const base = `docs/${id}.pbe`;
      if (!fs.existsSync(path.join(o.backupDir, base)) || plainShaOf(base) === plain) return base;
      return `docs/${id}-${plain.slice(0, 16)}.pbe`;
    };
    const locate = (d: any): { src: string | null; origin: Manifest['docs'][number]['origin'] } =>
      d.state === 'staged' ? { src: path.join(o.dataDir, 'staging', `${d.id}.pbe`), origin: 'staging' }
        : d.store === 'local' ? { src: path.join(o.dataDir, 'files', d.storage_ref), origin: 'files' }
        : d.mirrored ? { src: path.join(o.dataDir, 'mirror', `${d.id}.pbe`), origin: 'mirror' }
        : { src: null, origin: 'mirror' };
    for (let d of rows) {
      await breathe(); // let people's requests through between documents
      let { src, origin } = locate(d);
      // Sent on to the store since the copy was taken: the same file, now in its new place.
      if (!src || !fs.existsSync(src)) {
        const now = db.prepare('SELECT id, state, store, storage_ref, mirrored, sha256 FROM documents WHERE id = ?').get(d.id);
        if (now) { d = now; ({ src, origin } = locate(d)); }
      }
      if (!src || !fs.existsSync(src)) continue; // reconcile reports anything missing
      const file = fileFor(d.id, d.sha256);
      const dest = path.join(o.backupDir, file);
      let fresh = false;
      if (!fs.existsSync(dest)) { fs.copyFileSync(src, `${dest}.part`); fs.renameSync(`${dest}.part`, dest); copied++; fresh = true; }
      const size = fs.statSync(dest).size;
      bytes += size;
      const sum = !fresh && known.get(file) ? known.get(file)! : sha256(fs.readFileSync(dest));
      docs.push({ id: d.id, file, sha256: sum, origin, ref: d.storage_ref, plainSha: d.sha256 });
    }
    let settings: { settingsFile?: string; settingsSha256?: string } = {};
    if (o.serverSettings) {
      const encSettings = encryptBuffer(o.key, o.serverSettings);
      writeAtomic(path.join(tmpSnap, 'settings.pbe'), encSettings);
      settings = { settingsFile: 'settings.pbe', settingsSha256: sha256(encSettings) };
      bytes += encSettings.length;
    }
    const m: Omit<Manifest, 'hmac'> = { format: 1, createdAt: nowIso(), stamp, dbFile: 'binder.db.pbe', dbSha256: sha256(enc), storage: o.storage, docs, counts, auditHead: head ?? null, ...settings, ...(o.hourly ? { hourly: true } : {}) };
    writeAtomic(path.join(tmpSnap, 'manifest.json'), JSON.stringify({ ...m, hmac: sign(o.key, m) }, null, 1));
    fs.renameSync(tmpSnap, path.join(snapsDir, stamp));
    const pruned = pruneBackups(o.backupDir, o.keepDays, o.keepMonths);
    return { stamp, docs: docs.length, newDocs: copied, bytes, pruned };
  } finally {
    fs.rmSync(dbCopy, { force: true });
  }
}

export function listSnapshots(backupDir: string): string[] {
  const dir = path.join(backupDir, 'snapshots');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => /^\d{8}-\d{6}$/.test(n) && fs.existsSync(path.join(dir, n, 'manifest.json'))).sort();
}

export const stampTime = (s: string) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);

/**
 * Which snapshots to let go. Kept: everything from the last 48 hours; the last of each day for keepDays; the last
 * of each month for keepMonths; the newest 7 always. keepDays 0 means keep everything (an append-only copy).
 */
export function snapshotsToPrune(snaps: string[], keepDays: number, keepMonths = 0, now = Date.now()): string[] {
  if (keepDays <= 0) return [];
  const sorted = [...snaps].sort();
  const keepAll = now - 48 * 3_600_000;
  const cutoff = now - keepDays * 86_400_000;
  const monthCutoff = new Date(now); monthCutoff.setUTCMonth(monthCutoff.getUTCMonth() - keepMonths);
  const lastOfDay = new Map<string, string>();
  const lastOfMonth = new Map<string, string>();
  for (const s of sorted) { lastOfDay.set(s.slice(0, 8), s); lastOfMonth.set(s.slice(0, 6), s); }
  return sorted.slice(0, Math.max(0, sorted.length - 7)).filter((s) => {
    const t = stampTime(s);
    if (t >= keepAll) return false;
    if (keepMonths > 0 && lastOfMonth.get(s.slice(0, 6)) === s && t >= monthCutoff.getTime()) return false;
    return t < cutoff || lastOfDay.get(s.slice(0, 8)) !== s;
  });
}

/** Thins snapshots (snapshotsToPrune), then removes document copies no snapshot uses. */
export function pruneBackups(backupDir: string, keepDays: number, keepMonths = 0) {
  const remove = snapshotsToPrune(listSnapshots(backupDir), keepDays, keepMonths);
  for (const s of remove) fs.rmSync(path.join(backupDir, 'snapshots', s), { recursive: true, force: true });
  const used = new Set<string>();
  for (const s of listSnapshots(backupDir)) for (const d of (JSON.parse(fs.readFileSync(path.join(backupDir, 'snapshots', s, 'manifest.json'), 'utf8')) as Manifest).docs) used.add(path.basename(d.file));
  let docsRemoved = 0;
  const docsDir = path.join(backupDir, 'docs');
  if (fs.existsSync(docsDir)) for (const f of fs.readdirSync(docsDir)) if (!used.has(f)) { fs.rmSync(path.join(docsDir, f)); docsRemoved++; }
  return { snapshots: remove.length, docs: docsRemoved };
}

export function readManifest(backupDir: string, stamp: string, key: Buffer): Manifest {
  return parseManifest(fs.readFileSync(path.join(backupDir, 'snapshots', stamp, 'manifest.json')), key, stamp);
}
/** A manifest's signature checked with the master key: an edited one, or one made with another key, is refused. */
export function parseManifest(buf: Buffer, key: Buffer, stamp: string): Manifest {
  let m: Manifest;
  try { m = JSON.parse(buf.toString('utf8')) as Manifest; } catch { throw new Error(`Snapshot ${stamp}: the manifest is not readable.`); }
  const { hmac, ...rest } = m;
  const want = Buffer.from(sign(key, rest), 'hex');
  const got = Buffer.from(String(hmac ?? ''), 'hex');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new Error(`Snapshot ${stamp}: manifest signature does not match (edited, or a different master key).`);
  if (m.stamp !== stamp) throw new Error(`Snapshot ${stamp}: the manifest belongs to ${m.stamp}.`);
  return m;
}

export interface VerifyReport { ok: boolean; stamp: string; checks: { name: string; ok: boolean; detail: string }[] }

/** quick: every document copy must be there, but only the database is decrypted and checked (the hourly check). */
type VerifyOpts = { backupDir: string; key: Buffer; scratchDir: string; stamp?: string; quick?: boolean };

/** A full trial restore into a scratch folder, then checks. Nothing in the live data is touched. */
export function verifyBackup(o: VerifyOpts): VerifyReport {
  const steps = verifySteps(o);
  for (;;) { const s = steps.next(); if (s.done) return s.value; }
}
/** The same, pausing between documents so the running server keeps answering people (the nightly job uses this). */
export async function verifyBackupPaced(o: VerifyOpts): Promise<VerifyReport> {
  const steps = verifySteps(o);
  for (;;) { const s = steps.next(); if (s.done) return s.value; await breathe(); }
}
function* verifySteps(o: VerifyOpts): Generator<void, VerifyReport> {
  const stamp = o.stamp ?? listSnapshots(o.backupDir).at(-1);
  if (!stamp) return { ok: false, stamp: '', checks: [{ name: 'snapshot', ok: false, detail: 'No backups found' }] };
  const checks: VerifyReport['checks'] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const scratch = path.join(o.scratchDir, `verify-${stamp}-${process.pid}`);
  fs.mkdirSync(scratch, { recursive: true });
  try {
    const m = readManifest(o.backupDir, stamp, o.key);
    add('manifest', true, `Signed manifest, ${m.docs.length} documents, made ${m.createdAt}`);
    const enc = fs.readFileSync(path.join(o.backupDir, 'snapshots', stamp, m.dbFile));
    add('database file', sha256(enc) === m.dbSha256, 'Checksum of the encrypted database');
    if (m.settingsFile) {
      try {
        const encS = fs.readFileSync(path.join(o.backupDir, 'snapshots', stamp, m.settingsFile));
        const ok = sha256(encS) === m.settingsSha256;
        const n = ok ? Object.keys(JSON.parse(decryptBuffer(o.key, encS).toString('utf8')).vars ?? {}).length : 0;
        add('server settings', ok, ok ? `${n} settings saved` : 'Checksum does not match');
      } catch (e) { add('server settings', false, (e as Error).message); }
    }
    const dbPath = path.join(scratch, 'binder.db');
    const rdb = useAuditKey(openCopy(decryptBuffer(o.key, enc), dbPath, o.key), o.key);
    try {
      const ic = (rdb.pragma('integrity_check') as { integrity_check: string }[])[0]?.integrity_check;
      add('database integrity', ic === 'ok', `SQLite integrity check: ${ic}`);
      const chain = verifyAuditChain(rdb);
      add('audit log', chain.ok, chain.ok ? `${chain.checked} entries, hash chain intact` : `Broken at entry ${chain.brokenAt}${chain.reason ? `: ${chain.reason}` : ''}`);
      if (m.auditHead) {
        const h = auditHead(rdb);
        add('audit log newest entry', !!h && h.id === m.auditHead.id && h.hash === m.auditHead.hash && (h.mac ?? null) === (m.auditHead.mac ?? null), `Entry ${m.auditHead.id}, as the manifest records it`);
      }
      const counts = Object.fromEntries(Object.keys(m.counts).map((t) => [t, (rdb.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n]));
      add('row counts', JSON.stringify(counts) === JSON.stringify(m.counts), Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', '));
      const expected = new Map((rdb.prepare('SELECT id, sha256 FROM documents').all() as { id: number; sha256: string }[]).map((d) => [d.id, d.sha256]));
      let good = 0; const bad: string[] = [];
      for (const d of m.docs) {
        yield;
        if (o.quick) {
          if (!fs.existsSync(path.join(o.backupDir, d.file))) bad.push(`${d.id}: copy missing`);
          else if (!expected.has(d.id)) bad.push(`${d.id}: not in the database`);
          else good++;
          continue;
        }
        try {
          const data = fs.readFileSync(path.join(o.backupDir, d.file));
          if (sha256(data) !== d.sha256) { bad.push(`${d.id}: copy changed`); continue; }
          const plain = decryptBuffer(o.key, data);
          if (sha256(plain) !== expected.get(d.id)) { bad.push(`${d.id}: content does not match the database`); continue; }
          good++;
        } catch (e) { bad.push(`${d.id}: ${(e as Error).message}`); }
      }
      add('documents', bad.length === 0, `${good} of ${m.docs.length} ${o.quick ? 'present (quick check)' : 'decrypted and matched'}${bad.length ? `; problems: ${bad.slice(0, 5).join('; ')}` : ''}`);
      // Files removed by a permanent delete after the keeping period are not expected (lib/removal.ts).
      const erased = new Set(rdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'erased_documents'").get()
        ? (rdb.prepare('SELECT document_id FROM erased_documents').all() as { document_id: number }[]).map((r) => r.document_id) : []);
      const notInBackup = [...expected.keys()].filter((id) => !erased.has(id) && !m.docs.some((d) => d.id === id)).length;
      if (notInBackup) add('documents without a server copy', m.storage === 'sharepoint', `${notInBackup} document(s) exist only in ${m.storage}; reconcile will flag them`);
    } finally { rdb.close(); }
  } catch (e) {
    add('restore', false, (e as Error).message);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return { ok: checks.every((c) => c.ok), stamp, checks };
}

/** Puts a snapshot back as the live data. The service must be stopped. The current data is moved aside, not deleted. */
export function restoreBackup(o: { backupDir: string; dataDir: string; key: Buffer; stamp: string }) {
  const lock = path.join(o.dataDir, 'server.pid');
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    let alive = false; try { process.kill(pid, 0); alive = true; } catch { /* not running */ }
    if (alive) throw new Error(`The Pilot Binder service is running (pid ${pid}). Stop it first.`);
  }
  const m = readManifest(o.backupDir, o.stamp, o.key);
  const aside = path.join(o.dataDir, `pre-restore-${stampNow()}`);
  fs.mkdirSync(aside, { recursive: true });
  for (const f of ['binder.db', 'binder.db-wal', 'binder.db-shm']) if (fs.existsSync(path.join(o.dataDir, f))) fs.renameSync(path.join(o.dataDir, f), path.join(aside, f));
  fs.writeFileSync(path.join(o.dataDir, 'binder.db'), decryptBuffer(o.key, fs.readFileSync(path.join(o.backupDir, 'snapshots', o.stamp, m.dbFile))), { mode: 0o600 });
  changeKey(path.join(o.dataDir, 'binder.db'), null, o.key); // from a backup made before the database was encrypted; otherwise it already is
  let docs = 0;
  for (const d of m.docs) {
    const dest = d.origin === 'files' ? path.join(o.dataDir, 'files', d.ref) : path.join(o.dataDir, d.origin, `${d.id}.pbe`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // A file already there is kept only if it is this document. After an earlier restore the database hands out
    // again the ids the replaced data had used, so the file in this place can be another document's: it is moved
    // aside with the replaced data (never deleted) and the backup's copy is put in its place.
    if (fs.existsSync(dest)) {
      if (sha256(fs.readFileSync(dest)) === d.sha256) continue;
      const kept = path.join(aside, 'replaced-files', d.origin, d.origin === 'files' ? d.ref : `${d.id}.pbe`);
      fs.mkdirSync(path.dirname(kept), { recursive: true });
      fs.renameSync(dest, kept);
    }
    fs.copyFileSync(path.join(o.backupDir, d.file), dest); docs++;
  }
  // The server's own settings, for IT to compare with the new install (not applied: they hold secrets and paths).
  let settingsFile: string | null = null;
  if (m.settingsFile) {
    settingsFile = path.join(aside, 'server-settings-from-backup.json');
    fs.writeFileSync(settingsFile, decryptBuffer(o.key, fs.readFileSync(path.join(o.backupDir, 'snapshots', o.stamp, m.settingsFile))), { mode: 0o600 });
  }
  // The audit log's tamper check compares the live log with the newest backup. Backups taken after this one, of the
  // data just replaced, are left out of that comparison from now on (lib/auditCheck.ts).
  // On the next start the service signs everyone out, cancels unused links, logs the restore and lists what was
  // undone for the admins (lib/afterRestore.ts).
  fs.writeFileSync(path.join(o.dataDir, 'restored-from.json'), JSON.stringify({ stamp: o.stamp, at: nowIso(), previousData: aside, auditHeadId: m.auditHead?.id ?? null }));
  return { stamp: o.stamp, previousDataMovedTo: aside, documentsRestored: docs, storage: m.storage, settingsFile };
}
