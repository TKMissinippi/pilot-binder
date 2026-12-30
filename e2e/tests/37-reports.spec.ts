// Expiry reports (30/60/90 days, chosen sections and pilots) and the Library's item check (who is valid on the
// chosen items). The numbers must agree with the binders.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, ADMIN, pageAs } from '../lib';

test('the expiry report checks the chosen sections and pilot, and agrees with the binder', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const opts = await api.get('/reports/options');
  const all = await api.get('/reports/expiry?days=90');
  const withRows = all.rows[0];
  test.skip(!withRows, 'The demo data has nothing expiring in 90 days.');
  // One pilot, one section: every row is theirs, in that section, and matches their binder.
  const one = await api.get(`/reports/expiry?days=90&pilots=${withRows.pilotId}&sections=${withRows.sectionNum}`);
  expect(one.rows.length).toBeGreaterThan(0);
  expect(one.rows.every((r: any) => r.pilotId === withRows.pilotId && r.sectionNum === withRows.sectionNum)).toBe(true);
  const binder = (await api.get(`/pilots/${withRows.pilotId}`)).sections.flatMap((s: any) => s.items);
  for (const r of one.rows) expect(binder.find((i: any) => i.itemId === r.itemId).record.expiresOn).toBe(r.expiresOn);

  await page.goto('/reports');
  await expect(page.getByRole('heading', { name: 'Expiry reports', exact: true })).toBeVisible();
  // 30 days only.
  await page.getByRole('button', { name: '30 days', exact: true }).click();
  await expect(page.getByRole('button', { name: '90 days', exact: true })).toHaveAttribute('aria-pressed', 'false');
  // Just this pilot.
  const pilot = opts.pilots.find((p: any) => p.id === withRows.pilotId);
  await page.getByRole('button', { name: 'People: Everyone' }).click();
  await page.getByRole('searchbox', { name: 'Search people' }).fill(pilot.name);
  await page.getByRole('checkbox', { name: pilot.name, exact: true }).check();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('button', { name: `People: ${pilot.name}` })).toBeVisible();
  await page.getByRole('button', { name: 'By person' }).click();
  const n30 = (await api.get(`/reports/expiry?days=30&pilots=${pilot.id}`)).rows.length;
  await expect(page.getByTestId('plan-person')).toHaveCount(n30 ? 1 : 0);
  // The report downloads as a PDF for the same choices.
  const href = await page.getByTestId('report-pdf').getAttribute('href').catch(() => null);
  if (n30) {
    expect(href).toContain(`pilots=${pilot.id}`);
    expect(href).toContain('days=30');
    const res = await page.request.get(href!);
    expect(res.headers()['content-type']).toContain('application/pdf');
    expect((await res.body()).subarray(0, 4).toString()).toBe('%PDF');
    // Preview shows the same report without leaving the page.
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByTestId('doc-viewer').getByRole('img').first()).toBeVisible();
    await page.getByTestId('doc-close').click();
    // Into the binder and Back: the same choices are still there.
    await page.getByTestId('plan-person').getByRole('listitem').first().getByRole('button').click();
    await expect(page).toHaveURL(new RegExp(`/pilots/${pilot.id}`));
    await page.goBack();
    await expect(page.getByRole('button', { name: `People: ${pilot.name}` })).toBeVisible();
    await expect(page.getByRole('button', { name: '30 days', exact: true })).toHaveAttribute('aria-pressed', 'true');
  }
  // Clear filters goes back to everyone.
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByRole('button', { name: 'People: Everyone' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('the library item check shows who is valid on the chosen items', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const opts = await api.get('/reports/options');
  const all = await api.get('/reports/expiry?days=90');
  const item = opts.items.find((i: any) => i.id === all.rows[0]?.itemId) ?? opts.items[0];
  const check = await api.get(`/reports/items?items=${item.id}`);
  for (const r of check.rows.slice(0, 5)) {
    const b = (await api.get(`/pilots/${r.pilotId}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === item.id);
    expect(r.cells[item.id].expiresOn ?? null).toBe(b?.record?.expiresOn ?? null);
  }

  await page.goto('/library');
  await page.getByRole('button', { name: 'Check items' }).click();
  await page.getByRole('button', { name: 'Choose items' }).click();
  await page.getByRole('searchbox', { name: 'Search items' }).fill(item.name);
  await page.getByRole('checkbox', { name: item.name, exact: true }).check();
  await page.getByRole('button', { name: 'Done' }).click();
  const table = page.getByTestId('item-check');
  await expect(table).toBeVisible();
  await expect(table.locator('tbody tr')).toHaveCount(Math.max(check.rows.length, 1));
  const complete = check.rows.filter((r: any) => r.complete).length;
  await expect(page.getByText(`${complete} of ${check.rows.length}`, { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('the Practical training report leaves online courses out, and an admin can leave people out of it', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const opts = await api.get('/reports/options');
  await page.goto('/reports');
  await page.getByRole('button', { name: 'Practical training' }).click();
  await expect(page.getByRole('button', { name: `Training: ${opts.items.filter((i: any) => i.aircraft).length} items` })).toBeVisible();
  await expect(page.getByTestId('report-pdf')).toHaveAttribute('href', /preset=practical/);
  await page.getByRole('button', { name: 'Change' }).click();
  await page.getByRole('textbox', { name: 'Names to leave out' }).fill('Riley Desjarlais');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('left-out')).toHaveText('Left out: Riley Desjarlais');
  await page.getByRole('button', { name: 'By person' }).click();
  await expect(page.getByTestId('plan-person').filter({ hasText: 'Riley Desjarlais' })).toHaveCount(0);
  await api.put('/reports/practical/left-out', { names: [] });
  expect(errors).toEqual([]);
});

test('a file that is not a Skyline report is refused in the window, with the reason', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN);
  await page.goto('/reports');
  await page.getByRole('button', { name: 'Convert Skyline report' }).click();
  const box = page.getByRole('dialog', { name: 'Convert a Skyline report' });
  await expect(box.getByRole('button', { name: 'Download PDF' })).toBeDisabled();
  await box.getByLabel('Skyline file').setInputFiles({ name: 'notes.xlsx', mimeType: 'text/plain', buffer: Buffer.from('not a spreadsheet') });
  await expect(box.getByText('notes.xlsx')).toBeVisible();
  await box.getByRole('button', { name: 'Download PDF' }).click();
  await expect(box.getByRole('alert')).toContainText('.xlsx');
});

test('a scanned Skyline report (PDF) is read and comes back as a PDF, and the window says how far it is', async ({ browser }) => {
  test.setTimeout(180_000);
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/reports');
  await page.getByRole('button', { name: 'Convert Skyline report' }).click();
  const box = page.getByRole('dialog', { name: 'Convert a Skyline report' });
  // A made-up report, as a paper copy scanned in.
  await box.getByLabel('Skyline file').setInputFiles(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../server/test/fixtures/scan-crew-licence-report.pdf'));
  const got = page.waitForEvent('download', { timeout: 150_000 });
  await box.getByRole('button', { name: 'Download PDF' }).click();
  await expect(box.getByRole('button', { name: /^Reading/ })).toBeDisabled();
  expect((await got).suggestedFilename()).toMatch(/^Training to plan 90 days .*\.pdf$/);
  await expect(box.getByRole('status')).toContainText('Downloaded');
  expect(errors).toEqual([]);
});

test('Check items: names sit beside their boxes, and Back from a binder keeps every choice', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const opts = await api.get('/reports/options');
  const item = opts.items.find((i: any) => i.name === 'Harassment') ?? opts.items[0];
  await page.goto('/reports/items');
  await page.getByRole('button', { name: 'Choose items' }).click();
  const box = page.getByRole('dialog', { name: 'Items to check' });
  await box.getByRole('searchbox', { name: 'Search items' }).fill(item.name);
  const label = box.locator('.rp-option').filter({ has: page.getByRole('checkbox', { name: item.name, exact: true }) });
  await expect(label.locator('span')).toHaveCSS('text-align', /^(start|left)$/);
  await label.getByRole('checkbox').check();
  await box.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('checkbox', { name: /^Include people/ }).check();
  await page.getByRole('button', { name: /^Not complete/ }).click();
  const rows = page.getByTestId('item-check').locator('tbody tr');
  const without = (await api.get(`/reports/items?items=${item.id}&everyone=1`)).rows.filter((r: any) => !r.complete).length;
  test.skip(!without, 'Everyone in the demo data has this item.');
  await expect(rows).toHaveCount(without);
  await rows.first().locator('.rp-name').click();
  await expect(page).toHaveURL(/\/pilots\/\d+/);
  await page.goBack();
  await expect(page.getByRole('checkbox', { name: /^Include people/ })).toBeChecked();
  await expect(page.getByRole('button', { name: /^Not complete/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(rows).toHaveCount(without);
  // The same from the Binders page, twice in a row.
  await page.goto(`/library?view=items&items=${item.id}`);
  await expect(page.getByTestId('item-check')).toBeVisible();
  for (let i = 0; i < 2; i++) {
    await rows.first().locator('.rp-name').click();
    await expect(page).toHaveURL(/\/pilots\/\d+/);
    await page.goBack();
    await expect(page.getByRole('button', { name: `Items to check: ${item.name}` })).toBeVisible();
  }
  // A link with an item that no longer exists starts at the choice, not at a table of nothing.
  await page.goto('/reports/items?items=999999');
  await expect(page.getByRole('button', { name: 'Choose items' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('on a phone, the filter and Skyline windows keep their buttons on the screen, the main one last', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN);
  await page.setViewportSize({ width: 390, height: 664 });
  await page.goto('/reports');
  await page.getByRole('button', { name: 'People: Everyone' }).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Done' })).toBeInViewport({ ratio: 1 });
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Convert Skyline report' }).click();
  const box = page.getByRole('dialog', { name: 'Convert a Skyline report' });
  const button = await box.getByRole('button', { name: 'Download PDF' }).boundingBox();
  const note = await box.getByText('The file is not saved in PTR.').boundingBox();
  expect(button!.x).toBeGreaterThan(note!.x);
});
