// A second copy of every backup, away from this server: a folder on another machine (PB_OFFSITE_DIR, for
// example a share on a NAS in another building) and/or a folder in SharePoint (PB_OFFSITE_SHAREPOINT_FOLDER).
// Either way the files are the same encrypted snapshot files as in PB_BACKUP_DIR, in the same layout:
//
//   snapshots/<stamp>/binder.db.pbe, settings.pbe, manifest.json, and docs/<id>.pbe
//
// so a pulled copy can be restored with the ordinary restore command. Nothing readable leaves the server: the
// master key is never copied here.
//
//   syncOffsite   uploads each snapshot not yet there (documents first, the manifest last, so a manifest that
//                 is present means the snapshot is complete), then thins old snapshots by the same rule as the
//                 local backups, with its own keep period (PB_OFFSITE_KEEP_DAYS).
//   checkOffsite  downloads the newest off-site snapshot's manifest and database, checks the signature and the
//                 checksum, decrypts it and runs the SQLite integrity and audit-chain checks, and confirms every
//                 document copy it needs is there. Run nightly.
//   pullOffsite   downloads a whole snapshot into a folder (the disaster case: the server is gone). Followed by
//                 verifyBackup (a full trial restore) and restoreBackup.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Config, OffsiteConfig } from '../config.js';
import { SharePointStore } from '../storage/sharepoint.js';
import { decryptBuffer, sha256 } from '../security/crypto.js';
import { verifyAuditChain, useAuditKey } from '../security/audit.js';
import { listSnapshots, parseManifest, snapshotsToPrune, type Manifest } from './backup.js';
import { breathe } from './pace.js';

export interface RemoteFile { size: number; ref: string }
export interface OffsiteTarget {
  readonly name: 'folder' | 'sharepoint';
  readonly where: string;
  /** Every backup file there, keyed by its path in the layout above. */
  list(): Promise<Map<string, RemoteFile>>;
  put(rel: string, data: Buffer): Promise<void>;
  get(rel: string, f: RemoteFile): Promise<Buffer>;
  removeSnapshot(stamp: string): Promise<void>;
  removeFile(rel: string, f: RemoteFile): Promise<void>;
}

const isBackupPath = (rel: string) => /^snapshots\/\d{8}-\d{6}\/(binder\.db\.pbe|settings\.pbe|manifest\.json)$/.test(rel) || /^docs\/\d+(-[0-9a-f]{16})?\.pbe$/.test(rel); // docs/<id>-<checksum>.pbe: an id used again after a restore (lib/backup.ts)

export class FolderTarget implements OffsiteTarget {
  readonly name = 'folder' as const;
  /** appendOnly: files are created and never renamed, replaced or removed, so the share can deny delete rights. */
  constructor(readonly dir: string, private appendOnly = false) {}
  get where() { return this.dir; }
  async list() {
    const out = new Map<string, RemoteFile>();
    if (!fs.existsSync(this.dir)) throw new Error(`The off-site folder ${this.dir} cannot be reached.`);
    const walk = (rel: string) => {
      const abs = path.join(this.dir, rel);
      if (!fs.existsSync(abs)) return;
      for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(r);
        else if (isBackupPath(r)) out.set(r, { size: fs.statSync(path.join(this.dir, r)).size, ref: r });
      }
    };
    walk('snapshots'); walk('docs');
    return out;
  }
  async put(rel: string, data: Buffer) {
    const dest = path.join(this.dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (this.appendOnly) { fs.writeFileSync(dest, data, { mode: 0o600, flag: 'wx' }); return; }
    fs.writeFileSync(`${dest}.part`, data, { mode: 0o600 });
    fs.renameSync(`${dest}.part`, dest);
  }
  async get(rel: string) { return fs.readFileSync(path.join(this.dir, rel)); }
  async removeSnapshot(stamp: string) { fs.rmSync(path.join(this.dir, 'snapshots', stamp), { recursive: true, force: true }); }
  async removeFile(rel: string) { fs.rmSync(path.join(this.dir, rel), { force: true }); }
}

export class SharePointTarget implements OffsiteTarget {
  readonly name = 'sharepoint' as const;
  constructor(private store: SharePointStore, readonly where: string) {}
  async list() {
    const out = new Map<string, RemoteFile>();
    for (const it of (await this.store.list()).values()) if (isBackupPath(it.path)) out.set(it.path, { size: it.size, ref: it.ref });
    return out;
  }
  async put(rel: string, data: Buffer) {
    const parts = rel.split('/');
    await this.store.put({ folder: parts.slice(0, -1), filename: parts.at(-1)!, data, mime: 'application/octet-stream' });
  }
  async get(_rel: string, f: RemoteFile) { return this.store.get(f.ref); }
  async removeSnapshot(stamp: string) { await this.store.removePath(['snapshots', stamp]); }
  async removeFile(_rel: string, f: RemoteFile) { await this.store.removeItem(f.ref); }
}

