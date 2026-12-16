// Grading on the page made easy. On a form with grade boxes (here a 1 to 4 box on each row), the Grade button opens
// one list of every graded item with large buttons: one tap a grade, tapping it again clears it, and "Fill the rest"
// grades every item left in one tap. Each grade lands in its box on the form at once; the rest of the form is
// filled in on the page as before.
import path from 'node:path';
import { test, expect, ADMIN, TC, pageAs, pilotId, signIn, uniq, STATE } from '../lib';

// PB_SHOTS=1: screenshots for the review, in .state/grading-shots.
const shot = (page: import('@playwright/test').Page, n: string) => (process.env.PB_SHOTS ? page.screenshot({ path: path.join(STATE, 'grading-shots', `${n}.png`) }) : Promise.resolve());
import { officialPdf } from '../../server/test/helpers/official';

test('the Grade button grades every item with large buttons and fills the boxes on the form', async ({ browser }) => {
  test.setTimeout(90_000);
  const name = uniq('E2E Graded Check');
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'graded.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  expect(up.status).toBe(200);
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  const by = Object.fromEntries(tpl.fields.map((f: any) => [f.pdfName, f]));
  const rows = ['Flight planning', 'Take-off', 'Steep turns', 'Abnormals', 'Landings'];
  rows.forEach((r, i) => Object.assign(by[`row${i + 1}_mark`], { label: r, format: 'grade4', required: true }));
  await admin.put(`/forms/templates/${up.body.id}`, { name, fields: tpl.fields });
  await admin.post(`/forms/templates/${up.body.id}/publish`);

  const { page, errors } = await pageAs(browser, TC);
  await page.setViewportSize({ width: 820, height: 1180 });   // an iPad upright
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await expect(page.getByRole('img', { name: 'Form, page 1' })).toBeVisible();
  await shot(page, '1-grade-button');
  await page.getByRole('button', { name: 'Grade: 0 of 5 graded' }).click();

  const sheet = page.getByRole('dialog', { name: 'Grades' });
  await expect(sheet.getByTestId('grade-count')).toHaveText('0 of 5 graded');
  // The company's words for each grade under its number.
  const take = sheet.getByRole('radiogroup', { name: 'Take-off' });
  await expect(take.getByRole('radio', { name: '3 – Standard' })).toBeVisible();
  await take.getByRole('radio', { name: /^4/ }).click();
  await expect(take.getByRole('radio', { name: /^4/ })).toHaveAttribute('aria-checked', 'true');
  // Tapping it again clears it; then 2.
  await take.getByRole('radio', { name: /^4/ }).click();
  await expect(take.getByRole('radio', { checked: true })).toHaveCount(0);
  await take.getByRole('radio', { name: /^2/ }).click();
  await sheet.getByRole('radiogroup', { name: 'Steep turns' }).getByRole('radio', { name: /^4/ }).click();
  await expect(sheet.getByTestId('grade-count')).toHaveText('2 of 5 graded');
  await shot(page, '2-grades');
  // Every item left, in one tap.
  await sheet.getByLabel('Fill the rest').getByRole('button', { name: '3', exact: true }).click();
  await expect(sheet.getByTestId('grade-count')).toHaveText('5 of 5 graded');
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toHaveCount(0);

  // On the form, in their boxes.
  await expect(page.getByLabel('Flight planning', { exact: true })).toHaveValue('3');
  await expect(page.getByLabel('Take-off', { exact: true })).toHaveValue('2');
  await expect(page.getByLabel('Steep turns', { exact: true })).toHaveValue('4');
  await expect(page.getByLabel('Landings', { exact: true })).toHaveValue('3');
  await expect(page.getByRole('button', { name: 'Grade: 5 of 5 graded' })).toBeVisible();
  await shot(page, '3-on-the-form');
  // A box changed on the page shows in the list too.
  await page.getByLabel('Abnormals', { exact: true }).fill('1');
  await page.getByRole('button', { name: /^Grade:/ }).click();
  await expect(sheet.getByRole('radiogroup', { name: 'Abnormals' }).getByRole('radio', { name: /^1/ })).toHaveAttribute('aria-checked', 'true');
  expect(errors).toEqual([]);
});
