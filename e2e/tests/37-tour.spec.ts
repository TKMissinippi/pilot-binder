// "Show me around": a short tour made for the person's role (the office app's and the PTR app's), lighting up the real
// button or menu entry each step is about with the window beside it. It plays by itself only for someone new to PTR,
// the first time they open either app, once per person (not per device), and there is no link to play it again.
// Auditors have none.
import { test, expect, ADMIN, AUDITOR, anon, pageAs, signIn, tagId, uniq } from '../lib';
import type { Locator, Page } from '@playwright/test';

/** Someone new: invited by the admin and their password set, never signed in to an app yet. */
async function newPerson(body: Record<string, unknown>, pilot = false) {
  const admin = await signIn(ADMIN);
  const name = uniq('Tour New');
  const email = `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`;
  const r = pilot ? await admin.post('/pilots', { name, email, ...body }) : await admin.post('/users', { name, email, fleet: null, ...body });
  await (await anon()).post('/auth/redeem', { token: r.link.split('#')[1], password: 'Tour passphrase 2026!' });
  if (!pilot) made.push(r.id);
  return email;
}
// The staff made here are turned off afterwards: later files count who is told about a booking (45-training-calendar).
const made: number[] = [];
test.afterAll(async () => {
  const admin = await signIn(ADMIN);
  for (const id of made) await admin.patch(`/users/${id}`, { status: 'disabled' });
});
const asNew = (browser: Parameters<typeof pageAs>[0], email: string) => pageAs(browser, email, 'Tour passphrase 2026!', { tour: true });

/** Walks the tour from its first window to Done and returns the titles it showed. */
async function walk(page: Page) {
  const tour = page.getByTestId('tour');
  const titles: string[] = [];
  for (let i = 0; i < 20; i++) {
    const title = await tour.getByRole('heading').innerText();
    titles.push(title);
    const next = page.getByTestId('tour-next');
    const last = (await next.innerText()) === 'Done';
    await next.click();
    if (last) break;
    await expect(tour.getByRole('heading')).not.toHaveText(title === 'Dashboard' ? 'Dashboard' : title);
  }
  await expect(tour).toHaveCount(0);
  return titles;
}

/** The lit-up ring sits on the element, and the window sits next to it without covering it and points at it. */
async function pointsAt(page: Page, target: Locator) {
  const light = (await page.getByTestId('tour-light').boundingBox())!, el = (await target.boundingBox())!;
  expect(Math.abs(light.x + light.width / 2 - (el.x + el.width / 2))).toBeLessThan(8);
  expect(Math.abs(light.y + light.height / 2 - (el.y + el.height / 2))).toBeLessThan(8);
  const card = (await page.getByTestId('tour').getByRole('dialog').boundingBox())!;
  expect(card.x >= light.x + light.width || card.x + card.width <= light.x || card.y >= light.y + light.height || card.y + card.height <= light.y).toBe(true);
  // The arrow on the window is over (or beside) the lit-up thing.
  const arrow = (await page.getByTestId('tour-arrow').boundingBox())!;
  const ax = arrow.x + arrow.width / 2, ay = arrow.y + arrow.height / 2;
  expect((ax >= light.x && ax <= light.x + light.width) || (ay >= light.y && ay <= light.y + light.height)).toBe(true);
  const vp = page.viewportSize()!;
  expect(card.x).toBeGreaterThanOrEqual(0);
  expect(card.x + card.width).toBeLessThanOrEqual(vp.width);
}

