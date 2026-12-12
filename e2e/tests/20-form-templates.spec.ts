// The form wizard, end to end in the browser: an admin uploads a made-up fillable PDF form (with scripts, which
// are stripped), names a field, picks the binder item it renews and publishes it. A training captain then fills
// it for a pilot: the pilot's name and today's date fill themselves in, and the form's own date and result are
// what gets filed, with the new expiry worked out from the item's rules and shown before signing. Signing locks
// the form (flattened, a signing record page added), files it in the binder and enters the record for approval.
import { PDFDocument } from 'pdf-lib';
import { test, expect, ADMIN, CHIEF, TC, pageAs, pilotId, signIn, today, fmt, uniq, showBoxList } from '../lib';
import { fillablePdf } from '../../server/test/helpers/fillable';
import type { Page } from '@playwright/test';

async function sign(page: Page, label: string) {
  const pad = page.getByLabel(label);
  await pad.scrollIntoViewIfNeeded();
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 15, box.y + box.height / 2 + (i % 2 ? 12 : -12));
  await page.mouse.up();
}

test('upload a fillable PDF form, publish it, fill and sign it for a pilot; it files itself with the right expiry', async ({ browser }) => {
  test.setTimeout(120_000);
  const name = uniq('E2E PPC form');
  const admin = await pageAs(browser, ADMIN);
  await showBoxList(admin.page);
  const pid = await pilotId(admin.api, 'Alex Gauthier');
  const b = await admin.api.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;

  // Admin: upload, check what was read, fix a label, pick the item, publish.
  await admin.page.goto('/forms');
  await admin.page.getByLabel('Blank form (PDF)').setInputFiles({ name: 'blank ppc.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await fillablePdf({ title: name })) });
  await expect(admin.page.getByRole('heading', { name })).toBeVisible({ timeout: 20_000 });
  await expect(admin.page.getByRole('img', { name: 'Blank form, page 1' })).toBeVisible();
  await expect(admin.page.getByRole('button', { name: 'Place of Candidate name' })).toBeVisible();
  await admin.page.getByRole('group', { name: /Briefing ok/i }).getByLabel('Label').fill('Briefing complete');
  await admin.page.getByLabel(/Renews this binder item/).selectOption(String(item.itemId));
  await admin.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(admin.page.getByText(/^Saved\./)).toBeVisible();
  await admin.page.getByRole('button', { name: 'Publish' }).click();
  await expect(admin.page.getByText(/Published as version 1/)).toBeVisible();
  // The blank form kept nothing that runs.
  const tpl = (await admin.api.get('/forms/templates')).templates.find((t: any) => t.name === name);
  expect(tpl).toMatchObject({ version: 1, fromPdf: true, item_id: item.itemId });

  // Training captain: fill it for the pilot.
  const expected = (await admin.api.post('/records/preview', { pilotId: pid, itemId: item.itemId, completedOn: today() })).expiresOn as string;
  const { page, errors } = await pageAs(browser, TC);
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  // This test fills the form as a list; filling on the page itself is 27-form-on-page.
  await page.getByRole('button', { name: 'Fill in as a list' }).click();
  await expect(page.getByLabel('Candidate name')).toHaveValue('Alex Gauthier');
  await expect(page.getByLabel('Date of check')).toHaveValue(today());
  // The form has its own date and result questions, so there is no second date box or pass chip to fill in.
  await expect(page.getByRole('radio', { name: 'Pass', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Date', { exact: true })).toHaveCount(0);
  await page.getByLabel(/Aircraft type and registration/).fill('BE20 C-DEMO');
  await page.getByLabel('Seat').selectOption('Left (PIC)');
  await page.getByLabel('Briefing complete').check();
  // The Pass / Fail radio buttons of the PDF are a pair of tick boxes that clear each other.
  await page.getByRole('checkbox', { name: 'Overall result: Pass' }).check();
  await page.getByLabel('Examiner comments').fill('Made-up check for the test.');
  const filed = page.getByRole('region', { name: 'What gets filed' });
  await expect(filed).toContainText('Pilot: Alex Gauthier');
  await expect(filed).toContainText(`Date of the check: ${fmt(today())} (from “Date of check”)`);
  await expect(filed).toContainText('Result: Pass (from the form\'s own boxes)');
  await expect(filed).toContainText(`Renews: ${item.name}`);
  await expect(filed).toContainText(`New expiry: ${fmt(expected)}`);

  // Both signatures are needed on this form; a missing one says so.
  await page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(page.getByRole('alert')).toHaveText('Sign in the examiner box first.');
  await sign(page, 'Examiner signature');
  await page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(page.getByRole('alert')).toHaveText("This form needs Alex Gauthier's signature too.");
  await sign(page, 'Candidate signature');
  await page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(page.locator('.flash.ok')).toContainText(`Signed and locked. The PDF is filed in the binder under ${item.name}, with a new expiry of ${fmt(expected)}.`);

  // The record waits for someone else, with the right date, expiry and the locked PDF.
  const chief = await signIn(CHIEF);
  const rec = (await chief.get<any[]>('/approvals')).find((r) => r.pilot_id === pid && r.item_id === item.itemId && r.form_submission_id && r.note?.startsWith(name))!;
  expect(rec).toMatchObject({ completed_on: today(), expires_on: expected });
  const pdf = (await chief.call('GET', `/documents/${rec.document_id}`)).body as Buffer;
  const doc = await PDFDocument.load(pdf);
  expect(doc.getPageCount()).toBe(2);
  expect(doc.getForm().getFields()).toHaveLength(0);
  expect(pdf.toString('latin1')).not.toMatch(/\/JavaScript|\/OpenAction/);
  await page.getByRole('button', { name: 'Back to binder' }).click();
  await page.getByRole('tab', { name: 'Check forms' }).click();
  await expect(page.locator('tr', { hasText: name })).toContainText('Pass');
  expect(errors).toEqual([]);
  expect(admin.errors).toEqual([]);
});
