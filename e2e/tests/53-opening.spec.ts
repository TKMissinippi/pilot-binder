// Opening PTR: each screen loads when it is opened, the menu's numbers come in one request, a page left open during an
// update says so and loses nothing, the app stored for use with no signal holds no records, and a page nobody is at does
// not keep its own session going.
import { ADMIN, AUDITOR, CHIEF, TC, expect, go, pageAs, pilotId, pickForm, signIn, test } from '../lib';

const scripts = (page: import('@playwright/test').Page) => page.evaluate(() => performance.getEntriesByType('resource').map((r) => new URL(r.name).pathname).filter((p) => p.endsWith('.js')));
const SCREENS = ['/', '/approvals', '/sent', '/notices', '/library', '/signing', '/offline', '/reading', '/reports', '/currency', '/reports/items', '/calendar', '/courses', '/my-reading', '/rotations', '/documents', '/reminders',
  '/users', '/access-levels', '/who-can', '/departments', '/tags', '/requirements', '/training', '/binder-layout', '/validity-rules', '/training-setup', '/integrations', '/forms', '/import', '/backscan', '/settings', '/audit', '/recover',
  '/go-live', '/updates', '/health', '/admin-tools'];

test('the Dashboard opens with its own code only, and one request for the menu\'s numbers', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  const asked: string[] = [];
  page.on('request', (r) => { const p = new URL(r.url()).pathname; if (p.startsWith('/api/')) asked.push(p); });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const got = await scripts(page);
  expect(got.some((p) => /\/Dashboard-/.test(p))).toBe(true);
  for (const other of ['Rotations', 'FormTemplates', 'FormPage', 'Calendar', 'Setup', 'Binder', 'Library', 'OutsideSign']) expect(got.filter((p) => p.includes(`/${other}-`)), other).toEqual([]);
  expect(asked.filter((p) => p === '/api/menu-counts')).toHaveLength(1);
  for (const old of ['/api/approvals', '/api/forms/inbox', '/api/my/sent', '/api/my/reading', '/api/reading', '/api/my/notifications']) expect(asked, old).not.toContain(old);
  expect(errors).toEqual([]);
});

