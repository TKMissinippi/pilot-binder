// Fills an EMPTY staging or development install with demo data (made-up pilots, real course catalogue).
//   npm run seed-demo                    (with sample scanned documents, so the approval queue has something to read)
//   npm run seed-demo -- --no-documents  (records only; the end-to-end tests use this)
import { loadConfig } from '../config.js';
import { useAuditKey } from '../security/audit.js';
import { openDb } from '../db/db.js';
import { seedDefaults } from '../bootstrap.js';
import { seedDemo } from '../lib/demo.js';
import { addSampleDocuments } from '../demo/sampleDocs.js';
import { addSampleReading } from '../demo/sampleReading.js';
import { addSampleCalendar } from '../demo/sampleCalendar.js';
import { makeDocuments } from '../lib/documents.js';
import { makeStore } from '../storage/index.js';

if (process.env.PB_ENV === 'production') { console.error('Refusing: PB_ENV=production.'); process.exit(1); }
const cfg = loadConfig();
const db = useAuditKey(openDb(cfg.dataDir, cfg.masterKey), cfg.masterKey);
seedDefaults(db);
const real = (db.prepare("SELECT COUNT(*) n FROM pilots").get() as { n: number }).n;
if (real && !process.argv.includes('--force')) { console.error('There are already pilots in this database. Use --force only on a throwaway copy.'); process.exit(1); }
const r = await seedDemo(db, cfg.masterKey);
addSampleCalendar(db); // a few training bookings on the calendar
// The demo people have been around: the tour does not jump in front of them (people added later are new and get it).
db.prepare('UPDATE users SET tour_seen_at = ? WHERE tour_seen_at IS NULL').run(new Date().toISOString());
if (!process.argv.includes('--no-documents')) {
  const docs = makeDocuments({ db, dataDir: cfg.dataDir, key: cfg.masterKey, store: makeStore(cfg) });
  const d = await addSampleDocuments({ db, key: cfg.masterKey, docs });
  await docs.flushPending(1000);
  const rd = await addSampleReading(db, cfg.masterKey);
  if (rd.documents) console.log(`${rd.documents} sample Required reading documents added.`);
  console.log(`${d.documents} sample documents added (marked SAMPLE). The server reads their text in the background after it starts.`);
}
console.log(`Demo data ready: ${r.pilots} staff. Sign in as admin@demo.local, chief@demo.local, tc.be20@demo.local, auditor@demo.local or pilot1..13@demo.local with password ${r.password}`);
console.log('Two-step sign-in for staff is OFF in this demo. Turn it on in Admin settings before any real use.');
db.close();
