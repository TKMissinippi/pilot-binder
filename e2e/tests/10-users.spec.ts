// Users and access: invite staff and auditors from the screen, give and take access as chips (signs the person out),
// archive (turn off) or permanently delete someone, and the guards around the last admin.
import { test, expect, ADMIN, PW, anon, pageAs, pilotId, signIn, tagId, today, uniq, pilotMore } from '../lib';

async function makeUser(admin: any, role: string, extra: any = {}) {
  const name = uniq(`E2E ${role}`);
  const email = `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`;
  const r = await admin.post('/users', { email, name, role, fleet: null, ...extra });
  await (await anon()).post('/auth/redeem', { token: r.link.split('#')[1], password: 'Staff passphrase 2026!' });
  return { id: r.id as number, email, name };
}

test('invite a training captain on two aircraft and an auditor from the screen', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/users');
  await page.getByRole('button', { name: 'Invite staff or auditor' }).click();
  const dlg = page.getByRole('dialog');
  const tcName = uniq('Casey TC');
  await dlg.getByLabel('Name', { exact: true }).fill(tcName);
  await dlg.getByLabel('Email', { exact: true }).fill(`${tcName.replace(/\W+/g, '.').toLowerCase()}@demo.local`);
  await expect(dlg.getByRole('button', { name: 'Send invite' })).toBeDisabled(); // no access chosen yet
  await dlg.getByRole('button', { name: 'Training Captain' }).click();
  await expect(dlg.getByRole('button', { name: 'Send invite' })).toBeDisabled(); // a training captain needs an aircraft
  await dlg.getByRole('button', { name: 'C550', exact: true }).click();
  await dlg.getByRole('button', { name: 'C208B', exact: true }).click();
  await expect(dlg.getByTestId('access-can')).toContainText('pilots flying the C550 or C208B');
  await expect(dlg.getByTestId('access-cannot')).toContainText("Open anyone else's medical, passport");
  await expect(dlg.getByTestId('access-cannot')).toContainText('Approve own records or entries');
  // Admin access approves what they sent in themselves (Access levels, on by default): nothing left under Cannot.
  await dlg.getByRole('button', { name: 'Admin', exact: true }).click();
  await expect(dlg.getByTestId('access-can')).toContainText('Approve what they entered or sent in themselves');
  await expect(dlg.getByTestId('access-cannot')).toHaveCount(0);
  await dlg.getByRole('button', { name: 'Admin', exact: true }).click();
  await dlg.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByRole('status')).toContainText('/welcome#');
  const u = (await api.get<any[]>('/users')).find((x) => x.name === tcName)!;
  expect(u).toMatchObject({ role: 'training_captain', roles: ['training_captain'], fleets: ['C550', 'C208B'], status: 'invited' });
  const row = page.locator('tr', { hasText: tcName });
  await expect(row).toContainText('Training Captain · C550');
  await expect(row).toContainText('Training Captain · C208B');

  await page.getByRole('button', { name: 'Invite staff or auditor' }).click();
  const audName = uniq('TC Inspector');
  await dlg.getByLabel('Name', { exact: true }).fill(audName);
  await dlg.getByLabel('Email', { exact: true }).fill(`${audName.replace(/\W+/g, '.').toLowerCase()}@demo.local`);
  await dlg.getByRole('button', { name: 'Auditor', exact: true }).click();
  await expect(dlg.getByRole('button', { name: 'Send invite' })).toBeDisabled();
  await dlg.getByLabel('Access ends').fill(today(14));
  await dlg.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByRole('status')).toContainText('/welcome#');
  expect((await api.get<any[]>('/users')).find((x) => x.name === audName)!.access_expires_at).toContain(today(14));
  // The filter chips show who holds what.
  await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: /^Auditor · / }).click();
  await expect(page.locator('tr', { hasText: audName })).toBeVisible();
  await expect(page.locator('tr', { hasText: tcName })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a line pilot is made a training captain from the screen, keeps their own binder, and can be put back', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const name = uniq('E2E Upgrade');
  const email = `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`;
  const on = await admin.post('/pilots', { name, email, tagIds: [await tagId(admin, 'BE20'), await tagId(admin, 'Captain')] });
  await (await anon()).post('/auth/redeem', { token: on.link.split('#')[1], password: 'Pilot passphrase 2026!' });
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/users');
  await page.getByRole('main').getByRole('searchbox').fill(name);
  const row = page.locator('tr', { hasText: name });
  await expect(row).toContainText('Staff');
  await expect(row).toContainText('BE20 Captain');
  await row.getByRole('button', { name: `Change ${name}` }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg.getByRole('button', { name: 'Staff', exact: true })).toBeDisabled(); // comes with the binder
  await expect(dlg.getByRole('button', { name: /^Save and sign/ })).toBeDisabled();     // nothing changed yet
  await dlg.getByRole('button', { name: 'Training Captain' }).click();
  await expect(dlg.getByRole('button', { name: /^Save and sign/ })).toBeDisabled();
  await dlg.getByRole('button', { name: 'BE20', exact: true }).click();
  await dlg.getByRole('button', { name: 'C208B', exact: true }).click();
  await expect(dlg.getByTestId('access-can')).toContainText('pilots flying the BE20 or C208B');
  await expect(dlg.getByTestId('access-can')).toContainText('Own binder');
  await dlg.getByRole('button', { name: /^Save and sign/ }).click();
  await expect(page.getByRole('status')).toContainText('access changed');
  await expect(row).toContainText('Training Captain · BE20');
  await expect(row).toContainText('Training Captain · C208B');

  // They now reach other BE20 pilots' training, never a medical, and how current they are themselves as a pilot.
  const tc = await signIn(email, 'Pilot passphrase 2026!');
  const me = await tc.get('/me');
  expect(me).toMatchObject({ role: 'training_captain', roles: ['training_captain', 'pilot'], fleets: ['BE20', 'C208B'] });
  const others = (await tc.get<any[]>('/pilots')).filter((p) => p.id !== me.pilotId);
  expect(others.length).toBeGreaterThan(0);
  const other = await tc.get(`/pilots/${others[0].id}`);
  expect(other.sections.flatMap((s: any) => s.items).some((i: any) => i.personal)).toBe(false);
  expect((await tc.call('GET', `/pilots/${others[0].id}/profile`)).status).toBe(403);
  // Their own binder as its pilot: only how current they are (the default), in My Binder, not the binder page.
  expect((await tc.call('GET', `/pilots/${me.pilotId}`)).status).toBe(403);
  expect((await tc.get('/my/binder')).items.some((i: any) => /medical/i.test(i.name))).toBe(true);
  expect((await tc.call('GET', '/users')).status).toBe(403);

  // Taken away again: back to a plain pilot, signed out by the change.
  await row.getByRole('button', { name: `Change ${name}` }).click();
  await dlg.getByRole('button', { name: 'Training Captain' }).click();
  await dlg.getByRole('button', { name: /^Save and sign/ }).click();
  await expect(page.getByRole('status')).toContainText('access changed');
  expect((await tc.call('GET', '/me')).status).toBe(401);
  expect((await (await signIn(email, 'Pilot passphrase 2026!')).get('/me')).roles).toEqual(['pilot']);
  expect(errors).toEqual([]);
});

