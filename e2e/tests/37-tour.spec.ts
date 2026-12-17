// "Show me around": the office app's tour is made for the person's role, points at their own menu, is offered once on
// the Dashboard, and can be replayed from the foot of the menu. Auditors have none.
import { test, expect, ADMIN, AUDITOR, CHIEF, TC, pageAs } from '../lib';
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

test('on a phone the office menu is folded, so the tour lights up Menu and says so', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN);
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto('/');
  await page.getByTestId('tour-card').getByRole('button', { name: 'Show me around' }).click();
  await page.getByTestId('tour-next').click();
  await page.getByTestId('tour-next').click();
  const tour = page.getByTestId('tour');
  await expect(tour.getByRole('heading')).toHaveText('Library');
  await expect(tour).toContainText('under Menu');
  const light = (await page.getByTestId('tour-light').boundingBox())!, menu = (await page.getByTestId('menu-btn').boundingBox())!;
  expect(Math.abs(light.x + light.width / 2 - (menu.x + menu.width / 2))).toBeLessThan(8);
  const card = (await tour.getByRole('dialog').boundingBox())!;
  expect(card.y).toBeGreaterThanOrEqual(light.y + light.height);
  expect(card.x).toBeGreaterThanOrEqual(0);
  expect(card.x + card.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: test.info().outputPath('tour-admin-phone.png') });
});
