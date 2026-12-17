// "Put PTR on this computer": the admin app's dashboard offers it in a browser, shows the steps for this browser,
// uses the browser's own Install window when it offers one, and stays closed after ✕.
import { test, expect, ADMIN, AUDITOR, TC, pageAs } from '../lib';

test('the dashboard shows how to install PTR on this computer, and ✕ keeps it closed', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/');
  const card = page.getByTestId('install-card');
  await expect(card).toContainText('Put PTR on this computer');
  await card.getByRole('button', { name: 'Show me how' }).click();
  const guide = page.getByTestId('install-guide');
  await expect(guide).toHaveAttribute('data-device', 'desktop');
  await expect(guide).toContainText('Click the install icon at the right end of the address bar');
  await expect(page.getByTestId('install-arrow')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('install-desktop-steps.png') });
  await page.keyboard.press('Escape');
  await expect(guide).toBeHidden();

  // The browser offers its Install window: the button opens it, and a yes ends on "installed".
  await page.evaluate(() => {
    const e = new Event('beforeinstallprompt', { cancelable: true }) as Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };
    e.prompt = async () => {};
    e.userChoice = Promise.resolve({ outcome: 'accepted' });
    window.dispatchEvent(e);
  });
  await card.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(guide).toContainText('PTR is installed');
  await guide.getByText('Close', { exact: true }).click();
  await expect(card).toBeHidden();

  // Only on the dashboard, and never again in this browser after ✕.
  await page.reload();
  await expect(card).toBeVisible();
  await page.goto('/library');
  await expect(page.getByRole('heading').first()).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.goto('/');
  await card.getByRole('button', { name: 'Hide this' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: /^Expired/ })).toBeVisible();
  await expect(card).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('training captains are offered the install card, auditors are not', async ({ browser }) => {
  const tc = await pageAs(browser, TC);
  await tc.page.goto('/');
  await expect(tc.page.getByTestId('install-card')).toBeVisible();
  const a = await pageAs(browser, AUDITOR);
  await a.page.goto('/');
  await expect(a.page.getByRole('button', { name: 'Sign out' }).first()).toBeAttached();
  await expect(a.page.getByRole('heading').first()).toBeVisible();
  await expect(a.page.getByTestId('install-card')).toHaveCount(0);
});