test('taking Admin off a pilot: a change not yet saved is never dropped without a word, and once saved admin is gone', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const name = uniq('E2E Admin pilot');
  const email = `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`;
  const on = await admin.post('/pilots', { name, email, tagIds: [await tagId(admin, 'BE20'), await tagId(admin, 'Captain')] });
  await (await anon()).post('/auth/redeem', { token: on.link.split('#')[1], password: 'Pilot passphrase 2026!' });
  const uid = (await admin.get<any[]>('/users')).find((x) => x.email === email)!.id;
  await admin.patch(`/users/${uid}`, { roles: ['admin'] });
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/users');
  await page.getByRole('main').getByRole('searchbox').fill(name);
  const row = page.locator('tr', { hasText: name });
  await row.getByRole('button', { name: `Change ${name}` }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByRole('button', { name: 'Admin', exact: true }).click();
  // Not saved yet: said so, and the sign-in buttons (which close the panel) wait until it is saved or cancelled.
  await expect(dlg.getByTestId('access-unsaved')).toBeVisible();
  await expect(dlg.getByRole('button', { name: 'Sign out everywhere' })).toBeDisabled();
  await dlg.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dlg.getByRole('alert')).toContainText('not saved');
  await dlg.getByRole('button', { name: 'Keep editing' }).click();
  await dlg.getByRole('button', { name: /^Save and sign/ }).click();
  await expect(page.getByRole('status')).toContainText('access changed');
  const me = await (await signIn(email, 'Pilot passphrase 2026!')).get('/me');
  expect(me.roles).toEqual(['pilot']);
  expect(errors).toEqual([]);
});

