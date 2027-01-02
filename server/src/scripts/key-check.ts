// Checks that a stored copy of the master key (from the vault, or the sealed offline copy) is the key this
// server uses, without showing either key. Prints a short fingerprint to write on the copy's label.
//   npm run key-check -- --key-file <path to the stored copy>
//   npm run key-check                    (just this server's fingerprint)
import fs from 'node:fs';
import { loadConfig, masterKeyFromText } from '../config.js';
import { keyFingerprint } from '../security/crypto.js';
import { isLockedFile } from '../security/keyLock.js';

const i = process.argv.indexOf('--key-file');
const cfg = loadConfig();
const live = keyFingerprint(cfg.masterKey);
console.log(`This server's master key: ${live}`);
if (i < 0) process.exit(0);
let copy: Buffer | null;
if (isLockedFile(process.argv[i + 1])) { console.error('NOT A USABLE COPY. This file is locked to the server it came from and opens nowhere else. Make a copy for the vault with: .\\pb.cmd protect-key --save-copy <file>'); process.exit(2); }
// The bare key, or the file setup downloads (a few lines of explanation, then the key).
try { copy = masterKeyFromText(fs.readFileSync(process.argv[i + 1], 'utf8')); } catch (e) { console.error(`Cannot read ${process.argv[i + 1]}: ${(e as Error).message}`); process.exit(1); }
if (!copy) { console.error('No master key found in that file. It should hold one line of 44 letters and numbers ending in "=", as in master.key or the file setup downloaded.'); process.exit(2); }
const fp = keyFingerprint(copy);
console.log(`The stored copy:          ${fp}`);
if (fp !== live) { console.error('DIFFERENT. This copy cannot read this server\'s data or backups. Is it an older key (before a rekey)?'); process.exit(2); }
console.log('MATCH. This copy can read this server\'s data and backups.');
