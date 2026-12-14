// The parts of a page, under the form: each column of boxes is one line ("Mark column, 4 boxes"), and picking a line
// picks the column with "All 4" already on, so one change sets every box in it. Boxes in no column stay one click away.
import { test, expect, ADMIN, pageAs, signIn, uniq } from '../lib';
import { officialPdf } from '../../server/test/helpers/official';

test('pick a column from the parts of the page and change all its boxes', async ({ browser }) => {
  test.setTimeout(90_000);
  const name = uniq('E2E Parts form');
  const admin = await signIn(ADMIN);
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'parts.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  const tpl = await admin.get(`/forms/templates/${up.body.id}`);
  for (const f of tpl.fields) if (/^row\d_mark$/.test(f.pdfName)) f.required = true;
  await admin.put(`/forms/templates/${up.body.id}`, { name, fields: tpl.fields });

  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto(`/forms/${up.body.id}`);
  const parts = page.getByRole('region', { name: 'Parts of page 1' });
  await expect(parts).toContainText(/columns? of boxes/);
  // Named from its boxes' names, which differ only by the row number: "Row1–4 mark".
  const mark = parts.getByRole('button', { name: /^Row1–4 mark/ });
  await expect(mark).toHaveCount(1);
  await expect(mark).toContainText('4 boxes · a line of text, filled in by the examiner, must be filled in');
  await mark.click();
  await expect(mark).toHaveAttribute('aria-pressed', 'true');

  const say = page.getByRole('dialog', { name: 'The picked box' });
  // The whole column is named at the top, not its first box.
  await expect(say).toContainText('Row1–4 mark · 4 boxes');
  await expect(say.getByLabel('Name of the box')).toHaveCount(0);
  await expect(say.getByRole('button', { name: 'All 4' })).toHaveAttribute('aria-pressed', 'true');
  await say.getByLabel('Must it be filled in').selectOption('no');
  await expect(mark).toContainText('can be left empty');

  // A box in no column is listed under "Other boxes" and picked from there.
  await parts.getByText(/^Other boxes on this page/).click();
  await parts.getByRole('button', { name: tpl.fields.find((f: any) => f.pdfName === 'row5_mark').label, exact: true }).click();
  await expect(say.getByLabel('Name of the box')).toHaveValue(tpl.fields.find((f: any) => f.pdfName === 'row5_mark').label);

  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  const saved = (await admin.get(`/forms/templates/${up.body.id}`)).fields as any[];
  const s = (pdfName: string) => saved.find((f) => f.pdfName === pdfName);
  for (const n of [1, 2, 3, 4]) expect(s(`row${n}_mark`).required, `row ${n} mark`).toBe(false);
  expect(s('row5_mark').required).toBe(true);
  expect(errors).toEqual([]);
});