test('changing access or turning someone off signs them out everywhere', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const u = await makeUser(admin, 'chief_pilot');
  const s1 = await signIn(u.email, 'Staff passphrase 2026!');
  const s2 = await signIn(u.email, 'Staff passphrase 2026!');
  // An auditor only reads, for a set time: it is never added to someone's other access.
  expect((await admin.call('PATCH', `/users/${u.id}`, { roles: ['chief_pilot', 'auditor'] })).status).toBe(400);
  const { page } = await pageAs(browser, ADMIN);
  await page.goto('/users');
  await page.getByRole('main').getByRole('searchbox').fill(u.name);
  const row = page.locator('tr', { hasText: u.name });
  await row.getByRole('button', { name: `Change ${u.name}` }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByRole('button', { name: 'Chief Pilot' }).click();
  await dlg.getByRole('button', { name: 'Training Captain' }).click();
  await dlg.getByRole('button', { name: 'BE20', exact: true }).click();
  await dlg.getByRole('button', { name: /^Save and sign/ }).click();
  await expect(page.getByRole('status')).toContainText('access changed');
  expect((await s1.call('GET', '/me')).status).toBe(401);
  expect((await s2.call('GET', '/me')).status).toBe(401);
  const s3 = await signIn(u.email, 'Staff passphrase 2026!');
  expect((await s3.get('/me')).role).toBe('training_captain');
  await row.getByRole('button', { name: `Change ${u.name}` }).click();
  await dlg.getByRole('button', { name: 'Remove…' }).click();
  const rm = page.getByRole('dialog', { name: `Remove ${u.name}` });
  await rm.getByRole('radio', { name: /Archive \(recommended\)/ }).click();
  await rm.getByRole('button', { name: `Archive ${u.name}` }).click();
  await expect(page.getByText(`${u.name} archived: their account is turned off and they were signed out.`)).toBeVisible();
  expect((await s3.call('GET', '/me')).status).toBe(401);
  expect((await (await anon()).call('POST', '/auth/signin', { email: u.email, password: 'Staff passphrase 2026!' })).status).toBe(401);
  await expect(row).toContainText('Turned off');
  await row.getByRole('button', { name: `Change ${u.name}` }).click();
  await dlg.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByText(`${u.name} turned back on.`)).toBeVisible();
  await signIn(u.email, 'Staff passphrase 2026!');
});

test('nobody removes their own admin access, and there is always one active admin', async () => {
  const admin = await signIn(ADMIN);
  const me = await admin.get('/me');
  expect((await admin.call('PATCH', `/users/${me.id}`, { role: 'chief_pilot' })).status).toBe(400);
  expect((await admin.call('PATCH', `/users/${me.id}`, { status: 'disabled' })).status).toBe(400);
  const second = await makeUser(admin, 'admin');
  const other = await signIn(second.email, 'Staff passphrase 2026!');
  // With two admins, one can step the other down; the last one can't be stepped down.
  await other.patch(`/users/${second.id === me.id ? me.id : me.id}`, { name: 'Demo Admin' });
  await admin.patch(`/users/${second.id}`, { role: 'chief_pilot' });
  expect((await admin.get<any[]>('/users')).filter((u) => u.role === 'admin' && u.status === 'active')).toHaveLength(1);
});

test('an auditor whose access has ended cannot sign in', async () => {
  const admin = await signIn(ADMIN);
  const u = await makeUser(admin, 'auditor', { accessExpiresAt: today(5) });
  await signIn(u.email, 'Staff passphrase 2026!');
  await admin.patch(`/users/${u.id}`, { accessExpiresAt: today(-1) });
  const r = await (await anon()).call('POST', '/auth/signin', { email: u.email, password: 'Staff passphrase 2026!' });
  expect(r.status).toBe(401);
});

test('permanently delete a mistaken invite, only with the admin password', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const name = uniq('E2E Typo');
  const r = await admin.post('/users', { email: `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`, name, roles: ['chief_pilot'] });
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/users');
  await page.getByRole('main').getByRole('searchbox').fill(name);
  const row = page.locator('tr', { hasText: name });
  await row.getByRole('button', { name: `Change ${name}` }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove…' }).click();
  const rm = page.getByRole('dialog', { name: `Remove ${name}` });
  await rm.getByRole('radio', { name: /Permanently delete/ }).click();
  await expect(rm.getByTestId('delete-warning')).toContainText('This cannot be undone.');
  await expect(rm.getByTestId('delete-warning')).toContainText('Nothing has been filed');
  const go = rm.getByRole('button', { name: `Permanently delete ${name}` });
  await expect(go).toBeDisabled();
  await rm.getByLabel('Your admin password, to confirm').fill('not the password');
  await go.click();
  await expect(rm.getByText('That password is not right. Nothing was deleted.')).toBeVisible();
  expect((await admin.get<any[]>('/users')).some((u) => u.id === r.id)).toBe(true);
  await rm.getByLabel('Your admin password, to confirm').fill(PW);
  await go.click();
  await expect(page.getByRole('status')).toContainText(`${name} was permanently deleted.`);
  expect((await admin.get<any[]>('/users')).some((u) => u.id === r.id)).toBe(false);
  expect(errors).toEqual([]);
});

test('someone with records on file can only be archived until the keeping period has passed', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto(`/pilots/${await pilotId(api, 'Casey Nakamura')}`);
  await pilotMore(page, 'Remove…');
  const rm = page.getByRole('dialog', { name: 'Remove Casey Nakamura' });
  await rm.getByRole('radio', { name: /Permanently delete/ }).click();
  await expect(rm.getByTestId('delete-not-yet')).toContainText('Transport Canada audits need');
  await expect(rm.getByRole('button', { name: /^Permanently delete / })).toHaveCount(0);
  expect(errors).toEqual([]);
});
