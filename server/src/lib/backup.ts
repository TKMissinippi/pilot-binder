// Nightly backups with a tested restore.
//
//   <backupDir>/snapshots/<stamp>/binder.db.pbe   the whole database, AES-256-GCM encrypted
//   <backupDir>/snapshots/<stamp>/manifest.json   what the snapshot holds, with an HMAC so it cannot be edited unnoticed
//   <backupDir>/docs/<id>.pbe                      the server's encrypted copy of each document, shared by all
//                                                  snapshots (documents never change, so each is copied once)
//
// verifyBackup() is a real restore into a scratch folder: decrypt, open, SQLite integrity check, audit-chain
// check, and every document decrypted and compared with its SHA-256. The nightly job runs it on every new
// snapshot and the result is shown on the admin dashboard. The master key is NOT in the backup: keep a copy
// of it somewhere else (see docs/OPERATIONS.md), or the backups cannot be read.
import { breathe } from './pace.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { encryptBuffer, decryptBuffer, sha256 } from '../security/crypto.js';
import { verifyAuditChain } from '../security/audit.js';

export interface Manifest {
  format: 1; createdAt: string; stamp: string; dbFile: string; dbSha256: string; storage: string;
  docs: { id: number; file: string; sha256: string; origin: 'mirror' | 'files' | 'staging'; ref: string }[];
  counts: Record<string, number>; auditHead: { id: number; hash: string } | null; hmac?: string;
}

const hmacKey = (key: Buffer) => crypto.createHmac('sha256', key).update('pilot-binder backup manifest v1').digest();
const sign = (key: Buffer, m: Omit<Manifest, 'hmac'>) => crypto.createHmac('sha256', hmacKey(key)).update(JSON.stringify(m)).digest('hex');
const stampNow = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const writeAtomic = (file: string, data: Buffer | string) => { fs.writeFileSync(`${file}.part`, data, { mode: 0o600 }); fs.renameSync(`${file}.part`, file); };

export async function createBackup(db: DB, o: { dataDir: string; backupDir: string; key: Buffer; storage: string; keepDays: number }) {
  const snapsDir = path.join(o.backupDir, 'snapshots');
  const docsDir = path.join(o.backupDir, 'docs');
  fs.mkdirSync(snapsDir, { recursive: true }); fs.mkdirSync(docsDir, { recursive: true });
  const stamp = stampNow();
  const work = path.join(o.dataDir, 'tmp');
  fs.mkdirSync(work, { recursive: true });
  const plainDb = path.join(work, `backup-${stamp}.db`);
  try {
    await db.backup(plainDb); // consistent online copy, even while the app is writing
    // Everything the manifest says about the data (documents, row counts, audit head) is read from that copy, not
    // the live database: people keep saving while the documents are copied, and a manifest that mixed the two
    // failed its own trial restore ("row counts"), found by the stress test.
    const snap = new Database(plainDb, { readonly: true });
    let rows: any[]; let counts: Record<string, number>; let head: { id: number; hash: string } | undefined;
    try {
      rows = snap.prepare('SELECT id, state, store, storage_ref, mirrored FROM documents ORDER BY id').all() as any[];
      counts = Object.fromEntries(['users', 'pilots', 'training_items', 'records', 'documents', 'audit_log'].map((t) => [t, (snap.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n]));
      head = snap.prepare('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as { id: number; hash: string } | undefined;
    } finally { snap.close(); }
    const enc = encryptBuffer(o.key, fs.readFileSync(plainDb));
    const tmpSnap = path.join(snapsDir, `.tmp-${stamp}`);
    fs.mkdirSync(tmpSnap, { recursive: true });
    writeAtomic(path.join(tmpSnap, 'binder.db.pbe'), enc);

    const docs: Manifest['docs'] = [];
    let copied = 0, bytes = enc.length;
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
        const now = db.prepare('SELECT id, state, store, storage_ref, mirrored FROM documents WHERE id = ?').get(d.id);
        if (now) { d = now; ({ src, origin } = locate(d)); }
      }
      if (!src || !fs.existsSync(src)) continue; // reconcile reports anything missing
      const file = `docs/${d.id}.pbe`;
      const dest = path.join(o.backupDir, file);
      if (!fs.existsSync(dest)) { fs.copyFileSync(src, `${dest}.part`); fs.renameSync(`${dest}.part`, dest); copied++; }
      const data = fs.readFileSync(dest);
      bytes += data.length;
      docs.push({ id: d.id, file, sha256: sha256(data), origin, ref: d.storage_ref });
    }
    const m: Omit<Manifest, 'hmac'> = { format: 1, createdAt: nowIso(), stamp, dbFile: 'binder.db.pbe', dbSha256: sha256(enc), storage: o.storage, docs, counts, auditHead: head ?? null };
    writeAtomic(path.join(tmpSnap, 'manifest.json'), JSON.stringify({ ...m, hmac: sign(o.key, m) }, null, 1));
    fs.renameSync(tmpSnap, path.join(snapsDir, stamp));
    const pruned = pruneBackups(o.backupDir, o.keepDays);
    return { stamp, docs: docs.length, newDocs: copied, bytes, pruned };
  } finally {
    fs.rmSync(plainDb, { force: true });
  }
}

