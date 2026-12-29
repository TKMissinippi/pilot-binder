// Admin settings and the audit log screen: switches save and are logged, limits are enforced, the storage
// check runs, the audit log filters and its chain check passes.
import { test, expect, ADMIN, CHIEF, TC, AUDITOR, pageAs, signIn } from '../lib';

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

  // A number shows its unit beside it; a value out of range is not saved, and says what is allowed.
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: /^Signing in/ }).click();
  await expect(page).toHaveURL(/\/settings\/signing-in$/);
  const idle = page.getByRole('spinbutton', { name: 'Sign out after idle (minutes)' });
  await idle.fill('2'); await idle.blur();
  await expect(page.getByText('From 5 to 240.')).toBeVisible();
  expect((await api.get('/settings')).idleMinutes).toBe(before.idleMinutes);
  await page.getByRole('button', { name: `Put back ${before.idleMinutes}` }).click();
  await expect(idle).toHaveValue(String(before.idleMinutes));
  // An hour of the day is picked as a time (the reminder hour is on Reminders, with what is sent).
  await page.goto('/reminders');
  await page.getByRole('combobox', { name: 'Send reminders at' }).selectOption({ label: '8:00 a.m.' });
  await expect.poll(async () => (await api.get('/settings')).reminderHour).toBe(8);
  await api.patch('/settings', { reminderHour: before.reminderHour });

  // Storage check runs and reports.
  await page.goto('/settings/storage');
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(page.getByText('Check finished.')).toBeVisible();
  await expect(page.getByText(/^Storage:/)).toContainText('this server (encrypted) · working');

  const log = await api.get<any[]>('/audit?limit=50&action=settings.');
  expect(log.some((e) => (e.detail ?? '').includes('pilotsCanUpload'))).toBe(true);
  expect(errors).toEqual([]);
});

