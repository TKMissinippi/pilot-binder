// Check forms with no signal. A training captain saves a form and a pilot on their iPad (Offline forms), locked with
// a PIN. With no connection to the office the binder opens on those forms only: unlocked with the PIN, filled in on
// the real page and signed, then kept in the outbox. When the connection is back the form sends itself, is filed
// once, and waits in the approval queue with when it was signed and when it arrived.
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, ADMIN, TC, CHIEF, pageAs, pilotId, signIn, today, uniq, watchErrors, STATE } from '../lib';
import { officialPdf } from '../../server/test/helpers/official';

const ddmmyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;
// PB_SHOTS=1: screenshots for the review, in .state/offline-shots.
const shot = async (page: Page, name: string) => {
  if (!process.env.PB_SHOTS) return;
  const dir = path.join(STATE, 'offline-shots'); fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
};

test('save a form on the iPad, fill it in and sign it with no signal, and it sends itself when the signal is back', async ({ browser }) => {
  test.setTimeout(150_000);
  const name = uniq('E2E Offline Check');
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

  // At the office: save this form and Alex on the iPad, with a PIN.
  // The very first visit on this iPad, straight to Offline forms: that alone must store the app.
  const first = await pageAs(browser, TC, undefined, { serviceWorkers: 'allow' });
  let page = first.page;
  const ctx = page.context();
  await page.setViewportSize({ width: 1180, height: 820 });   // an iPad on its side
  await page.goto('/offline');
  await expect(page.getByRole('heading', { name: 'Offline forms' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: new RegExp(name) })).toBeVisible();
  const forms = page.locator('fieldset', { hasText: 'Forms' }).first().getByRole('checkbox');
  for (const c of await forms.all()) if (await c.isChecked()) await c.uncheck();
  await page.getByRole('checkbox', { name: new RegExp(name) }).check();
  await page.getByLabel('Find a pilot').fill('Alex G');
  await page.getByRole('checkbox', { name: 'Alex Gauthier' }).check();
  await page.getByLabel('Offline PIN', { exact: true }).fill('246810');
  await page.getByLabel('Offline PIN again').fill('246810');
  await shot(page, '1-save-on-this-ipad');
  await page.getByRole('button', { name: 'Save 1 form for 1 pilot' }).click();
  await expect(page.getByTestId('kit-saved')).toContainText('Saved', { timeout: 40_000 });
  await expect(page.getByTestId('app-stored')).toHaveText('iPad ready');
  await shot(page, '1b-saved');
  await expect(page.getByRole('region', { name: 'Saved on this iPad' })).toContainText('1 form for 1 pilot');

  // No signal at all: the app is closed, the network is off (not one file can be fetched), and the app is opened again.
  await page.close();
  await ctx.setOffline(true);
  page = await ctx.newPage();
  await page.setViewportSize({ width: 1180, height: 820 });
  const errors = watchErrors(page);
  await page.goto('/');
  await expect(page.getByTestId('offline-bar')).toContainText('No signal');
  await page.getByLabel('Offline PIN').fill('111111');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByRole('alert')).toContainText('That is not the offline PIN. 9 tries left.');
  await page.getByLabel('Offline PIN').fill('246810');
  await shot(page, '2-no-signal-unlock');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.getByRole('button', { name: /Alex Gauthier/ }).click();

  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await expect(page.getByRole('img', { name: 'Form, page 1' })).toBeVisible();
  await expect(page.getByLabel('Name of pilot', { exact: true })).toHaveValue('Alex Gauthier');
  await expect(page.getByLabel('Check date', { exact: true })).toHaveValue(ddmmyy(today()));
  await page.getByLabel('Aircraft type', { exact: true }).fill('BE20');
  await page.getByLabel('Passed', { exact: true }).check();
  await expect(page.getByText('New expiry: worked out by the office when the form is sent')).toBeVisible();
  await page.getByRole('button', { name: 'Examiner signature', exact: true }).click();
  const pad = page.getByLabel('Sign here');
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2); await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 15, box.y + box.height / 2 + (i % 2 ? 12 : -12));
  await page.mouse.up();
  await page.getByRole('button', { name: 'Use this signature' }).click();
  await shot(page, '3-filled-in-with-no-signal');
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  await expect(page.getByTestId('check-done')).toContainText('saved on this iPad');
  await shot(page, '4-saved-to-send-later');
  await page.getByRole('button', { name: 'Back to offline forms' }).click();
  await expect(page.getByTestId('outbox-row')).toContainText(name);
  await shot(page, '5-waiting-to-send');

  // Not filed yet.
  const chief = await signIn(CHIEF);
  const before = (await chief.get<any[]>('/approvals')).filter((r) => r.pilot_id === pid && r.item_id === item.itemId && r.form_submission_id);

  // The signal is back: the binder opens as usual and the form sends itself.
  // Nothing to press: the app notices the signal by itself.
  await ctx.setOffline(false);
  await expect(page.getByTestId('outbox-sent')).toContainText(`${name} for Alex Gauthier`, { timeout: 20_000 });
  await expect(page.getByTestId('outbox-sent')).toContainText('Waiting in the approval queue');
  await shot(page, '6-sent-when-back-online');
  const after = (await chief.get<any[]>('/approvals')).filter((r) => r.pilot_id === pid && r.item_id === item.itemId && r.form_submission_id);
  expect(after.length).toBe(before.length + 1);
  expect(errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|Failed to load resource|net::/.test(e))).toEqual([]);
});
