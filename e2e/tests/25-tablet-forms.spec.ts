// Check forms on an iPad (form wizard, phase 10). Filling: the binder item drop-down stays inside its card, and the
// grades are buttons big enough for a finger. The editor: on a tablet, either way up, the form comes first at the
// full width, above the list of fields, and drawing a box for a field down the list brings the form back into view.
// On a laptop the form stays beside the list. Made-up data only.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { test, expect, ADMIN, TC, pageAs, uniq, showBoxList } from '../lib';

const PORTRAIT = { width: 810, height: 1080 };
const LANDSCAPE = { width: 1080, height: 810 };

async function flatPdf(title: string) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const ink = rgb(0, 0, 0);
  page.drawText('DEMO AIR - TABLET CHECK (SAMPLE, NOT A REAL FORM)', { x: 60, y: 740, size: 13, font, color: ink });
  ['Candidate name', 'Aircraft registration', 'Route', 'Examiner remarks', 'Next check due'].forEach((t, i) => {
    page.drawText(t, { x: 60, y: 690 - i * 40, size: 10, font, color: ink });
    page.drawLine({ start: { x: 200, y: 688 - i * 40 }, end: { x: 520, y: 688 - i * 40 }, thickness: 0.8, color: ink });
  });
  return Buffer.from(await pdf.save());
}

test('filling a check form on an iPad: nothing runs off the card, and each grade is one tap', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, TC);
  await page.setViewportSize(PORTRAIT);
  const p = (await api.get<any[]>('/pilots')).find((x) => x.name === 'Alex Gauthier')!;
  await page.goto(`/pilots/${p.id}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: 'PPC / PCC' });
  const item = page.getByRole('combobox', { name: 'Renews this binder item' });
  await expect(item).toBeVisible();
  const card = (await page.locator('section.card').first().boundingBox())!;
  const box = (await item.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width);
  // Each grade question: four buttons in a row, each at least 44px tall and a quarter of the width.
  const grades = page.getByRole('radiogroup', { name: /\*$/ });
  expect(await grades.count()).toBeGreaterThan(5);
  const first = grades.first();
  const buttons = await first.getByRole('radio').all();
  expect(buttons).toHaveLength(4);
  for (const b of buttons) {
    const r = (await b.boundingBox())!;
    expect(r.height).toBeGreaterThanOrEqual(44);
    expect(r.width).toBeGreaterThan(120);
  }
  await first.getByRole('radio', { name: '4 – Above standard' }).click();
  await expect(first.getByRole('radio', { name: '4 – Above standard' })).toHaveAttribute('aria-checked', 'true');
  expect(errors).toEqual([]);
});

test('the form editor on an iPad puts the form first; on a laptop it sits beside the fields', async ({ browser }) => {
  test.setTimeout(90_000);
  const name = uniq('E2E tablet form');
  const admin = await pageAs(browser, ADMIN);
  await showBoxList(admin.page);
  const page = admin.page;
  await page.setViewportSize(PORTRAIT);
  await page.goto('/forms');
  await page.getByLabel('Blank form (PDF)').setInputFiles({ name: 'tablet.pdf', mimeType: 'application/pdf', buffer: await flatPdf(name) });
  await expect(page.getByRole('heading', { name })).toBeVisible({ timeout: 20_000 });
  const found = page.getByRole('region', { name: 'Answer boxes found on the form' });
  await expect(found.getByRole('button', { name: /^Add \d+ fields?$/ })).toBeVisible({ timeout: 30_000 });
  await found.getByRole('button', { name: /^Add \d+ fields?$/ }).click();
  const formHead = page.getByRole('heading', { name: 'The form', exact: true });
  const fieldsHead = page.getByRole('heading', { name: /^Fields \(\d+\)$/ });
  await expect(fieldsHead).toBeVisible();

  for (const size of [PORTRAIT, LANDSCAPE]) {
    await page.setViewportSize(size);
    const f = (await formHead.boundingBox())!, l = (await fieldsHead.boundingBox())!;
    expect(f.y, `form above the fields at ${size.width}px`).toBeLessThan(l.y);
    // The form takes the full width of the page, not a narrow column. The page is a canvas, 300px wide until the PDF
    // has been drawn into it (and drawn again after a resize), so wait for the drawing rather than measure at once.
    // The editor opens on the whole page (on a landscape tablet that is narrower than the panel), so the panel is
    // measured, and the page itself after "Fit width".
    const frame = page.locator('.form-preview-scroll');
    expect((await frame.boundingBox())!.width, `form panel width at ${size.width}px`).toBeGreaterThan(size.width * 0.6);
    await page.getByRole('button', { name: 'Fit width' }).click();
    const img = page.getByRole('img', { name: 'Blank form, page 1' });
    await expect.poll(async () => (await img.boundingBox())?.width ?? 0, { message: `form width at ${size.width}px` }).toBeGreaterThan(size.width * 0.6);
  }

  // Draw again on the last field, far down the list: the form scrolls back into view to draw on.
  await page.setViewportSize(PORTRAIT);
  const last = page.getByRole('group', { name: /^Field \d+:/ }).last();
  await last.scrollIntoViewIfNeeded();
  await expect(formHead).not.toBeInViewport();
  await last.getByRole('button', { name: 'Draw again' }).click();
  await expect(page.getByText('Drag on the form')).toBeInViewport();
  await page.locator('section.form-edit-pdf').getByRole('button', { name: 'Cancel' }).click();

  // A laptop: the form beside the list again.
  await page.setViewportSize({ width: 1400, height: 900 });
  const f = (await formHead.boundingBox())!, l = (await fieldsHead.boundingBox())!;
  expect(f.x).toBeGreaterThan(l.x + 200);
  expect(admin.errors).toEqual([]);
});
