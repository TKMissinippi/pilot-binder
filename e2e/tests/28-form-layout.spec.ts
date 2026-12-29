// Staff change a form in use without a developer: move one of the PDF's own fillable boxes, try the form out as an
// examiner would (Validate, nothing saved), after reading and renaming it in the sentence shown beside it, then publish a new version, which must say what changed. The changes
// are listed before publishing, and the note is kept with the version for audits. Where the answer is printed in
// the filed PDF after a move is checked in server/test/formprint.test.ts.
import { formTab, test, expect, ADMIN, pageAs, signIn, uniq } from '../lib';
import { officialPdf } from '../../server/test/helpers/official';

test('move a box on a form in use, try it out, publish version 2 with a note', async ({ browser }) => {
  test.setTimeout(90_000);
  const name = uniq('E2E Layout form');
  const admin = await signIn(ADMIN);
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'layout.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  const reg = tpl.fields.find((f: any) => f.pdfName === 'registration');
  reg.required = true;
  await admin.put(`/forms/templates/${up.body.id}`, { name, fields: tpl.fields });
  await admin.post(`/forms/templates/${up.body.id}/publish`);

  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto(`/forms/${up.body.id}`);
  // The PDF's own box moves like any other: 30 points to the right with the keyboard.
  const box = page.getByRole('button', { name: 'Place of Registration' });
  // Outside moving mode the arrow keys leave the box where it is.
  const at = await box.boundingBox();
  await box.click();
  await box.press('Shift+ArrowRight');
  expect((await box.boundingBox())!.x).toBeCloseTo(at!.x, 0);
  // Clicking a box says what it is, beside it, as a sentence with words to change; the list of cards stays folded.
  await expect(page.getByRole('button', { name: 'Every box' })).toBeVisible();
  const say = page.getByRole('dialog', { name: 'The picked box' });
  await expect(say.getByLabel('What goes in it')).toHaveValue('text');
  await expect(say.getByLabel('Filled in by').locator('option:checked')).toHaveText('Examiner');
  await expect(say.getByLabel('Must it be filled in')).toHaveValue('yes');
  await say.getByLabel('Name of the box').fill('Aircraft registration');
  await say.getByRole('button', { name: 'Show in the list' }).click();
  await expect(page.getByRole('group', { name: /: Aircraft registration$/ }).getByLabel('Label')).toHaveValue('Aircraft registration');
  await say.getByLabel('Name of the box').fill('Registration');
  await page.getByRole('button', { name: 'Move or add boxes' }).click();
  for (let i = 0; i < 3; i++) await box.press('Shift+ArrowRight');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(/^Saved\./)).toBeVisible();

  // Try it out: the form as an examiner sees it, with Validate; nothing is saved.
  await page.getByRole('button', { name: 'Try it out' }).click();
  const tryout = page.getByRole('dialog', { name: 'Try out the form' });
  await expect(tryout.getByRole('img', { name: 'Form, page 1' })).toBeVisible();
  await tryout.getByRole('button', { name: 'Validate' }).click();
  await expect(tryout.getByRole('alert', { name: 'What to fix' })).toContainText('Registration is required');
  await tryout.getByLabel('Registration', { exact: true }).fill('C-GMSA');
  await expect(tryout.getByRole('alert', { name: 'What to fix' })).not.toContainText('Registration');
  await tryout.getByRole('button', { name: 'Close' }).click();

  // Publish version 2: the change is listed, and a note is needed.
  await page.getByRole('button', { name: 'Publish version 2' }).click();
  const dlg = page.getByRole('dialog', { name: 'Publish version 2' });
  await expect(dlg).toContainText('Moved or resized “Registration”');
  await expect(dlg.getByRole('button', { name: 'Publish version 2' })).toBeDisabled();
  await dlg.getByLabel('Why it changed').fill('Registration box lined up with its label');
  await dlg.getByRole('button', { name: 'Publish version 2' }).click();
  await expect(page.getByText(/Published as version 2/)).toBeVisible();
  await formTab(page, 'Versions');
  await expect(page.locator('tr', { hasText: 'v2' })).toContainText('Registration box lined up with its label');

  const v2 = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  expect(v2.fields.find((f: any) => f.pdfName === 'registration').place.x).toBeCloseTo(reg.place.x + 30, 0);
  expect(errors).toEqual([]);
});
