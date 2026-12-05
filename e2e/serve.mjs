// Starts a throwaway Pilot Binder for the end-to-end tests: fresh data folder, demo data, HTTPS with a
// self-signed certificate (so cookies are Secure and the Origin check is on, as in production).
// Playwright starts this through webServer in playwright.config.ts. Nothing here touches a real install.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const state = path.join(here, '.state');
const port = Number(process.env.PB_E2E_PORT ?? 8555);
const root = path.resolve(here, '..');
const dist = path.join(root, 'server', 'dist');
if (!fs.existsSync(path.join(dist, 'index.js')) || !fs.existsSync(path.join(root, 'web', 'dist', 'index.html')))
  throw new Error('Build first: npm run build (from the repository root).');

fs.rmSync(path.join(state, 'data'), { recursive: true, force: true });
fs.rmSync(path.join(state, 'backups'), { recursive: true, force: true });
fs.rmSync(path.join(state, 'offsite'), { recursive: true, force: true });
fs.mkdirSync(path.join(state, 'offsite'), { recursive: true });
fs.mkdirSync(path.join(state, 'data'), { recursive: true });
const cert = path.join(state, 'cert.pem');
const keyFile = path.join(state, 'key.pem');
if (!fs.existsSync(cert)) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', cert], { stdio: 'ignore' });
}
const env = {
  PB_ENV: 'test',
  PB_MASTER_KEY: crypto.randomBytes(32).toString('base64'),
  PB_DATA_DIR: path.join(state, 'data'),
  PB_BACKUP_DIR: path.join(state, 'backups'),
  // "Another machine" for the off-site backup copy (19-disaster restores a lost server from it alone).
  PB_OFFSITE_DIR: path.join(state, 'offsite'),
  PB_HOST: '127.0.0.1',
  PB_PORT: String(port),
  PB_PUBLIC_URL: `https://127.0.0.1:${port}`,
  PB_TLS_CERT: cert,
  PB_TLS_KEY: keyFile,
  // Each test sends its own X-Forwarded-For so the sign-in rate limit counts per test, like separate devices
  // behind the gateway. One test checks the limit itself.
  PB_TRUST_PROXY: 'true',
  PB_STORAGE: 'local',
  PB_AUTH_MODES: 'local',
  PB_AV_SCAN: 'command',
  PB_AV_COMMAND: `"${process.execPath}" "${path.join(here, 'fake-av.mjs')}" {file}`,
};
fs.writeFileSync(path.join(state, 'env.json'), JSON.stringify(env, null, 2));
const full = { ...process.env, ...env };
// Records only: the tests make their own documents, and count on the demo starting with none.
execFileSync(process.execPath, [path.join(dist, 'scripts', 'seed-demo.js'), '--no-documents'], { env: full, stdio: 'inherit' });
const child = spawn(process.execPath, [path.join(dist, 'index.js')], { env: full, stdio: ['ignore', 'pipe', 'inherit'] });
const log = fs.createWriteStream(path.join(state, 'server.log'));
child.stdout.pipe(log);
const stop = () => { child.kill('SIGTERM'); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', (code) => process.exit(code ?? 0));
