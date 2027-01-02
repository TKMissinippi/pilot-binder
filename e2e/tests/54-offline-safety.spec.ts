// What a lost or forgotten iPad gives away: nothing. The check forms and pilots an examiner saves for use with no
// signal are unreadable in the browser's storage, lock themselves when the iPad has been asleep, and are removed
// after 14 days and after ten wrong PINs. (33-offline-forms is the same kit used as intended.)
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { test, expect, ADMIN, TC, pageAs, signIn, uniq } from '../lib';

const PIN = '246810', DAY = 86_400_000;

/** Everything the kit keeps in the browser, as anyone with the iPad's storage would see it. */
const stored = (page: Page) => page.evaluate(() => new Promise<{ meta: number; sealed: number; text: string }>((res, rej) => {
  const r = indexedDB.open('pb-offline');
  r.onerror = () => rej(r.error);
  r.onsuccess = () => {
    const t = r.result.transaction(['meta', 'sealed', 'outbox']);
    const all = (['meta', 'sealed', 'outbox'] as const).map((s) => t.objectStore(s).getAll());
    t.oncomplete = () => {
      r.result.close();
      const bytes = (v: unknown): unknown => (v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? new TextDecoder().decode(v as ArrayBuffer) : v && typeof v === 'object' ? Object.values(v).map(bytes) : v);
      res({ meta: all[0].result.length, sealed: all[1].result.length, text: JSON.stringify(all.map((q) => bytes(q.result))) });
    };
  };
}));

/** One form and Alex Gauthier saved on the iPad, then the app closed and the signal gone. */
async function savedKit(browser: Browser) {
  const name = uniq('E2E Lost iPad');
  const admin = await signIn(ADMIN);
  const made = await admin.post('/forms/templates', { name, itemId: null, fields: [{ key: 'remarks', label: 'Remarks', type: 'text', required: false }] });
  await admin.post(`/forms/templates/${made.id}/publish`);
  const { page } = await pageAs(browser, TC, undefined, { serviceWorkers: 'allow' });
  const ctx = page.context();
  await page.goto('/offline');
  const mine = page.getByRole('checkbox', { name: new RegExp(name) });
  await expect(mine).toBeVisible();
  for (const c of await page.locator('fieldset', { hasText: 'Forms' }).first().getByRole('checkbox').all()) if (await c.isChecked()) await c.uncheck();
  await mine.check();
  await page.getByLabel('Find a pilot').fill('Alex G');
  await page.getByRole('checkbox', { name: 'Alex Gauthier' }).check();
  await page.getByLabel('Offline PIN', { exact: true }).fill(PIN);
  await page.getByLabel('Offline PIN again').fill(PIN);
  await page.getByRole('button', { name: 'Save 1 form for 1 pilot' }).click();
  await expect(page.getByTestId('kit-saved')).toContainText('Saved', { timeout: 40_000 });
  await expect(page.getByTestId('app-stored')).toHaveText('iPad ready', { timeout: 35_000 });
  const kept = await stored(page);
  await page.close();
  await ctx.setOffline(true);
  return { ctx, name, kept };
}
async function open(ctx: BrowserContext, daysLater = 0) {
  const page = await ctx.newPage();
  await page.clock.install({ time: Date.now() + daysLater * DAY });
  await page.goto('/');
  return page;
}
async function pin(page: Page, value: string) {
  await page.getByLabel('Offline PIN').fill(value);
  await page.getByRole('button', { name: 'Unlock' }).click();
}

test('forms saved on an iPad are sealed, lock after it was asleep, and are removed after 14 days', async ({ browser }) => {
  test.setTimeout(120_000);
  const { ctx, name, kept } = await savedKit(browser);
  expect(kept.sealed).toBeGreaterThan(0);
  for (const secret of ['Gauthier', name, 'Remarks', PIN]) expect(kept.text).not.toContain(secret);

  const page = await open(ctx);
  await pin(page, PIN);
  const alex = page.getByRole('button', { name: /Alex Gauthier/ });
  await expect(alex).toBeVisible();
  // Asleep overnight: the time has moved on but no timer ran. The first tap asks for the PIN again.
  await page.clock.setSystemTime(Date.now() + 9 * 3_600_000);
  await alex.click();
  await expect(page.getByLabel('Offline PIN')).toBeVisible();
  await expect(alex).toHaveCount(0);
  await page.close();

  // Day 13: still there. Day 15: gone, just by opening the app.
  const day13 = await open(ctx, 13);
  await expect(day13.getByLabel('Offline PIN')).toBeVisible();
  await day13.close();
  const day15 = await open(ctx, 15);
  await expect.poll(async () => { const s = await stored(day15); return [s.meta, s.sealed]; }).toEqual([0, 0]);
  await expect(day15.getByLabel('Offline PIN')).toHaveCount(0);
  await ctx.close();
});

test('ten wrong PINs remove the forms saved on an iPad', async ({ browser }) => {
  test.setTimeout(120_000);
  const { ctx } = await savedKit(browser);
  const page = await open(ctx);
  for (let left = 9; left >= 1; left--) {
    await pin(page, '111111');
    await expect(page.getByRole('alert')).toContainText(`${left} ${left === 1 ? 'try' : 'tries'} left.`);
  }
  await pin(page, '111111');
  await expect.poll(async () => { const s = await stored(page); return [s.meta, s.sealed]; }).toEqual([0, 0]);
  await ctx.close();
});
