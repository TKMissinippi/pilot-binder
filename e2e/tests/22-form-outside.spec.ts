// A three-step form in the browser: the examiner signs step 1; the pilot the form is about signs step 2 in their own
// phone app (Forms to sign); an outside person (here a made-up inspector) signs step 3 in person on the examiner's
// tablet, with the examiner recorded as witness. The form files itself; an outside signature never approves, so
// the record waits for a second person. The emailed link is off without a signing address, which this test server does
// not have: server/test/formflow.test.ts covers it, and the page for a dead link is checked here.
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, ADMIN, BASE, STATE, TC, freshIp, pageAs, pilotEmail, pilotId, today, uniq, pickForm, uploadForm, formTab } from '../lib';
import { fillablePdf } from '../../server/test/helpers/fillable';
import type { Page } from '@playwright/test';

const pilotBuilt = fs.existsSync(path.resolve(STATE, '..', '..', 'pilot', 'dist', 'index.html'));

async function sign(page: Page, label: string) {
  const pad = page.getByLabel(label);
  await pad.scrollIntoViewIfNeeded();
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 15, box.y + box.height / 2 + (i % 2 ? 12 : -12));
  await page.mouse.up();
}

test('examiner, then the pilot in their app, then an outside person in person: the form files itself', async ({ browser }) => {
  test.skip(!pilotBuilt, 'phone app not built');
  test.setTimeout(150_000);
  const name = uniq('E2E outside PPC');
  const admin = await pageAs(browser, ADMIN);
  const pid = await pilotId(admin.api, 'Alex Gauthier');   // pilot9@demo.local
  const b = await admin.api.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;

  // Admin: step 2 is the candidate's, in their app; step 3 an outside person's.
  await admin.page.goto('/forms');
  await uploadForm(admin.page, { name: 'outside.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await fillablePdf({ title: name })) });
  await expect(admin.page.getByRole('heading', { name })).toBeVisible({ timeout: 20_000 });
  await formTab(admin.page, 'Details and signing');
  const steps = admin.page.getByRole('region', { name: 'Sign-off steps' });
  await steps.getByRole('button', { name: 'Add a step' }).click();
  const s2 = steps.getByRole('group', { name: 'Step 2' });
  await s2.getByRole('textbox').fill('Pilot acknowledgement');
  await s2.getByLabel('The pilot, in their app').check();
  await steps.getByRole('button', { name: 'Add a step' }).click();
  const s3 = steps.getByRole('group', { name: 'Step 3' });
  await s3.getByRole('textbox').fill('Inspector');
  await s3.getByLabel('Someone without a login').check();
  await formTab(admin.page, 'Details and signing');
  await admin.page.getByLabel('Renews when passed').selectOption(String(item.itemId));
  await formTab(admin.page, 'Layout');
  await admin.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(admin.page.getByText(/^Saved\./)).toBeVisible();
  await admin.page.getByRole('button', { name: 'Publish' }).click();
  await expect(admin.page.getByText(/Published as version 1/)).toBeVisible();

  // Examiner: step 1.
  const tc = await pageAs(browser, TC);
  await tc.page.goto(`/pilots/${pid}/check`);
  await pickForm(tc.page, name);
  // This test fills the form as a list; filling on the page itself is 27-form-on-page.
  await tc.page.getByRole('button', { name: 'Fill in as a list' }).click();
  await expect(tc.page.getByLabel('Sign-off steps')).toContainText('Pilot acknowledgement');
  await tc.page.getByLabel(/Aircraft type and registration/).fill('BE20 C-DEMO');
  await tc.page.getByLabel('Seat').selectOption('Left (PIC)');
  // The Pass / Fail radio buttons of the PDF are a pair of tick boxes that clear each other.
  await tc.page.getByRole('checkbox', { name: 'Overall result: Pass' }).check();
  await sign(tc.page, 'Examiner signature');
  await sign(tc.page, 'Candidate signature');
  await tc.page.getByRole('button', { name: 'Sign and send to Pilot acknowledgement' }).click();
  await expect(tc.page.locator('.flash.ok')).toContainText('Now with Pilot acknowledgement');

  // The pilot, on their phone: Forms to sign, read it, sign.
  const pilot = await pageAs(browser, pilotEmail(9));
  await pilot.page.setViewportSize({ width: 390, height: 844 });
  // The reminder opens the form itself.
  await pilot.page.goto('/pilot/alerts');
  await pilot.page.getByText(`Please sign: ${name}`).click();
  await expect(pilot.page).toHaveURL(/\/pilot\/sign\/\d+$/);
  await pilot.page.goto('/pilot/');
  const list = pilot.page.getByTestId('todo');
  await expect(list).toContainText(name);
  await list.getByRole('button', { name: new RegExp(name) }).click();
  await expect(pilot.page.getByRole('heading', { name })).toBeVisible();
  await expect(pilot.page.getByLabel(/Aircraft type and registration/)).toHaveValue('BE20 C-DEMO');
  await expect(pilot.page.getByLabel(/Aircraft type and registration/)).not.toBeEditable();
  // Not signed yet: said beside the button.
  await pilot.page.getByRole('button', { name: 'Sign and send to Inspector' }).click();
  await expect(pilot.page.getByRole('alert')).toBeInViewport();
  await sign(pilot.page, 'Your signature');
  // Turning the phone sideways and back keeps the signature (it used to be wiped).
  await pilot.page.setViewportSize({ width: 844, height: 390 });
  await pilot.page.waitForTimeout(300);
  await pilot.page.setViewportSize({ width: 390, height: 844 });
  await pilot.page.waitForTimeout(300);
  await pilot.page.getByRole('button', { name: 'Sign and send to Inspector' }).click();
  await expect(pilot.page.getByRole('status')).toContainText('The form now goes to Inspector.');
  await pilot.page.getByRole('button', { name: 'Done' }).click();
  await expect(pilot.page.getByTestId('todo')).not.toContainText(name);
  // The pilot cannot open the completed paperwork later (pilots do not see their own documents by default).

  // Examiner: the outside person signs here, in person.
  await tc.page.goto('/signing');
  const row = tc.page.getByRole('table', { name: 'Waiting for you' }).getByRole('row', { name: new RegExp(name) });
  await expect(row).toContainText('Signed by someone without a login');
  await row.getByRole('link', { name }).click();
  await expect(tc.page.getByLabel('Sign-off steps')).toContainText('Alex Gauthier, ');
  const out = tc.page.getByRole('region', { name: 'Outside signer' });
  await expect(out.getByRole('button')).toHaveText(['Sign in person']);   // no emailed link is offered
  await out.getByRole('button', { name: 'Sign in person' }).click();
  await tc.page.getByLabel('Name of the person signing').fill('Jo Inspector');
  await tc.page.getByLabel(/^Email/).fill('jo@inspect.example');
  await sign(tc.page, "Outside person's signature");
  await tc.page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(tc.page.locator('.flash.ok')).toContainText('Signed. Waiting for approval.');

  // Filed, pending approval; the note names all three signers.
  const rec = (await admin.api.get<any[]>(`/pilots/${pid}/items/${item.itemId}/history`)).find((r) => r.note?.startsWith(name))!;
  expect(rec).toMatchObject({ status: 'pending', completed_on: today() });
  expect(rec.note).toMatch(/Alex Gauthier \(Pilot acknowledgement\)/);
  expect(rec.note).toMatch(/Jo Inspector \(Inspector\)/);
  expect((await pilot.api.call('GET', `/documents/${rec.document_id}`)).status).toBe(403);
  expect(admin.errors).toEqual([]);
  expect(tc.errors).toEqual([]);
  expect(pilot.errors).toEqual([]);
});

test('a signing link that no longer works says so, without an account', async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, timezoneId: 'America/Winnipeg', serviceWorkers: 'block', extraHTTPHeaders: { 'x-forwarded-for': freshIp() } });
  const page = await ctx.newPage();
  await page.goto(`/outside-sign#${'x'.repeat(43)}`);
  await expect(page.getByRole('heading', { name: 'Link not working' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Ask the person who sent it to have you sign in person.');
  await page.goto('/outside-sign');
  await expect(page.getByRole('alert')).toContainText('This signing link does not work.');
  // A link cut short when copied: the same plain message, not "Some fields are not valid."
  await page.goto('/outside-sign#abc123');
  await expect(page.getByRole('alert')).toContainText('This signing link does not work.');
  await expect(page.getByText(/fields are not valid/)).toHaveCount(0);
  await ctx.close();
});
