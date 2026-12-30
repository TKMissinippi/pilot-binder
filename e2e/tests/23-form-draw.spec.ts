// A flat PDF form (no fillable fields), set up by drawing: the admin draws a box for each answer on the preview,
// drags one to a new place, resizes one with the keyboard, turns one into the examiner's signature box, publishes;
// an examiner fills it for a pilot and it files itself. The printing inside the boxes is checked in
// server/test/formdrawn.test.ts.
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { test, expect, ADMIN, TC, pageAs, pilotId, today, uniq, showBoxList, pickForm, uploadForm, formTab } from '../lib';
import type { Page } from '@playwright/test';

async function flatPdf(title: string) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText('DEMO FLAT CHECK FORM - SAMPLE ONLY', { x: 60, y: 740, size: 14, font });
  page.drawText('Aircraft:', { x: 60, y: 606, size: 10, font });
  page.drawText('Examiner signature:', { x: 60, y: 250, size: 10, font });
  return Buffer.from(await pdf.save());
}
/** Drags on the preview from one point to another, in fractions of its width and height. */
async function dragOn(page: Page, from: [number, number], to: [number, number]) {
  await page.locator('.form-preview').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const b = (await page.locator('.form-preview').boundingBox())!;
  await page.mouse.move(b.x + b.width * from[0], b.y + b.height * from[1]);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(b.x + b.width * (from[0] + (to[0] - from[0]) * i / 8), b.y + b.height * (from[1] + (to[1] - from[1]) * i / 8));
  await page.mouse.up();
}
async function sign(page: Page, label: string) {
  const pad = page.getByLabel(label);
  await pad.scrollIntoViewIfNeeded();
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 15, box.y + box.height / 2 + (i % 2 ? 12 : -12));
  await page.mouse.up();
}

test('a flat PDF form: draw the boxes, move and resize them, publish, fill it for a pilot', async ({ browser }) => {
  test.setTimeout(120_000);
  const name = uniq('E2E flat form');
  const admin = await pageAs(browser, ADMIN);
  await showBoxList(admin.page);
  const pid = await pilotId(admin.api, 'Alex Gauthier');
  const b = await admin.api.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;

  await admin.page.goto('/forms');
  await uploadForm(admin.page, { name: 'flat.pdf', mimeType: 'application/pdf', buffer: await flatPdf(name) });
  await expect(admin.page.getByRole('heading', { name })).toBeVisible({ timeout: 20_000 });
  await expect(admin.page.getByText(/has no fillable fields/)).toBeVisible();
  await expect(admin.page.getByRole('img', { name: 'Blank form, page 1' })).toBeVisible();

  // Boxes are drawn and moved in moving mode. Draw the aircraft box beside its label.
  await admin.page.getByRole('button', { name: 'Move or add boxes' }).click();
  await admin.page.getByRole('button', { name: 'Draw a new box' }).click();
  await expect(admin.page.getByText('Drag on the form')).toBeVisible();
  await dragOn(admin.page, [0.30, 0.215], [0.62, 0.240]);
  const f1 = admin.page.getByRole('group', { name: /^Field 1:/ });
  await expect(f1).toContainText('Drawn on the form, page 1');
  await f1.getByLabel('Label').fill('Aircraft');
  await f1.getByRole('checkbox', { name: 'Required' }).check();
  // Draw the signature box, then make it the examiner's signature.
  await admin.page.getByRole('button', { name: 'Draw a new box' }).click();
  await dragOn(admin.page, [0.30, 0.64], [0.62, 0.72]);
  const f2 = admin.page.getByRole('group', { name: /^Field 2:/ });
  await f2.getByLabel('Label').fill('Examiner signature');
  await f2.getByLabel('Kind').selectOption('signature');

  // Move the aircraft box by dragging it, then widen it with the keyboard (Alt+Shift+Right: 10 points wider).
  const placeOf = async (label: string) => (await admin.page.getByRole('button', { name: `Place of ${label}` }).boundingBox())!;
  await admin.page.getByRole('button', { name: 'Place of Aircraft' }).evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const before = await placeOf('Aircraft');
  await admin.page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
  await admin.page.mouse.down();
  await admin.page.mouse.move(before.x + before.width / 2 + 15, before.y + before.height / 2, { steps: 5 });
  await admin.page.mouse.up();
  const moved = await placeOf('Aircraft');
  expect(moved.x).toBeGreaterThan(before.x + 10);
  expect(Math.round(moved.width)).toBe(Math.round(before.width));
  await admin.page.getByRole('button', { name: 'Place of Aircraft' }).focus();
  await admin.page.keyboard.press('Alt+Shift+ArrowRight');
  expect((await placeOf('Aircraft')).width).toBeGreaterThan(moved.width + 5);

  await formTab(admin.page, 'Details and signing');
  await admin.page.getByLabel('Renews when passed').selectOption(String(item.itemId));
  await formTab(admin.page, 'Layout');
  await admin.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(admin.page.getByText(/^Saved\./)).toBeVisible();
  const tpl = (await admin.api.get<any[]>('/forms/templates/manage')).find((x) => x.name === name)!;
  const saved = (await admin.api.get(`/forms/templates/${tpl.id}`)).fields as any[];
  expect(saved.map((f) => [f.label, f.type, f.place?.page])).toEqual([['Aircraft', 'text', 0], ['Examiner signature', 'signature', 0]]);
  for (const f of saved) { expect(f.place.x).toBeGreaterThanOrEqual(0); expect(f.place.x + f.place.w).toBeLessThanOrEqual(612); expect(f.place.y).toBeGreaterThanOrEqual(0); expect(f.place.y + f.place.h).toBeLessThanOrEqual(792); }
  expect(saved[0].place.y).toBeGreaterThan(560); expect(saved[0].place.y).toBeLessThan(640);   // beside "Aircraft:" (PDF y runs up)
  await admin.page.reload();
  await expect(admin.page.getByRole('button', { name: 'Place of Aircraft' })).toBeVisible();
  await admin.page.getByRole('button', { name: 'Publish' }).click();
  await expect(admin.page.getByText(/Published as version 1/)).toBeVisible();

  // Examiner: fill and file.
  const tc = await pageAs(browser, TC);
  await tc.page.goto(`/pilots/${pid}/check`);
  await pickForm(tc.page, name);
  // This test fills the form as a list; filling on the page itself is 27-form-on-page.
  await tc.page.getByRole('button', { name: 'Fill in as a list' }).click();
  await tc.page.getByLabel(/^Aircraft/).fill('BE20 C-DEMO');
  await tc.page.getByRole('radio', { name: 'Pass', exact: true }).click();
  await sign(tc.page, 'Examiner signature');
  await tc.page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(tc.page.locator('.flash.ok')).toBeVisible();
  const rec = (await admin.api.get<any[]>(`/pilots/${pid}/items/${item.itemId}/history`)).find((r) => r.note?.startsWith(name))!;
  expect(rec).toMatchObject({ completed_on: today() });
  expect(rec.document_id).toBeTruthy();
  expect(admin.errors).toEqual([]);
  expect(tc.errors).toEqual([]);
});
