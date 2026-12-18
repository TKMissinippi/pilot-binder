// "Show me around": a tour made for the person's role (the office app's and the PTR app's), lighting up the real button or
// menu entry each step is about with the window beside it, offered once on the Dashboard, replayable from the menu.
// Auditors have none.
import { test, expect, ADMIN, AUDITOR, CHIEF, TC, pageAs, pilotEmail } from '../lib';
import type { Page } from '@playwright/test';

/** Walks the tour from its first window to Done and returns the titles it showed. */
async function walk(page: Page) {
  const tour = page.getByTestId('tour');
  const titles: string[] = [];
  for (let i = 0; i < 20; i++) {
    const title = await tour.getByRole('heading').innerText();
    titles.push(title);
    // A step about a menu entry lights that entry up, and the window does not sit on top of it.
    if (i > 0 && title !== 'That is it') {
      const light = (await page.getByTestId('tour-light').boundingBox())!, card = (await tour.getByRole('dialog').boundingBox())!;
      expect(light.width).toBeGreaterThan(20);
      expect(card.x >= light.x + light.width || card.x + card.width <= light.x || card.y >= light.y + light.height || card.y + card.height <= light.y).toBe(true);
    }
    const next = page.getByTestId('tour-next');
    const last = (await next.innerText()) === 'Done';
    await next.click();
    if (last) break;
    await expect(tour.getByRole('heading')).not.toHaveText(title === 'Dashboard' ? 'Dashboard' : title);
  }
  await expect(tour).toHaveCount(0);
  return titles;
}

test('an admin is offered the tour on the Dashboard; it covers their whole menu and is offered once', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/');
  await expect(page.getByTestId('tour')).toHaveCount(0); // never jumps in front in a browser
  const offer = page.getByTestId('tour-card');
  await offer.getByRole('button', { name: 'Show me around' }).click();
  await expect(page.getByTestId('tour')).toContainText('Welcome to PTR');
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour').getByRole('heading')).toHaveText('Dashboard');
  await page.screenshot({ path: test.info().outputPath('tour-admin-dashboard.png') });
  await page.getByRole('button', { name: 'Back' }).click();
  const titles = await walk(page);
  expect(titles).toEqual(['Welcome to PTR', 'Dashboard', 'Library', 'Approval queue', 'Calendar', 'Reports', 'Rotations', 'Online courses', 'Document library', 'Admin tools', ...(titles.includes('Your own binder') ? ['Your own binder'] : []), 'That is it']);
  await expect(offer).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: /^Expired/ })).toBeVisible();
  await expect(offer).toHaveCount(0);
  // Replayed from the foot of the menu, from any page: it goes back to the Dashboard first.
  await page.goto('/library');
  await page.getByRole('button', { name: 'Show me around' }).click();
  await expect(page.getByTestId('tour')).toContainText('Welcome to PTR');
  await expect(page).toHaveURL(/\/$/);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tour')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a training captain and the chief pilot get only their own screens; an auditor gets no tour', async ({ browser }) => {
  const tc = await pageAs(browser, TC);
  await tc.page.goto('/');
  await tc.page.getByTestId('tour-card').getByRole('button', { name: 'Show me around' }).click();
  await tc.page.getByTestId('tour-next').click();
  await expect(tc.page.getByTestId('tour')).toContainText('your aircraft');
  await tc.page.getByRole('button', { name: 'Back' }).click();
  const tcTitles = await walk(tc.page);
  for (const t of ['Dashboard', 'Library', 'Approval queue', 'Reports']) expect(tcTitles).toContain(t);
  for (const t of ['Rotations', 'Online courses', 'Admin tools', 'Document library']) expect(tcTitles).not.toContain(t);

  const chief = await pageAs(browser, CHIEF);
  await chief.page.goto('/');
  await chief.page.getByTestId('tour-card').getByRole('button', { name: 'Show me around' }).click();
  const chiefTitles = await walk(chief.page);
  for (const t of ['Rotations', 'Document library']) expect(chiefTitles).toContain(t);
  for (const t of ['Online courses', 'Admin tools']) expect(chiefTitles).not.toContain(t);

  const a = await pageAs(browser, AUDITOR);
  await a.page.goto('/');
  await expect(a.page.getByRole('heading').first()).toBeVisible();
  await expect(a.page.getByTestId('tour-card')).toHaveCount(0);
  await expect(a.page.getByRole('button', { name: 'Show me around' })).toHaveCount(0);
});

/** The lit-up ring sits on the element, and the window sits next to it without covering it and points at it. */
async function pointsAt(page: Page, target: import('@playwright/test').Locator) {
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

test('on a phone the tour opens the office menu and lights up each real entry, then closes the menu again', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN);
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto('/');
  await page.getByTestId('tour-card').getByRole('button', { name: 'Show me around' }).click();
  const tour = page.getByTestId('tour');
  const menu = page.locator('#main-menu');
  for (const name of ['Dashboard', 'Library', 'Approval queue']) {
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

test('the PTR app tour, on a phone and an iPad, points at the status box, the waiting count and each tab', async ({ browser }) => {
  for (const vp of [{ width: 390, height: 844 }, { width: 820, height: 1180 }]) {
    const { page, errors } = await pageAs(browser, pilotEmail(1));
    await page.setViewportSize(vp);
    await page.goto('/pilot/me');
    await page.getByRole('button', { name: 'Show me around' }).click(); // from My info: it goes to the first screen
    const tour = page.getByTestId('tour');
    await expect(tour).toContainText('Welcome to PTR');
    const tabs = page.getByRole('navigation', { name: 'Main' });
    const want: [string, import('@playwright/test').Locator][] = [
      ['Your status', page.getByRole('region', { name: 'Overall status' })],
      ['Scan and send', tabs.getByRole('link', { name: 'Scan' })],
      ['After you send', page.locator('[data-tour=waiting]')],
      ['Library', tabs.getByRole('link', { name: 'Library' })],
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
