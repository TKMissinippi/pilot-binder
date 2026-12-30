// Walks the setup wizard in a real browser, the way IT will on a new server, then signs in as the new admin and
// opens Server health. Two ways to run it:
//
//   node e2e/setup-wizard.mjs
//       makes a throwaway install (setup-init + the server, from server/dist), as a fresh Linux box would be.
//   node e2e/setup-wizard.mjs --url https://localhost:8443 --code ABCD-EFGH-JKLM --backups C:\PBBackups --offsite C:\PBOffsite
//       drives an install that is already running, for example the Windows service the installer made in CI.
//
// It takes screenshots of each step (--shots <dir>) and fails on any red health check.
import { chromium } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const shots = path.resolve(arg('shots', path.join(here, '.state', 'setup-wizard')));
fs.mkdirSync(shots, { recursive: true });

let url = arg('url'), code = arg('code'), child = null, root = null;
let backups = arg('backups'), offsite = arg('offsite');
if (!url) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-setup-e2e-'));
  const port = Number(arg('port', 8566));
  const out = execFileSync(process.execPath, [path.join(repo, 'server/dist/scripts/setup-init.js'), '--config', path.join(root, 'config'), '--port', String(port), '--fqdn', 'localhost'], { encoding: 'utf8' });
  code = /SETUP_CODE=(\S+)/.exec(out)[1];
  url = `https://localhost:${port}`;
  backups = path.join(root, 'backups-disk');
  offsite = path.join(root, 'offsite-share');
  const env = { ...process.env, PB_CONFIG_DIR: path.join(root, 'config'), PB_LOG_LEVEL: 'warn' };
  for (const k of Object.keys(env)) if (k.startsWith('PB_') && k !== 'PB_CONFIG_DIR' && k !== 'PB_LOG_LEVEL') delete env[k];
  child = spawn(process.execPath, [path.join(repo, 'server/dist/index.js')], { env, stdio: ['ignore', 'inherit', 'inherit'] });
}
if (!code) throw new Error('Give --code (the setup code the installer printed).');

