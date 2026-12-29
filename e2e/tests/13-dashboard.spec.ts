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
  await expect(tile('Assigned, not done')).toContainText(String(counts.missing));
  await tile('Due in 30 days').click();
  await expect(page.getByRole('heading', { name: 'Due in 30 days' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Look ahead' }).selectOption('365');
  await expect.poll(async () => (await api.get('/dashboard?days=365')).upcoming.length).toBeGreaterThanOrEqual(d.upcoming.length);
  // The admin is told when backups failed, are late, none has run, or none is copied off the server; a healthy
  // backup needs no note.
  const health = (await api.get('/dashboard')).backup;
  expect(health).toBeDefined();
  const notes = [...health.problems.map((p: any) => p.message), ...((await api.get('/dashboard')).keyCopies ? [(await api.get('/dashboard')).keyCopies] : [])];
  // Server items are for IT: one line on the dashboard, each listed in full on Admin tools.
  if (notes.length) {
    await expect(page.getByText(/^\d+ items? for IT$/)).toBeVisible();
    await page.getByRole('button', { name: 'See Admin tools' }).click();
    for (const n of notes) await expect(page.getByText(n).first()).toBeVisible();
  } else await expect(page.getByText(/backup/i)).toHaveCount(0);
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
