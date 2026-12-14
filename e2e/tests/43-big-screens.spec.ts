// On a big monitor the whole app is shown larger (CSS zoom in styles.css), so pages don't sit small in one corner.
// The menu still fits the screen, settings-style pages use the width, and a form box dragged with the mouse stays
// under the pointer (pointer positions come in screen pixels, the page's sizes in page pixels).
import { test, expect, ADMIN, pageAs, signIn, uniq } from '../lib';
import { officialPdf } from '../../server/test/helpers/official';

test('a 2500-pixel monitor shows the app larger, and form boxes still follow the mouse', async ({ browser }) => {
  test.setTimeout(90_000);
  const name = uniq('E2E Big screen form');
  const admin = await signIn(ADMIN);
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'big.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });

  const { page, errors } = await pageAs(browser, ADMIN);
  await page.setViewportSize({ width: 2504, height: 1309 });
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Admin settings' })).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).zoom)).toBe('1.3');
  // The menu is exactly one screen tall: Sign out is on screen and the page doesn't scroll for nothing.
  const out = await page.locator('.nav .foot button', { hasText: 'Sign out' }).boundingBox();
  expect(out!.y + out!.height).toBeLessThanOrEqual(1309);
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(1309 + 2);
  // The settings panel is wider than its old 760-pixel limit.
  const panel = await page.locator('.set-panel').first().boundingBox();
  expect(panel!.width).toBeGreaterThan(760 * 1.3);

  // A laptop is unchanged.
  await page.setViewportSize({ width: 1400, height: 900 });
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).zoom)).toBe('1');
  await page.setViewportSize({ width: 2504, height: 1309 });

  // Drag a box 130 screen pixels right with the mouse: it moves 130 screen pixels, not 130 x 1.3.
  await page.goto(`/forms/${up.body.id}`);
  const box = page.getByRole('button', { name: 'Place of Registration' });
  await box.click();
  await page.getByRole('button', { name: 'Move or add boxes' }).click();
  const sheet = page.locator('.form-preview').first();
  const rel = async () => { const b = (await box.boundingBox())!, s = (await sheet.boundingBox())!; return { x: b.x - s.x, y: b.y - s.y }; };
  const before = await rel();
  const at = (await box.boundingBox())!;
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(at.x + at.width / 2 + i * 13, at.y + at.height / 2);
  await page.mouse.up();
  // Measured from the page's corner, in case the view scrolled while the box was picked.
  const after = await rel();
  expect(Math.abs(after.x - (before.x + 130))).toBeLessThan(4);
  expect(Math.abs(after.y - before.y)).toBeLessThan(4);
  expect(errors).toEqual([]);
});
