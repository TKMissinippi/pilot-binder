// Dashboard and crew currency: the numbers match the binders, the tiles filter the list, look-ahead works,
// a training captain's view is limited to their fleet, and currency answers "who is legal today".
import { test, expect, ADMIN, TC, pageAs } from '../lib';

test('dashboard tiles match the binders and filter the list', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const d = await api.get('/dashboard?days=90');
  // Recount from every binder: the dashboard must agree.
  const pilots = await api.get<any[]>('/pilots');
  const counts = { expired: 0, due30: 0, missing: 0 };
  for (const p of pilots) {
    const items = (await api.get(`/pilots/${p.id}`)).sections.flatMap((s: any) => s.items).filter((i: any) => i.assignment === 'active');
    for (const k of Object.keys(counts) as (keyof typeof counts)[]) counts[k] += items.filter((i: any) => i.status === k).length;
  }
  expect(d.counts).toMatchObject(counts);

  await page.goto('/');
  const tile = (label: string) => page.getByRole('button', { name: new RegExp(`^${label}`) });
  await expect(tile('Expired')).toContainText(String(counts.expired));
  await expect(tile('Not done')).toContainText(String(counts.missing));
  await tile('Due in 30 days').click();
  await expect(page.getByRole('heading', { name: new RegExp(`^Due in 30 days ${counts.due30}$`) })).toBeVisible();
  // However short the look ahead, the 31 to 90 days tile lists what it counts. Pressed again, a tile lets go.
  await page.getByRole('combobox', { name: 'Look ahead' }).selectOption('30');
  await tile('Due in 31 to 90 days').click();
  await expect(page.getByRole('heading', { name: new RegExp(`^Due in 31 to 90 days ${d.counts.due60 + d.counts.due90}$`) })).toBeVisible();
  await tile('Due in 31 to 90 days').click();
  await expect(page.getByRole('heading', { name: /^Next 30 days/ })).toBeVisible();
  // By person, the list has a heading for each person instead of each date; Essential only leaves the rest out.
  await page.getByRole('combobox', { name: 'Look ahead' }).selectOption('90');
  await page.getByRole('button', { name: 'By person' }).click();
  await expect(page.locator('.dash-ghead')).toHaveCount(new Set(d.upcoming.map((u: any) => u.pilotId)).size);
  await page.getByRole('button', { name: 'Essential only' }).click();
  await expect(page.getByRole('heading', { name: new RegExp(`^Next 90 days ${d.upcoming.filter((u: any) => u.essential).length}$`) })).toBeVisible();
  // Not done: a heading for each person, opening their binder on what is left.
  await page.getByRole('button', { name: 'Essential only' }).click();
  await tile('Not done').click();
  await expect(page.locator('.dash-ghead')).toHaveCount(new Set(d.missing.map((m: any) => m.pilotId)).size);
  // Ready to fly today is the Crew currency count.
  const crew = await api.get<any[]>('/currency');
  await expect(page.getByTestId('ready-today')).toContainText(`${crew.filter((r) => !r.blockers.length).length} of ${crew.length} pilots`);
  await page.getByRole('combobox', { name: 'Look ahead' }).selectOption('365');
  await expect.poll(async () => (await api.get('/dashboard?days=365')).upcoming.length).toBeGreaterThanOrEqual(d.upcoming.length);
  // The admin is told when backups failed, are late, none has run, or none is copied off the server; a healthy
  // backup needs no note.
  const health = (await api.get('/dashboard')).backup;
  expect(health).toBeDefined();
  const notes = [...health.problems.map((p: any) => p.message), ...((await api.get('/dashboard')).keyCopies ? [(await api.get('/dashboard')).keyCopies] : [])];
  // Server items are for IT: one line on the dashboard, each listed in full on Admin tools.
  if (notes.length) {
    await page.getByTestId('to-do').getByRole('button', { name: /items? for IT/ }).click();
    // Admin tools lists them without the full stop.
    for (const n of notes) await expect(page.getByText(n.replace(/\.$/, '')).first()).toBeVisible();
  } else await expect(page.getByText(/backup/i)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('Back from an item returns to the list as it was left, and on a phone a tile goes to its list', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Not done/ }).click();
  const heading = page.getByRole('heading', { name: /^Not done \d+$/ });
  await expect(heading).toBeInViewport();
  await page.locator('.dash-list .dash-open').first().click();
  await expect(page).toHaveURL(/\/pilots\/\d+\?item=\d+$/);
  await page.goBack();
  await expect(heading).toBeVisible();
  // From the menu the dashboard starts fresh.
  for (const to of ['Binders', 'Dashboard']) {
    await page.getByRole('button', { name: /^Menu/ }).click();
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: to, exact: true }).click();
  }
  await expect(page.getByRole('heading', { name: /^Next 90 days/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a training captain sees only their fleet and no medicals on the dashboard', async () => {
  const { signIn } = await import('../lib');
  const tc = await signIn(TC);
  const admin = await signIn(ADMIN);
  const d = await tc.get('/dashboard?days=365');
  const mine = new Set((await tc.get<any[]>('/pilots')).map((p) => p.id));
  for (const u of [...d.upcoming, ...d.missing]) expect(mine.has(u.pilotId)).toBe(true);
  const medicals = new Set((await admin.get<any[]>('/training')).filter((i) => i.personal).map((i) => i.id));
  for (const u of [...d.upcoming, ...d.missing]) expect(medicals.has(u.itemId)).toBe(false);
  expect(d.lastBackup).toBeUndefined();
});

test('crew currency: legal means every essential item is current', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const rows = await api.get<any[]>('/currency');
  for (const r of rows) for (const f of r.fleets) expect(f.legal).toBe(r.blockers.length === 0);
  await page.goto('/currency');
  const legal = rows.filter((r) => r.blockers.length === 0).length;
  await expect(page.getByText(`${legal} of ${rows.length} ready`, { exact: true })).toBeVisible();
  await page.getByRole('group', { name: 'Fleet' }).getByRole('button', { name: 'BE20' }).click();
  const be20 = rows.filter((r) => r.fleets.some((f: any) => f.fleet === 'BE20'));
  const ready = be20.filter((r) => r.blockers.length === 0).length;
  await expect(page.getByText(`${ready} of ${be20.length} ready`, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: `Not ready (${be20.length - ready})` }).click();
  await expect(page.locator('tbody').getByText('Not ready', { exact: true })).toHaveCount(be20.length - ready);
});
