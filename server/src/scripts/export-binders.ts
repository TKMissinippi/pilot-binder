// Writes the readable PDF copy of every binder now (it also runs by itself once a month).   npm run export-binders
// Goes to PB_BINDER_EXPORT_DIR, or --to <folder>. The PDFs are not encrypted: keep the folder restricted.
import path from 'node:path';
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { makeStore } from '../storage/index.js';
import { makeDocuments } from '../lib/documents.js';
import { exportBinders } from '../lib/binderExport.js';
import { audit, useAuditKey } from '../security/audit.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const cfg = loadConfig();
const dir = arg('to') ? path.resolve(arg('to')!) : cfg.binderExportDir;
if (!dir) { console.error('Set PB_BINDER_EXPORT_DIR, or give --to <folder>.'); process.exit(1); }
const db = useAuditKey(openDb(cfg.dataDir, cfg.masterKey), cfg.masterKey);
const docs = makeDocuments({ db, dataDir: cfg.dataDir, key: cfg.masterKey, store: makeStore(cfg) });
const month = new Date().toISOString().slice(0, 7);
const r = await exportBinders({ db, docs }, dir, month);
audit(db, { actorLabel: 'system:binder export (manual)', action: 'backup.binders_exported', detail: { month, pilots: r.pilots, failed: r.failed.length, bytes: r.bytes } });
console.log(`${r.pilots} binder PDF(s), ${(r.bytes / 1e6).toFixed(1)} MB, in ${r.dir}`);
for (const f of r.failed) console.log(`FAIL ${f}`);
db.close();
process.exit(r.failed.length ? 2 : 0);