test('a new admin gets the tour by itself the first time, covering their whole menu, and never again on any device', async ({ browser }) => {
  const email = await newPerson({ role: 'admin' });
  const { page, errors } = await asNew(browser, email);
  await page.goto('/library'); // even when the first page opened is not the Dashboard: it goes there
  const tour = page.getByTestId('tour');
  await expect(tour).toContainText('Welcome to PTR');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('main').getByRole('heading', { name: 'Dashboard' })).toBeVisible(); // the page itself, not only the address
  await page.getByTestId('tour-next').click();
  await expect(tour.getByRole('heading')).toHaveText('Dashboard');
  await expect(async () => pointsAt(page, page.locator('[data-tour="/"]'))).toPass();
  await page.getByRole('button', { name: 'Back' }).click();
  const titles = await walk(page);
  expect(titles).toEqual(['Welcome to PTR', 'Dashboard', 'Binders', 'Approvals', 'Check forms', 'Calendar', 'Reports', 'Online courses', 'Required reading', 'Crew schedule', 'Admin tools', 'That is it']);
  // No link to play it again, anywhere.
  await expect(page.getByRole('button', { name: 'Show me around' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: /^Expired/ })).toBeVisible();
  await expect(tour).toHaveCount(0);
  // Another device (a fresh browser): still not again.
  const other = await asNew(browser, email);
  await other.page.goto('/');
  await expect(other.page.getByRole('button', { name: /^Expired/ })).toBeVisible();
  await expect(other.page.getByTestId('tour')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('people who were already using PTR get no tour, and Skip ends it for good', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN);
  await page.goto('/');
  await expect(page.getByRole('button', { name: /^Expired/ })).toBeVisible();
  await expect(page.getByTestId('tour')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Show me around' })).toHaveCount(0);

  const email = await newPerson({ role: 'chief_pilot' });
  const chief = await asNew(browser, email);
  await chief.page.goto('/');
  await chief.page.getByTestId('tour').getByRole('button', { name: 'Skip' }).click();
  await expect(chief.page.getByTestId('tour')).toHaveCount(0);
  await chief.page.reload();
  await expect(chief.page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await expect(chief.page.getByTestId('tour')).toHaveCount(0);
});

test('a new training captain and chief pilot get only their own screens; an auditor gets no tour', async ({ browser }) => {
  const tc = await asNew(browser, await newPerson({ role: 'training_captain', fleets: ['BE20'] }));
  await tc.page.goto('/');
  await tc.page.getByTestId('tour-next').click();
  await expect(tc.page.getByTestId('tour')).toContainText('your aircraft');
  await tc.page.getByRole('button', { name: 'Back' }).click();
  const tcTitles = await walk(tc.page);
  for (const t of ['Dashboard', 'Binders', 'Approvals', 'Check forms', 'Reports']) expect(tcTitles).toContain(t);
  for (const t of ['Online courses', 'Admin tools', 'Required reading', 'Crew schedule']) expect(tcTitles).not.toContain(t);

  const chief = await asNew(browser, await newPerson({ role: 'chief_pilot' }));
  await chief.page.goto('/');
  await expect(chief.page.getByTestId('tour')).toContainText('Welcome to PTR');
  const chiefTitles = await walk(chief.page);
  for (const t of ['Required reading', 'Crew schedule']) expect(chiefTitles).toContain(t);
  for (const t of ['Online courses', 'Admin tools']) expect(chiefTitles).not.toContain(t);

  const a = await pageAs(browser, AUDITOR, undefined, { tour: true });
  await a.page.goto('/');
  await expect(a.page.getByRole('heading').first()).toBeVisible();
  await expect(a.page.getByTestId('tour')).toHaveCount(0);
});

test('on a phone the tour opens the office menu and lights up each real entry, then closes the menu again', async ({ browser }) => {
  const { page } = await asNew(browser, await newPerson({ role: 'admin' }));
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto('/');
  const tour = page.getByTestId('tour');
  const menu = page.locator('#main-menu');
  for (const name of ['Dashboard', 'Binders', 'Approvals']) {
    await page.getByTestId('tour-next').click();
    await expect(tour.getByRole('heading')).toHaveText(name);
    await expect(page.getByTestId('menu-btn')).toHaveAttribute('aria-expanded', 'true');
    await expect(async () => pointsAt(page, menu.getByRole('button', { name: new RegExp(`^${name}`) }))).toPass();
  }
  await page.screenshot({ path: test.info().outputPath('tour-admin-phone.png') });
  await page.keyboard.press('Escape');
  await expect(tour).toHaveCount(0);
  await expect(page.getByTestId('menu-btn')).toHaveAttribute('aria-expanded', 'false');
});

test('a new pilot gets the PTR app tour by itself; on a phone and an iPad it points at the status box, the waiting count and each tab', async ({ browser }) => {
  for (const vp of [{ width: 390, height: 844 }, { width: 820, height: 1180 }]) {
    const { page, errors } = await asNew(browser, await newPerson({ tagIds: [await tagId(await signIn(ADMIN), 'BE20')] }, true));
    await page.setViewportSize(vp);
    await page.goto('/pilot/me'); // it goes to the first screen, where the things it points at are
    const tour = page.getByTestId('tour');
    await expect(tour).toContainText('Welcome to PTR');
    const tabs = page.getByRole('navigation', { name: 'Main' });
    const want: [string, Locator][] = [
      ['Your status', page.getByRole('region', { name: 'Overall status' })],
      ['Scan and send', tabs.getByRole('link', { name: 'Scan' })],
      ['After you send', page.locator('[data-tour=waiting]')],
      ['Something to read', tabs.getByRole('link', { name: 'Status' })],
      ['Reminders', tabs.getByRole('link', { name: 'Reminders' })],
      ['My info', tabs.getByRole('link', { name: 'My info' })],
    ];
    for (const [title, el] of want) {
      await page.getByTestId('tour-next').click();
      await expect(tour.getByRole('heading')).toHaveText(title);
      await expect(async () => pointsAt(page, el)).toPass();
    }
    await page.screenshot({ path: test.info().outputPath(`tour-pilot-${vp.width}.png`) });
    await page.getByTestId('tour-next').click();
    await expect(tour).toHaveCount(0);
    expect(errors).toEqual([]);
  }
});
