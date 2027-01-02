// Replaces the master key: re-encrypts the database, every encrypted field in it, every encrypted file under the data
// folder, and the server's saved passwords (secrets.pbe).
//   (stop the service first)
//   npm run rekey -- --new-key-file "D:\PilotBinder\config\master-2027.key"
// If the new key file does not exist it is created. Safe to run again after an interruption: each value is tried with
// the new key first, so anything already converted is left alone. See docs/OPERATIONS.md, "Changing the master key".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, masterKeyFromText } from '../config.js';
import { openDb, type DB } from '../db/db.js';
import { changeKey, copyDb } from '../db/encrypt.js';
import { isLockedText, unlockText } from '../security/keyLock.js';
import { readSecrets, readSetupState, secretsFile, writeSecrets, writeSetupState } from '../setup/configfiles.js';
import { encryptBuffer, decryptBuffer } from '../security/crypto.js';
import { reindexAll } from '../lib/doctext.js';
import { audit, useAuditKey } from '../security/audit.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const newFile = arg('new-key-file');
if (!newFile) { console.error('Give --new-key-file <path>.'); process.exit(1); }

const cfg = loadConfig();
const oldKey = cfg.masterKey;
const pidFile = path.join(cfg.dataDir, 'server.pid');
if (fs.existsSync(pidFile)) {
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  let alive = false;
  try { process.kill(pid, 0); alive = true; } catch { /* not running */ }
  if (alive) { console.error(`The service is running (pid ${pid}). Stop it first.`); process.exit(1); }
}
if (!fs.existsSync(newFile)) {
  fs.writeFileSync(newFile, crypto.randomBytes(32).toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
  console.log(`Created new key ${newFile}. Put a copy in the company password vault now.`);
}
const newText = fs.readFileSync(newFile, 'utf8');
const newKey = isLockedText(newText) ? unlockText(newText) : masterKeyFromText(newText) ?? Buffer.alloc(0); // the bare key, or a downloaded copy
if (newKey.length !== 32) { console.error('The new key must be 32 bytes, base64.'); process.exit(1); }
if (newKey.equals(oldKey)) { console.error('The new key is the same as the current one.'); process.exit(1); }

/** Returns the value re-encrypted with the new key, or null if it already uses the new key. Throws if neither key opens it. */
function convert(blob: Buffer): Buffer | null {
  try { decryptBuffer(newKey, blob); return null; } catch { /* not converted yet */ }
  return encryptBuffer(newKey, decryptBuffer(oldKey, blob));
}

// The database itself moves to the new key last. If a run was interrupted after that, it only opens with the new one.
let db: DB, dbKey = oldKey;
try { db = openDb(cfg.dataDir, oldKey); } catch (e) { try { db = openDb(cfg.dataDir, newKey); dbKey = newKey; } catch { throw e; } }
useAuditKey(db, oldKey);
// A copy of the database first, so nothing is lost if the run is interrupted.
const copy = path.join(cfg.dataDir, `before-rekey-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
await copyDb(db, dbKey, copy);
console.log(`Saved a copy of the database (encrypted with the ${dbKey === oldKey ? 'old' : 'new'} key) to ${copy}. Delete it once the service runs well on the new key.`);

let fields = 0, files = 0;
const COLUMNS: [string, string, string][] = [['users', 'id', 'totp_secret_enc'], ['pilots', 'id', 'profile_enc'], ['profile_changes', 'id', 'new_value_enc'],
  ['backscan_pages', 'id', 'text_enc'], ['backscan_pages', 'id', 'thumb_enc'], ['form_files', 'sha256', 'data_enc'], ['form_signatures', 'id', 'png_enc'],
  ['reading_files', 'sha256', 'data_enc'], ['reading_assignments', 'id', 'signature_enc']];
db.transaction(() => {
  for (const [table, idCol, col] of COLUMNS) {
    const rows = db.prepare(`SELECT ${idCol} AS id, ${col} AS v FROM ${table} WHERE ${col} IS NOT NULL`).all() as { id: number; v: string }[];
    const upd = db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${idCol} = ?`);
    for (const r of rows) { const out = convert(Buffer.from(r.v, 'base64')); if (out) { upd.run(out.toString('base64'), r.id); fields++; } }
  }
  // Settings that hold secrets are stored as {"enc": "<base64>"} (e.g. push keys); anything else is left alone.
  for (const r of db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[]) {
    let v: any; try { v = JSON.parse(r.value); } catch { continue; }
    if (v && typeof v.enc === 'string') {
      const out = convert(Buffer.from(v.enc, 'base64'));
      if (out) { db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify({ ...v, enc: out.toString('base64') }), r.key); fields++; }
    }
  }
  // Document text is re-encrypted and its search index rebuilt, since the index is keyed from the master key.
  fields += reindexAll(db, oldKey, newKey);
})();

function walk(dir: string) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs);
    else if (e.name.endsWith('.pbe')) {
      const out = convert(fs.readFileSync(abs));
      if (out) { const tmp = `${abs}.rekey`; fs.writeFileSync(tmp, out, { mode: 0o600 }); fs.renameSync(tmp, abs); files++; }
    }
  }
}
for (const sub of ['staging', 'mirror', 'files', 'backscan']) walk(path.join(cfg.dataDir, sub));

useAuditKey(db, newKey); // the audit key was re-encrypted with the rest
audit(db, { actorLabel: 'system:rekey', action: 'security.master_key_changed', detail: { fields, files } });
db.close();
changeKey(path.join(cfg.dataDir, 'binder.db'), oldKey, newKey);
const secrets = secretsFile();
if (secrets && fs.existsSync(secrets)) writeSecrets(newKey, readSecrets(oldKey, secrets), secrets);
// The copy someone confirmed in the vault is the old key's: ask again for the new one.
const configDir = process.env.PB_CONFIG_DIR;
const setup = configDir ? readSetupState(configDir) : null;
if (setup?.keyBackedUpAt) { delete setup.keyBackedUpAt; writeSetupState(configDir!, setup); }
console.log(`Done: the database, ${fields} database fields and ${files} files now use the new key.`);
console.log('Next: point PB_MASTER_KEY_FILE at the new key, start the service, then run a backup and verify-backup.');
console.log('On Windows: once a copy of the new key is in the vault, lock its file to this server with .\\pb.cmd protect-key --yes');
console.log('Keep the OLD key with the older backups: they stay encrypted with it.');
if (cfg.storage.kind === 'sharepoint' && cfg.storage.encryptFiles) console.log('Note: documents encrypted inside SharePoint keep the old key until they are next written. Keep the old key until a full reconcile has re-uploaded them, or leave PB_SHAREPOINT_ENCRYPT off.');
