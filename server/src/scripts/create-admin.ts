// Makes the first admin (or another one) and prints a one-time link to set the password.
//   npm run create-admin -- --email you@company.ca --name "Your Name"
// --only-if-none: do nothing once an admin has set a password and signed in (the hosted start script runs this on
// every start, so until then each start prints a fresh link).
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { seedDefaults } from '../bootstrap.js';
import { issueLink } from '../security/auth.js';
import { audit, useAuditKey } from '../security/audit.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const email = arg('email'); const name = arg('name');
if (!email || !name) { console.error('Usage: npm run create-admin -- --email you@company.ca --name "Your Name"'); process.exit(1); }
const cfg = loadConfig();
const db = useAuditKey(openDb(cfg.dataDir), cfg.masterKey);
seedDefaults(db);
if (process.argv.includes('--only-if-none') && db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND status = 'active'").get()) {
  console.log('An admin already exists: no new admin made. PB_FIRST_ADMIN_EMAIL can be removed.');
  db.close();
  process.exit(0);
}
let u = db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number } | undefined;
if (u) db.prepare("UPDATE users SET role = 'admin', fleet = NULL WHERE id = ?").run(u.id);
else u = { id: Number(db.prepare("INSERT INTO users (email, name, role) VALUES (?, ?, 'admin')").run(email, name).lastInsertRowid) };
const token = issueLink(db, u.id, 'invite');
audit(db, { actorLabel: 'console:create-admin', action: 'user.admin_created', entity: 'user', entityId: u.id });
console.log(`Admin ready. Open this link within 7 days to set the password, then set up two-step sign-in:\n${cfg.publicUrl.replace(/\/$/, '')}/welcome#${token}`);
db.close();
