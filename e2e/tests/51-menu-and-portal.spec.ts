// The menu's Find box, the Dashboard's "When things run out" bars, and the staff portal page: the crew schedule and
// memos with nothing to sign are reached there, not from the menu.
import { expect, test } from '@playwright/test';
import { ADMIN, CHIEF, TC, pageAs, pilotEmail, signIn } from '../lib';

test('Find opens a person or a screen from anywhere, with the keyboard alone', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await page.keyboard.press('/');
  const find = page.getByRole('searchbox', { name: 'Find a person or screen' });
  await expect(find).toBeFocused();
  await find.fill('gauth');
  await expect(page.getByRole('group', { name: 'Found' }).getByRole('button')).toHaveText([/Alex Gauthier/]);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: /Alex Gauthier/ })).toBeVisible();
  await expect(find).toHaveValue('');
  await find.fill('audit log');
  await page.getByRole('group', { name: 'Found' }).getByRole('button', { name: /Audit log/ }).click();
  await expect(page).toHaveURL(/\/audit$/);
  await find.fill('zzzz');
  await expect(page.getByText('Nothing found.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Binders' })).toBeVisible();
  expect(errors).toEqual([]);

  // Only screens the person may open are offered.
  const tc = await pageAs(browser, TC);
  await tc.page.goto('/');
  await tc.page.getByRole('searchbox', { name: 'Find a person or screen' }).fill('audit log');
  await expect(tc.page.getByText('Nothing found.')).toBeVisible();
});

test('Dashboard: picking a bar lists what runs out then, and the list goes back to every date', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const total = (await api.get('/dashboard?days=90')).upcoming.length;
  await page.goto('/');
  const bars = page.getByRole('region', { name: 'When things run out' }).locator('.hz-bar:not(:disabled)');
  await expect(bars.first()).toBeVisible();
  const counts = (await bars.locator('b').allTextContents()).map(Number);
  expect(counts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(total);
  await bars.first().click();
  await expect(bars.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('table.list:has(thead) tbody tr')).toHaveCount(counts[0]);
  await page.getByRole('button', { name: 'Show every date' }).click();
  await expect(page.getByRole('heading', { name: 'Everything coming up' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('the staff portal page holds the schedule and memos, and links to the portal once its address is set', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  // Only a secure web address, and only an admin sets it.
  expect((await admin.call('PATCH', '/settings', { staffPortalUrl: 'javascript:alert(1)' })).status).toBe(400);
  expect((await admin.call('PATCH', '/settings', { staffPortalUrl: 'http://portal.example' })).status).toBe(400);
  expect((await (await signIn(CHIEF)).call('PATCH', '/settings', { staffPortalUrl: 'https://portal.example/' })).status).toBe(403);

  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/staff-portal');
  await page.getByRole('button', { name: /^Memos and manuals/ }).click();
  await expect(page.getByRole('heading', { name: 'Memos and manuals' })).toBeVisible();
  await page.getByRole('button', { name: '‹ Staff portal' }).click();
  await page.getByRole('button', { name: "Add the portal's address" }).click();
  await page.getByLabel('Web address').fill('https://portal.example/staff');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await admin.get('/me')).settings.staffPortalUrl).toBe('https://portal.example/staff');
  await page.goto('/staff-portal');
  await expect(page.getByRole('link', { name: /Open the staff portal/ })).toHaveAttribute('href', 'https://portal.example/staff');
  expect(errors).toEqual([]);

  // On the phone: under My info, with the way back.
  const p = await pageAs(browser, pilotEmail(6));
  await p.page.setViewportSize({ width: 390, height: 844 });
  await p.page.goto('/pilot/me');
  await expect(p.page.getByRole('link', { name: /Open the staff portal/ })).toHaveAttribute('href', 'https://portal.example/staff');
  await p.page.getByRole('button', { name: /Memos and manuals/ }).or(p.page.getByRole('link', { name: /Memos and manuals/ })).click();
  await expect(p.page.getByRole('heading', { name: 'Memos and manuals' })).toBeVisible();
  expect(p.errors).toEqual([]);
  await admin.patch('/settings', { staffPortalUrl: '' });
});
