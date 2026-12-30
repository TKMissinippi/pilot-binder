// Recomputes the audit log's hash chain.   npm run verify-audit
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { useAuditKey } from '../security/audit.js';
import { auditIntegrity } from '../lib/auditCheck.js';
const cfg = loadConfig();
// Opening a folder with no database would create an empty one and report "intact: 0 entries", which reads like a
// pass. A wrong PB_DATA_DIR is a failure, not an empty log.
if (!fs.existsSync(path.join(cfg.dataDir, 'binder.db'))) {
  console.error(`No database in ${cfg.dataDir}. Check PB_DATA_DIR.`);
  process.exit(1);
}
const db = useAuditKey(openDb(cfg.dataDir, cfg.masterKey), cfg.masterKey);
const r = auditIntegrity(db, { backupDir: cfg.backupDir, dataDir: cfg.dataDir, key: cfg.masterKey });
console.log(r.ok ? `Audit log intact: ${r.checked} entries.${r.backup ? ` ${r.backup.detail}` : ''}` : `Audit log BROKEN at entry ${r.brokenAt} (checked ${r.checked}): ${r.reason ?? ''}`);
process.exit(r.ok ? 0 : 2);
