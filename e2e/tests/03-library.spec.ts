// The library: quick filters, search, more filters, chips, saved views, the archive filter, opening a binder.
import type { Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, ADMIN, go, pageAs, pilotId, tinyPdf } from '../lib';

const count = async (page: Page) => Number((await page.getByText(/^Showing \d+ of \d+/).textContent())!.match(/Showing (\d+)/)![1]);

test('quick filters, search, more filters, chips and the address bar', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const all = await api.get<any[]>('/pilots');
  await page.goto('/library');
  await expect(page.getByRole('heading', { name: 'Binders' })).toBeVisible();
  await expect(page.locator('.pilot-row')).toHaveCount(all.length);

  // Can't fly = an essential item expired or not done, or required reading overdue (as on Crew currency).
  const cantFly = all.filter((p) => p.cantFly.length > 0).length;
  expect(cantFly).toBeGreaterThan(0);
  // With every job shown the chip says Not ready; narrowed to pilots it says Can't fly.
  await page.getByRole('button', { name: /^Not ready/ }).click();
  await expect.poll(() => count(page)).toBe(cantFly);
  await page.getByRole('group', { name: 'Job' }).getByRole('button', { name: /^Pilots/ }).click();
  await expect(page.getByRole('button', { name: /^Can't fly/ })).toBeVisible();
  await expect(page).toHaveURL(/job=Pilot/);
  await page.getByRole('group', { name: 'Job' }).getByRole('button', { name: /^All staff/ }).click();
  await expect(page).toHaveURL(/quick=cantfly/);
  await expect(page.locator('.pilot-row .end .badge').first()).toHaveText("Can't fly");

  await page.getByRole('button', { name: /^Has something to approve/ }).click();
  await expect.poll(() => count(page)).toBe(all.filter((p) => p.counts.pending > 0).length);
  // A second tap switches a quick filter off again.
  await page.getByRole('button', { name: /^Has something to approve/ }).click();
  await expect.poll(() => count(page)).toBe(all.length);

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
  // Each shelf (a position, a job) is in its own order.
  await page.goto('/library?sort=name&more=1');
  await expect(page.locator('.shelf').first()).toBeVisible();
  for (const shelf of await page.locator('.shelf').all()) {
    const names = await shelf.locator('.pilot-row span[style*="font-weight: 600"]').allTextContents();
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  }
  await go(page, '/library');
  await page.reload();
  await expect(page.locator('.shelf').first()).toBeVisible();
  for (const shelf of await page.locator('.shelf').all()) {
    const badges = await shelf.locator('.pilot-row .end .badge').allTextContents();
    // A pilot who can't fly never sits below one who is ready.
    const firstReady = badges.findIndex((b) => /^Ready/.test(b));
    if (badges.some((b) => /Can't fly/.test(b))) expect(badges[0]).toMatch(/Can't fly|Not ready/);
    if (firstReady >= 0) expect(badges.slice(firstReady).some((b) => /Can't fly/.test(b))).toBe(false);
  }
});

test('a training captain only sees their own fleet in the library', async ({ browser }) => {
  const { page, api } = await pageAs(browser, 'tc.be20@demo.local');
  const mine = await api.get<any[]>('/pilots');
  await page.goto('/library');
  await expect(page.locator('.pilot-row')).toHaveCount(mine.length);
  await expect(page.getByRole('button', { name: 'Onboard staff' })).toHaveCount(0);
});

test('search inside documents: a scanned certificate is read on the server and found by its words', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const id = await pilotId(api, 'Sam Okafor');
  const scan = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'test', 'fixtures', 'scan-medical.pdf'));
  const up = await api.upload(`/pilots/${id}/documents`, {}, { name: 'paper medical.pdf', mimeType: 'application/pdf', buffer: scan });
  // Read in the background straight after the upload: a few seconds for one page.
  await expect.poll(async () => (await api.get<any>('/documents/search?q=DEMO-123456%20expiry')).results.map((r: any) => r.id), { timeout: 60_000 }).toContain(up.body.id);

  await page.goto('/library');
  await page.getByRole('button', { name: 'More filters' }).click();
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

test('tick pilots to act on just them: expiry report, check items, assign a course', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const all = await api.get<any[]>('/pilots');
  const [a, b] = [all.find((p) => p.name === 'Sam Okafor')!, all.find((p) => p.name === 'Avery Tremblay')!];
  await page.goto('/library');
  await page.getByRole('checkbox', { name: 'Select Sam Okafor' }).check();
  await page.getByRole('checkbox', { name: 'Select Avery Tremblay' }).check();
  const bar = page.getByRole('region', { name: 'Ticked staff' });
  await expect(bar).toContainText('2 people ticked');
  // The ticks pick the pilots on the expiry report.
  await bar.getByRole('button', { name: 'Expiry report' }).click();
  await expect(page).toHaveURL(new RegExp(`/reports\\?pilots=(${a.id},${b.id}|${b.id},${a.id})`));
  await expect(page.getByRole('heading', { name: 'Expiry reports' })).toBeVisible();
  // And on Assign an online course, only them are ticked.
  await page.goto(`/library`);
  await page.getByRole('checkbox', { name: 'Select Sam Okafor' }).check();
  await page.getByRole('region', { name: 'Ticked staff' }).getByRole('button', { name: 'Check items' }).click();
  await expect(page).toHaveURL(new RegExp(`view=items&pilots=${a.id}`));
  await page.getByRole('checkbox', { name: 'Select Sam Okafor' }).waitFor({ state: 'detached' });
  expect(errors).toEqual([]);
});

test("the pilot page says why they can't fly, and keeps one pilot's approvals, sign-in and history in tabs", async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const all = await api.get<any[]>('/pilots');
  const grounded = all.find((p) => p.cantFly.length > 0 && p.counts.pending > 0) ?? all.find((p) => p.cantFly.length > 0)!;
  await page.goto(`/pilots/${grounded.id}`);
  await expect(page.getByTestId('fly-state')).toHaveText("Can't fly");
  await expect(page.getByTestId('todo-strip')).toContainText(`Can't fly: ${grounded.cantFly[0]}`);

  // To approve: only this pilot's records.
  const tabs = page.getByRole('tablist', { name: 'Pilot page' });
  await tabs.getByRole('tab', { name: /^To approve/ }).click();
  await expect(page).toHaveURL(/tab=approve/);
  const queue = (await api.get<any[]>('/approvals')).filter((r) => r.pilot_id === grounded.id);
  if (queue.length) await expect(page.getByText(queue[0].item).first()).toBeVisible();
  else await expect(page.getByText('Nothing to approve')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Approvals', exact: true })).toHaveCount(0);

  // Sign-in and access: their account, here.
  await tabs.getByRole('tab', { name: 'Sign-in and access' }).click();
  await expect(page.getByRole('region', { name: 'Sign-in and access' })).toContainText('@demo.local');
  await expect(page.getByRole('button', { name: /Reset password|Send invite again/ })).toBeVisible();

  // History: the audit log for this pilot only (opening their page's document is logged against them).
  const up = await api.upload(`/pilots/${grounded.id}/documents`, {}, { name: 'history tab.pdf', mimeType: 'application/pdf', buffer: tinyPdf('History tab') });
  expect(up.status).toBe(200);
  expect((await api.call('GET', `/documents/${up.body.id}`)).status).toBe(200);
  await tabs.getByRole('tab', { name: 'History' }).click();
  const hist = page.getByRole('region', { name: 'History' });
  await expect(hist.locator('tbody tr').first()).toBeVisible();
  await expect(hist).toContainText(`opened a document of ${grounded.name}`);
  const rows = await api.get<any[]>(`/audit?pilotId=${grounded.id}&limit=500`);
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((r) => (r.entity === 'pilot' && r.entity_id === String(grounded.id)) || JSON.parse(r.detail ?? '{}').pilotId === grounded.id)).toBe(true);

  // More holds the rarely used actions; Remove is in it, in red.
  await page.locator('.more-menu:not(.row-menu) > summary').click();
  await expect(page.getByRole('button', { name: 'Edit tags' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove…' })).toHaveClass(/danger/);
  expect(errors).toEqual([]);
});

test('shelves: Flight Operations, then the pilots by position and each other job; positions narrow the pilots', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const all = await api.get<any[]>('/pilots');
  await page.goto('/library');
  // Departments with someone in them only: everyone in the demo is a pilot, in Flight Operations.
  const depts = page.getByRole('group', { name: 'Department' });
  await expect(depts.getByRole('button', { name: `Flight Operations (${all.length})` })).toBeVisible();
  await expect(depts.getByRole('button', { name: /^Medical/ })).toHaveCount(0);
  // One shelf per position, each person once.
  const be20 = page.getByRole('region', { name: 'BE20 Captain' });
  await expect(be20.getByRole('heading', { name: /^BE20 Captain/ })).toBeVisible();
  await expect(page.locator('.pilot-row')).toHaveCount(all.length);
  await page.screenshot({ path: '.state/library-all.png', fullPage: true });
  // The Citation is one aircraft; the avionics show beside the position.
  await expect(page.getByRole('region', { name: 'C550 Captain' }).locator('.pilot-row', { hasText: 'Sam Okafor' })).toContainText('C550 Captain · Garmin');
  // Picking Flight Operations keeps the jobs of that department only.
  await depts.getByRole('button', { name: /^Flight Operations/ }).click();
  await expect(page).toHaveURL(/dept=Flight\+Operations/);
  const jobs = page.getByRole('group', { name: 'Job' });
  await expect(jobs.getByRole('button', { name: /^Ramp Attendants/ })).toBeVisible();
  await expect(jobs.getByRole('button', { name: /^Mechanics/ })).toHaveCount(0);
  // Pilots, then one position.
  await jobs.getByRole('button', { name: /^Pilots/ }).click();
  const positions = page.getByRole('group', { name: 'Position' });
  const c550 = all.filter((p) => p.positions.includes('C550 Captain'));
  await positions.getByRole('button', { name: `C550 Captain (${c550.length})` }).click();
  await expect(page).toHaveURL(/pos=C550\+Captain/);
  await expect(page.locator('.pilot-row')).toHaveCount(c550.length);
  await page.screenshot({ path: '.state/library-shelves.png', fullPage: true });
  expect(errors).toEqual([]);
});

