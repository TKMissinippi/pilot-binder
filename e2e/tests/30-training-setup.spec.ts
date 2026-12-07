// Admin tools > Training setup: an admin exports the training setup to a file, and choosing that same file under
// Import shows it already matches, so nothing changes. A changed file shows what it would update before anything is saved.
import fs from 'node:fs';
import { test, expect, ADMIN, pageAs } from '../lib';

test('export, then import: the same file changes nothing, a changed one is previewed first', async ({ browser }, info) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/admin-tools');
  await page.getByRole('region', { name: 'Training' }).getByRole('button', { name: /^Training setup/ }).click();
  await expect(page.getByRole('heading', { name: 'Training setup', exact: true })).toBeVisible();

  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export training setup' }).click();
  const file = info.outputPath('training-setup.json');
  await (await download).saveAs(file);
  const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(bundle.items.length).toBeGreaterThan(50);
  expect(JSON.stringify(bundle)).not.toMatch(/@demo\.local/);

  await page.getByLabel('Training setup file').setInputFiles(file);
  await expect(page.getByText('This binder already matches the file. Nothing to import.')).toBeVisible();

  const item = bundle.items.find((i: { name: string }) => i.name === 'Passport');
  const before = item.description;
  item.description = 'Bring the original to the office.';
  const changed = info.outputPath('changed.json');
  fs.writeFileSync(changed, JSON.stringify(bundle));
  await page.getByLabel('Training setup file').setInputFiles(changed);
  await expect(page.getByText('Updates 1 licences, certificates and training.')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText(/^Updates/)).toHaveCount(0);
  expect(before ?? null).toBeNull();
  expect(errors).toEqual([]);
});