export function makeTarget(o: OffsiteConfig): OffsiteTarget {
  if (o.kind === 'folder') return new FolderTarget(o.dir, o.keepDays === 0);
  const store = new SharePointStore({ graph: o.graph, siteId: o.siteId, driveId: o.driveId, rootFolder: o.folder, encryptFiles: false });
  return new SharePointTarget(store, `SharePoint folder "${o.folder}"`);
}
export const makeTargets = (cfg: Pick<Config, 'offsite'>) => cfg.offsite.map((o) => ({ target: makeTarget(o), keepDays: o.keepDays, keepMonths: o.keepMonths }));

const remoteSnapshots = (files: Map<string, RemoteFile>) =>
  [...files.keys()].map((k) => k.match(/^snapshots\/(\d{8}-\d{6})\/manifest\.json$/)?.[1]).filter((s): s is string => !!s).sort();

export interface SyncResult { uploaded: string[]; files: number; bytes: number; prunedSnapshots: number; prunedDocs: number; newest: string | null }

export async function syncOffsite(t: OffsiteTarget, o: { backupDir: string; key: Buffer; keepDays: number; keepMonths: number; skipHourly?: boolean }): Promise<SyncResult> {
  const remote = await t.list();
  const there = new Set(remoteSnapshots(remote));
  const local = listSnapshots(o.backupDir);
  // Snapshots the off-site keep rule would thin straight away (old hourly ones) are not sent at all.
  const skip = new Set(snapshotsToPrune([...new Set([...there, ...local])], o.keepDays, o.keepMonths));
  const res: SyncResult = { uploaded: [], files: 0, bytes: 0, prunedSnapshots: 0, prunedDocs: 0, newest: null };
  for (const stamp of local) {
    if (there.has(stamp) || skip.has(stamp)) continue;
    const snapDir = path.join(o.backupDir, 'snapshots', stamp);
    const manifestBuf = fs.readFileSync(path.join(snapDir, 'manifest.json'));
    const m = parseManifest(manifestBuf, o.key, stamp); // never send a snapshot whose manifest does not check out
    if (o.skipHourly && m.hourly) continue;
    for (const d of m.docs) {
      const src = path.join(o.backupDir, d.file);
      const have = remote.get(d.file);
      if (have && have.size === fs.statSync(src).size) continue;
      await breathe();
      const data = fs.readFileSync(src);
      await t.put(d.file, data);
      remote.set(d.file, { size: data.length, ref: '' });
      res.files++; res.bytes += data.length;
    }
    for (const f of [m.dbFile, m.settingsFile].filter((x): x is string => !!x)) {
      const data = fs.readFileSync(path.join(snapDir, f));
      await t.put(`snapshots/${stamp}/${f}`, data);
      res.files++; res.bytes += data.length;
    }
    await t.put(`snapshots/${stamp}/manifest.json`, manifestBuf);
    res.files++; res.bytes += manifestBuf.length;
    res.uploaded.push(stamp);
    there.add(stamp);
  }
  // Thin the off-site copy. Only by age: a wiped or damaged local backup folder never removes anything here.
  // With keepDays 0 (append-only) nothing is ever removed, so the service account needs no delete right there.
  const all = [...there].sort();
  const drop = snapshotsToPrune(all, o.keepDays, o.keepMonths);
  for (const s of drop) { await t.removeSnapshot(s); res.prunedSnapshots++; }
  if (drop.length) {
    const after = await t.list();
    const used = new Set<string>();
    for (const s of remoteSnapshots(after)) {
      const local = path.join(o.backupDir, 'snapshots', s, 'manifest.json');
      const buf = fs.existsSync(local) ? fs.readFileSync(local) : await t.get(`snapshots/${s}/manifest.json`, after.get(`snapshots/${s}/manifest.json`)!);
      for (const d of (JSON.parse(buf.toString('utf8')) as Manifest).docs) used.add(d.file);
    }
    for (const [rel, f] of after) if (rel.startsWith('docs/') && !used.has(rel)) { await t.removeFile(rel, f); res.prunedDocs++; }
  }
  res.newest = all.filter((s) => !drop.includes(s)).at(-1) ?? null;
  return res;
}

export interface Check { name: string; ok: boolean; detail: string }

