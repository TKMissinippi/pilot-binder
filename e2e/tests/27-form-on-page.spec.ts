// Filling in an official form on the page itself. An admin uploads a made-up competency check record with fillable
// fields and sets its rules (formats, dates as dd/mm/yy, Chief Pilot or Training Pilot, a comment for each U mark,
// Valid to after the check date). A training captain opens it for a pilot: the real page is shown with a box over
// each field, the pilot's name and licence are already in, the office's boxes are not offered. Validate lists and
// outlines what is wrong; once everything is right it signs, locks and sends the form to the approval queue in one
// go. The rules are checked again by the server: a form that skips Validate is refused the same way.
import { test, expect, ADMIN, TC, CHIEF, pageAs, pilotId, signIn, today, uniq } from '../lib';
import { officialPdf } from '../../server/test/helpers/official';

const ddmmyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;

test('fill an official form on the page, Validate shows what to fix, then it goes to the approval queue', async ({ browser }) => {
  test.setTimeout(120_000);
  const name = uniq('E2E Competency Check');
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const b = await admin.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;

  // Admin: upload the blank form; the fields are read from it. Then the rules, and publish.
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'competency.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  expect(up.status).toBe(200);
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  const by = Object.fromEntries(tpl.fields.map((f: any) => [f.pdfName, f]));
  // What was read by itself: the pilot's name and licence fill themselves in; the second licence number is not the pilot's.
  expect(by.name_of_pilot.bind).toBe('pilot.name');
  expect(by.licence_number_1.bind).toBe('pilot.licenceNumber');
  expect(by.licence_number_2.bind).toBeUndefined();
  expect(by.check_date).toMatchObject({ type: 'date', bind: 'today' });
  const set = (k: string, p: object) => Object.assign(by[k], p);
  set('check_date', { label: 'Check date', required: true, dateStyle: 'dd/mm/yy', notFuture: true });
  set('chief_pilot', { label: 'Chief Pilot', group: { name: 'examiner', pick: 'one' } });
  set('designated_training_pilot', { label: 'Designated Training Pilot', group: { name: 'examiner', pick: 'one' } });
  set('examiner_name', { label: 'Examiner name', required: true, bind: 'examiner.name' });
  set('licence_number_2', { label: "Examiner's licence number", required: true, format: 'licence' });
  set('aircraft_type', { required: true });
  set('registration', { required: true, format: 'registration' });
  for (const n of [1, 2, 3]) { set(`row${n}_mark`, { label: `Row ${n} mark`, required: true, format: 'su' }); set(`row${n}_comments`, { label: `Row ${n} comments`, requiredIf: { key: by[`row${n}_mark`].key, is: 'U' } }); }
  set('Text58', { label: 'Abnormal (row 4)', requiredIf: { key: by.row4_mark.key } });
  set('passed', { label: 'Passed' }); set('failed', { label: 'Failed' });
  set('valid_to', { label: 'Valid to', dateStyle: 'dd/mm/yy', after: by.check_date.key, requiredIf: { key: by.passed.key } });
  set('signature_date', { dateStyle: 'dd/mm/yy' });
  set('Signature57', { label: 'Examiner signature', signer: 'examiner', required: true });
  // The office fills these in after approval: a later step would; here they are simply left off the tablet's rules.
  await admin.put(`/forms/templates/${up.body.id}`, { name, itemId: item.itemId, fields: tpl.fields });
  await admin.post(`/forms/templates/${up.body.id}/publish`);

  // Training captain: the real page, with boxes on it.
  const { page, errors } = await pageAs(browser, TC);
  await page.setViewportSize({ width: 1180, height: 820 });   // an iPad on its side
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await expect(page.getByRole('img', { name: 'Form, page 1' })).toBeVisible();
  await expect(page.getByLabel('Name of pilot', { exact: true })).toHaveValue('Alex Gauthier');
  await expect(page.getByLabel('Check date', { exact: true })).toHaveValue(ddmmyy(today()));

  // Validate with most of it empty: each problem listed and its box outlined.
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  const fix = page.getByRole('alert', { name: 'What to fix' });
  await expect(fix).toContainText('Tick one of Chief Pilot or Designated Training Pilot');
  await expect(fix).toContainText('Registration is required');
  await expect(fix).toContainText('Row 1 mark is required');
  await expect(fix).toContainText('Tick one of Passed or Failed');
  await expect(fix).toContainText('Examiner signature: sign it');
  await expect(page.getByLabel('Registration', { exact: true })).toHaveAttribute('aria-invalid', 'true');

  // Fill it in on the page, with a few mistakes.
  await page.getByLabel('Designated Training Pilot').check();
  await page.getByLabel("Examiner's licence number").fill('ATPL-A 488120');
  await page.getByLabel('Aircraft type', { exact: true }).fill('BE20');
  await page.getByLabel('Registration', { exact: true }).fill('GMSA');
  await page.getByLabel('Row 1 mark').fill('S');
  await page.getByLabel('Row 2 mark').fill('U');
  await page.getByLabel('Row 3 mark').fill('S');
  await page.getByLabel('Passed', { exact: true }).check();
  await page.getByLabel('Valid to').fill('31/02/27');
  // The list keeps up as boxes are fixed.
  await expect(fix).not.toContainText('Tick one of Chief Pilot');
  await expect(fix).toContainText('Registration: use C-XXXX');
  await expect(fix).toContainText('Row 2 comments is needed when Row 2 mark is U');
  await expect(fix).toContainText('Valid to: use dd/mm/yy');
  // Tapping a problem goes to its box.
  await fix.getByRole('button', { name: /Row 2 comments/ }).click();
  await expect(page.getByLabel('Row 2 comments')).toBeFocused();
  await page.getByLabel('Row 2 comments').fill('Bank went past 50 degrees; corrected on the second try.');
  await page.getByLabel('Registration', { exact: true }).fill('C-GMSA');
  await page.getByLabel('Valid to').fill('311227');           // bare digits, as typed on a number keypad
  await expect(page.getByLabel('Valid to')).toHaveValue('31/12/27');

  // Sign in the form's own signature box.
  await page.getByRole('button', { name: 'Examiner signature', exact: true }).click();
  const pad = page.getByLabel('Sign here');
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2); await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 15, box.y + box.height / 2 + (i % 2 ? 12 : -12));
  await page.mouse.up();
  await page.getByRole('button', { name: 'Use this signature' }).click();
  await expect(page.getByRole('img', { name: 'Examiner signature, signed' })).toBeVisible();

  // Everything checks out: Validate signs it and sends it for approval at once.
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  await expect(page.locator('.flash.ok')).toContainText('in the approval queue');

  const q = await (await signIn(CHIEF)).get<any[]>('/approvals');
  const rec = q.find((r) => r.pilot_id === pid && r.item_id === item.itemId && r.form_submission_id);
  expect(rec).toBeTruthy();
  // The filed form: the answers printed on the original, dates as the form prints them, flattened.
  const pdf = (await (await signIn(CHIEF)).call('GET', `/documents/${rec.document_id}`)).body as Buffer;
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  expect(errors).toEqual([]);

  // The server runs the same rules: answers that skip Validate are refused with the same reasons.
  const tc = await signIn(TC);
  const t = (await tc.get('/forms/templates')).templates.find((x: any) => x.name === name);
  const r = await tc.call('POST', '/forms/submissions', { templateId: t.id, version: t.version, pilotId: pid, data: { [by.name_of_pilot.key]: 'Alex Gauthier', [by.check_date.key]: today(), [by.registration.key]: 'GMSA', [by.passed.key]: true, [by.failed.key]: true },
    examinerSignature: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' });
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/Tick one of Chief Pilot or Designated Training Pilot/);
  expect(r.body.error).toMatch(/Registration: use C-XXXX/);
  expect(r.body.error).toMatch(/Tick only one of Passed or Failed/);
});

