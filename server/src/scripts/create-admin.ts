// Makes the first admin (or another one) and prints a one-time link to set the password.
//   npm run create-admin -- --email you@company.ca --name "Your Name"
// --only-if-none: do nothing once an admin has set a password and signed in. The hosted start script runs this on
// every start; until then a start keeps the link printed earlier while it still works (security/firstAdmin.ts).
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { seedDefaults } from '../bootstrap.js';
import { useAuditKey } from '../security/audit.js';
import { makeFirstAdmin } from '../security/firstAdmin.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const email = arg('email'); const name = arg('name');
if (!email || !name) { console.error('Usage: npm run create-admin -- --email you@company.ca --name "Your Name"'); process.exit(1); }
const cfg = loadConfig();
const db = useAuditKey(openDb(cfg.dataDir, cfg.masterKey), cfg.masterKey);
seedDefaults(db);
const r = makeFirstAdmin(db, email, name, process.argv.includes('--only-if-none'));
if (r.kind === 'exists') console.log('An admin already exists: no new admin made. PB_FIRST_ADMIN_EMAIL can be removed.');
else if (r.kind === 'pending') console.log(`Admin waiting to set a password. The link printed earlier ("Admin ready") still works until ${r.expiresAt}; search the log for "welcome#".`);
else console.log(`Admin ready. Open this link within 7 days to set the password, then set up two-step sign-in:\n${cfg.publicUrl.replace(/\/$/, '')}/welcome#${r.token}`);
db.close();
