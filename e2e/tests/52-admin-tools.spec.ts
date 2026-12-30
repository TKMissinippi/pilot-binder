// Admin tools: what just happened stays in view, changes are not lost without asking, and the small things found when
// every admin screen was used by hand (29 December).
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('a message shows where you are, and a name already used is said in words', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/users');
  const last = page.locator('.adm-users tbody tr').last();
  await last.scrollIntoViewIfNeeded();
  await last.click();
  await page.getByRole('button', { name: 'Sign out everywhere' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'signed out of every device' })).toBeInViewport();

  const name = uniq('Ski rating');
  const id = (await api.post('/tags', { name, category: 'Avionics' })).id;
  expect((await api.call('PATCH', `/tags/${id}`, { name: 'Medevac' })).status).toBe(409);
  await page.goto('/tags');
  await page.locator('.adm-tags tr', { hasText: name }).getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByLabel('Category')).toHaveValue('Avionics');
  await page.keyboard.press('Escape');

  // In the item editor the reason stays above the part that scrolls, and closing asks first.
  await page.goto('/training');
  await page.locator('tr.click').first().click();
  const panel = page.getByRole('dialog');
  await panel.getByLabel('Name').fill('   ');
  await expect(panel.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await panel.getByLabel('Name').fill(uniq('Renamed'));
  await page.keyboard.press('Escape');
  await expect(panel.getByRole('alert')).toContainText('not saved');
  for (let i = 0; i < 40; i++) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('.adm-panel'))).toBe(true);
  await panel.getByRole('button', { name: 'Close without saving' }).click();
  await expect(panel).toBeHidden();
  await api.call('DELETE', `/tags/${id}?confirm=1`);
  expect(errors).toEqual([]);
});

test('the menu, Back and another rule ask before dropping changes', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/admin-tools');
  await page.getByRole('main').getByRole('button', { name: /^Training requirements|^Licences|^What each tag/ }).first().click();
  await page.getByRole('tab', { name: 'What each tag requires' }).click();
  await page.locator('.ticks input:not(:disabled)').first().click();
  const ask = page.getByRole('dialog', { name: "Your changes aren't saved" });
  await page.locator('nav.nav').getByRole('button', { name: 'Dashboard' }).click();
  await ask.getByRole('button', { name: 'Stay' }).click();
  await expect(page).toHaveURL(/requirements$/);
  await page.goBack();
  await expect(ask).toBeVisible();
  await expect(page).toHaveURL(/requirements$/);
  await ask.getByRole('button', { name: 'Leave without saving' }).click();
  await expect(page.getByTestId('save-bar')).toHaveCount(0);

  await page.goto('/validity-rules');
  await page.getByLabel('Lasts').fill('');
  await expect(page.getByTestId('tester-result')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save rule' })).toBeDisabled();
  await page.getByTestId('rule-pick').nth(1).click();
  await ask.getByRole('button', { name: 'Leave without saving' }).click();
  await expect(page.getByTestId('rule-pick').nth(1)).toHaveAttribute('aria-current', 'true');
  expect(errors).toEqual([]);
});

test('Enter saves a number in the settings', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const before = (await api.get<any>('/settings')).idleMinutes;
  await page.goto('/settings/signing-in');
  const f = page.getByLabel('Sign out after idle (minutes)');
  await f.fill('44');
  await f.press('Enter');
  await expect(page.getByText('Saved.')).toBeVisible();
  expect((await api.get<any>('/settings')).idleMinutes).toBe(44);
  await api.patch('/settings', { idleMinutes: before });
});
