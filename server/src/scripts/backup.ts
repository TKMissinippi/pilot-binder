// Takes a backup now and runs the trial restore on it.   npm run backup
import path from 'node:path';
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { getSettings } from '../lib/settings.js';
import { createBackup, verifyBackup } from '../lib/backup.js';
import { audit } from '../security/audit.js';

const cfg = loadConfig();
const db = openDb(cfg.dataDir);
const b = await createBackup(db, { dataDir: cfg.dataDir, backupDir: cfg.backupDir, key: cfg.masterKey, storage: cfg.storage.kind, keepDays: getSettings(db).backupKeepDays });
console.log(`Backup ${b.stamp}: ${b.docs} documents (${b.newDocs} new), ${(b.bytes / 1e6).toFixed(1)} MB`);
const v = verifyBackup({ backupDir: cfg.backupDir, key: cfg.masterKey, scratchDir: path.join(cfg.dataDir, 'tmp'), stamp: b.stamp });
for (const c of v.checks) console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`);
db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('backup.last', ?)").run(JSON.stringify({ at: new Date().toISOString(), ...b, ok: v.ok, verified: v.ok, checks: v.checks, manual: true }));
audit(db, { actorLabel: 'system:backup (manual)', action: v.ok ? 'backup.verified' : 'backup.verify_failed', detail: { stamp: b.stamp, docs: b.docs, checks: v.checks.filter((c) => !c.ok) } });
db.close();
process.exit(v.ok ? 0 : 2);
