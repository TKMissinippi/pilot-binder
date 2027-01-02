import Database from 'better-sqlite3-multiple-ciphers';
import path from 'node:path';
import fs from 'node:fs';
import { MIGRATIONS } from './schema.js';
import { SECTIONS } from '../lib/sections.js';
import { openEncrypted } from './encrypt.js';

export type DB = Database.Database;

/** The live database, encrypted with the master key (db/encrypt.ts). */
export function openDb(dataDir: string, masterKey: Buffer): DB {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openEncrypted(path.join(dataDir, 'binder.db'), masterKey);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = FULL');
  // 32 MB of the database kept decrypted in memory (SQLite's own default is 2 MB), so pages are not decrypted over
  // and over. Only what is read is kept.
  db.pragma('cache_size = -32000');
  // The service and a command-line tool (backup, import, create-admin) can write at the same moment. Wait up to 5
  // seconds for the other to finish instead of failing at once with "database is locked".
  db.pragma('busy_timeout = 5000');
  // A failed upgrade closes the file again, so it is not left locked (Windows will not let it be moved or restored).
  try { migrate(db); } catch (e) { db.close(); throw e; }
  return cacheStatements(db);
}

export function openMemoryDb(): DB {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return cacheStatements(db);
}

/** Compiles each SQL text once and reuses it. The code prepares statements where it uses them, which is clear
 *  but was a large share of the server's time under load (permission checks alone prepared thousands a second
 *  in the stress test). Statements here are only ever run with get/all/run, so sharing one is safe. */
function cacheStatements(db: DB): DB {
  const prepare = db.prepare.bind(db);
  const cache = new Map<string, Database.Statement>();
  (db as any).prepare = (sql: string) => {
    let s = cache.get(sql);
    if (!s) {
      if (cache.size >= 1000) cache.delete(cache.keys().next().value!);
      s = prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };
  return db;
}

function migrate(db: DB) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
  const row = db.prepare('SELECT v FROM schema_version').get() as { v: number } | undefined;
  let v = row?.v ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (v) VALUES (0)').run();
  for (; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.prepare('UPDATE schema_version SET v = ?').run(v + 1);
    })();
  }
  const insert = db.prepare('INSERT OR IGNORE INTO sections (num, name) VALUES (?, ?)');
  for (const s of SECTIONS) insert.run(s.num, s.name);
}

export const nowIso = () => new Date().toISOString();
