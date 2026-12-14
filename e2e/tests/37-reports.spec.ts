// Expiry reports (30/60/90 days, chosen sections and pilots) and the Library's item check (who is valid on the
// chosen items). The numbers must agree with the binders.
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
  // 30 days only: the 60 and 90 day circles are no longer ticked.
  await page.getByRole('button', { name: '30 days', exact: true }).click();
  await expect(page.getByRole('button', { name: '60 days', exact: true })).toHaveAttribute('aria-pressed', 'false');
  // Just this pilot: untick Everyone, tick them.
  const pilot = opts.pilots.find((p: any) => p.id === withRows.pilotId);
  const people = page.getByRole('group', { name: 'People' });
  await people.getByRole('button', { name: 'Everyone' }).click();
  await people.getByRole('button', { name: new RegExp(pilot.name) }).click();
  await page.getByRole('button', { name: 'By pilot' }).click();
  const n30 = (await api.get(`/reports/expiry?days=30&pilots=${pilot.id}`)).rows.length;
  await expect(page.getByTestId('plan-pilot')).toHaveCount(n30 ? 1 : 0);
  // The report downloads as a PDF for the same choices.
  const href = await page.getByTestId('report-pdf').getAttribute('href').catch(() => null);
  if (n30) {
    expect(href).toContain(`pilots=${pilot.id}`);
    expect(href).toContain('days=30');
    const res = await page.request.get(href!);
    expect(res.headers()['content-type']).toContain('application/pdf');
    expect((await res.body()).subarray(0, 4).toString()).toBe('%PDF');
  }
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
  await page.getByRole('button', { name: /^Items to check:/ }).click();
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
