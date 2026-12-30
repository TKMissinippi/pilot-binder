// The database file is encrypted (db/encrypt.ts): nothing readable in it, its log or its backups; an older readable
// database is encrypted in place, whole, on the first start; the wrong key opens nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.js';
import { changeKey, openFile } from '../src/db/encrypt.js';
import { seedDefaults } from '../src/bootstrap.js';
import { createBackup, readManifest, restoreBackup, verifyBackup } from '../src/lib/backup.js';
import { decryptBuffer, encryptBuffer, sha256 } from '../src/security/crypto.js';
import { closeSnapshot, openSnapshot } from '../src/lib/recover.js';
import { useAuditKey } from '../src/security/audit.js';

const key = crypto.randomBytes(32), other = crypto.randomBytes(32);
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-enc-')); dirs.push(d); return d; };
afterEach(() => { closeSnapshot(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const NAME = 'Zebulon Quackenbush';
const has = (f: string, s: string) => fs.existsSync(f) && fs.readFileSync(f).includes(s);
const people = (db: Database.Database) => (db.prepare("SELECT name FROM pilots ORDER BY id").all() as { name: string }[]).map((r) => r.name);
/** A binder as an earlier version left it: the same tables, not encrypted, with its last changes still in the log. */
function older(dir: string) {
  openDb(dir, key).close();
  const f = path.join(dir, 'binder.db');
  const enc = openFile(f, key);
  enc.pragma('journal_mode = DELETE');
  enc.pragma("rekey = ''");
  enc.close();
  const db = new Database(f);
  db.pragma('journal_mode = WAL');
  const add = db.prepare('INSERT INTO pilots (name, folder) VALUES (?, ?)');
  for (let i = 0; i < 2000; i++) add.run(`${NAME} ${i}`, `f${i}`);
  return { f, db };
}

describe('encrypted database', () => {
  it('holds nothing readable, in the file or its log, and opens only with the master key', () => {
    const dir = tmp(), f = path.join(dir, 'binder.db');
    const db = openDb(dir, key);
    db.prepare('INSERT INTO pilots (name, folder) VALUES (?, ?)').run(NAME, 'zq');
    expect(fs.existsSync(`${f}-wal`)).toBe(true);
    db.pragma('wal_checkpoint(PASSIVE)');
    db.prepare('UPDATE pilots SET name = ?').run(`${NAME} II`);
    for (const x of [f, `${f}-wal`]) for (const s of [NAME, 'SQLite format', 'CREATE TABLE', 'training_items']) expect(has(x, s), `${s} in ${x}`).toBe(false);
    db.close();
    expect(() => openDb(dir, other)).toThrow(/cannot be opened with this master key/);
    const plain = new Database(f);
    expect(() => plain.prepare('SELECT 1 FROM pilots').get()).toThrow(/not a database/);
    plain.close(); // Windows can't delete an open file
    const again = openDb(dir, key);
    expect(people(again)).toEqual([`${NAME} II`]);
    again.close();
  });

  it('a changed page is refused, not read', () => {
    const dir = tmp(), f = path.join(dir, 'binder.db');
    openDb(dir, key).close();
    const b = fs.readFileSync(f);
    b[4096 * 3 + 100] ^= 0xff;
    fs.writeFileSync(f, b);
    const db = openFile(f, key);
    expect(() => { for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) db.prepare(`SELECT * FROM "${t.name}"`).all(); db.pragma('integrity_check'); throw new Error('read it'); }).not.toThrow('read it');
    db.close();
  });

  it('encrypts an older, readable database on the first start, with everything in it', () => {
    const dir = tmp();
    const { f, db } = older(dir);
    db.close();
    expect(has(f, NAME)).toBe(true);
    const up = openDb(dir, key);
    expect(people(up)).toHaveLength(2000);
    expect(up.pragma('integrity_check', { simple: true })).toBe('ok');
    up.close();
    expect(has(f, NAME)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['binder.db', 'binder.db-encrypting.lock']); // no readable copy or log left behind
    expect(fs.statSync(`${f}-encrypting.lock`).size).toBe(0);
  });

  it('keeps what a crash left in the log', () => {
    const dir = tmp(), crashed = tmp();
    const { f, db } = older(dir);
    expect(fs.statSync(`${f}-wal`).size).toBeGreaterThan(0);
    for (const x of ['binder.db', 'binder.db-wal']) fs.copyFileSync(path.join(dir, x), path.join(crashed, x)); // as a power cut leaves them
    db.close();
    const up = openDb(crashed, key);
    expect(people(up)).toHaveLength(2000);
    up.close();
    expect(has(path.join(crashed, 'binder.db'), NAME)).toBe(false);
  });

  it('waits its turn: an older database open in another program is left alone, and leftovers of a cut-short run are cleared', () => {
    const dir = tmp();
    const { f, db } = older(dir);
    expect(() => changeKey(f, null, key)).toThrow(/open in another program/);
    expect(people(db)).toHaveLength(2000);
    db.close();
    fs.writeFileSync(`${f}.encrypting`, `${NAME} half a copy`);
    openDb(dir, key).close();
    expect(fs.readdirSync(dir)).toEqual(['binder.db', 'binder.db-encrypting.lock']);
  }, 60_000);

  it('two programs starting at once both end up on the one encrypted database', async () => {
    const dir = tmp();
    older(dir).db.close();
    const src = fileURLToPath(new URL('../src/db/db.ts', import.meta.url));
    const run = (name: string) => new Promise<void>((resolve, reject) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      `const { openDb } = await import(${JSON.stringify(new URL(`file://${src.startsWith('/') ? '' : '/'}${src.replace(/\\/g, '/')}`).href)}); const db = openDb(process.argv[1], Buffer.from(process.argv[2], 'hex')); db.prepare('INSERT INTO pilots (name, folder) VALUES (?, ?)').run(process.argv[3], process.argv[3]); db.close();`,
      dir, key.toString('hex'), name], { cwd: fileURLToPath(new URL('..', import.meta.url)) }, (e, _o, err) => (e ? reject(new Error(err)) : resolve())));
    await Promise.all(['one', 'two', 'three'].map(run));
    const db = openDb(dir, key);
    expect(people(db)).toHaveLength(2003);
    db.close();
  }, 120_000);

  it('moves to a new master key', () => {
    const dir = tmp(), f = path.join(dir, 'binder.db');
    const db = openDb(dir, key); db.prepare('INSERT INTO pilots (name, folder) VALUES (?, ?)').run(NAME, 'zq'); db.close();
    expect(changeKey(f, key, other)).toBe(true);
    expect(changeKey(f, key, other)).toBe(false); // run again after an interruption
    expect(() => openDb(dir, key)).toThrow(/cannot be opened/);
    const up = openDb(dir, other); expect(people(up)).toEqual([NAME]); up.close();
  });

  it('a backup is encrypted inside too, and never leaves a readable copy while it is made, checked or browsed', async () => {
    const data = tmp(), backupDir = tmp();
    const db = useAuditKey(openDb(data, key), key); seedDefaults(db);
    db.prepare('INSERT INTO pilots (name, folder) VALUES (?, ?)').run(NAME, 'zq');
    const b = await createBackup(db, { dataDir: data, backupDir, key, storage: 'local', keepDays: 35 });
    const m = readManifest(backupDir, b.stamp, key);
    const inner = decryptBuffer(key, fs.readFileSync(path.join(backupDir, 'snapshots', b.stamp, m.dbFile)));
    expect(inner.includes(NAME)).toBe(false);
    expect(verifyBackup({ backupDir, key, scratchDir: path.join(data, 'tmp') })).toMatchObject({ ok: true });
    const snap = openSnapshot({ backupDir, scratchDir: path.join(data, 'tmp'), key, stamp: b.stamp });
    expect(people(snap)).toEqual([NAME]);
    for (const e of fs.readdirSync(path.join(data, 'tmp'))) expect(has(path.join(data, 'tmp', e), NAME)).toBe(false);
    db.close();
  });

  it('a backup from before the database was encrypted still checks out, opens and restores, and comes back encrypted', async () => {
    const data = tmp(), backupDir = tmp(), fresh = tmp(), plain = path.join(tmp(), 'plain.db');
    const db = useAuditKey(openDb(data, key), key); seedDefaults(db);
    db.prepare('INSERT INTO pilots (name, folder) VALUES (?, ?)').run(NAME, 'zq');
    const b = await createBackup(db, { dataDir: data, backupDir, key, storage: 'local', keepDays: 35 });
    db.close();
    // Make the snapshot what an earlier version wrote: a readable database (in write-ahead mode) inside the .pbe.
    const dir = path.join(backupDir, 'snapshots', b.stamp);
    const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    fs.writeFileSync(plain, decryptBuffer(key, fs.readFileSync(path.join(dir, mf.dbFile))));
    const p = openFile(plain, key); p.pragma("rekey = ''"); p.close();
    const w = new Database(plain); w.pragma('journal_mode = WAL'); w.close();
    const enc = encryptBuffer(key, fs.readFileSync(plain));
    fs.writeFileSync(path.join(dir, mf.dbFile), enc);
    const { hmac: _old, ...rest } = { ...mf, dbSha256: sha256(enc) };
    const hk = crypto.createHmac('sha256', key).update('pilot-binder backup manifest v1').digest();
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...rest, hmac: crypto.createHmac('sha256', hk).update(JSON.stringify(rest)).digest('hex') }));

    const v = verifyBackup({ backupDir, key, scratchDir: path.join(data, 'tmp') });
    expect(v.checks.filter((c) => !c.ok)).toEqual([]);
    expect(people(openSnapshot({ backupDir, scratchDir: path.join(data, 'tmp'), key, stamp: b.stamp }))).toEqual([NAME]);
    restoreBackup({ backupDir, dataDir: fresh, key, stamp: b.stamp });
    expect(has(path.join(fresh, 'binder.db'), NAME)).toBe(false);
    const r = openDb(fresh, key); expect(people(r)).toEqual([NAME]); r.close();
  });
});
