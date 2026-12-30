// Admin tools > Binder layout: an admin puts the sections, and the items in each, in the company's order by dragging
// (mouse, and a finger on an iPad), with the arrow buttons or with the keyboard. Every pilot's binder follows: the
// list view and the flip-through view. The order goes back to the Training Master order at the end, so the files
// that run after this one see the binder as they expect.
import { devices } from '@playwright/test';
import { test, expect, ADMIN, pageAs, signIn, pilotId, BASE, TZ } from '../lib';

test.afterAll(async () => { await (await signIn(ADMIN)).post('/binder-layout/reset', {}); });

// What each row is, read from its grip ("Move section 03 Aeromedical", "Move Medical certificate").
const names = async (list: import('@playwright/test').Locator) => (await list.locator(':scope > li .layout-grip').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? '')))
  .map((t) => t.replace(/^Move (section )?/, ''));

test('drag, arrows and keys reorder sections and items; every binder shows the saved order and the audit log says so', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/admin-tools');
  await page.getByRole('region', { name: 'Training' }).getByRole('button', { name: /^Binder layout/ }).click();
  await expect(page.getByRole('heading', { name: 'Binder layout', exact: true })).toBeVisible();
  const sections = page.getByTestId('layout-sections');
  const before = await names(sections);
  expect(before[0]).toMatch(/^01 /);

  // Mouse: drag the third section's grip above the first.
  const third = sections.locator(':scope > li').nth(2);
  const grip = third.locator('.layout-grip');
  const g = (await grip.boundingBox())!;
  const top = (await sections.locator(':scope > li').first().boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  for (let y = g.y + g.height / 2; y >= top.y + 4; y -= 8) await page.mouse.move(g.x + g.width / 2, y);
  await page.mouse.up();
  const afterDrag = await names(sections);
  expect(afterDrag[0]).toBe(before[2]);
  expect(afterDrag.slice(1, 3)).toEqual(before.slice(0, 2));
  await expect(page.getByRole('region', { name: 'Unsaved layout' })).toBeVisible();

  // Keyboard: the grip of what is now second moves to the end with End, then back up one with the up arrow.
  const second = afterDrag[1];
  await sections.getByRole('button', { name: `Move section ${second}` }).focus();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowUp');
  const afterKeys = await names(sections);
  expect(afterKeys.at(-2)).toBe(second);
  await expect(sections.getByRole('button', { name: `Move section ${second}` })).toBeFocused();

  // Arrow buttons: items in the first section (now the dragged one). Pick the section, move its last item up.
  await sections.getByRole('button', { name: new RegExp(`^${afterDrag[0].slice(0, 2)} `) }).click();
  const items = page.getByTestId('layout-items');
  const itemsBefore = await names(items);
  test.skip(itemsBefore.length < 2, 'needs a section with two items');
  const last = itemsBefore.at(-1)!;
  await items.getByRole('button', { name: `Move ${last} up` }).click();
  const itemsAfter = await names(items);
  expect(itemsAfter.at(-2)).toBe(last);

  await page.getByTestId('layout-save').click();
  await expect(page.getByText(/^Saved\. Every binder now shows this order/)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Unsaved layout' })).toHaveCount(0);

  // The list view and the flip-through view of a pilot's binder follow the saved order.
  const pid = await pilotId(api, 'Riley Desjarlais');
  const layout = await api.get<any>('/binder-layout');
  const order = layout.sections.map((s: any) => s.num);
  const b = await api.get<any>(`/pilots/${pid}`);
  const shown = b.sections.map((s: any) => s.num);
  expect(shown).toEqual(order.filter((n: string) => shown.includes(n)));
  const book = await api.get<any>(`/pilots/${pid}/book`);
  const bookShown = book.sections.filter((s: any) => s.key !== 'archive').map((s: any) => s.num);
  expect(bookShown).toEqual(shown);
  for (const s of b.sections) {
    const want = layout.sections.find((x: any) => x.num === s.num).items.map((i: any) => i.name);
    const have = s.items.filter((i: any) => i.assignment === 'active').map((i: any) => i.name);
    expect(have, s.num).toEqual(want.filter((n: string) => have.includes(n)));
  }
  await page.goto(`/pilots/${pid}`);
  await expect(page.getByRole('navigation', { name: 'Binder sections' }).getByRole('button', { name: /^\d/ }).first()).toContainText(shown[0]);

  // The audit log, in words.
  const log = await api.get<any>('/audit?action=binder.layout_changed');
  const rows = Array.isArray(log) ? log : log.rows ?? log.entries ?? [];
  expect(JSON.stringify(rows)).toMatch(/changed the binder layout for every pilot/);
  expect(errors).toEqual([]);
});

test('on an iPad a finger drags a row by its grip, and the page does not scroll instead', async ({ browser }) => {
  const api = await signIn(ADMIN);
  await api.post('/binder-layout/reset', {});
  const ctx = await browser.newContext({ ...devices['iPad Pro 11'], baseURL: BASE, ignoreHTTPSErrors: true, serviceWorkers: 'block', timezoneId: TZ, storageState: await api.ctx.storageState(), extraHTTPHeaders: { 'x-forwarded-for': api.ip } });
  const page = await ctx.newPage();
  try {
    await page.goto('/binder-layout');
    const sections = page.getByTestId('layout-sections');
    await expect(sections.locator(':scope > li').first()).toBeVisible();
    const before = await names(sections);
    const g = (await sections.locator(':scope > li').nth(1).locator('.layout-grip').boundingBox())!;
    const target = (await sections.locator(':scope > li').nth(3).boundingBox())!;
    const x = g.x + g.width / 2;
    const cdp = await ctx.newCDPSession(page);
    const touch = (type: string, y: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] } as any);
    const scrollBefore = await page.evaluate(() => scrollY);
    await touch('touchStart', g.y + g.height / 2);
    for (let y = g.y + g.height / 2; y <= target.y + target.height - 4; y += 6) await touch('touchMove', y);
    await touch('touchEnd', 0);
    const after = await names(sections);
    expect(after.indexOf(before[1])).toBe(3);
    expect(await page.evaluate(() => scrollY)).toBe(scrollBefore);
  } finally { await ctx.close(); }
});
