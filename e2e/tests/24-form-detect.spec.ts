// A flat PDF form (no fillable fields) set up by finding its answer boxes: on upload the app looks for the lines,
// boxes, table cells and tick boxes, and suggests a field for each, named after the words beside it. The admin
// leaves two out (one in the list, one by clicking its box on the form), adds the rest, saves and publishes; looking
// again offers only the two left out. The finding itself is checked in server/test/formdetect.test.ts.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

/** A made-up line check printed flat: lines, typed underscores, tick boxes, a Pass / Fail table, signature lines. */
async function flatForm(title: string) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0, 0, 0);
  const text = (t: string, x: number, y: number, size = 10, f = font) => page.drawText(t, { x, y, size, font: f, color: ink });
  const line = (x0: number, y0: number, x1: number, y1: number, t = 0.8) => page.drawLine({ start: { x: x0, y: y0 }, end: { x: x1, y: y1 }, thickness: t, color: ink });
  const box = (x: number, y: number, w: number, h: number) => page.drawRectangle({ x, y, width: w, height: h, borderWidth: 0.8, borderColor: ink });
  text('DEMO AIR - LINE CHECK (SAMPLE, NOT A REAL FORM)', 60, 740, 14, bold);
  line(40, 730, 572, 730, 1.5);
  text('Candidate name', 60, 700); line(160, 698, 360, 698);
  text('Licence number', 380, 700); line(460, 698, 560, 698);
  text('Date: ________________', 380, 672);
  box(60, 640, 10, 10); text('Day', 75, 641);
  box(120, 640, 10, 10); text('Night', 135, 641);
  const cols = [60, 260, 300, 340, 552], rows = [610, 590, 570, 550];
  for (const y of rows) line(cols[0], y, cols[cols.length - 1], y);
  for (const x of cols) line(x, rows[rows.length - 1], x, rows[0]);
  text('Manoeuvre', 64, 596, 10, bold); text('Pass', 264, 596, 9, bold); text('Fail', 304, 596, 9, bold); text('Remarks', 344, 596, 10, bold);
  text('Take-off', 64, 576); text('Landing', 64, 556);
  box(60, 400, 492, 100); text('Examiner comments', 64, 488, 9);
  line(60, 330, 260, 330); text('Examiner signature', 60, 318, 9);
  return Buffer.from(await pdf.save());
}

test('a flat PDF form: the app finds its answer boxes, the admin keeps the right ones and publishes', async ({ browser }) => {
  test.setTimeout(120_000);
  const name = uniq('E2E found form');
  const admin = await pageAs(browser, ADMIN);
  await admin.page.goto('/forms');
  await admin.page.getByLabel('Blank form (PDF)').setInputFiles({ name: 'line-check.pdf', mimeType: 'application/pdf', buffer: await flatForm(name) });
  await expect(admin.page.getByRole('heading', { name })).toBeVisible({ timeout: 20_000 });
  await expect(admin.page.getByText(/has no fillable fields, so the app looks for its answer boxes/)).toBeVisible();

  // Found straight away: 13 boxes, each named after its words, shown on the form as well.
  const found = admin.page.getByRole('region', { name: 'Answer boxes found on the form' });
  await expect(found.getByText('13 answer boxes found')).toBeVisible({ timeout: 30_000 });
  const labels = ['Candidate name', 'Licence number', 'Date', 'Day', 'Night', 'Take-off – Pass', 'Take-off – Fail', 'Take-off – Remarks',
    'Landing – Pass', 'Landing – Fail', 'Landing – Remarks', 'Examiner comments', 'Examiner signature'];
  for (const l of labels) await expect(found.getByRole('checkbox', { name: new RegExp(`^${l.replace(/[-–]/g, '.')} `) })).toBeChecked();
  await expect(found.getByText(/Text, pilot's name/)).toBeVisible();
  await expect(found.getByText(/Signature, signed by the examiner/)).toBeVisible();
  await expect(admin.page.getByRole('button', { name: /^Found: / })).toHaveCount(13);

  // Leave out "Night" in the list, and "Day" by clicking its box on the form.
  await found.getByRole('checkbox', { name: /^Night / }).uncheck();
  const day = admin.page.getByRole('button', { name: 'Found: Day' });
  await day.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await day.click();
  await expect(day).toHaveAttribute('aria-pressed', 'false');
  await expect(found.getByRole('checkbox', { name: /^Day / })).not.toBeChecked();
  await found.getByRole('button', { name: 'Add 11 fields' }).click();
  await expect(admin.page.getByText(/^11 fields added\./)).toBeVisible();
  await expect(admin.page.getByRole('region', { name: 'Answer boxes found on the form' })).toHaveCount(0);
  await expect(admin.page.getByRole('heading', { name: 'Fields (11)' })).toBeVisible();
  await expect(admin.page.getByRole('button', { name: 'Place of Candidate name' })).toBeVisible();

  await admin.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(admin.page.getByText(/^Saved\./)).toBeVisible();
  const tpl = (await admin.api.get<any[]>('/forms/templates/manage')).find((x) => x.name === name)!;
  const saved = (await admin.api.get(`/forms/templates/${tpl.id}`)).fields as any[];
  expect(saved.map((f) => f.label)).toEqual(labels.filter((l) => l !== 'Day' && l !== 'Night'));
  expect(saved.find((f) => f.label === 'Candidate name')).toMatchObject({ type: 'text', bind: 'pilot.name', place: { page: 0, x: 160, w: 200 } });
  expect(saved.find((f) => f.label === 'Landing – Pass')).toMatchObject({ type: 'checkbox', place: { x: 260, y: 550, w: 40, h: 20 } });
  expect(saved.every((f) => !('why' in f))).toBe(true);

  // Looking again offers only the two left out (in moving mode, with drawing and copying boxes).
  await admin.page.getByRole('button', { name: 'Move or add boxes' }).click();
  await admin.page.getByRole('button', { name: 'Find the answer boxes' }).click();
  const again = admin.page.getByRole('region', { name: 'Answer boxes found on the form' });
  await expect(again.getByText('2 answer boxes found')).toBeVisible({ timeout: 30_000 });
  await again.getByRole('button', { name: 'Dismiss' }).click();

  // Closing the list does not settle them: the page-by-page check still lists the two boxes, and the form cannot be
  // published until the admin says what they are.
  const check = admin.page.getByRole('region', { name: 'Page-by-page check' });
  const page1 = check.getByRole('listitem', { name: 'Page 1' });
  await expect(page1).toContainText('2 more boxes seen on the page are not set up');
  await expect(admin.page.getByRole('button', { name: 'Publish' })).toBeDisabled();
  await page1.getByRole('button', { name: 'They are not answer boxes' }).click();
  await expect(check.getByRole('status')).toHaveText('All 1 page ready');
  await admin.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(admin.page.getByText(/^Saved\./)).toBeVisible();

  await admin.page.getByRole('button', { name: 'Publish' }).click();
  await expect(admin.page.getByText(/Published as version 1/)).toBeVisible();
  expect(admin.errors).toEqual([]);
});
