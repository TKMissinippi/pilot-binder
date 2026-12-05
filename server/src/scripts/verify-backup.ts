// Trial restore of a backup into a scratch folder, with checks. Nothing live is touched.
//   npm run verify-backup                (newest)
//   npm run verify-backup -- --stamp 20261204-020000
//   npm run verify-backup -- --all
//   npm run verify-backup -- --from <folder>   a copy somewhere else (a pulled off-site copy)
import path from 'node:path';
import os from 'node:os';
import { loadConfig } from '../config.js';
import { verifyBackup, listSnapshots } from '../lib/backup.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const cfg = loadConfig();
if (arg('from')) cfg.backupDir = path.resolve(arg('from')!);
const stamps = process.argv.includes('--all') ? listSnapshots(cfg.backupDir) : [arg('stamp') ?? listSnapshots(cfg.backupDir).at(-1) ?? ''];
let bad = 0;
for (const stamp of stamps) {
  const v = verifyBackup({ backupDir: cfg.backupDir, key: cfg.masterKey, scratchDir: path.join(cfg.dataDir, 'tmp') ?? os.tmpdir(), stamp: stamp || undefined });
  console.log(`\n${v.stamp || '(none)'}: ${v.ok ? 'GOOD' : 'PROBLEM'}`);
  for (const c of v.checks) console.log(`  ${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`);
  if (!v.ok) bad++;
}
process.exit(bad ? 2 : 0);
