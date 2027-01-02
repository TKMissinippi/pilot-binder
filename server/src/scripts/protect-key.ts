// The master key's file, locked to this server by Windows (security/keyLock.ts).
//   npm run protect-key -- --yes                 locks it; --yes says a copy is in the vault, because the locked file
//                                                can't bring the data back anywhere else
//   npm run protect-key -- --if-copied           the installer: locks it only if someone confirmed a stored copy
//   npm run protect-key -- --save-copy <file>    writes the key itself to a file, to put in the vault (then delete it)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { openDb } from '../db/db.js';
import { getJson } from '../lib/backupRun.js';
import { audit, useAuditKey } from '../security/audit.js';
import { keyFingerprint } from '../security/crypto.js';
import { canLock, isLockedFile, keyCopyText, lockKeyFile } from '../security/keyLock.js';
import { readSetupState } from '../setup/configfiles.js';

const has = (n: string) => process.argv.includes(`--${n}`);
const cfg = loadConfig();
const key = cfg.masterKey, file = process.env.PB_MASTER_KEY_FILE;
const log = (action: string) => {
  const db = useAuditKey(openDb(cfg.dataDir, key), key);
  try { audit(db, { actorLabel: 'system:protect-key', action, detail: { fingerprint: keyFingerprint(key) } }); } finally { db.close(); }
};

if (has('save-copy')) {
  const to = process.argv[process.argv.indexOf('--save-copy') + 1];
  if (!to || to.startsWith('--')) { console.error('Give the file to write: --save-copy <file>.'); process.exit(1); }
  fs.writeFileSync(to, keyCopyText(key, os.hostname()), { mode: 0o600, flag: 'wx' });
  log('security.master_key_copied');
  console.log(`Wrote the master key to ${path.resolve(to)} (fingerprint ${keyFingerprint(key)}).\nPut it in the password vault, then delete this file: whoever has it can read everything.`);
  process.exit(0);
}
if (!file || process.env.PB_MASTER_KEY) { console.log('The master key does not come from a file here, so there is nothing to lock.'); process.exit(0); }
if (isLockedFile(file)) { console.log(`${file} is already locked to this server.`); process.exit(0); }
if (!canLock()) { console.log('Locking the key file needs Windows. Elsewhere, give the key to the server from a secret store (PB_MASTER_KEY), not from a file on the same disk.'); process.exit(0); }

let copied = has('yes');
if (!copied && has('if-copied')) {
  const db = openDb(cfg.dataDir, key);
  try {
    const c = getJson<{ fingerprint?: string }>(db, 'key.copies');
    copied = c?.fingerprint === keyFingerprint(key) || !!(process.env.PB_CONFIG_DIR && readSetupState(process.env.PB_CONFIG_DIR)?.keyBackedUpAt);
  } finally { db.close(); }
}
if (!copied) {
  console.log(`Not locked: nobody has confirmed that a copy of the master key is in the password vault, and a locked file can't bring the data back on another server.\nSave a copy with --save-copy <file>, put it in the vault, then run this again with --yes.`);
  process.exit(has('if-copied') ? 0 : 1);
}
lockKeyFile(file, key);
log('security.master_key_locked');
console.log(`Locked ${file} to this server (fingerprint ${keyFingerprint(key)}). PTR and the pb.cmd commands work as before.`);
