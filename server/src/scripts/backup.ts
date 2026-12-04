// Takes a backup now and runs the trial restore on it.   npm run backup
import path from 'node:path';
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { getSettings } from '../lib/settings.js';
import { createBackup, verifyBackup } from '../lib/backup.js';

const cfg = loadConfig();
const db = openDb(cfg.dataDir);
const b = await createBackup(db, { dataDir: cfg.dataDir, backupDir: cfg.backupDir, key: cfg.masterKey, storage: cfg.storage.kind, keepDays: getSettings(db).backupKeepDays });
console.log(`Backup ${b.stamp}: ${b.docs} documents (${b.newDocs} new), ${(b.bytes / 1e6).toFixed(1)} MB`);
const v = verifyBackup({ backupDir: cfg.backupDir, key: cfg.masterKey, scratchDir: path.join(cfg.dataDir, 'tmp'), stamp: b.stamp });
for (const c of v.checks) console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`);
db.close();
process.exit(v.ok ? 0 : 2);
