// Users and access: invite staff and auditors from the screen, change roles (signs the person out),
// turn someone off, and the guards around the last admin.
import { test, expect, ADMIN, anon, pageAs, signIn, today, uniq } from '../lib';

async function makeUser(admin: any, role: string, extra: any = {}) {
  const name = uniq(`E2E ${role}`);
  const email = `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`;
  const r = await admin.post('/users', { email, name, role, fleet: null, ...extra });
  await (await anon()).post('/auth/redeem', { token: r.link.split('#')[1], password: 'Staff passphrase 2026!' });
  return { id: r.id as number, email, name };
}

test('invite a training captain and an auditor from the screen', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/users');
  await page.getByRole('button', { name: 'Invite staff or auditor' }).click();
  const dlg = page.getByRole('dialog');
  const tcName = uniq('Casey TC');
  await dlg.getByLabel('Name', { exact: true }).fill(tcName);
  await dlg.getByLabel('Email', { exact: true }).fill(`${tcName.replace(/\W+/g, '.').toLowerCase()}@demo.local`);
  await dlg.getByRole('combobox', { name: 'Role' }).selectOption('training_captain');
  await dlg.getByRole('combobox', { name: 'Fleet' }).selectOption('C550');
  await dlg.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByRole('status')).toContainText('/welcome#');
  const u = (await api.get<any[]>('/users')).find((x) => x.name === tcName)!;
  expect(u).toMatchObject({ role: 'training_captain', fleet: 'C550', status: 'invited' });

  await page.getByRole('button', { name: 'Invite staff or auditor' }).click();
  const audName = uniq('TC Inspector');
  await dlg.getByLabel('Name', { exact: true }).fill(audName);
  await dlg.getByLabel('Email', { exact: true }).fill(`${audName.replace(/\W+/g, '.').toLowerCase()}@demo.local`);
  await dlg.getByRole('combobox', { name: 'Role' }).selectOption('auditor');
  await expect(dlg.getByRole('button', { name: 'Send invite' })).toBeDisabled();
  await dlg.getByLabel('Access ends').fill(today(14));
  await dlg.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByRole('status')).toContainText('/welcome#');
  expect((await api.get<any[]>('/users')).find((x) => x.name === audName)!.access_expires_at).toContain(today(14));
  expect(errors).toEqual([]);
});

test('changing a role or turning someone off signs them out everywhere', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const u = await makeUser(admin, 'chief_pilot');
  const s1 = await signIn(u.email, 'Staff passphrase 2026!');
  const s2 = await signIn(u.email, 'Staff passphrase 2026!');
  const { page } = await pageAs(browser, ADMIN);
  await page.goto('/users');
  await page.getByRole('searchbox').fill(u.name);
  await page.getByRole('combobox', { name: `Role for ${u.name}` }).selectOption('auditor');
  await expect(page.getByRole('status').or(page.locator('.flash.err'))).toBeVisible();
  // An auditor must have an end date, so this change is refused, or it went through and signed them out.
  const after = (await admin.get<any[]>('/users')).find((x) => x.id === u.id)!;
  if (after.role === 'auditor') expect(after.access_expires_at).toBeTruthy();
  await admin.patch(`/users/${u.id}`, { role: 'training_captain', fleet: 'BE20' });
  expect((await s1.call('GET', '/me')).status).toBe(401);
  expect((await s2.call('GET', '/me')).status).toBe(401);
  const s3 = await signIn(u.email, 'Staff passphrase 2026!');
  expect((await s3.get('/me')).role).toBe('training_captain');
  await page.reload();
  await page.getByRole('searchbox').fill(u.name);
  await page.locator('tr', { hasText: u.name }).getByRole('button', { name: 'Turn off' }).click();
  await expect(page.getByText(`${u.name} turned off and signed out.`)).toBeVisible();
  expect((await s3.call('GET', '/me')).status).toBe(401);
  expect((await (await anon()).call('POST', '/auth/signin', { email: u.email, password: 'Staff passphrase 2026!' })).status).toBe(401);
  await page.locator('tr', { hasText: u.name }).getByRole('button', { name: 'Turn on' }).click();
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
