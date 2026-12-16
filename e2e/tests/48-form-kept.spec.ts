// A check form half filled in is kept on the iPad. The captain switches to another app, the iPad is turned off, or
// the app signs out after the idle time: Safari may throw the page away, and the app opens again on its first page.
// A banner there says what is not signed yet; Continue opens the form as it was left, signatures included, and it
// signs and files as usual. With no signal the same is true, behind the kit's PIN, and what is kept on the iPad is
// sealed: the answers cannot be read from the browser's storage.
import type { BrowserContext, Page } from '@playwright/test';
import { test, expect, ADMIN, TC, pageAs, pilotId, signIn, today, uniq, watchErrors } from '../lib';
import { officialPdf } from '../../server/test/helpers/official';

const ddmmyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;
async function scribble(page: Page, label: string) {
  const pad = page.getByLabel(label, { exact: true });
  await pad.scrollIntoViewIfNeeded();
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2); await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 15, box.y + box.height / 2 + (i % 2 ? 12 : -12));
  await page.mouse.up();
}
/** Safari throwing the page away: the page is closed, and the app is opened again on its first page. */
async function reopen(ctx: BrowserContext, at = '/') {
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto(at);
  return page;
}
/** Everything kept in the drafts store, as the browser holds it. */
const storedDrafts = (page: Page) => page.evaluate(() => new Promise<string>((res, rej) => {
  const r = indexedDB.open('pb-drafts');
  r.onerror = () => rej(r.error);
  r.onsuccess = () => {
    const q = r.result.transaction('drafts').objectStore('drafts').getAll();
    q.onsuccess = () => res(JSON.stringify(q.result.map((x: any) => ({ ...x, sealed: new TextDecoder().decode(x.sealed.ct) }))));
  };
}));

