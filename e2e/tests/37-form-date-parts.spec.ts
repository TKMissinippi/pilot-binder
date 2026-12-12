// A form that prints a date as three blanks, "____  ____  ____ (dd/mm/yr)", like the company's Pilot Competency
// Check Report: the admin marks the box over each blank as the Day, Month or Year of the date; the examiner types
// each part in its own box, which says Day, Month or Year until it is filled in; Validate asks for a missing part.
// How the parts are printed on the filed form is checked in server/test/formdateparts.test.ts.
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { test, expect, ADMIN, TC, pageAs, pilotId, uniq, showBoxList } from '../lib';

async function flatPdf(title: string) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText('DEMO COMPETENCY CHECK - SAMPLE ONLY', { x: 60, y: 740, size: 14, font });
  page.drawText('Competency Check Date', { x: 60, y: 684, size: 10, font });
  for (const x of [220, 275, 330]) page.drawLine({ start: { x, y: 680 }, end: { x: x + 45, y: 680 }, thickness: 0.7 });
  page.drawText('(dd/mm/yr)', { x: 262, y: 668, size: 8, font });
  page.drawText('Examiner signature:', { x: 60, y: 250, size: 10, font });
  return Buffer.from(await pdf.save());
}
const at = (x: number) => ({ page: 0, x, y: 681, w: 45, h: 14 });

test('a date printed as day, month and year blanks: mark the boxes, then fill each part', async ({ browser }) => {
  test.setTimeout(120_000);
  const name = uniq('E2E date parts');
  const admin = await pageAs(browser, ADMIN);
  await showBoxList(admin.page);
  const pid = await pilotId(admin.api, 'Alex Gauthier');
  const up = await admin.api.upload('/forms/templates/upload', { name }, { name: 'dates.pdf', mimeType: 'application/pdf', buffer: await flatPdf(name) });
  expect(up.status).toBe(200);
  // Three boxes over the three blanks, as found on the form or drawn on it: not yet told what they are.
  await admin.api.put(`/forms/templates/${up.body.id}`, { name, fields: [
    { key: 'check_date', label: 'Competency check date', type: 'date', required: true, place: at(220) },
    { key: 'blank_2', label: 'Second blank', type: 'text', required: false, place: at(275) },
    { key: 'blank_3', label: 'Third blank', type: 'text', required: false, place: at(330) },
    { key: 'sig', label: 'Examiner signature', type: 'signature', signer: 'examiner', required: true, place: { page: 0, x: 170, y: 240, w: 200, h: 30 } },
  ] });

  // The admin marks each box: Day on the date's own box, then Month and Year, which go with it by themselves.
  await admin.page.goto(`/forms/${up.body.id}`);
  const row = (n: number) => admin.page.getByRole('group', { name: new RegExp(`^Field ${n}:`) });
  await row(1).getByLabel('Part of the date').selectOption('day');
  for (const [n, part] of [[2, 'month'], [3, 'year']] as const) {
    await row(n).getByLabel('Kind').selectOption('date');
    await row(n).getByLabel('Part of the date').selectOption(part);
    await expect(row(n).getByTestId('date-part-note')).toContainText(`Shows the ${part} of “Competency check date”`);
  }
  await row(3).scrollIntoViewIfNeeded();
  await admin.page.screenshot({ path: test.info().outputPath('date-parts-editor.png') });
  await admin.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(admin.page.getByText(/^Saved\./)).toBeVisible();
  const saved = (await admin.api.get(`/forms/templates/${up.body.id}`)).fields as any[];
  expect(saved.slice(0, 3).map((f) => [f.key, f.type, f.datePart, f.partOf ?? null])).toEqual([
    ['check_date', 'date', 'day', null], ['blank_2', 'date', 'month', 'check_date'], ['blank_3', 'date', 'year', 'check_date']]);
  await admin.page.getByRole('button', { name: 'Publish' }).click();
  await expect(admin.page.getByText(/Published as version 1/)).toBeVisible();

  // The examiner: each blank says what goes in it, and takes figures one part at a time.
  const tc = await pageAs(browser, TC);
  await tc.page.setViewportSize({ width: 1180, height: 820 });   // an iPad on its side
  await tc.page.goto(`/pilots/${pid}/check`);
  await tc.page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  const day = tc.page.getByLabel('Competency check date: Day');
  const month = tc.page.getByLabel('Competency check date: Month');
  const year = tc.page.getByLabel('Competency check date: Year');
  await expect(day).toHaveAttribute('placeholder', 'Day');
  await expect(month).toHaveAttribute('placeholder', 'Month');
  await expect(year).toHaveAttribute('placeholder', 'Year');
  const shot = async (n: string) => { const b = (await tc.page.locator('.fp-page').first().boundingBox())!; await tc.page.screenshot({ path: test.info().outputPath(n), clip: { x: b.x, y: b.y + 40, width: b.width * 0.75, height: 150 } }); };
  await shot('date-parts-1-empty.png');
  await day.fill('07');
  await month.fill('12');
  await tc.page.getByRole('button', { name: 'Validate', exact: true }).click();
  const fix = tc.page.getByRole('alert', { name: 'What to fix' });
  await expect(fix).toContainText('Competency check date: fill in the year');
  await expect(year).toHaveAttribute('aria-invalid', 'true');
  await shot('date-parts-2-year-missing.png');
  await year.fill('26');
  await expect(fix).not.toContainText('Competency check date');
  await year.blur();
  await expect(day).toHaveValue('07'); await expect(month).toHaveValue('12'); await expect(year).toHaveValue('26');
  await shot('date-parts-3-filled.png');
  expect(admin.errors).toEqual([]);
  expect(tc.errors).toEqual([]);
});
