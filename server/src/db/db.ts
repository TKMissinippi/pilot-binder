import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { MIGRATIONS } from './schema.js';
import { SECTIONS } from '../lib/sections.js';

export type DB = Database.Database;

export function openDb(dataDir: string, file = 'binder.db'): DB {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, file));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = FULL');
  migrate(db);
  return db;
}

export function openMemoryDb(): DB {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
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
