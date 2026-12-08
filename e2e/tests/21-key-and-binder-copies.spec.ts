// Two last-resort copies: the master key's stored copies (checked without showing the key, confirmed on the
// settings page), and the monthly readable PDF of every binder for when the app is down.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, ADMIN, CHIEF, STATE, serverEnv, pageAs } from '../lib';

const dist = path.resolve(STATE, '..', '..', 'server', 'dist', 'scripts');
const run = (script: string, args: string[]) => {
  try { return { code: 0, out: execFileSync(process.execPath, [path.join(dist, script), ...args], { env: { ...process.env, ...serverEnv() }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; }
  catch (e: any) { return { code: e.status as number, out: `${e.stdout}${e.stderr}` }; }
};

test('master key copies: checked by fingerprint, confirmed on the settings page, the dashboard stops asking', async ({ browser }) => {
  const env = serverEnv();
  const good = path.join(STATE, 'vault-copy.key'); fs.writeFileSync(good, env.PB_MASTER_KEY);
  const bad = path.join(STATE, 'old.key'); fs.writeFileSync(bad, crypto.randomBytes(32).toString('base64'));
  const ok = run('key-check.js', ['--key-file', good]);
  expect(ok.code).toBe(0);
  expect(ok.out).toMatch(/MATCH/);
  expect(ok.out).not.toContain(env.PB_MASTER_KEY);
  const fp = ok.out.match(/This server's master key: ([0-9A-F-]{19})/)![1];
  const wrong = run('key-check.js', ['--key-file', bad]);
  expect(wrong.code).toBe(2);
  expect(wrong.out).toMatch(/DIFFERENT/);

  const { page, api, errors } = await pageAs(browser, ADMIN);
  expect((await api.get('/dashboard')).keyCopies).toMatch(/Nobody has confirmed/);
  await page.goto('/settings/backups');
  await expect(page.getByText(fp)).toBeVisible();
  await page.getByLabel('Where the copies are').fill('Vault entry "Pilot Binder master key"; sealed envelope in the safe');
  await page.getByLabel('Who can get to them').fill('Director of Flight Operations, IT manager');
  await page.getByRole('button', { name: 'I checked both copies' }).click();
  await expect(page.getByText(/Last confirmed .* Vault entry/)).toBeVisible();
  // One person is not enough: a second, different person checks the copies on the Go-live checklist.
  expect((await api.get('/dashboard')).keyCopies).toMatch(/A second person .* still has to check them/);
  await page.goto('/go-live');
  await expect(page.locator('[data-item="key-copies"]')).toContainText('A second person still has to check them');
  await expect(page.getByRole('button', { name: /I am the second person/ })).toHaveCount(0);
  const chief = await pageAs(browser, CHIEF);
  await chief.page.goto('/go-live');
  await chief.page.getByRole('button', { name: /I am the second person/ }).click();
  await expect(chief.page.getByText('The master key copies are now checked by two people.')).toBeVisible();
  await expect(chief.page.locator('[data-item="key-copies"]')).toContainText(/checked them on/);
  expect((await api.get('/dashboard')).keyCopies).toBeNull();
  expect(chief.errors).toEqual([]);
  expect(errors).toEqual([]);
});

test('a readable PDF of every binder, written away from the server', async () => {
  test.setTimeout(180_000);
  const dir = path.join(STATE, 'binder-pdfs');
  fs.rmSync(dir, { recursive: true, force: true });
  const r = run('export-binders.js', ['--to', dir]);
  expect(r.code, r.out).toBe(0);
  const month = new Date().toISOString().slice(0, 7);
  const files = fs.readdirSync(path.join(dir, month)).filter((f) => f.endsWith('.pdf'));
  expect(files.length).toBeGreaterThan(5);
  for (const f of files) expect(fs.readFileSync(path.join(dir, month, f)).subarray(0, 5).toString()).toBe('%PDF-');
  expect(fs.readFileSync(path.join(dir, month, 'README.txt'), 'utf8')).toMatch(/when the Pilot Binder app is not available/);
  expect(r.out).toMatch(new RegExp(`${files.length + fs.readdirSync(path.join(dir, month, '_Offboarded')).length} binder PDF`));
});