test('every screen opens, from the menu and by its address, with nothing refused by the page rules', async ({ browser }) => {
  test.setTimeout(150_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const pilot = await pilotId(api, (await api.get<any[]>('/pilots'))[0].name);
  await page.goto('/');
  for (const p of [...SCREENS, `/pilots/${pilot}`, `/pilots/${pilot}/check`]) {
    await go(page, p);
    await expect(page.locator('main h1').first(), p).toBeVisible();
    await expect(page.getByTestId('screen-stale'), p).toHaveCount(0);
  }
  for (const p of [`/pilots/${pilot}`, `/pilots/${pilot}/check`, '/rotations', '/forms', '/welcome', '/forgot']) {
    await page.goto(p);
    await expect(page.locator('h1, h2').first(), p).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('each kind of access sees its own numbers in the menu, the same as its pages', async ({ browser }) => {
  for (const who of [CHIEF, TC, AUDITOR]) {
    const { page, api, errors } = await pageAs(browser, who);
    const n = await api.get<{ approvals: number; sentBack: string[]; unread: number }>('/menu-counts');
    await page.goto('/');
    await expect(page.getByRole('heading').first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    const waiting = n.approvals + n.sentBack.length;
    if (waiting) await expect(page.getByTestId('approvals-count')).toHaveText(String(waiting)); else await expect(page.getByTestId('approvals-count')).toHaveCount(0);
    if (n.unread) await expect(page.getByTestId('unread-count')).toHaveText(String(n.unread)); else await expect(page.getByTestId('unread-count')).toHaveCount(0);
    expect(errors).toEqual([]);
  }
});

test('a page left open during an update offers to reload, never reloads by itself, and keeps what is half filled in', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN);
  await page.goto('/access-levels');
  await expect(page.getByRole('heading', { name: 'Access levels' })).toBeVisible();
  await page.evaluate(() => { (window as any).stillHere = true; });
  // The new version is installed: the files of the version this page came from are gone from the server.
  const GONE = /\/assets\/(Users|WhoCan)-[^/]+\.js$/;
  await page.route(GONE, (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found"}' }));
  // Something changed and not saved: going to a screen that can't open still asks first, and staying keeps it.
  const choice = page.getByRole('combobox', { name: 'Records they entered themselves' });
  const was = await choice.inputValue();
  const other = await choice.evaluate((e: HTMLSelectElement) => [...e.options].find((o) => o.value !== e.value)!.value);
  await choice.selectOption(other);
  await page.getByRole('tab', { name: 'Who can do what' }).click();
  await page.getByRole('button', { name: 'Stay' }).click();
  await expect(choice).toHaveValue(other);
  // Leaving it on purpose, to a screen whose file is gone: told so, with a way to reload, and PTR stays usable.
  await page.getByRole('tab', { name: 'Who can do what' }).click();
  await page.getByRole('button', { name: 'Leave without saving' }).click();
  await expect(page.getByTestId('screen-stale')).toContainText('PTR may have been updated');
  expect(await page.evaluate(() => (window as any).stillHere)).toBe(true);
  await page.getByRole('tab', { name: 'Access levels' }).click();
  await expect(choice).toHaveValue(was);
  await expect(page.getByTestId('screen-stale')).toHaveCount(0);
  // Reload brings the new version, and the screen opens.
  await page.getByRole('tab', { name: 'Who can do what' }).click();
  await page.unroute(GONE);
  await page.getByRole('button', { name: 'Reload PTR' }).click();
  await expect(page.getByRole('heading', { name: 'Who can do what' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).stillHere)).toBeUndefined();
});

test('a check form half filled in is still there after a screen could not open during an update', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  await page.goto(`/pilots/${await pilotId(api, 'Alex Gauthier')}/check`);
  await pickForm(page, 'Line check');
  await page.getByLabel(/^Route/).fill('Half filled in');
  await page.waitForTimeout(600); // kept on the device 300 ms after a change
  await page.route(/\/assets\/Rotations-[^/]+\.js$/, (r) => r.fulfill({ status: 404, body: '' }));
  await go(page, '/rotations');
  await expect(page.getByTestId('screen-stale')).toBeVisible();
  await expect(page.getByTestId('draft-banner')).toBeVisible();
  await page.getByRole('button', { name: 'Reload PTR' }).click();
  await page.getByTestId('draft-banner').getByRole('button', { name: 'Continue' }).first().click();
  await expect(page.getByLabel(/^Route/)).toHaveValue('Half filled in');
});

test('the app stored on the device is every one of its own files and nothing from /api/', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN, undefined, { serviceWorkers: 'allow' });
  await page.goto('/library');
  await expect(page.getByRole('heading').first()).toBeVisible();
  const stored = () => page.evaluate(async () => {
    const out: string[] = [];
    for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) out.push(new URL(r.url).pathname);
    return out;
  });
  await expect.poll(async () => (await stored()).includes('/__pb-stored'), { timeout: 30_000 }).toBe(true);
  // Used for a while with the worker in charge: screens, a person's binder, their documents list.
  await page.reload();
  for (const p of ['/', '/approvals', '/reading', '/users', '/library']) { await go(page, p); await expect(page.locator('main h1').first()).toBeVisible(); }
  await page.waitForLoadState('networkidle');
  const all = await stored();
  expect(all.filter((p) => p.startsWith('/api'))).toEqual([]);
  for (const s of ['Shell', 'Dashboard', 'Rotations', 'FormTemplates', 'OfflineForms', 'Setup']) expect(all.some((p) => p.startsWith(`/assets/${s}-`)), s).toBe(true);
});

test('a page nobody is at does not count as someone being there; typing does', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN);
  await page.clock.install();
  await page.goto('/access-levels');
  await expect(page.getByRole('heading', { name: 'Access levels' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const nextCheck = async () => { const r = page.waitForRequest((q) => q.url().endsWith('/api/menu-counts')); await page.clock.runFor(61_000); const q = await r; await q.response(); return q.headers()['x-pb-auto'] ?? 'a person'; };
  await nextCheck();
  expect(await nextCheck()).toBe('1');
  expect(await nextCheck()).toBe('1');
  // Typing in a form asks the server nothing by itself: the next minute's check passes it on, once.
  await page.keyboard.press('Shift');
  expect(await nextCheck()).toBe('a person');
  expect(await nextCheck()).toBe('1');
  // And someone who keeps typing past the idle time is not signed out, with no other request made.
  for (let i = 0; i < 33; i++) { await page.keyboard.press('Shift'); await page.clock.runFor(60_000); }
  await expect(page.getByRole('heading', { name: 'Access levels' })).toBeVisible();
  await page.clock.fastForward('31:00');
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  await signIn(ADMIN);
});