/** The newest off-site snapshot is complete, unedited and opens. Downloads only the manifest and the database. */
export async function checkOffsite(t: OffsiteTarget, o: { backupDir: string; key: Buffer; scratchDir: string; nightlyOnly?: boolean; upTo?: string | null }): Promise<{ ok: boolean; stamp: string | null; checks: Check[] }> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  let stamp: string | null = null;
  try {
    const remote = await t.list();
    stamp = remoteSnapshots(remote).at(-1) ?? null;
    if (!stamp) { add('off-site copy', false, `No snapshot in ${t.where} yet`); return { ok: false, stamp, checks }; }
    // upTo: the snapshot this run took and copied. One taken since by another run (the service's hourly snapshot while
    // someone runs the backup command, a second apart) is that run's to copy, not a fault of this one.
    const newestLocal = o.upTo ?? listSnapshots(o.backupDir).at(-1);
    add('up to date', !newestLocal || stamp >= newestLocal || !!o.nightlyOnly, newestLocal && stamp < newestLocal ? `Newest there is ${stamp}, but ${newestLocal} has been taken since` : `Newest there is ${stamp}`);
    const mf = `snapshots/${stamp}/manifest.json`;
    const m = parseManifest(await t.get(mf, remote.get(mf)!), o.key, stamp);
    add('manifest', true, `Signed manifest, ${m.docs.length} documents`);
    const dbRel = `snapshots/${stamp}/${m.dbFile}`;
    const dbf = remote.get(dbRel);
    if (!dbf) { add('database file', false, 'Missing'); return { ok: false, stamp, checks }; }
    const enc = await t.get(dbRel, dbf);
    add('database file', sha256(enc) === m.dbSha256, 'Checksum of the encrypted database');
    fs.mkdirSync(o.scratchDir, { recursive: true });
    const tmp = path.join(o.scratchDir, `offsite-check-${stamp}-${process.pid}.db`);
    try {
      fs.writeFileSync(tmp, decryptBuffer(o.key, enc), { mode: 0o600 });
      const rdb = useAuditKey(new Database(tmp, { readonly: true }), o.key);
      try {
        const ic = (rdb.pragma('integrity_check') as { integrity_check: string }[])[0]?.integrity_check;
        add('database integrity', ic === 'ok', `SQLite integrity check: ${ic}`);
        const chain = verifyAuditChain(rdb);
        add('audit log', chain.ok, chain.ok ? `${chain.checked} entries, hash chain intact` : `Broken at entry ${chain.brokenAt}`);
      } finally { rdb.close(); }
    } finally { fs.rmSync(tmp, { force: true }); }
    const missing = m.docs.filter((d) => {
      const f = remote.get(d.file);
      if (!f) return true;
      const localCopy = path.join(o.backupDir, d.file);
      return fs.existsSync(localCopy) && fs.statSync(localCopy).size !== f.size;
    });
    if (m.settingsFile) add('server settings', remote.has(`snapshots/${stamp}/${m.settingsFile}`), 'Encrypted copy of the server settings');
    add('documents', missing.length === 0, missing.length ? `${missing.length} of ${m.docs.length} document copies missing or a different size (first: ${missing.slice(0, 3).map((d) => d.id).join(', ')})` : `All ${m.docs.length} document copies there`);
  } catch (e) {
    add('off-site copy', false, (e as Error).message);
  }
  return { ok: checks.every((c) => c.ok), stamp, checks };
}

/** Downloads one snapshot (the newest by default) and its documents into dest, in the backup folder layout. */
export async function pullOffsite(t: OffsiteTarget, o: { dest: string; key: Buffer; stamp?: string; onProgress?: (done: number, total: number) => void }) {
  const remote = await t.list();
  const stamp = o.stamp ?? remoteSnapshots(remote).at(-1);
  if (!stamp) throw new Error(`No snapshot in ${t.where}.`);
  const mf = `snapshots/${stamp}/manifest.json`;
  if (!remote.has(mf)) throw new Error(`Snapshot ${stamp} is not in ${t.where}. There: ${remoteSnapshots(remote).join(', ') || 'none'}.`);
  const manifestBuf = await t.get(mf, remote.get(mf)!);
  const m = parseManifest(manifestBuf, o.key, stamp);
  const local = new FolderTarget(o.dest);
  fs.mkdirSync(o.dest, { recursive: true });
  const files = [...m.docs.map((d) => d.file), `snapshots/${stamp}/${m.dbFile}`, ...(m.settingsFile ? [`snapshots/${stamp}/${m.settingsFile}`] : [])];
  let done = 0;
  for (const rel of files) {
    const f = remote.get(rel);
    if (!f) throw new Error(`${rel} is missing from ${t.where}.`);
    const dest = path.join(o.dest, rel);
    if (!(fs.existsSync(dest) && fs.statSync(dest).size === f.size)) await local.put(rel, await t.get(rel, f));
    o.onProgress?.(++done, files.length);
  }
  await local.put(mf, manifestBuf); // last, as on upload
  return { stamp, documents: m.docs.length };
}
