// First-time setup on the server: makes the master key file and a configuration file to fill in.
//   npm run setup -- --dir "D:\PilotBinder\config"
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const dir = path.resolve(arg('dir') ?? './config');
fs.mkdirSync(dir, { recursive: true });
const keyFile = path.join(dir, 'master.key');
if (fs.existsSync(keyFile)) {
  console.log(`A master key already exists at ${keyFile}. It was NOT replaced (replacing it would make all data unreadable).`);
} else {
  fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
  console.log(`Created ${keyFile}.`);
  console.log('IMPORTANT: put a copy of this key in the company password vault or a sealed envelope in the safe.');
  console.log('Without it, the database fields, the server copy of documents and every backup are unreadable.');
}
const envFile = path.join(dir, 'pilot-binder.env');
if (!fs.existsSync(envFile)) {
  fs.copyFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../deploy/pilot-binder.env.example'), envFile);
  console.log(`Created ${envFile}. Fill it in, then run: npm run create-admin -- --email you@company.ca --name "Your Name"`);
}
