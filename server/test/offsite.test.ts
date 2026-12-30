// Off-site backup copies, retention, hourly snapshots and backup health.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, type DB } from '../src/db/db.js';
import { seedDefaults } from '../src/bootstrap.js';
import { createBackup, verifyBackup, restoreBackup, listSnapshots, snapshotsToPrune, collectServerSettings } from '../src/lib/backup.js';
import { makeDocuments } from '../src/lib/documents.js';
import { LocalStore } from '../src/storage/local.js';
import { SharePointStore } from '../src/storage/sharepoint.js';
import { FolderTarget, SharePointTarget, syncOffsite, checkOffsite, pullOffsite, makeTarget } from '../src/lib/offsite.js';
import { runBackup, backupHealth, getJson } from '../src/lib/backupRun.js';
import { updateSettings } from '../src/lib/settings.js';
import { loadConfig, type Config } from '../src/config.js';
import { startFakeGraph } from './helpers/fakeGraph.js';

const key = crypto.randomBytes(32);
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-offsite-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

async function install() {
  const dir = tmp(); const data = path.join(dir, 'data'); const backups = path.join(dir, 'backups');
  const db = openDb(data, key); seedDefaults(db);
  db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (1, 'a@x', 'A', 'admin', 'active')").run();
  db.prepare("INSERT INTO pilots (id, name, folder) VALUES (1, 'P', 'P')").run();
  const docs = makeDocuments({ db, dataDir: data, key, store: new LocalStore(data) });
  const add = async (text: string) => {
    const file = Buffer.concat([Buffer.from(`%PDF-1.4\n${text}\n`), crypto.randomBytes(2000)]);
    const { id } = docs.stage({ pilotId: 1, sectionId: null, filename: `${text}.pdf`, data: file, uploadedBy: 1 });
    await docs.flush(id);
    return { id, file };
  };
  return { dir, data, backups, db, docs, add };
}
const backup = (i: { db: DB; data: string; backups: string }, extra: Record<string, unknown> = {}) =>
  createBackup(i.db, { dataDir: i.data, backupDir: i.backups, key, storage: 'local', keepDays: 35, ...extra });
const sleepToNextSecond = () => new Promise((r) => setTimeout(r, 1100 - (Date.now() % 1000)));