test('the audit log screen filters by kind and checks the chain', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/audit');
  await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  // The chain is checked as the page opens.
  await expect(page.getByText(/nothing altered/)).toBeVisible();
  await page.getByRole('combobox', { name: 'Kind' }).selectOption({ label: 'Sign-ins' });
  // Plain sentences: "Demo Admin signed in."
  await expect(page.locator('tbody tr').first().locator('td').nth(1)).toContainText(/signed in|sign in|signed out|password|two-step/);
  await page.getByRole('button', { name: 'Check for changes' }).click();
  await expect(page.getByText(/nothing altered/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('every admin screen opens without errors for every staff role that can see it', async ({ browser }) => {
  const screens: [string, string][] = [['/', 'Dashboard'], ['/library', 'Binders'], ['/approvals', 'Approvals'], ['/signing', 'Forms to sign'], ['/sent', 'Sent for approval'], ['/currency', 'Crew currency'], ['/reports', 'Expiry reports'], ['/training', 'Licences, certificates and training'], ['/requirements', 'What each tag requires'], ['/validity-rules', 'Validity rules'], ['/binder-layout', 'Binder layout'], ['/integrations', 'AeroStudies training'], ['/courses', 'Online courses'], ['/rotations', 'Crew schedule'], ['/reading', 'Required reading'], ['/documents', 'Memos and manuals'], ['/forms', 'Check form templates'],
    ['/tags', 'Tags and positions'], ['/reminders', 'Reminders'], ['/users', 'Users and access'], ['/import', 'Import spreadsheet'], ['/settings', 'Admin settings'], ['/audit', 'Audit log'], ['/admin-tools', 'Admin tools']];
  const access: Record<string, string[]> = {
    'admin@demo.local': screens.map((s) => s[0]),
    'chief@demo.local': ['/', '/library', '/approvals', '/signing', '/sent', '/currency', '/reports', '/rotations', '/reading', '/documents'],
    'tc.be20@demo.local': ['/', '/library', '/approvals', '/signing', '/sent', '/currency', '/reports'],
    'auditor@demo.local': ['/', '/library', '/currency', '/reports', '/reading', '/documents'],
  };
  for (const [email, paths] of Object.entries(access)) {
    const { page, errors } = await pageAs(browser, email);
    for (const [p, h] of screens.filter(([p]) => paths.includes(p))) {
      await page.goto(p);
      await expect(page.getByRole('heading', { name: h, exact: true }), `${email} ${p}`).toBeVisible();
    }
    // Screens they can't use aren't in their menu.
    const nav = page.getByRole('navigation', { name: 'Main' });
    // (A training captain's Memos and manuals is the reading page, not the one that manages them.)
    for (const [p, h] of screens.filter(([p]) => !paths.includes(p) && p !== '/documents')) await expect(nav.getByRole('button', { name: h }), `${email} ${p}`).toHaveCount(0);
    if (!paths.includes('/admin-tools')) {
      await page.goto('/admin-tools');
      await expect(page.getByText('This page is for admins only.')).toBeVisible();
    }
    expect(errors, email).toEqual([]);
    await page.context().close();
  }
});

test('the left menu keeps daily screens; setup screens open from Admin tools and lead back to it', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('button')).toHaveText(['Dashboard', /^Approvals/, /^Notifications/, 'Binders', /^Check forms/, /^Required reading/, 'Reports', 'Calendar', /^Online courses/, 'Crew schedule', 'Memos and manuals', 'Admin tools', 'Sign out']);
  // Sent for approval is a tab of Approvals; Forms to sign and Offline forms are tabs of Check forms;
  // Expiry reports, Crew currency and Check items are tabs of Reports.
  await nav.getByRole('button', { name: /^Approvals/ }).click();
  await expect(page.getByRole('tablist', { name: 'Approvals' }).getByRole('tab')).toHaveText([/^Waiting for you/, /^Sent by you/]);
  await nav.getByRole('button', { name: /^Check forms/ }).click();
  await expect(page.getByRole('tablist', { name: 'Check forms' }).getByRole('tab')).toHaveText([/^Forms to sign/, 'Offline forms']);
  await nav.getByRole('button', { name: 'Reports' }).click();
  await expect(page.getByRole('heading', { name: 'Expiry reports', exact: true })).toBeVisible();
  await page.getByRole('tablist', { name: 'Reports' }).getByRole('tab', { name: 'Crew currency' }).click();
  await expect(page.getByRole('heading', { name: 'Crew currency', exact: true })).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Reports' })).toHaveAttribute('aria-current', 'page');
  await nav.getByRole('button', { name: 'Admin tools' }).click();
  await expect(page.getByRole('heading', { name: 'Admin tools' })).toBeVisible();
  const tools: [string, string][] = [['People and access', 'Users and access'], ['People and access', 'Tags and positions'], ['Training', 'Licences, certificates and training'], ['Training', 'Binder layout'],
    ['Training', 'AeroStudies training'], ['Training', 'Check form templates'], ['Training', 'Reminders'], ['Getting records in', 'Import spreadsheet'], ['Getting records in', 'Back-scan paper binders'], ['System', 'Admin settings'], ['System', 'Audit log'], ['System', 'Go-live checklist'], ['System', 'Updates'], ['System', 'Server health']];
  for (const [group, name] of tools) {
    // A tool that needs attention is listed once, under Needs attention, instead of in its group.
    await page.getByRole('region', { name: group }).or(page.getByRole('region', { name: 'Needs attention' })).getByRole('button', { name: new RegExp(`^${name}`) }).click();
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    // The menu shows where you are: Admin tools stays lit.
    await expect(nav.getByRole('button', { name: 'Admin tools' })).toHaveAttribute('aria-current', 'page');
    await page.getByRole('button', { name: '‹ Admin tools' }).click();
    await expect(page.getByRole('heading', { name: 'Admin tools' })).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('only admins can reach anything behind Admin tools, at the server as well as in the menu', async ({ browser }) => {
  const reads = ['/users', '/settings', '/storage', '/reminders', '/reminders/emails', '/reminders/preview?date=2026-01-01', '/audit', '/audit/verify',
    '/backscan', '/backscan/sheets', '/import/template.xlsx', '/integrations/aerostudies', '/admin-tools/status', '/admin/health', '/go-live/pentest-scope', '/updates'];
  const writes: [string, string, unknown][] = [['POST', '/users', { email: 'x@demo.local', name: 'X', role: 'admin' }], ['PATCH', '/settings', { pilotsCanUpload: false }],
    ['POST', '/tags', { name: 'Nope' }], ['POST', '/training', { name: 'Nope' }], ['POST', '/reminders/run', {}], ['POST', '/import/preview', {}], ['POST', '/integrations/aerostudies/sync', {}], ['POST', '/admin/health/mail-test', {}], ['POST', '/go-live/drill', {}], ['DELETE', '/go-live/drill', undefined], ['POST', '/updates/install', { version: '9.9.9', when: 'now' }], ['POST', '/updates/check', {}], ['DELETE', '/updates/request', undefined]];
  for (const email of [CHIEF, TC, AUDITOR]) {
    const api = await signIn(email);
    for (const u of reads) expect((await api.call('GET', u)).status, `${email} GET ${u}`).toBe(403);
    for (const [m, u, b] of writes) expect((await api.call(m, u, b)).status, `${email} ${m} ${u}`).toBe(403);
    await api.dispose();
  }
  // And none of the admin-only buttons show on a binder or in the library for them.
  const admin = await signIn(ADMIN);
  const pilot = (await admin.get('/currency'))[0].pilotId;
  for (const email of [CHIEF, TC, AUDITOR]) {
    const { page, errors } = await pageAs(browser, email);
    await page.goto('/library');
    await expect(page.getByRole('heading', { name: 'Binders' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Onboard staff' })).toHaveCount(0);
    await page.goto(`/pilots/${pilot}`);
    await expect(page.getByRole('button', { name: /^(Edit tags|Offboard|Remove…|Reinstate|Permanently delete…)$/ })).toHaveCount(0);
    expect(errors, email).toEqual([]);
    await page.context().close();
  }
});

test('crew currency never names a medical, passport or other fleet\'s item to a training captain', async () => {
  const admin = await signIn(ADMIN);
  const personal = new Set((await admin.get('/training')).filter((i: any) => i.personal).map((i: any) => i.name));
  const tc = await signIn(TC);
  const mine = await tc.get('/currency');
  const all = new Map((await admin.get('/currency')).map((r: any) => [r.pilotId, r]));
  // Hidden items (personal, or another fleet's) still count, so "Not legal" stays right, without the name.
  let hidden = 0;
  for (const r of mine) {
    for (const b of r.blockers) { expect(personal.has(b.item)).toBe(false); if (b.status === 'hidden') hidden++; }
    if (r.nextLapse) expect(personal.has(r.nextLapse.item)).toBe(false);
    expect(r.blockers.length).toBe((all.get(r.pilotId) as any).blockers.length);
  }
  const adminSees = mine.flatMap((r: any) => (all.get(r.pilotId) as any).blockers).filter((b: any) => personal.has(b.item)).length;
  expect(hidden).toBeGreaterThanOrEqual(adminSees);
  // A BE20 captain doesn't see another fleet's items either (the same rule as the dashboard).
  for (const r of mine) for (const name of [...r.blockers.map((b: any) => b.item), r.nextLapse?.item ?? '']) expect(name).not.toMatch(/^C208B /);
  expect(hidden).toBeGreaterThan(0);
});

test('Admin tools shows a status line for each tool and lists what needs attention first', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const st = await api.get('/admin-tools/status');
  for (const p of ['/users', '/tags', '/requirements', '/training', '/integrations', '/forms', '/import', '/backscan', '/settings', '/audit', '/recover', '/go-live']) expect(st[p]?.text, p).toBeTruthy();
  expect(st['/audit']).toMatchObject({ tone: 'ok', text: expect.stringMatching(/^OK · /) });
  // The test install has two-step sign-in off for staff, so Admin settings needs a look.
  expect(st['/settings'].tone).not.toBe('ok');
  await page.goto('/admin-tools');
  const attention = page.getByRole('region', { name: 'Needs attention' });
  await expect(attention.getByRole('button', { name: /^Admin settings/ })).toContainText('Two-step sign-in is off');
  await expect(page.getByRole('region', { name: 'System' }).getByRole('button', { name: /^Audit log/ })).toContainText('OK · ');
  await expect(page.getByRole('region', { name: 'Training' }).getByRole('button', { name: /^AeroStudies training/ })).toContainText(st['/integrations'].text);
  await attention.getByRole('button', { name: /^Admin settings/ }).click();
  await expect(page.getByRole('heading', { name: 'Admin settings', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
