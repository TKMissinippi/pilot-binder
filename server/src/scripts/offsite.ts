// The off-site copies of the backups (PB_OFFSITE_DIR, PB_OFFSITE_SHAREPOINT_FOLDER).
//   npm run offsite                       copy any new snapshots there now, then check the newest one
//   npm run offsite -- --list             what each off-site place holds
//   npm run offsite -- --full             also download the newest off-site snapshot whole and trial-restore it
//   npm run offsite -- --pull <folder> [--target folder|sharepoint] [--stamp <stamp>]
//        the server is gone: download a snapshot (newest by default) into an empty folder, trial-restore it,
//        then restore it with:  npm run restore -- --from <folder> --stamp <stamp> --yes
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig } from '../config.js';
import { makeTargets, syncOffsite, checkOffsite, pullOffsite } from '../lib/offsite.js';
import { verifyBackup } from '../lib/backup.js';
import { fullOffsiteRestoreTest } from '../lib/backupRun.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const cfg = loadConfig();
let targets = makeTargets(cfg);
if (!targets.length) { console.error('No off-site place is set. Set PB_OFFSITE_DIR and/or PB_OFFSITE_SHAREPOINT_FOLDER (docs/DISASTER-RECOVERY.md).'); process.exit(1); }
const which = arg('target');
if (which) targets = targets.filter((t) => t.target.name === which);
if (!targets.length) { console.error(`No off-site place of kind "${which}" is set.`); process.exit(1); }
const scratchDir = fs.existsSync(cfg.dataDir) ? path.join(cfg.dataDir, 'tmp') : os.tmpdir();

if (process.argv.includes('--list')) {
  for (const { target } of targets) {
    const files = await target.list();
    const snaps = [...files.keys()].map((k) => k.match(/^snapshots\/(\d{8}-\d{6})\/manifest\.json$/)?.[1]).filter(Boolean).sort();
    const docs = [...files.keys()].filter((k) => k.startsWith('docs/')).length;
    console.log(`${target.where}: ${snaps.length} snapshot(s), ${docs} document copies`);
    for (const s of snaps) console.log(`  ${s}`);
  }
  process.exit(0);
}

const pullTo = arg('pull');
if (pullTo) {
  const dest = path.resolve(pullTo);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length && !fs.existsSync(path.join(dest, 'snapshots'))) { console.error(`${dest} is not empty. Give an empty folder.`); process.exit(1); }
  const { target } = targets[0];
  console.log(`Downloading from ${target.where} into ${dest} ...`);
  let lastPct = -1;
  const p = await pullOffsite(target, { dest, key: cfg.masterKey, stamp: arg('stamp'), onProgress: (d, n) => { const pct = Math.floor((d / n) * 10) * 10; if (pct !== lastPct) { lastPct = pct; console.log(`  ${pct}% (${d} of ${n} files)`); } } });
  fs.mkdirSync(scratchDir, { recursive: true });
  const v = verifyBackup({ backupDir: dest, key: cfg.masterKey, scratchDir, stamp: p.stamp });
  for (const c of v.checks) console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`);
  if (!v.ok) { console.error(`\nSnapshot ${p.stamp} failed its trial restore. Try an older one: --list, then --stamp.`); process.exit(2); }
  console.log(`\nSnapshot ${p.stamp} downloaded and checked. Next, with the service stopped:\n  restore --from "${dest}" --stamp ${p.stamp} --yes`);
  process.exit(0);
}

let bad = 0;
for (const { target, keepDays, keepMonths } of targets) {
  console.log(`\n${target.where}`);
  try {
    const r = await syncOffsite(target, { backupDir: cfg.backupDir, key: cfg.masterKey, keepDays, keepMonths, skipHourly: keepDays === 0 });
    console.log(`  Sent ${r.uploaded.length} snapshot(s), ${r.files} file(s), ${(r.bytes / 1e6).toFixed(1)} MB. Thinned ${r.prunedSnapshots} old snapshot(s). Newest there: ${r.newest ?? 'none'}`);
    const c = await checkOffsite(target, { backupDir: cfg.backupDir, key: cfg.masterKey, scratchDir, nightlyOnly: keepDays === 0 });
    for (const x of c.checks) console.log(`  ${x.ok ? 'OK  ' : 'FAIL'} ${x.name}: ${x.detail}`);
    if (!c.ok) bad++;
    if (process.argv.includes('--full') && c.ok) {
      const f = await fullOffsiteRestoreTest(target, cfg.masterKey, scratchDir);
      console.log(`  Full trial restore of ${f.stamp || '(none)'} from there: ${f.ok ? 'GOOD' : 'PROBLEM'}`);
      for (const x of f.checks) console.log(`    ${x.ok ? 'OK  ' : 'FAIL'} ${x.name}: ${x.detail}`);
      if (!f.ok) bad++;
    }
  } catch (e) { console.log(`  FAIL ${(e as Error).message}`); bad++; }
}
process.exit(bad ? 2 : 0);