describe('retention', () => {
  const at = (iso: string) => iso.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const now = Date.parse('2026-12-05T12:00:00Z');
  it('keeps 48 hours of hourly snapshots, one a day for keepDays, one a month for keepMonths, and the newest 7', () => {
    const snaps: string[] = [];
    // Hourly snapshots for the last 5 days, and one a day for the last 4 years.
    for (let h = 0; h < 5 * 24; h++) snaps.push(at(new Date(now - h * 3_600_000).toISOString()));
    for (let d = 5; d < 4 * 365; d++) snaps.push(at(new Date(now - d * 86_400_000 - 3_600_000).toISOString()));
    const drop = new Set(snapshotsToPrune(snaps, 35, 36, now));
    const kept = snaps.filter((s) => !drop.has(s)).sort();
    // Everything from the last 48 hours.
    expect(kept.filter((s) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:00Z`) >= now - 48 * 3_600_000).length).toBe(49);
    // One a day back to 35 days.
    const days = new Set(kept.map((s) => s.slice(0, 8)));
    for (let d = 2; d < 35; d++) expect(days.has(at(new Date(now - d * 86_400_000).toISOString()).slice(0, 8)), `day -${d}`).toBe(true);
    // Past that, only month ends, back 36 months; nothing older.
    const old = kept.filter((s) => s < at(new Date(now - 36 * 86_400_000).toISOString()));
    expect(new Set(old.map((s) => s.slice(0, 6))).size).toBe(old.length);
    expect(old.length).toBeGreaterThanOrEqual(34);
    expect(old.length).toBeLessThanOrEqual(37);
    expect(kept[0] >= at(new Date(now - 37 * 31 * 86_400_000).toISOString())).toBe(true);
  });
  it('keeps everything when keepDays is 0 (append-only), and always the newest 7', () => {
    const snaps = ['20200101-000000', '20200102-000000', '20200103-000000'];
    expect(snapshotsToPrune(snaps, 0, 0, now)).toEqual([]);
    expect(snapshotsToPrune(snaps, 7, 0, now)).toEqual([]);
  });
});

describe('hourly snapshots', () => {
  it('reuses document checksums, and the quick check still catches a missing copy', async () => {
    const i = await install();
    await i.add('one');
    const a = await backup(i);
    await sleepToNextSecond();
    const b = await backup(i);
    expect(b.newDocs).toBe(0);
    const q = verifyBackup({ backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp'), stamp: b.stamp, quick: true });
    expect(q.ok, JSON.stringify(q.checks)).toBe(true);
    expect(q.checks.find((c) => c.name === 'documents')!.detail).toMatch(/quick/);
    const docFile = fs.readdirSync(path.join(i.backups, 'docs'))[0];
    const keep = fs.readFileSync(path.join(i.backups, 'docs', docFile));
    fs.rmSync(path.join(i.backups, 'docs', docFile));
    expect(verifyBackup({ backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp'), stamp: b.stamp, quick: true }).ok).toBe(false);
    fs.writeFileSync(path.join(i.backups, 'docs', docFile), keep);
    expect(a.stamp < b.stamp).toBe(true);
    i.db.close();
  });
});

describe('server settings in the backup', () => {
  it('saves PB_ settings and the certificate files, never the master key, and restores them beside the data', async () => {
    const i = await install();
    const cert = path.join(i.dir, 'cert.pem'); fs.writeFileSync(cert, '-----BEGIN CERTIFICATE-----\nabc\n');
    const settings = collectServerSettings({ PB_MASTER_KEY: 'TOPSECRET', PB_PUBLIC_URL: 'https://binder.local', PB_TLS_CERT: cert, OTHER: 'x' });
    const parsed = JSON.parse(settings.toString());
    expect(parsed.vars).toEqual({ PB_PUBLIC_URL: 'https://binder.local', PB_TLS_CERT: cert });
    expect(settings.toString()).not.toMatch(/TOPSECRET/);
    expect(Buffer.from(parsed.files.PB_TLS_CERT.base64, 'base64').toString()).toMatch(/BEGIN CERTIFICATE/);
    const b = await backup(i, { serverSettings: settings });
    // Encrypted on disk.
    expect(fs.readFileSync(path.join(i.backups, 'snapshots', b.stamp, 'settings.pbe')).toString('latin1')).not.toMatch(/binder\.local/);
    const v = verifyBackup({ backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp'), stamp: b.stamp });
    expect(v.checks.find((c) => c.name === 'server settings')).toMatchObject({ ok: true });
    i.db.close();
    const r = restoreBackup({ backupDir: i.backups, dataDir: i.data, key, stamp: b.stamp });
    expect(JSON.parse(fs.readFileSync(r.settingsFile!, 'utf8')).vars.PB_PUBLIC_URL).toBe('https://binder.local');
  });
});

describe('off-site copy to a folder', () => {
  it('copies, checks, pulls back on a new machine, restores, and reads every document', async () => {
    const i = await install();
    const one = await i.add('one');
    await backup(i, { serverSettings: collectServerSettings({ PB_PUBLIC_URL: 'https://x' }) });
    const off = path.join(tmp(), 'nas');
    fs.mkdirSync(off);
    const t = new FolderTarget(off);
    const s1 = await syncOffsite(t, { backupDir: i.backups, key, keepDays: 90, keepMonths: 84 });
    expect(s1.uploaded.length).toBe(1);
    // A second snapshot sends only what is new.
    const two = await i.add('two');
    await sleepToNextSecond();
    await backup(i);
    const s2 = await syncOffsite(t, { backupDir: i.backups, key, keepDays: 90, keepMonths: 84 });
    expect(s2.uploaded.length).toBe(1);
    expect(s2.files).toBe(3); // the new document, the database, the manifest (no settings in this one)
    expect((await syncOffsite(t, { backupDir: i.backups, key, keepDays: 90, keepMonths: 84 })).uploaded).toEqual([]);
    const c = await checkOffsite(t, { backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp') });
    expect(c.ok, JSON.stringify(c.checks)).toBe(true);
    // Another run (the service's hourly snapshot) takes a snapshot a second after this run copied its own: this run's
    // check still passes, since its snapshot is there. Checked without saying which snapshot, the newer one counts.
    const mine = listSnapshots(i.backups).at(-1)!;
    await sleepToNextSecond();
    await backup(i);
    expect((await checkOffsite(t, { backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp'), upTo: mine })).ok).toBe(true);
    expect((await checkOffsite(t, { backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp') })).checks.find((x) => x.name === 'up to date')!.ok).toBe(false);
    await syncOffsite(t, { backupDir: i.backups, key, keepDays: 90, keepMonths: 84 });

    // Damage there is caught: an edited database, a missing document copy.
    const newest = listSnapshots(i.backups).at(-1)!;
    const dbOff = path.join(off, 'snapshots', newest, 'binder.db.pbe');
    const orig = fs.readFileSync(dbOff);
    const bad = Buffer.from(orig); bad[100] ^= 0xff; fs.writeFileSync(dbOff, bad);
    expect((await checkOffsite(t, { backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp') })).ok).toBe(false);
    fs.writeFileSync(dbOff, orig);
    const docOff = path.join(off, 'docs', `${two.id}.pbe`);
    const docOrig = fs.readFileSync(docOff); fs.rmSync(docOff);
    expect((await checkOffsite(t, { backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp') })).checks.find((x) => x.name === 'documents')!.ok).toBe(false);
    fs.writeFileSync(docOff, docOrig);
    // A manifest from another key (someone else's backups) is refused.
    await expect(pullOffsite(t, { dest: path.join(tmp(), 'x'), key: crypto.randomBytes(32) })).rejects.toThrow(/signature/);

    // The server and its backups are gone. A new machine with only the master key and the off-site copy:
    i.db.close();
    fs.rmSync(i.dir, { recursive: true, force: true });
    const fresh = tmp(); const pulled = path.join(fresh, 'pulled'); const data = path.join(fresh, 'data');
    const p = await pullOffsite(t, { dest: pulled, key });
    expect(p.stamp).toBe(newest);
    const v = verifyBackup({ backupDir: pulled, key, scratchDir: path.join(fresh, 'tmp'), stamp: p.stamp });
    expect(v.ok, JSON.stringify(v.checks)).toBe(true);
    fs.mkdirSync(data);
    restoreBackup({ backupDir: pulled, dataDir: data, key, stamp: p.stamp });
    const db2 = openDb(data, key);
    const docs2 = makeDocuments({ db: db2, dataDir: data, key, store: new LocalStore(data) });
    expect((await docs2.read(one.id))!.data.equals(one.file)).toBe(true);
    expect((await docs2.read(two.id))!.data.equals(two.file)).toBe(true);
    db2.close();
  });

  it('thins old snapshots there by its own rule, but never because the local backups were wiped', async () => {
    const i = await install();
    await i.add('one');
    const off = path.join(tmp(), 'nas'); fs.mkdirSync(off);
    const t = new FolderTarget(off);
    // Nine old daily snapshots off-site (made by renaming real ones, as if taken months ago).
    for (let n = 0; n < 9; n++) {
      const b = await backup(i);
      const old = `2025${String(n + 1).padStart(2, '0')}15-020000`;
      const m = JSON.parse(fs.readFileSync(path.join(i.backups, 'snapshots', b.stamp, 'manifest.json'), 'utf8'));
      expect(m.stamp).toBe(b.stamp);
      await syncOffsite(t, { backupDir: i.backups, key, keepDays: 90, keepMonths: 84 });
      fs.renameSync(path.join(off, 'snapshots', b.stamp), path.join(off, 'snapshots', old));
      fs.rmSync(path.join(i.backups, 'snapshots', b.stamp), { recursive: true });
      await sleepToNextSecond();
    }
    // Local backups wiped (ransomware, a bad disk): the off-site copy keeps everything it had.
    fs.rmSync(i.backups, { recursive: true, force: true });
    fs.mkdirSync(i.backups);
    const r = await syncOffsite(t, { backupDir: i.backups, key, keepDays: 90, keepMonths: 84 });
    expect(r.prunedSnapshots).toBe(0);
    // With a short monthly keep, the oldest go (but the newest 7 always stay).
    const r2 = await syncOffsite(t, { backupDir: i.backups, key, keepDays: 7, keepMonths: 0 });
    expect(r2.prunedSnapshots).toBe(2);
    expect(fs.readdirSync(path.join(off, 'snapshots')).length).toBe(7);
    i.db.close();
  });

  it('append-only: never replaces or removes a file there', async () => {
    const i = await install();
    await i.add('one');
    await backup(i);
    const off = path.join(tmp(), 'vault'); fs.mkdirSync(off);
    const t = makeTarget({ kind: 'folder', dir: off, keepDays: 0, keepMonths: 0 });
    await syncOffsite(t, { backupDir: i.backups, key, keepDays: 0, keepMonths: 0 });
    const f = fs.readdirSync(path.join(off, 'docs'))[0];
    await expect(t.put(`docs/${f}`, Buffer.from('x'))).rejects.toThrow(/EEXIST/);
    // Hourly snapshots are not sent there (it would keep every one forever); nightly ones are.
    await sleepToNextSecond();
    await backup(i, { hourly: true });
    expect((await syncOffsite(t, { backupDir: i.backups, key, keepDays: 0, keepMonths: 0, skipHourly: true })).uploaded).toEqual([]);
    await sleepToNextSecond();
    const n = await backup(i);
    expect((await syncOffsite(t, { backupDir: i.backups, key, keepDays: 0, keepMonths: 0, skipHourly: true })).uploaded).toEqual([n.stamp]);
    expect(fs.readdirSync(off).some((n) => n.endsWith('.part'))).toBe(false);
    i.db.close();
  });
});

describe('off-site copy to SharePoint', () => {
  it('copies into its own folder, checks, thins, and pulls back for a restore', async () => {
    const g = await startFakeGraph();
    try {
      const i = await install();
      const one = await i.add('one');
      await backup(i, { serverSettings: collectServerSettings({ PB_PUBLIC_URL: 'https://x' }) });
      const store = new SharePointStore({ ...g.options(), rootFolder: 'Pilot Binder Backups' }, async () => {});
      const t = new SharePointTarget(store, 'SharePoint');
      const s = await syncOffsite(t, { backupDir: i.backups, key, keepDays: 90, keepMonths: 84 });
      expect(s.uploaded.length).toBe(1);
      expect([...g.items.values()].filter((x) => !x.folder).map((x) => g.pathOf(x)).sort()).toEqual([
        `Pilot Binder Backups/docs/${one.id}.pbe`,
        `Pilot Binder Backups/snapshots/${s.newest}/binder.db.pbe`,
        `Pilot Binder Backups/snapshots/${s.newest}/manifest.json`,
        `Pilot Binder Backups/snapshots/${s.newest}/settings.pbe`,
      ]);
      // Encrypted there: no readable text from the document or the database.
      for (const x of g.items.values()) if (x.data && !x.name.endsWith('.json')) expect(x.data.toString('latin1')).not.toMatch(/%PDF|SQLite/);
      const c = await checkOffsite(t, { backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp') });
      expect(c.ok, JSON.stringify(c.checks)).toBe(true);
      // Pull it back into an empty folder on a new machine and trial-restore it.
      const pulled = path.join(tmp(), 'pulled');
      const p = await pullOffsite(t, { dest: pulled, key });
      expect(verifyBackup({ backupDir: pulled, key, scratchDir: path.join(tmp(), 's'), stamp: p.stamp }).ok).toBe(true);
      // Thinning removes old snapshot folders there (to the site's recycle bin).
      for (let n = 0; n < 8; n++) {
        await sleepToNextSecond();
        await backup(i);
      }
      const old = '20250115-020000';
      const it = g.byPath(`Pilot Binder Backups/snapshots/${s.newest}`)!;
      it.name = old;
      await syncOffsite(t, { backupDir: i.backups, key, keepDays: 7, keepMonths: 0 });
      expect(g.state.deleted).toContain(`Pilot Binder Backups/snapshots/${old}`);
      i.db.close();
    } finally { await g.close(); }
  }, 30_000);
});

describe('backup runs and health', () => {
  const cfgFor = (i: { data: string; backups: string }, offsite: Config['offsite']) =>
    ({ dataDir: i.data, backupDir: i.backups, offsite, storage: { kind: 'local' } }) as Pick<Config, 'dataDir' | 'backupDir' | 'offsite' | 'storage'>;

  it('nightly and hourly runs record their results; health reports stale, failed and missing off-site copies', async () => {
    const i = await install();
    await i.add('one');
    const health = (c: Pick<Config, 'offsite'>, now?: number) => backupHealth(i.db, { ...c, beta: undefined }, now);
    expect(health({ offsite: [] }).problems.map((p) => p.code)).toEqual(['no-backup', 'offsite-off']);
    const off = path.join(tmp(), 'nas'); fs.mkdirSync(off);
    const cfg = cfgFor(i, [{ kind: 'folder', dir: off, keepDays: 90, keepMonths: 84 }]);
    const n = await runBackup(i.db, cfg, key, 'nightly', { offsiteFull: true });
    expect(n.problems).toEqual([]);
    const offRec = getJson<any>(i.db, 'backup.offsite');
    expect(offRec.targets[0]).toMatchObject({ ok: true, uploaded: 1 });
    expect(offRec.targets[0].fullCheck).toMatchObject({ ok: true });
    expect(health(cfg).ok).toBe(true);
    await sleepToNextSecond();
    await i.add('two');
    const h = await runBackup(i.db, cfg, key, 'hourly');
    expect(h.problems).toEqual([]);
    expect(getJson<any>(i.db, 'backup.last')).toMatchObject({ quick: true, ok: true });
    expect(getJson<any>(i.db, 'backup.lastFull').quick).toBe(false);
    // Hourly snapshots don't fill the audit log; nightly ones are recorded.
    const actions = (i.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'backup.%'").all() as { action: string }[]).map((r) => r.action);
    expect(actions).toEqual(['backup.verified']);
    // Two days later with nothing run: stale.
    expect(health(cfg, Date.now() + 2 * 86_400_000).problems.map((p) => p.code).sort()).toEqual(['hourly-stale', 'nightly-stale', 'offsite-stale']);
    // Hourly off: no hourly complaint.
    updateSettings(i.db, { backupEveryHours: 0 });
    expect(health(cfg, Date.now() + 2 * 86_400_000).problems.map((p) => p.code).sort()).toEqual(['nightly-stale', 'offsite-stale']);
    // The off-site place goes away: reported, and the local backup still happens.
    fs.rmSync(off, { recursive: true });
    const bad = await runBackup(i.db, cfg, key, 'nightly');
    expect(bad.problems.join()).toMatch(/Off-site copy to .*cannot be reached/);
    expect(getJson<any>(i.db, 'backup.lastFull').ok, JSON.stringify(getJson<any>(i.db, 'backup.lastFull'))).toBe(true);
    expect(health(cfg).problems.map((p) => p.code)).toEqual(['offsite-failed']);
    i.db.close();
  });
});

describe('configuration', () => {
  const base = { PB_MASTER_KEY: crypto.randomBytes(32).toString('base64') };
  const withEnv = <T>(env: Record<string, string>, f: () => T): T => {
    const saved = { ...process.env };
    Object.assign(process.env, base, env);
    try { return f(); } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
  };
  it('reads the off-site settings and refuses places that are not really somewhere else', () => {
    const d = tmp();
    const c = withEnv({ PB_DATA_DIR: path.join(d, 'data'), PB_BACKUP_DIR: path.join(d, 'backups'), PB_OFFSITE_DIR: path.join(d, 'nas'), PB_OFFSITE_DIR_APPEND_ONLY: 'true' }, () => loadConfig());
    expect(c.offsite).toEqual([{ kind: 'folder', dir: path.join(d, 'nas'), keepDays: 0, keepMonths: 84 }]);
    expect(() => withEnv({ PB_DATA_DIR: path.join(d, 'data'), PB_BACKUP_DIR: path.join(d, 'backups'), PB_OFFSITE_DIR: path.join(d, 'backups', 'copy') }, () => loadConfig())).toThrow(/separate place/);
    expect(() => withEnv({ PB_DATA_DIR: path.join(d, 'data'), PB_OFFSITE_SHAREPOINT_FOLDER: 'Backups' }, () => loadConfig())).toThrow(/PB_STORAGE=sharepoint/);
    expect(() => withEnv({ PB_DATA_DIR: path.join(d, 'data'), PB_OFFSITE_DIR: path.join(d, 'nas'), PB_OFFSITE_KEEP_MONTHS: '12' }, () => loadConfig())).toThrow(/36 or more/);
  });
  it('the records copy in SharePoint: on by default with SharePoint storage, in its own folder, off on request', () => {
    const d = tmp();
    const sp = { PB_DATA_DIR: path.join(d, 'data'), PB_STORAGE: 'sharepoint', PB_GRAPH_TENANT_ID: 't', PB_GRAPH_CLIENT_ID: 'c', PB_GRAPH_CLIENT_SECRET: 's', PB_SHAREPOINT_SITE_ID: 'site', PB_SHAREPOINT_DRIVE_ID: 'drive' };
    expect(withEnv({ PB_DATA_DIR: path.join(d, 'data') }, () => loadConfig()).recordsFolder).toBeUndefined();
    expect(withEnv(sp, () => loadConfig()).recordsFolder).toBe('PTR Records');
    expect(withEnv({ ...sp, PB_SHAREPOINT_RECORDS_FOLDER: '/Office/Records/' }, () => loadConfig()).recordsFolder).toBe('Office/Records');
    expect(withEnv({ ...sp, PB_SHAREPOINT_RECORDS_FOLDER: 'off' }, () => loadConfig()).recordsFolder).toBeUndefined();
    expect(() => withEnv({ ...sp, PB_SHAREPOINT_RECORDS_FOLDER: 'Pilot Binders/Records' }, () => loadConfig())).toThrow(/not inside the binder folder/);
    expect(() => withEnv({ ...sp, PB_OFFSITE_SHAREPOINT_FOLDER: 'Backups', PB_SHAREPOINT_RECORDS_FOLDER: 'Backups' }, () => loadConfig())).toThrow(/off-site backup folder/);
    expect(() => withEnv({ PB_DATA_DIR: path.join(d, 'data'), PB_SHAREPOINT_RECORDS_FOLDER: 'Records' }, () => loadConfig())).toThrow(/PB_STORAGE=sharepoint/);
  });
});

describe('backups after a restore', () => {
  it('a document that gets an id the replaced data had used is still backed up, and every backup reads back', async () => {
    const i = await install();
    await i.add('kept');
    const b1 = await backup(i);
    await sleepToNextSecond();
    const lost = await i.add('lost'); // uploaded after the backup: gone once it is restored
    await backup(i, { hourly: true });
    i.db.close();
    restoreBackup({ backupDir: i.backups, dataDir: i.data, key, stamp: b1.stamp });

    const db = openDb(i.data, key);
    const docs = makeDocuments({ db, dataDir: i.data, key, store: new LocalStore(i.data) });
    const file = Buffer.concat([Buffer.from('%PDF-1.4\nnew after restore\n'), crypto.randomBytes(1500)]);
    const { id } = docs.stage({ pilotId: 1, sectionId: null, filename: 'lost.pdf', data: file, uploadedBy: 1 });
    // Sent again under the same name as the lost one, whose file is still in the store: stored beside it.
    expect(await docs.flush(id)).toBe(true);
    expect(id).toBe(lost.id); // the database hands the id out again

    await sleepToNextSecond();
    const b3 = await createBackup(db, { dataDir: i.data, backupDir: i.backups, key, storage: 'local', keepDays: 35 });
    expect(b3.newDocs).toBe(1);
    const v = verifyBackup({ backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp'), stamp: b3.stamp });
    expect(v.ok, JSON.stringify(v.checks.filter((c) => !c.ok))).toBe(true);
    // Both copies are kept: the earlier snapshot of the replaced data still reads back too.
    for (const s of listSnapshots(i.backups)) expect(verifyBackup({ backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp'), stamp: s }).ok, s).toBe(true);

    // The next backup reuses the copy it made, without reading it again.
    await sleepToNextSecond();
    const b4 = await createBackup(db, { dataDir: i.data, backupDir: i.backups, key, storage: 'local', keepDays: 35 });
    expect(b4.newDocs).toBe(0);
    const m = JSON.parse(fs.readFileSync(path.join(i.backups, 'snapshots', b4.stamp, 'manifest.json'), 'utf8'));
    expect(m.docs.find((d: any) => d.id === id).file).toMatch(new RegExp(`^docs/${id}-[0-9a-f]{16}\\.pbe$`));

    // The off-site copy (append-only, so nothing there is ever written twice) takes that copy too, and passes its check
    // night after night.
    fs.mkdirSync(path.join(path.dirname(i.backups), 'offsite'));
    const far = new FolderTarget(path.join(path.dirname(i.backups), 'offsite'), true);
    for (let n = 0; n < 2; n++) {
      await syncOffsite(far, { backupDir: i.backups, key, keepDays: 0, keepMonths: 0 });
      const c = await checkOffsite(far, { backupDir: i.backups, key, scratchDir: path.join(i.data, 'tmp') });
      expect(c.ok, JSON.stringify(c.checks.filter((x) => !x.ok))).toBe(true);
      if (n === 0) { await sleepToNextSecond(); await createBackup(db, { dataDir: i.data, backupDir: i.backups, key, storage: 'local', keepDays: 35 }); }
    }

    // And a restore of that backup puts the new document back, not the lost one.
    db.close();
    fs.rmSync(path.join(i.data, 'files'), { recursive: true, force: true });
    restoreBackup({ backupDir: i.backups, dataDir: i.data, key, stamp: b4.stamp });
    const db2 = openDb(i.data, key);
    const docs2 = makeDocuments({ db: db2, dataDir: i.data, key, store: new LocalStore(i.data) });
    expect(Buffer.compare((await docs2.read(id))!.data, file)).toBe(0);
    db2.close();

    // Back to the data that had the lost document, with the new one's file still in its place under the same id
    // and name: the lost document is put back, and the new one's file is kept aside, not deleted.
    const b2 = listSnapshots(i.backups)[1];
    const lostRef = (JSON.parse(fs.readFileSync(path.join(i.backups, 'snapshots', b2, 'manifest.json'), 'utf8')).docs as { id: number; ref: string }[]).find((d) => d.id === id)!.ref;
    const dbNow = openDb(i.data, key);
    const newRef = (dbNow.prepare('SELECT storage_ref FROM documents WHERE id = ?').get(id) as { storage_ref: string }).storage_ref;
    dbNow.close(); // an open database cannot be moved aside on Windows
    fs.copyFileSync(path.join(i.data, 'files', newRef), path.join(i.data, 'files', lostRef)); // another document's file in its place
    const r = restoreBackup({ backupDir: i.backups, dataDir: i.data, key, stamp: b2 });
    const db3 = openDb(i.data, key);
    const d3 = db3.prepare('SELECT storage_ref FROM documents WHERE id = ?').get(id) as { storage_ref: string };
    const docs3 = makeDocuments({ db: db3, dataDir: i.data, key, store: new LocalStore(i.data) });
    expect(Buffer.compare((await docs3.read(id))!.data, lost.file)).toBe(0);
    expect(fs.existsSync(path.join(r.previousDataMovedTo, 'replaced-files', 'files', d3.storage_ref))).toBe(true);
    db3.close();
  });
});
