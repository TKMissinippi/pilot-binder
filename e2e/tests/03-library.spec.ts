// The library: quick filters, search, more filters, chips, saved views, the archive filter, opening a binder.
import type { Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, ADMIN, go, pageAs, pilotId } from '../lib';

const count = async (page: Page) => Number((await page.getByText(/^Showing \d+ of \d+/).textContent())!.match(/Showing (\d+)/)![1]);

test('quick filters, search, more filters, chips and the address bar', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const all = await api.get<any[]>('/pilots');
  await page.goto('/library');
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
  await expect(page.locator('.pilot-row')).toHaveCount(all.length);

  // Needs attention = something expired or not done.
  await page.getByRole('button', { name: 'Needs attention', exact: true }).click();
  const attention = all.filter((p) => p.counts.expired + p.counts.missing > 0).length;
  await expect.poll(() => count(page)).toBe(attention);
  await expect(page).toHaveURL(/quick=attention/);

  await page.getByRole('button', { name: 'Waiting for approval', exact: true }).click();
  await expect.poll(() => count(page)).toBe(all.filter((p) => p.counts.pending > 0).length);
  await page.getByRole('button', { name: 'Everyone', exact: true }).click();

  // Search by name.
  await page.getByLabel('Search by name').fill('okafor');
  await expect(page.locator('.pilot-row')).toHaveCount(1);
  await expect(page.locator('.pilot-row')).toContainText('Sam Okafor');
  await page.getByLabel('Search by name').fill('');

  // Aircraft + seat narrows to that position; both show as removable chips; the URL keeps them.
  await page.getByRole('button', { name: 'More filters' }).click();
  await page.getByRole('combobox', { name: 'Aircraft', exact: true }).selectOption('BE20');
  await page.getByRole('combobox', { name: 'Seat', exact: true }).selectOption('Captain');
  const be20Capt = all.filter((p) => p.effectiveTags.includes('BE20 Captain')).map((p) => p.name).sort();
  await expect.poll(async () => (await page.locator('.pilot-row span[style*="font-weight: 600"]').allTextContents()).sort()).toEqual(be20Capt);
  await expect(page.getByRole('button', { name: 'Remove filter BE20' })).toBeVisible();
  await expect(page).toHaveURL(/aircraft=BE20/);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Remove filter Captain' })).toBeVisible();
  await expect.poll(() => count(page)).toBe(be20Capt.length);
  await page.getByRole('button', { name: 'Remove filter Captain' }).click();
  await expect.poll(() => count(page)).toBe(all.filter((p) => p.effectiveTags.includes('BE20')).length);

  // Save the view, clear everything, bring it back.
  await page.getByRole('button', { name: 'Save this view' }).click();
  await page.getByPlaceholder(/Name, e.g./).fill('BE20 crew');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Clear all' }).click();
  await expect.poll(() => count(page)).toBe(all.length);
  await page.getByRole('combobox', { name: 'Saved views' }).selectOption('BE20 crew');
  await expect.poll(() => count(page)).toBe(all.filter((p) => p.effectiveTags.includes('BE20')).length);

  // Section filter: only pilots with something to do in that section.
  await page.getByRole('button', { name: 'Clear all' }).click();
  const withWork = all.find((p) => p.attention.length > 0)!;
  await page.getByRole('combobox', { name: 'Something to do in' }).selectOption(withWork.attention[0]);
  await expect.poll(() => count(page)).toBe(all.filter((p) => p.attention.includes(withWork.attention[0])).length);
  await page.getByRole('button', { name: 'Clear all' }).click();

  // Open a binder from the list.
  await page.locator('.pilot-row', { hasText: 'Sam Okafor' }).click();
  await expect(page.getByRole('heading', { name: 'Sam Okafor' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Binder sections' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('most urgent first, then by name when asked', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN);
  await page.goto('/library?sort=name&more=1');
  const names = await page.locator('.pilot-row span[style*="font-weight: 600"]').allTextContents();
  expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  await go(page, '/library');
  await page.reload();
  const badges = await page.locator('.pilot-row .end .badge').allTextContents();
  // An expired or not-done pilot never sits below an all-current one.
  const firstCurrent = badges.findIndex((b) => /All current/i.test(b));
  if (firstCurrent >= 0) expect(badges.slice(firstCurrent).some((b) => /Expired|Not done/i.test(b))).toBe(false);
});

test('a training captain only sees their own fleet in the library', async ({ browser }) => {
  const { page, api } = await pageAs(browser, 'tc.be20@demo.local');
  const mine = await api.get<any[]>('/pilots');
  await page.goto('/library');
  await expect(page.locator('.pilot-row')).toHaveCount(mine.length);
  await expect(page.getByRole('button', { name: 'Onboard pilot' })).toHaveCount(0);
});

test('search inside documents: a scanned certificate is read on the server and found by its words', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const id = await pilotId(api, 'Sam Okafor');
  const scan = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'test', 'fixtures', 'scan-medical.pdf'));
  const up = await api.upload(`/pilots/${id}/documents`, {}, { name: 'paper medical.pdf', mimeType: 'application/pdf', buffer: scan });
  // Read in the background straight after the upload: a few seconds for one page.
  await expect.poll(async () => (await api.get<any>('/documents/search?q=DEMO-123456%20expiry')).results.map((r: any) => r.id), { timeout: 60_000 }).toContain(up.body.id);

  await page.goto('/library');
  await page.getByLabel('Search inside documents').fill('123456 expiry');
  const found = page.getByRole('region', { name: 'Documents found' });
  await expect(found).toContainText('Sam Okafor');
  await expect(found).toContainText('paper medical.pdf');
  await expect(found).toContainText(/Date of expiry/);
  await expect(found.getByRole('link', { name: 'Open' }).first()).toHaveAttribute('href', `/api/documents/${up.body.id}`);
  await page.getByLabel('Search inside documents').fill('no such words anywhere');
  await expect(found).toContainText('No documents contain all of those words.');
  // Settings shows how many documents have been read.
  await go(page, '/settings/storage');
  await expect(page.getByText(/Text read in \d+ documents?/)).toBeVisible();
  expect(errors).toEqual([]);
});
