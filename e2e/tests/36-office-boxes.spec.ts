// Office boxes: the boxes at the foot of a form that the office fills in when it files it ("Record entered into
// training records. Initials ... Dated ..."). The training captain's tablet leaves them out; the admin who approves
// the form fills them in right on the page in the approval queue (an iPad here), with the date and their initials
// already in, and the filed form has them printed in their boxes.
import { test, expect, ADMIN, TC, pageAs, pilotId, signIn, today, uniq, showBoxList } from '../lib';
import { officialPdf } from '../../server/test/helpers/official';

const shot = (n: string) => (process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/${n}.png` : test.info().outputPath(`${n}.png`));
const ddmmyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('the admin fills in the office boxes on the form in the approval queue, then it is filed with them', async ({ browser }) => {
  test.setTimeout(120_000);
  const name = uniq('E2E Office Boxes');
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const b = await admin.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;

  // The form is read from its PDF: the two office boxes at its foot are found and left for the office.
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'office.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  expect(up.status).toBe(200);
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  const by = Object.fromEntries(tpl.fields.map((f: any) => [f.pdfName, f]));
  expect(by.ptr_initials).toMatchObject({ step: 5, bind: 'approver.initials' });
  expect(by.ptr_dated).toMatchObject({ step: 5, bind: 'today' });
  by.ptr_initials.label = 'Entered in PTR: initials'; by.ptr_dated.label = 'Entered in PTR: date';
  by.Signature57.label = 'Examiner signature';
  await admin.put(`/forms/templates/${up.body.id}`, { name, itemId: item.itemId, fields: tpl.fields });

  // In the form editor, the box says who fills it in.
  const ed = await pageAs(browser, ADMIN);
  await showBoxList(ed.page);
  await ed.page.setViewportSize({ width: 1180, height: 820 });
  await ed.page.goto(`/forms/${up.body.id}`);
  const row = ed.page.getByRole('group', { name: /Entered in PTR: initials/ });
  await expect(row.getByLabel('Filled in by')).toHaveValue('5');
  await expect(row.getByTestId('office-note')).toContainText('with their initials filled in for them');
  await row.scrollIntoViewIfNeeded();
  await row.screenshot({ path: shot('1-form-editor-office-box') });
  await ed.page.close();
  await admin.post(`/forms/templates/${up.body.id}/publish`);

  // The training captain fills in and signs it (here straight through the server, as the tablet does).
  const tc = await signIn(TC);
  const t = (await tc.get('/forms/templates')).templates.find((x: any) => x.name === name);
  const sent = await tc.call('POST', '/forms/submissions', { templateId: t.id, version: t.version, pilotId: pid,
    data: { [by.name_of_pilot.key]: 'Alex Gauthier', [by.check_date.key]: today(), [by.aircraft_type.key]: 'BE20', [by.registration.key]: 'C-GMSA', [by.row1_mark.key]: 'S', [by.passed.key]: true, [by.Signature57.key]: true },
    examinerSignature: SIG });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);

  // The admin, on an iPad on its side: the form as sent, with the office boxes highlighted and already filled in.
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto('/approvals');
  // The newest of this pilot's rows for the item (earlier tests leave forms of their own in the queue).
  await page.getByRole('button', { name: new RegExp(`Alex Gauthier · ${item.name}`) }).last().click();
  const onPage = page.getByTestId('office-on-page');
  await expect(onPage.getByRole('img', { name: 'Form, page 1' })).toBeVisible();
  const initials = onPage.getByLabel('Entered in PTR: initials', { exact: true });
  const dated = onPage.getByLabel('Entered in PTR: date', { exact: true });
  await expect(initials).toHaveValue(/^[A-Z]{1,4}$/);
  await expect(dated).toHaveValue(ddmmyy(today()));
  // A mistake is shown on its box, and nothing is approved.
  await initials.fill('A1');
  await page.getByRole('button', { name: 'Fill in and approve' }).click();
  await expect(page.getByTestId('office-boxes').getByRole('alert')).toContainText('Entered in PTR: initials');
  await initials.fill('TK');
  // Pictures for the review: the foot of the form, with the office boxes, in the middle of the form's own scroller.
  const centre = () => initials.evaluate((el) => { el.scrollIntoView({ block: 'center' }); window.scrollBy(0, 0); });
  await centre(); await page.waitForTimeout(400);
  await page.screenshot({ path: shot('2-ipad-approval-queue-office-boxes'), fullPage: true });
  // iPad upright too.
  await page.setViewportSize({ width: 820, height: 1180 });
  await centre(); await page.waitForTimeout(400);
  await page.screenshot({ path: shot('3-ipad-portrait-office-boxes'), fullPage: true });
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.getByRole('button', { name: 'Fill in and approve' }).click();
  await expect(page.locator('.flash.ok, .flash').first()).toContainText('The office boxes are printed on the filed form');
  expect(errors).toEqual([]);

  // The filed form has them, and the audit log says who filled in what.
  const hist = await admin.get<any[]>(`/pilots/${pid}/items/${item.itemId}/history`);
  const rec = hist[hist.length - 1];
  expect(rec.status).toBe('approved');
  const pdf = (await admin.call('GET', `/documents/${rec.document_id}`)).body as Buffer;
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  if (process.env.SHOT_DIR) (await import('node:fs')).writeFileSync(`${process.env.SHOT_DIR}/4-filed-form.pdf`, pdf);
  const log = await admin.get<any[]>('/audit?action=form.office_filled');
  expect(log[0].text).toMatch(/filled in the office boxes/);
  expect(JSON.stringify(log[0].details)).toContain('TK');
});
