// The database file is encrypted (IT security review, Dec 2026): names, emails, dates, records and the audit log in
// it can't be read by someone who copies the file, only with the master key.
//
//   - SQLCipher 4's format (AES-256-CBC, with an HMAC-SHA512 on every page, so a changed page is refused), through
//     better-sqlite3-multiple-ciphers. The write-ahead log (binder.db-wal) is encrypted the same way, and temporary
//     tables stay in memory, so nothing is written readable beside it.
//   - The key is made from the master key (HKDF), so there is still one key to look after, and the database's own key
//     is not the one that encrypts documents and fields.
//   - A database from before this is encrypted by the first start of this version (encryptInPlace).
//   - Backups hold the encrypted file. Older backups, with a readable database inside their own encryption, still open.
import Database from 'better-sqlite3-multiple-ciphers';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

type Db = Database.Database;
const PLAIN_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

/** The database's own key, as SQLCipher takes a ready-made 256-bit key: x'<64 hex digits>'. */
const dbKey = (master: Buffer) => `"x'${Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), 'pilot-binder database v1', 32)).toString('hex')}'"`;
const CIPHER = ["cipher = 'sqlcipher'", 'legacy = 4'];
const keyPragmas = (master: Buffer) => [...CIPHER, `key = ${dbKey(master)}`, 'temp_store = MEMORY'];

const isPlainBytes = (b: Buffer) => b.subarray(0, PLAIN_HEADER.length).equals(PLAIN_HEADER);
const notADb = (e: unknown) => (e as { code?: string }).code === 'SQLITE_NOTADB';

/** Opens the file with this key (null: as a readable one). The first read is what proves the key. Returns null when
 *  that is not how the file is written. Only SQLite itself ever opens a live database file: on Linux, reading it any
 *  other way and closing it again would drop SQLite's own locks on it. */
function tryOpen(file: string, master: Buffer | null, o: Database.Options): Db | null {
  const db = new Database(file, o);
  try {
    if (master) for (const p of keyPragmas(master)) db.pragma(p);
    db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    return db;
  } catch (e) {
    db.close();
    if (notADb(e)) return null;
    throw e;
  }
}
const wrongKey = (file: string) => new Error(`${file} cannot be opened with this master key. It was encrypted with another key, or it is damaged.`);

/** Opens a database file with the master key. An older one that is not encrypted opens too; only openDb encrypts it. */
export function openFile(file: string, master: Buffer, o: Database.Options = {}): Db {
  const db = tryOpen(file, master, o) ?? tryOpen(file, null, o);
  if (!db) throw wrongKey(file);
  return db;
}

/** Opens a backup's copy of the database, read-only. An encrypted one is written to `file` first (the caller removes
 *  it); a readable one, from a backup made before the database was encrypted, is only ever held in memory. */
export function openCopy(bytes: Buffer, file: string, master: Buffer): Db {
  if (isPlainBytes(bytes)) {
    const b = Buffer.from(bytes);
    b[18] = b[19] = 1; // the header may say "write-ahead log": there is no log beside a copy in memory
    return new Database(b, { readonly: true });
  }
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return openFile(file, master, { readonly: true });
}

/** A consistent, encrypted copy of the live database (one openDb opened) while people keep using it. A second
 *  connection makes it, in a thread of its own: SQLite's backup call can't write an encrypted copy. */
export async function copyDb(db: Db, master: Buffer, out: string): Promise<void> {
  fs.rmSync(out, { force: true });
  if (db.memory) { db.prepare('VACUUM INTO ?').run(out); changeKey(out, null, master); return; } // unit tests
  const code = `const { workerData: w } = require('node:worker_threads');
    const db = new (require(w.lib))(w.file, { readonly: true, fileMustExist: true, timeout: 10000 });
    try { for (const p of w.pragmas) db.pragma(p); db.prepare('VACUUM INTO ?').run(w.out); } finally { db.close(); }`;
  await new Promise<void>((resolve, reject) => {
    const w = new Worker(code, { eval: true, execArgv: [], workerData: { lib: createRequire(import.meta.url).resolve('better-sqlite3-multiple-ciphers'), file: db.name, out, pragmas: keyPragmas(master) } });
    let failed: Error | undefined;
    w.on('error', (e) => { failed = e as Error; });
    w.on('exit', (exit) => (failed || exit ? reject(failed ?? new Error(`Copying the database stopped (${exit}).`)) : resolve()));
  });
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Puts `next` in the place of `file`. Windows refuses while a virus scanner has either open: keep trying for a while. */
function replaceFile(next: string, file: string) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(next, file); return; } catch (e) {
      if (i >= 60 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      pause(250);
    }
  }
}
/** Every table with its number of rows, to compare a new copy with the original. */
const contents = (d: Db) => JSON.stringify((d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
  .map(({ name }) => [name, (d.prepare(`SELECT COUNT(*) n FROM "${name}"`).get() as { n: number }).n]));

/**
 * Encrypts a database file (from: null) or moves it to another key. A new copy is made beside it, checked, and then
 * takes its place in one step, so a crash or a full disk at any moment leaves a whole database behind. Returns false
 * when the file is already on the new key. Nothing else may have the database open.
 */
export function changeKey(file: string, from: Buffer | null, to: Buffer): boolean {
  // Two programs starting at once (the service and a pb.cmd command): the second waits here, then finds it done.
  const lockFile = `${file}-encrypting.lock`;
  const lock = new Database(lockFile, { timeout: 120_000 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
    const db = tryOpen(file, from, { fileMustExist: true });
    if (!db) {
      const done = tryOpen(file, to, { fileMustExist: true });
      if (!done) throw wrongKey(file);
      done.close();
      return false;
    }
    let before: string;
    try {
      // Everything into the one file. SQLite refuses while another program has the database open.
      let alone = false;
      try { alone = db.pragma('journal_mode = DELETE', { simple: true }) === 'delete'; } catch (e) { if (!/^SQLITE_BUSY/.test((e as { code?: string }).code ?? '')) throw e; }
      if (!alone) throw new Error('The database is open in another program. Stop the PilotBinder service and any pb.cmd command, then try again.');
      before = contents(db);
    } finally { db.close(); }
    const part = `${file}.encrypting`;
    for (const f of [part, `${part}-journal`]) fs.rmSync(f, { force: true });
    try {
      fs.copyFileSync(file, part);
      const c = tryOpen(part, from, {});
      if (!c) throw wrongKey(part);
      try { if (!from) for (const p of CIPHER) c.pragma(p); c.pragma(`rekey = ${dbKey(to)}`); } finally { c.close(); }
      const check = tryOpen(part, to, { readonly: true });
      try {
        if (!check || check.pragma('integrity_check', { simple: true }) !== 'ok' || contents(check) !== before) throw new Error(`The encrypted copy of ${file} did not check out, so the database was left as it was.`);
      } finally { check?.close(); }
      replaceFile(part, file);
    } finally { for (const f of [part, `${part}-journal`]) fs.rmSync(f, { force: true }); }
    return true;
  } finally { lock.close(); } // the empty lock file stays: removing it would pull it from under a program waiting on it
}

/** Opens the live database, encrypting it first if it is from before databases were encrypted. */
export function openEncrypted(file: string, master: Buffer): Db {
  const db = tryOpen(file, master, {});
  if (db) return db;
  changeKey(file, null, master);
  return tryOpen(file, master, {}) ?? (() => { throw wrongKey(file); })();
}
