// Imports the Training Master workbook from the command line (the web app has the same thing with a preview screen).
//   npm run import-master -- --file "Missinippi_Training_Master.xlsx"                 preview only
//   npm run import-master -- --file ... --apply [--pilots] [--records]                 write it
import fs from 'node:fs';
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { seedDefaults } from '../bootstrap.js';
import { parseWorkbook, previewImport, applyImport } from '../lib/importMaster.js';
import { audit, useAuditKey } from '../security/audit.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const file = arg('file');
if (!file) { console.error('Give --file <workbook.xlsx>'); process.exit(1); }
const cfg = loadConfig();
const db = useAuditKey(openDb(cfg.dataDir, cfg.masterKey), cfg.masterKey);
seedDefaults(db);
const parsed = await parseWorkbook(fs.readFileSync(file));
const p = previewImport(db, parsed);
console.log(`Training items: ${p.items.add.length} new, ${p.items.update.length} changed, ${p.items.unchanged} unchanged, ${p.items.notInFile.length} not in the file (left as they are)`);
for (const u of p.items.update) console.log(`  changed: ${u.name}: ${u.changes.join(', ')}`);
console.log(`New tags: ${p.newTags.join(', ') || 'none'}`);
console.log(`Pilots: ${p.pilots.add.length} new, ${p.pilots.existing.length} already here`);
console.log(`Records: ${p.records.add} to add as pending, ${p.records.problems.length} problems`);
for (const w of [...p.warnings, ...p.records.problems]) console.log(`  ! ${w}`);
if (process.argv.includes('--apply')) {
  const admin = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get() as { id: number } | undefined;
  if (!admin) { console.error('Create an admin first (npm run create-admin).'); process.exit(1); }
  const r = applyImport(db, cfg.masterKey, parsed, admin.id, { items: true, pilots: process.argv.includes('--pilots'), records: process.argv.includes('--records'), updateItems: process.argv.includes('--update-existing') ? 'all' : [] });
  audit(db, { actorLabel: 'console:import-master', action: 'import.applied', detail: { ...r, recordProblems: r.recordProblems.length } });
  console.log('Applied:', r);
} else console.log('\nPreview only. Add --apply to write it (existing items are kept as they are in the app; add --update-existing to take the spreadsheet\'s).');
db.close();
