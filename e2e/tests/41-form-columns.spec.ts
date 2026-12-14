// Setting up a whole column of boxes at once: click one box of a table's column on the form, choose "All 4", and a
// change goes to every box of that column. A "needed when" set this way points at the box on each one's own row
// (row 3's Comments are needed when row 3's Mark is U), not at the row the change was made on.
import { test, expect, ADMIN, pageAs, signIn, uniq } from '../lib';
import { officialPdf } from '../../server/test/helpers/official';

test('change a whole column of boxes at once from the sentence beside a box', async ({ browser }) => {
  test.setTimeout(90_000);
  const name = uniq('E2E Columns form');
  const admin = await signIn(ADMIN);
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'columns.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  const tpl = await admin.get(`/forms/templates/${up.body.id}`);
  const by = (pdfName: string) => tpl.fields.find((f: any) => f.pdfName === pdfName);
  for (const f of tpl.fields) if (/^row\d_mark$/.test(f.pdfName)) f.required = true;
  await admin.put(`/forms/templates/${up.body.id}`, { name, fields: tpl.fields });

  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto(`/forms/${up.body.id}`);
  const say = page.getByRole('dialog', { name: 'The picked box' });

  // The Mark column: rows 1 to 4 line up (row 5 is a taller box, so it is not part of it).
  await page.getByRole('button', { name: `Place of ${by('row2_mark').label}`, exact: true }).click();
  await expect(say.getByRole('group', { name: 'Change which boxes' }).getByRole('button', { name: 'All 4' })).toBeVisible();
  await say.getByRole('button', { name: 'All 4' }).click();
  await say.getByLabel('Must it be filled in').selectOption('no');

  // The Comments column: needed when the Mark on the same row is U.
  await page.getByRole('button', { name: `Place of ${by('row1_comments').label}`, exact: true }).click();
  await say.getByRole('button', { name: 'All 4' }).click();
  await say.getByText('More checks').click();
  await say.getByLabel('Needed when', { exact: true }).selectOption(by('row1_mark').key);
  await say.getByLabel('Needed when it is').fill('U');

  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  const saved = (await admin.get(`/forms/templates/${up.body.id}`)).fields as any[];
  const s = (pdfName: string) => saved.find((f) => f.pdfName === pdfName);
  for (const n of [1, 2, 3, 4]) {
    expect(s(`row${n}_mark`).required, `row ${n} mark`).toBe(false);
    expect(s(`row${n}_comments`).requiredIf, `row ${n} comments`).toEqual({ key: s(`row${n}_mark`).key, is: 'U' });
  }
  expect(s('row5_mark').required).toBe(true);
  expect(s('row5_comments').requiredIf ?? null).toBeNull();
  // Names stay their own.
  expect(new Set([1, 2, 3, 4].map((n) => s(`row${n}_mark`).label)).size).toBe(4);
  expect(errors).toEqual([]);
});