export function listSnapshots(backupDir: string): string[] {
  const dir = path.join(backupDir, 'snapshots');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => /^\d{8}-\d{6}$/.test(n) && fs.existsSync(path.join(dir, n, 'manifest.json'))).sort();
}

/** Keeps every snapshot newer than keepDays (and always the newest 7), then removes document copies no snapshot uses. */
export function pruneBackups(backupDir: string, keepDays: number) {
  const snaps = listSnapshots(backupDir);
  const cutoff = Date.now() - keepDays * 86_400_000;
  const dateOf = (s: string) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
  const remove = snaps.slice(0, Math.max(0, snaps.length - 7)).filter((s) => dateOf(s) < cutoff);
  for (const s of remove) fs.rmSync(path.join(backupDir, 'snapshots', s), { recursive: true, force: true });
  const used = new Set<string>();
  for (const s of listSnapshots(backupDir)) for (const d of (JSON.parse(fs.readFileSync(path.join(backupDir, 'snapshots', s, 'manifest.json'), 'utf8')) as Manifest).docs) used.add(path.basename(d.file));
  let docsRemoved = 0;
  const docsDir = path.join(backupDir, 'docs');
  if (fs.existsSync(docsDir)) for (const f of fs.readdirSync(docsDir)) if (!used.has(f)) { fs.rmSync(path.join(docsDir, f)); docsRemoved++; }
  return { snapshots: remove.length, docs: docsRemoved };
}

export function readManifest(backupDir: string, stamp: string, key: Buffer): Manifest {
  const m = JSON.parse(fs.readFileSync(path.join(backupDir, 'snapshots', stamp, 'manifest.json'), 'utf8')) as Manifest;
  const { hmac, ...rest } = m;
  if (!hmac || !crypto.timingSafeEqual(Buffer.from(hmac, 'hex'), Buffer.from(sign(key, rest), 'hex'))) throw new Error(`Snapshot ${stamp}: manifest signature does not match (edited, or a different master key).`);
  return m;
}

export interface VerifyReport { ok: boolean; stamp: string; checks: { name: string; ok: boolean; detail: string }[] }

type VerifyOpts = { backupDir: string; key: Buffer; scratchDir: string; stamp?: string };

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
    const dbPath = path.join(scratch, 'binder.db');
    fs.writeFileSync(dbPath, decryptBuffer(o.key, enc), { mode: 0o600 });
    const rdb = new Database(dbPath, { readonly: true });
    try {
      const ic = (rdb.pragma('integrity_check') as { integrity_check: string }[])[0]?.integrity_check;
      add('database integrity', ic === 'ok', `SQLite integrity check: ${ic}`);
      const chain = verifyAuditChain(rdb);
      add('audit log', chain.ok, chain.ok ? `${chain.checked} entries, hash chain intact` : `Broken at entry ${chain.brokenAt}`);
      const counts = Object.fromEntries(Object.keys(m.counts).map((t) => [t, (rdb.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n]));
      add('row counts', JSON.stringify(counts) === JSON.stringify(m.counts), Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', '));
      const expected = new Map((rdb.prepare('SELECT id, sha256 FROM documents').all() as { id: number; sha256: string }[]).map((d) => [d.id, d.sha256]));
      let good = 0; const bad: string[] = [];
      for (const d of m.docs) {
        yield;
        try {
          const data = fs.readFileSync(path.join(o.backupDir, d.file));
          if (sha256(data) !== d.sha256) { bad.push(`${d.id}: copy changed`); continue; }
          const plain = decryptBuffer(o.key, data);
          if (sha256(plain) !== expected.get(d.id)) { bad.push(`${d.id}: content does not match the database`); continue; }
          good++;
        } catch (e) { bad.push(`${d.id}: ${(e as Error).message}`); }
      }
      add('documents', bad.length === 0, `${good} of ${m.docs.length} decrypted and matched${bad.length ? `; problems: ${bad.slice(0, 5).join('; ')}` : ''}`);
      const notInBackup = [...expected.keys()].filter((id) => !m.docs.some((d) => d.id === id)).length;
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
  let docs = 0;
  for (const d of m.docs) {
    const dest = d.origin === 'files' ? path.join(o.dataDir, 'files', d.ref) : path.join(o.dataDir, d.origin, `${d.id}.pbe`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest)) { fs.copyFileSync(path.join(o.backupDir, d.file), dest); docs++; }
  }
  return { stamp: o.stamp, previousDataMovedTo: aside, documentsRestored: docs, storage: m.storage };
}