// ---- TOTP, as an authenticator app computes it ----
function base32(s) { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, v = 0; const o = []; for (const c of s.replace(/=+$/, '').toUpperCase()) { v = (v << 5) | A.indexOf(c); bits += 5; if (bits >= 8) { o.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(o); }
function totp(secret) { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000))); const h = crypto.createHmac('sha1', base32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0'); }

async function waitFor(f, what, ms = 60_000) {
  const t0 = Date.now();
  for (;;) { try { if (await f()) return; } catch { /* not yet */ } if (Date.now() - t0 > ms) throw new Error(`Timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 1000)); }
}
// The install starts with its own self-signed certificate, so this check does not verify it.
const health = () => new Promise((resolve, reject) => {
  https.get(`${url}/healthz`, { rejectUnauthorized: false, timeout: 5000 }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject);
});
await waitFor(async () => (await health()).ok, 'the setup server');

const browser = await chromium.launch({ executablePath: process.env.PB_E2E_CHROME || undefined });
const ctx = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true, viewport: { width: 1360, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
let n = 0;
const shot = async (name) => page.screenshot({ path: path.join(shots, `${String(++n).padStart(2, '0')}-${name}.png`), fullPage: true });
const step = (name) => console.log(`- ${name}`);
const expectText = async (t, ms = 15_000) => page.getByText(t).first().waitFor({ timeout: ms });

const EMAIL = 'flightops.admin@example.ca', PASSWORD = 'Setup wizard passphrase 2026';
try {
  step('Unlock with the setup code from the installer link');
  await page.goto(`${url}/setup`);
  await page.getByLabel('Setup code').waitFor();
  await shot('unlock');
  await page.getByLabel('Setup code').fill('WRON-GCOD-E234');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expectText('setup code is not right');
  await page.goto('about:blank');
  await page.goto(`${url}/setup#code=${code}`);
  await page.getByRole('heading', { name: 'Company and address', exact: true }).waitFor();

  step('Company and address');
  await page.getByLabel('Company name').fill('Missinippi Airways');
  await page.getByLabel('Address people will use').fill(url);
  await shot('company');
  await page.getByRole('button', { name: 'Save and continue' }).click();

  step('First administrator');
  await page.getByRole('heading', { name: 'First administrator', exact: true }).waitFor();
  await page.getByLabel('Name').fill('Flight Ops Admin');
  await page.getByLabel('Work email').fill(EMAIL);
  await page.locator('input[autocomplete="new-password"]').nth(0).fill(PASSWORD);
  await page.locator('input[autocomplete="new-password"]').nth(1).fill(PASSWORD);
  await shot('admin');
  await page.getByRole('button', { name: 'Save and continue' }).click();

  step('Master key: download and confirm');
  await page.getByRole('heading', { name: 'Master key', exact: true }).waitFor();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download the master key' }).click()]);
  const keyText = fs.readFileSync(await dl.path(), 'utf8');
  if (!/^[A-Za-z0-9+/]{43}=$/m.test(keyText)) throw new Error('The downloaded master key file does not hold a key.');
  await page.getByLabel('A copy of the master key is in the company password vault.').check();
  await shot('master-key');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  step('HTTPS certificate (temporary, made on the server)');
  await page.getByRole('heading', { name: 'HTTPS certificate', exact: true }).waitFor();
  await page.getByLabel(/temporary self-signed/).check();
  await page.getByRole('button', { name: 'Use the temporary certificate' }).click();
  await page.getByRole('heading', { name: 'Microsoft 365', exact: true }).waitFor();

  step('Microsoft 365: shows the automatic option, then "Not now" (CI has no tenant)');
  await expectText('Global Administrator');
  await shot('microsoft-365');
  await page.getByRole('radio', { name: 'Not now' }).click();
  await expectText('Documents are kept encrypted on this server only');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  step('Email: none for now');
  await page.getByRole('heading', { name: 'Email', exact: true }).waitFor();
  await page.getByLabel(/No email for now/).check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  step('Backups: test both folders as the service');
  await page.getByRole('heading', { name: 'Backups', exact: true }).waitFor();
  await page.getByLabel('Backup folder on this server').fill(backups);
  await page.getByRole('button', { name: 'Test' }).first().click();
  await expectText(/Wrote, read back and removed a test file|same disk/);
  await page.getByLabel('Share on another machine').fill(offsite);
  await page.getByLabel(/Append-only/).uncheck();
  await page.getByRole('button', { name: 'Test' }).nth(1).click();
  await page.getByText(`Wrote, read back and removed a test file in ${offsite}`).waitFor();
  await shot('backups');
  await page.getByRole('button', { name: 'Save and continue' }).click();

  step('Outside access and virus scan');
  await page.getByRole('heading', { name: 'Outside access', exact: true }).waitFor();
  await page.getByLabel(/Company VPN only/).check();
  const defender = await page.getByLabel(/Microsoft Defender/).isEnabled();
  if (defender) {
    await page.getByLabel(/Microsoft Defender/).check();
    await page.getByRole('button', { name: 'Test the scanner as the service' }).click();
    await page.locator('.flash').filter({ hasText: /Defender|scan/i }).first().waitFor({ timeout: 120_000 });
    const ok = await page.getByText('scanned a test file as this service').count();
    // A build machine may have Defender switched off; a real server is told the same way, so that is fine here.
    if (!ok) { console.log(`  Defender is not usable here: ${await page.locator('.flash').first().innerText()}`); await page.getByRole('radio', { name: 'Off', exact: true }).check(); }
  } else await page.getByRole('radio', { name: 'Off', exact: true }).check();
  await shot('access');
  await page.getByRole('button', { name: 'Save and continue' }).click();

  step('Check and finish');
  await page.getByRole('heading', { name: 'Check and finish', exact: true }).waitFor();
  await expectText('Documents will be kept on this server only');
  await page.getByRole('button', { name: 'Show the settings file that will be written' }).click();
  const envText = await page.locator('pre.setup-pre').textContent();
  if (!envText.includes('PB_BACKUP_DIR=') || /SECRET|PASS=/.test(envText)) throw new Error(`Unexpected settings preview:\n${envText}`);
  await shot('finish');
  await page.getByRole('button', { name: /^Finish/ }).click();
  await page.getByRole('heading', { name: 'PTR is running', exact: true }).waitFor({ timeout: 90_000 });
  await shot('running');
  const h = await health();
  if (h.setup) throw new Error('The server is still in setup mode after Finish.');

  step('Sign in as the new admin (sets up two-step sign-in)');
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Set up two-step sign-in', exact: true }).waitFor();
  await page.getByText('Neither works?').click();
  const secret = (await page.locator('details code').textContent()).trim();
  await page.getByLabel('Six-digit code').fill(totp(secret));
  await page.getByRole('button', { name: 'Turn on and sign in' }).click();
  await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor();

  step('The first-time tour plays by itself for the new admin; Skip');
  const tour = page.getByTestId('tour');
  await tour.getByText('Welcome to PTR').waitFor();
  await shot('tour');
  await tour.getByRole('button', { name: 'Skip' }).click();
  await tour.waitFor({ state: 'detached' });

  step('Server health');
  await page.getByRole('button', { name: 'Admin tools', exact: true }).click();
  await page.getByRole('button', { name: /^Server health/ }).click();
  await page.getByRole('heading', { name: 'Server health', exact: true }).waitFor();
  await page.locator('[data-status]').first().waitFor({ timeout: 120_000 });
  await shot('health');
  const rows = await page.locator('[data-status]').evaluateAll((els) => els.map((e) => ({ status: e.getAttribute('data-status'), text: e.innerText.replace(/\s+/g, ' ') })));
  for (const r of rows) console.log(`  [${r.status}] ${r.text}`);
  const red = rows.filter((r) => r.status === 'fail');
  if (red.length) throw new Error(`Red health checks:\n${red.map((r) => r.text).join('\n')}`);
  if (errors.length) throw new Error(`Errors in the page:\n${errors.join('\n')}`);
  console.log(`Setup wizard walked through and checked. Screenshots in ${shots}`);
} catch (e) {
  await shot('failed').catch(() => {});
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
  if (child) child.kill('SIGTERM');
}
