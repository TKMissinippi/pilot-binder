// Check forms with no signal, the other way: nothing kept on the iPad. An examiner downloads the form for a pilot
// as a PDF (the pilot's details already in it), fills it in and signs it in any PDF app, and imports it later. The
// answers and the signature are read back into the usual form screen, Validate checks them, and the form is filed
// once, with when it was filled in and that it came from a downloaded PDF.
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { PDFDocument, PDFTextField, PDFCheckBox, rgb } from 'pdf-lib';
import { test, expect, ADMIN, TC, CHIEF, pageAs, pilotId, signIn, today, uniq, STATE } from '../lib';
import { officialPdf } from '../../server/test/helpers/official';

const ddmmyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;
const shot = async (page: Page, name: string) => {
  if (!process.env.PB_SHOTS) return;
  const dir = path.join(STATE, 'pdf-offline-shots'); fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
};

test('download a form as a PDF, fill it in and sign it in another app, import it, and it is filed once', async ({ browser }) => {
  test.setTimeout(150_000);
  const name = uniq('E2E PDF Check');
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const b = await admin.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'pdf-offline.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  expect(up.status).toBe(200);
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  const by = Object.fromEntries(tpl.fields.map((f: any) => [f.pdfName, f]));
  Object.assign(by.check_date, { label: 'Check date', required: true, dateStyle: 'dd/mm/yy', notFuture: true });
  Object.assign(by.passed, { label: 'Passed' }); Object.assign(by.failed, { label: 'Failed' });
  Object.assign(by.aircraft_type, { required: true });
  Object.assign(by.Signature57, { label: 'Examiner signature', signer: 'examiner', required: true });
  await admin.put(`/forms/templates/${up.body.id}`, { name, itemId: item.itemId, fields: tpl.fields });
  await admin.post(`/forms/templates/${up.body.id}/publish`);

  // With signal: download the form for Alex.
  const { page, errors } = await pageAs(browser, TC);
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await shot(page, '1-download');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('download-fillable').click()]);
  const file = await fs.promises.readFile((await dl.path())!);

  // In another app, with no signal: the pilot's name is there; fill in the rest and sign in the box.
  const doc = await PDFDocument.load(file);
  const form = doc.getForm();
  const meta = JSON.parse((form.getField('PTR_FORM') as PDFTextField).getText()!);
  expect(meta).toMatchObject({ p: pid, t: up.body.id });
  expect((form.getField(tpl.fields.find((f: any) => f.bind === 'pilot.name').key) as PDFTextField).getText()).toBe('Alex Gauthier');
  (form.getField(by.aircraft_type.key) as PDFTextField).setText('BE20');
  (form.getField(by.check_date.key) as PDFTextField).setText(ddmmyy(today()));
  (form.getField(by.passed.key) as PDFCheckBox).check();
  const sig = meta.places[by.Signature57.key];
  const pg = doc.getPage(sig.page);
  pg.drawSvgPath(`M 0 0 C ${sig.w * 0.2} ${sig.h * 0.6}, ${sig.w * 0.4} ${-sig.h * 0.4}, ${sig.w * 0.6} ${sig.h * 0.2} S ${sig.w * 0.8} ${sig.h * 0.4}, ${sig.w * 0.9} 0`,
    { x: sig.x + 4, y: sig.y + sig.h / 2, borderColor: rgb(0.05, 0.1, 0.4), borderWidth: 1.6 });
  const filled = path.join(STATE, `${name}.pdf`);
  await fs.promises.writeFile(filled, await doc.save());

  // Back with signal: import it from Offline forms. It opens Alex's check form with everything read back in.
  const chief = await signIn(CHIEF);
  const before = (await chief.get<any[]>('/approvals')).filter((r) => r.pilot_id === pid && r.item_id === item.itemId && r.form_submission_id);
  await page.goto('/offline');
  await page.getByRole('region', { name: 'Fill in a PDF instead' }).getByLabel('Import a filled-in PDF').setInputFiles(filled);
  await expect(page.getByTestId('imported')).toContainText('1 signature was read from it');
  await expect(page.getByRole('heading', { name: 'Check form: Alex Gauthier' })).toBeVisible();
  await expect(page.getByLabel('Aircraft type', { exact: true })).toHaveValue('BE20');
  await expect(page.getByLabel('Check date', { exact: true })).toHaveValue(ddmmyy(today()));
  await expect(page.getByLabel('Passed', { exact: true })).toBeChecked();
  await shot(page, '2-imported');
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  await expect(page.getByTestId('check-done')).toContainText('Signed. Waiting for approval.');
  await shot(page, '3-filed');

  const after = (await chief.get<any[]>('/approvals')).filter((r) => r.pilot_id === pid && r.item_id === item.itemId && r.form_submission_id);
  expect(after.length).toBe(before.length + 1);
  expect(after.find((r) => !before.some((x) => x.id === r.id))!.note).toMatch(/on a downloaded PDF/);

  // The same file imported again is not filed a second time.
  await page.goto(`/pilots/${pid}/check`);
  await page.getByLabel('Import a filled-in PDF').setInputFiles(filled);
  await expect(page.getByTestId('imported')).toBeVisible();
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  await expect(page.getByTestId('check-done')).toBeVisible();
  expect((await chief.get<any[]>('/approvals')).filter((r) => r.pilot_id === pid && r.item_id === item.itemId && r.form_submission_id).length).toBe(after.length);

  // A PDF that did not come from PTR is refused with what to do.
  await page.goto(`/pilots/${pid}/check`);
  await page.getByLabel('Import a filled-in PDF').setInputFiles({ name: 'other.pdf', mimeType: 'application/pdf', buffer: await officialPdf('Other') });
  await expect(page.getByTestId('import-error')).toContainText('not downloaded from PTR');
  expect(errors).toEqual([]);
});

test('on an iPad the form opens the share sheet (Save to Files, Acrobat) instead of a download', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const form = (await admin.get<any>('/forms/templates')).templates[0];
  const { page, errors } = await pageAs(browser, TC);
  // What an iPad's Safari offers: touch and sharing files. The share sheet itself is the iPad's, so it is noted here.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
    (navigator as any).canShare = (d: any) => !!d?.files;
    (navigator as any).share = async (d: any) => { (window as any).shared = { name: d.files[0].name, type: d.files[0].type, size: d.files[0].size }; };
  });
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: form.name });
  await page.getByTestId('download-fillable').click();
  await expect.poll(() => page.evaluate(() => (window as any).shared)).toMatchObject({ type: 'application/pdf', name: expect.stringContaining('Alex Gauthier') });
  expect((await page.evaluate(() => (window as any).shared)).size).toBeGreaterThan(1000);
  expect(errors).toEqual([]);
});