test('a check form half filled in comes back after the page is closed, signature included, and files as usual', async ({ browser }) => {
  test.setTimeout(90_000);
  const { page: first, api } = await pageAs(browser, TC);
  const ctx = first.context();
  const pid = await pilotId(api, 'Alex Gauthier');
  const b = await api.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;

  await first.setViewportSize({ width: 1180, height: 820 });
  await first.goto(`/pilots/${pid}/check`);
  await first.getByRole('combobox', { name: 'Form' }).selectOption({ label: 'Line check' });
  await first.getByRole('combobox', { name: 'Renews' }).selectOption(String(item.itemId));
  await first.getByLabel(/Aircraft type and registration/).fill('BE20 C-GKPT');
  await first.getByLabel(/^Route/).fill('CYWG-CYTH');
  for (const g of await first.getByRole('radiogroup', { name: /\*$/ }).all()) await g.getByRole('radio', { name: '3 – Standard' }).click();
  await scribble(first, 'Examiner signature');
  await first.waitForTimeout(1000); // kept a moment after the last change
  await first.close();

  // The app opens again on its first page: what is not signed yet is said there.
  const page = await reopen(ctx);
  const errors = watchErrors(page);
  const banner = page.getByTestId('draft-banner');
  await expect(banner).toContainText('Not signed yet: Line check for Alex Gauthier');
  // Kept sealed: nothing typed in can be read from the browser's storage.
  const raw = await storedDrafts(page);
  expect(raw).not.toContain('C-GKPT');
  expect(raw).not.toContain('Alex Gauthier');
  await banner.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByTestId('draft-restored')).toContainText('Your answers and signatures from');
  await expect(page.getByLabel(/Aircraft type and registration/)).toHaveValue('BE20 C-GKPT');
  await expect(page.getByLabel(/^Route/)).toHaveValue('CYWG-CYTH');
  await expect(page.getByRole('combobox', { name: 'Renews' })).toHaveValue(String(item.itemId));
  await expect(page.getByRole('radiogroup', { name: /\*$/ }).first().getByRole('radio', { name: '3 – Standard' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('draft-banner')).toHaveCount(0); // not on the form it is about

  // Signed with the kept signature: nothing to sign again.
  await page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(page.getByTestId('check-done')).toContainText('Waiting for approval');
  await page.getByRole('button', { name: 'Back to binder' }).click();
  await expect(page).toHaveURL(new RegExp(`/pilots/${pid}$`));
  await expect(page.getByTestId('draft-banner')).toHaveCount(0);
  await expect.poll(async () => JSON.parse(await storedDrafts(page))).toEqual([]);

  // Start again empties it.
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: 'Line check' });
  await page.getByLabel(/^Route/).fill('CYTH-CYWG');
  await page.waitForTimeout(1000);
  await page.reload();
  await expect(page.getByLabel(/^Route/)).toHaveValue('CYTH-CYWG');
  await page.getByRole('button', { name: 'Start again' }).click();
  await expect(page.getByRole('combobox', { name: 'Form' })).toHaveValue('');
  await expect.poll(async () => JSON.parse(await storedDrafts(page))).toEqual([]);
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Form' })).toHaveValue('');
  await expect(page.getByTestId('draft-restored')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('with no signal, a form half filled in comes back after the app is closed, behind the PIN', async ({ browser }) => {
  test.setTimeout(150_000);
  const name = uniq('E2E Kept Offline');
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const b = await admin.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'offline.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  expect(up.status).toBe(200);
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  const by = Object.fromEntries(tpl.fields.map((f: any) => [f.pdfName, f]));
  Object.assign(by.check_date, { label: 'Check date', required: true, dateStyle: 'dd/mm/yy', notFuture: true });
  Object.assign(by.passed, { label: 'Passed' }); Object.assign(by.failed, { label: 'Failed' });
  Object.assign(by.aircraft_type, { required: true });
  Object.assign(by.Signature57, { label: 'Examiner signature', signer: 'examiner', required: true });
  await admin.put(`/forms/templates/${up.body.id}`, { name, itemId: item.itemId, fields: tpl.fields });
  await admin.post(`/forms/templates/${up.body.id}/publish`);

  const { page: office } = await pageAs(browser, TC, undefined, { serviceWorkers: 'allow' });
  const ctx = office.context();
  await office.setViewportSize({ width: 1180, height: 820 });
  await office.goto('/offline');
  await expect(office.getByRole('checkbox', { name: new RegExp(name) })).toBeVisible();
  for (const c of await office.locator('fieldset', { hasText: 'Forms' }).first().getByRole('checkbox').all()) if (await c.isChecked()) await c.uncheck();
  await office.getByRole('checkbox', { name: new RegExp(name) }).check();
  await office.getByLabel('Find a pilot').fill('Alex G');
  await office.getByRole('checkbox', { name: 'Alex Gauthier' }).check();
  await office.getByLabel('Offline PIN', { exact: true }).fill('246810');
  await office.getByLabel('Offline PIN again').fill('246810');
  await office.getByRole('button', { name: 'Save 1 form for 1 pilot' }).click();
  await expect(office.getByTestId('kit-saved')).toContainText('Saved', { timeout: 40_000 });
  await expect(office.getByTestId('app-stored')).toHaveText('iPad ready');
  await office.close();

  // No signal: filled in halfway and signed, then the app is closed.
  await ctx.setOffline(true);
  let page = await reopen(ctx);
  await page.getByLabel('Offline PIN').fill('246810');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.getByRole('button', { name: /Alex Gauthier/ }).click();
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await expect(page.getByLabel('Check date', { exact: true })).toHaveValue(ddmmyy(today()));
  await page.getByLabel('Aircraft type', { exact: true }).fill('BE20');
  await page.getByRole('button', { name: 'Examiner signature', exact: true }).click();
  await scribble(page, 'Sign here');
  await page.getByRole('button', { name: 'Use this signature' }).click();
  await page.waitForTimeout(1000);
  await page.close();

  page = await reopen(ctx);
  const errors = watchErrors(page);
  await page.getByLabel('Offline PIN').fill('246810');
  await page.getByRole('button', { name: 'Unlock' }).click();
  const banner = page.getByTestId('draft-banner');
  await expect(banner).toContainText(`Not signed yet: ${name} for Alex Gauthier`);
  expect(await storedDrafts(page)).not.toContain('BE20');
  await banner.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByTestId('draft-restored')).toContainText('kept on this iPad');
  await expect(page.getByLabel('Aircraft type', { exact: true })).toHaveValue('BE20');
  await page.getByLabel('Passed', { exact: true }).check();
  // The signature is still in its box: Validate saves it to send, with nothing to sign again.
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  await expect(page.getByTestId('check-done')).toContainText('saved on this iPad');
  await page.getByRole('button', { name: 'Back to offline forms' }).click();
  await expect(page.getByTestId('outbox-row')).toContainText(name);
  await expect(page.getByTestId('draft-banner')).toHaveCount(0);
  expect(errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|Failed to load resource|net::/.test(e))).toEqual([]);
  await ctx.setOffline(false);
});
