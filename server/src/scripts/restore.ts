// Restores a backup as the live data. Stop the service first. The current data is moved aside, not deleted.
//   npm run restore -- --list
//   npm run restore -- --stamp 20261204-020000 --yes
//   npm run restore -- --from <folder> --stamp <stamp> --yes    from a copy pulled from off-site (npm run offsite -- --pull)
import path from 'node:path';
import { loadConfig } from '../config.js';
import { listSnapshots, restoreBackup, verifyBackup } from '../lib/backup.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const cfg = loadConfig();
if (arg('from')) cfg.backupDir = path.resolve(arg('from')!);
if (process.argv.includes('--list')) { for (const s of listSnapshots(cfg.backupDir)) console.log(s); process.exit(0); }
const stamp = arg('stamp');
if (!stamp) { console.error('Give --stamp (see --list).'); process.exit(1); }
const v = verifyBackup({ backupDir: cfg.backupDir, key: cfg.masterKey, scratchDir: path.join(cfg.dataDir, 'tmp'), stamp });
for (const c of v.checks) console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`);
if (!v.ok) { console.error('This backup failed its checks. Not restoring.'); process.exit(2); }
if (!process.argv.includes('--yes')) { console.log('\nChecks passed. Run again with --yes to restore.'); process.exit(0); }
const r = restoreBackup({ backupDir: cfg.backupDir, dataDir: cfg.dataDir, key: cfg.masterKey, stamp });
console.log(`Restored ${r.stamp}. Previous data moved to ${r.previousDataMovedTo}. ${r.documentsRestored} document copies put back.`);
if (r.settingsFile) console.log(`The server's settings at backup time are in ${r.settingsFile} (secrets: keep it safe, delete it when done).`);
if (r.storage === 'sharepoint') console.log('Start the service, then run Admin settings > Storage > Check now: anything missing from SharePoint is re-uploaded from the server copy.');
console.log('When the service starts it signs everyone out, cancels unused reset, invite and signing links, writes the restore in the audit log, and lists on the admin dashboard what was done after this backup, so it can be redone.');
