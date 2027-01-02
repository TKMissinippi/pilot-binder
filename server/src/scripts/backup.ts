// Takes a backup now, runs the full trial restore on it, and copies it off-site if that is set up.   npm run backup
import { loadConfig } from '../config.js';
import { useAuditKey } from '../security/audit.js';
import { openDb } from '../db/db.js';
import { runBackup, getJson, backupHealth } from '../lib/backupRun.js';

const cfg = loadConfig();
const db = useAuditKey(openDb(cfg.dataDir, cfg.masterKey), cfg.masterKey);
const r = await runBackup(db, cfg, cfg.masterKey, 'manual');
const last = getJson<any>(db, 'backup.last');
if (last?.stamp) console.log(`Backup ${last.stamp}: ${last.docs} documents (${last.newDocs} new), ${(last.bytes / 1e6).toFixed(1)} MB`);
for (const c of last?.checks ?? []) console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`);
const off = getJson<any>(db, 'backup.offsite');
if (cfg.offsite.length && off) for (const t of off.targets) {
  console.log(`\nOff-site, ${t.where}: ${t.ok ? 'GOOD' : 'PROBLEM'}${t.uploaded != null ? ` (${t.uploaded} snapshot(s), ${t.files} file(s), ${(t.bytes / 1e6).toFixed(1)} MB sent; newest there ${t.newest})` : ''}`);
  if (t.error) console.log(`  FAIL ${t.error}`);
  for (const c of t.checks ?? []) console.log(`  ${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`);
}
const h = backupHealth(db, cfg);
if (r.problems.length || h.problems.length) console.log(`\n${[...r.problems, ...h.problems.filter((p) => !p.code.endsWith('stale')).map((p) => p.message)].filter((v, i, a) => a.indexOf(v) === i).join('\n')}`);
db.close();
process.exit(r.problems.length ? 2 : 0);
