// Recomputes the audit log's hash chain.   npm run verify-audit
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { verifyAuditChain } from '../security/audit.js';
const cfg = loadConfig();
const db = openDb(cfg.dataDir);
const r = verifyAuditChain(db);
console.log(r.ok ? `Audit log intact: ${r.checked} entries.` : `Audit log BROKEN at entry ${r.brokenAt} (checked ${r.checked}).`);
process.exit(r.ok ? 0 : 2);