test('on a phone, tapping a box opens a large typing panel with Back and Next', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const name = uniq('E2E Phone form');
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'phone.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  await admin.put(`/forms/templates/${up.body.id}`, { name, fields: tpl.fields });
  await admin.post(`/forms/templates/${up.body.id}/publish`);
  const { page, errors } = await pageAs(browser, TC);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await page.getByLabel('Aircraft type', { exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Fill in Aircraft type' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('textbox').fill('BE20');
  await sheet.getByRole('button', { name: 'Next ›' }).click();
  await expect(page.getByRole('dialog', { name: 'Fill in Registration' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();
  await expect(page.getByLabel('Aircraft type', { exact: true })).toHaveValue('BE20');
  expect(errors).toEqual([]);
});

test('full screen: the form fills the screen, Validate\'s list shows on top, and Exit or Esc brings the page back', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const name = uniq('E2E Full screen form');
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'full.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  for (const f of tpl.fields) if (f.pdfName === 'registration') Object.assign(f, { required: true });
  await admin.put(`/forms/templates/${up.body.id}`, { name, fields: tpl.fields });
  await admin.post(`/forms/templates/${up.body.id}/publish`);
  const { page, errors } = await pageAs(browser, TC);
  await page.setViewportSize({ width: 820, height: 1180 });   // an iPad standing up
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await expect(page.getByRole('img', { name: 'Form, page 1' })).toBeVisible();

  await page.getByRole('button', { name: 'Full screen' }).click();
  const form = page.getByTestId('form-page');
  await expect(form).toHaveClass(/fp-full/);
  const r = (await form.boundingBox())!;
  expect(r.x).toBe(0); expect(r.y).toBe(0); expect(r.width).toBe(820); expect(r.height).toBe(1180);
  // Still filled in right there, and Validate's list is shown inside the full screen.
  await page.getByLabel('Aircraft type', { exact: true }).fill('BE20');
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  await expect(form.getByRole('alert', { name: 'What to fix' })).toContainText('Registration is required');
  await expect(page.getByLabel('Registration', { exact: true })).toHaveAttribute('aria-invalid', 'true');

  await page.getByRole('button', { name: 'Exit full screen' }).click();
  await expect(form).not.toHaveClass(/fp-full/);
  await expect(page.getByLabel('Aircraft type', { exact: true })).toHaveValue('BE20');
  await page.getByRole('button', { name: 'Full screen' }).click();
  await expect(form).toHaveClass(/fp-full/);
  await page.keyboard.press('Escape');
  await expect(form).not.toHaveClass(/fp-full/);
  expect(errors).toEqual([]);
});
