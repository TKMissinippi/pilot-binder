// Fills an EMPTY staging or development install with demo data (made-up pilots, real course catalogue).
//   npm run seed-demo
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { seedDefaults } from '../bootstrap.js';
import { seedDemo } from '../lib/demo.js';

if (process.env.PB_ENV === 'production') { console.error('Refusing: PB_ENV=production.'); process.exit(1); }
const cfg = loadConfig();
const db = openDb(cfg.dataDir);
seedDefaults(db);
const real = (db.prepare("SELECT COUNT(*) n FROM pilots").get() as { n: number }).n;
if (real && !process.argv.includes('--force')) { console.error('There are already pilots in this database. Use --force only on a throwaway copy.'); process.exit(1); }
const r = await seedDemo(db, cfg.masterKey);
console.log(`Demo data ready: ${r.pilots} pilots. Sign in as admin@demo.local, chief@demo.local, tc.be20@demo.local, auditor@demo.local or pilot1..9@demo.local with password ${r.password}`);
console.log('Two-step sign-in for staff is OFF in this demo. Turn it on in Admin settings before any real use.');
db.close();
