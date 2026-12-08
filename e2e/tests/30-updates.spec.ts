// Admin tools > Updates: what the updater on the server found, what changed, and Install now or tonight. The updater
// itself (deploy/windows/update.ps1) is tested on a clean Windows Server in windows-installer.yml; here it is
// stood in for by the file it writes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, ADMIN, pageAs } from '../lib';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.state', 'data', 'update');
const shots = process.env.PB_SHOTS;
const shot = async (page: import('@playwright/test').Page, name: string) => { if (shots) await page.screenshot({ path: path.join(shots, name), fullPage: true }); };

test.afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('an admin sees the new version and what changed, asks for it tonight, and can cancel', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/updates');
  await expect(page.getByRole('heading', { name: 'Updates' })).toBeVisible();
  const installed = (await api.get('/updates')).installed as string;
  // No updater on this server yet: say who installs updates, with a message for IT.
  await expect(page.getByText('Updates on this server are installed by IT')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy a message for IT' })).toBeVisible();

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'available.json'), '﻿' + JSON.stringify({
    checkedAt: new Date().toISOString(), installed, source: 'GitHub',
    latest: { version: '99.1.0', publishedAt: '2026-12-08T18:00:00Z', notes: '- Admin tools > Updates: install new versions from the app.\n- Binder layout: drag sections on an iPad.\n- Fixed: a medical renewed on the last day showed as expired.' },
  }));
  await page.reload();
  await expect(page.getByTestId('installed')).toContainText(`Version ${installed} is installed.`);
  const card = page.getByTestId('newer');
  await expect(card.getByRole('heading', { name: 'Version 99.1.0 is ready' })).toBeVisible();
  await expect(card).toContainText('Binder layout: drag sections on an iPad.');
  await shot(page, '1-new-version-ready.png');

  await card.getByRole('button', { name: 'Install now' }).click();
  await expect(card).toContainText('unavailable for about 5 minutes');
  await shot(page, '2-install-now-asks-first.png');
  await card.getByRole('button', { name: 'Not now' }).click();

  await card.getByRole('button', { name: 'Install tonight' }).click();
  const asked = page.getByTestId('requested');
  await expect(asked).toContainText('99.1.0 will be installed tonight, between 2 and 3 AM');
  await expect(asked).toContainText('Asked by');
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'))).toMatchObject({ version: '99.1.0', when: 'tonight' });
  await shot(page, '3-asked-for-tonight.png');
  await asked.getByRole('button', { name: 'Cancel' }).click();
  await expect(card.getByRole('button', { name: 'Install tonight' })).toBeVisible();
  expect(fs.existsSync(path.join(dir, 'request.json'))).toBe(false);

  // What the updater writes when the new version did not start: said plainly, nothing lost.
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'rolledback', version: '99.1.0', from: installed, message: `Version 99.1.0 did not start, so ${installed} was put back and is running.`, at: new Date().toISOString(), finishedAt: new Date().toISOString() }));
  await page.reload();
  await expect(page.getByTestId('last-result')).toContainText('Nothing was lost');
  await shot(page, '4-rolled-back.png');
  const log = await api.get('/audit?q=update');
  expect(JSON.stringify(log)).toMatch(/update/);

  await page.goto('/admin-tools');
  await expect(page.getByRole('button', { name: /^Updates/ }).first()).toContainText('Last update did not go in');
  expect(errors).toEqual([]);
});
