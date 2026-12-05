// Admin settings and the audit log screen: switches save and are logged, limits are enforced, the storage
// check runs, the audit log filters and its chain check passes.
import { test, expect, ADMIN, pageAs } from '../lib';

test('switches and numbers save, out-of-range values are refused, each change is in the audit log', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/settings');
  const sw = page.getByRole('switch', { name: /Pilots can send documents from their phone/ });
  await expect(sw).toBeChecked();
  await sw.click();
  await expect(sw).not.toBeChecked();
  await expect(page.getByText('Saved.')).toBeVisible();
  expect((await api.get('/settings')).pilotsCanUpload).toBe(false);
  // A pilot is now refused at the server, not just hidden in the app.
  const { signIn, pilotEmail, tinyPng, today } = await import('../lib');
  const pilot = await signIn(pilotEmail(4));
  const item = (await pilot.get('/my/binder')).items.find((i: any) => i.rule === 'recurrent');
  try {
    const r = await pilot.upload('/my/submit', { itemId: String(item.itemId), completedOn: today(-1) }, { name: 'a.png', mimeType: 'image/png', buffer: tinyPng() });
    expect(r.status).toBe(403);
  } finally {
    if (!(await api.get('/settings')).pilotsCanUpload) await page.reload();
  }
  await sw.click();
  await expect(sw).toBeChecked();
  await expect.poll(async () => (await api.get('/settings')).pilotsCanUpload).toBe(true);

  for (const [k, bad] of [['idleMinutes', 1], ['maxFailedAttempts', 100], ['minPasswordLength', 6], ['renewalWindowDays', -5]] as [string, number][])
    expect((await api.call('PATCH', '/settings', { [k]: bad })).status, k).toBe(400);
  // A partial change leaves the rest alone.
  const before = await api.get('/settings');
  await api.patch('/settings', { reminderHour: 8 });
  const after = await api.get('/settings');
  expect({ ...after, reminderHour: before.reminderHour }).toEqual(before);
  await api.patch('/settings', { reminderHour: before.reminderHour });

  // Storage check runs and reports.
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(page.getByText('Check finished.')).toBeVisible();
  await expect(page.getByText(/Stored in/)).toContainText('this server (encrypted)');

  const log = await api.get<any[]>('/audit?limit=50&action=settings.');
  expect(log.some((e) => (e.detail ?? '').includes('pilotsCanUpload'))).toBe(true);
  expect(errors).toEqual([]);
});

test('the audit log screen filters by kind and checks the chain', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/audit');
  await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Kind' }).selectOption({ label: 'Sign-ins' });
  await expect(page.locator('tbody tr').first()).toContainText(/auth\./);
  await page.getByRole('button', { name: 'Check the chain' }).click();
  await expect(page.getByText(/Nothing has been altered/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('every admin screen opens without errors for every staff role that can see it', async ({ browser }) => {
  const screens: [string, string][] = [['/', 'Dashboard'], ['/library', 'Library'], ['/approvals', 'Approval queue'], ['/currency', 'Crew currency'], ['/training', 'Training and qualifications'], ['/integrations', 'AeroStudies training'],
    ['/tags', 'Tags and positions'], ['/reminders', 'Reminders'], ['/users', 'Users and access'], ['/import', 'Import spreadsheet'], ['/settings', 'Admin settings'], ['/audit', 'Audit log']];
  const access: Record<string, string[]> = {
    'admin@demo.local': screens.map((s) => s[0]),
    'chief@demo.local': ['/', '/library', '/approvals', '/currency'],
    'tc.be20@demo.local': ['/', '/library', '/approvals', '/currency'],
    'auditor@demo.local': ['/', '/library', '/currency'],
  };
  for (const [email, paths] of Object.entries(access)) {
    const { page, errors } = await pageAs(browser, email);
    for (const [p, h] of screens.filter(([p]) => paths.includes(p))) {
      await page.goto(p);
      await expect(page.getByRole('heading', { name: h, exact: true }), `${email} ${p}`).toBeVisible();
    }
    // Screens they can't use aren't in their menu.
    const nav = page.getByRole('navigation', { name: 'Main' });
    for (const [p, h] of screens.filter(([p]) => !paths.includes(p))) await expect(nav.getByRole('button', { name: h }), `${email} ${p}`).toHaveCount(0);
    expect(errors, email).toEqual([]);
    await page.context().close();
  }
});
