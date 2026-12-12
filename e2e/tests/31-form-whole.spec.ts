// A long form, set up whole. A made-up six-page training form with 665 fillable boxes (the real one that started
// this had 778; the app used to stop reading at 200) is uploaded: every box on every page is read, and the
// page-by-page check lists the two pages that need a decision (page 3 has two boxes the form's author forgot to make
// fillable; page 5 is instructions only). Publishing waits until both are settled. In the editor, zooming out and
// "Whole page" keep each box exactly on its place on the page; Copy and Paste and Repeat make new boxes from old
// ones. A training captain then fills it on the page, down to page 6, signs one box in the signing window, puts the
// same signature in a second box with one tap, and the filed form is accepted with only those two boxes signed.
import { test, expect, ADMIN, TC, pageAs, pilotId, uniq, showBoxList } from '../lib';
import { bigFormPdf } from '../../server/test/helpers/bigform';
import type { Page } from '@playwright/test';

/** How far (in screen pixels) a box on the editor's preview sits from where its place in PDF points says it should. */
async function offset(page: Page, f: { label: string; place: { x: number; y: number; w: number; h: number } }, pageW: number, pageH: number) {
  const c = (await page.locator('.form-preview canvas').boundingBox())!;
  const scale = c.width / pageW;
  const b = (await page.getByRole('button', { name: `Place of ${f.label}`, exact: true }).boundingBox())!;
  return Math.max(Math.abs(b.x - (c.x + f.place.x * scale)), Math.abs(b.y - (c.y + (pageH - f.place.y - f.place.h) * scale)),
    Math.abs(b.width - Math.max(8, f.place.w * scale)), Math.abs(c.height - pageH * scale));
}

test('a six-page form with 665 boxes is set up whole, checked page by page, and filled to the last page', async ({ browser }) => {
  test.setTimeout(150_000);
  const name = uniq('E2E whole form');
  const admin = await pageAs(browser, ADMIN);
  await showBoxList(admin.page);
  const page = admin.page;
  const pid = await pilotId(admin.api, 'Alex Gauthier');
  const b = await admin.api.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;

  // Upload: every box on every page is read.
  const big = await bigFormPdf();
  expect(big.fields).toBe(665);
  await page.goto('/forms');
  await page.getByRole('textbox', { name: /^Name/ }).fill(name);
  await page.getByLabel('Blank form (PDF)').setInputFiles({ name: 'training form.pdf', mimeType: 'application/pdf', buffer: big.pdf });
  await expect(page.getByRole('heading', { name })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('665 fields read from all 6 pages of the form. 2 pages need a decision from you')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Fields (665)' })).toBeVisible();
  const id = Number(/\/forms\/(\d+)/.exec(page.url())![1]);
  const tpl = await admin.api.get(`/forms/templates/${id}`);
  expect(tpl.fields).toHaveLength(665);

  // The page-by-page check: pages 3 and 5 need a decision, the rest are ready; publishing waits.
  const check = page.getByRole('region', { name: 'Page-by-page check' });
  await expect(check.getByRole('status')).toHaveText('2 of 6 pages not ready');
  const states = await check.getByRole('listitem').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')));
  expect(states).toEqual(['ok', 'ok', 'open', 'ok', 'empty', 'ok']);
  await expect(check.getByRole('listitem', { name: 'Page 3' })).toContainText('2 more boxes seen on the page are not set up');
  const publish = page.getByRole('button', { name: 'Publish', exact: true });
  await expect(publish).toBeDisabled();
  await expect(publish).toHaveAttribute('title', 'Settle pages 3 and 5 in the page-by-page check first');
  // The server refuses as well, whatever the screen shows.
  const refused = await admin.api.call('POST', `/forms/templates/${id}/publish`, {});
  expect(refused.status).toBe(400);
  expect(refused.body.error).toMatch(/Page 3: 2 boxes seen on the page are not set up\. Page 5 has no boxes set up\./);

  // Settle both: the forgotten boxes of page 3 become fields; page 5 has nothing to fill in.
  await check.getByRole('listitem', { name: 'Page 3' }).getByRole('button', { name: 'Review the 2 boxes' }).click();
  await expect(page.getByText('Page 3 of 6')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Found: / })).toHaveCount(2);
  await page.getByRole('region', { name: 'Answer boxes found on the form' }).getByRole('button', { name: 'Add 2 fields' }).click();
  await check.getByRole('listitem', { name: 'Page 5' }).getByRole('button', { name: 'Nothing to fill in on this page' }).click();
  await expect(check.getByRole('status')).toHaveText('All 6 pages ready');

  // Zoom: a box stays exactly on its place on the page at every zoom.
  const W = tpl.pdf.pages[0].w, H = tpl.pdf.pages[0].h;
  await page.getByRole('button', { name: 'Previous page' }).click();
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(page.getByText('Page 1 of 6')).toBeVisible();
  const cell = tpl.fields.find((f: any) => f.pdfName === 'p1_r3_s2');
  const frame = page.locator('.form-preview-scroll');
  await page.getByRole('button', { name: 'Whole page' }).click();
  await expect.poll(async () => (await page.locator('.form-preview canvas').boundingBox())!.height).toBeLessThanOrEqual((await frame.evaluate((e) => e.clientHeight)) + 1);
  expect(await offset(page, cell, W, H)).toBeLessThan(1.5);
  const whole = await page.getByLabel('Zoom', { exact: true }).innerText();
  await page.getByRole('button', { name: 'Zoom out' }).click();
  await expect(page.getByLabel('Zoom', { exact: true })).not.toHaveText(whole);
  expect(await offset(page, cell, W, H)).toBeLessThan(1.5);
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  expect(await offset(page, cell, W, H)).toBeLessThan(1.5);
  await page.getByRole('button', { name: 'Whole page' }).click();
  await expect(page.getByLabel('Zoom', { exact: true })).toHaveText(whole);
  expect(await offset(page, cell, W, H)).toBeLessThan(1.5);

  // Repeat: three more boxes like this one, one under another.
  const count = async () => Number(/\d+/.exec(await page.getByRole('heading', { name: /^Fields \(\d+\)$/ }).innerText())![0]);
  await page.getByRole('button', { name: `Place of ${cell.label}`, exact: true }).click();
  await page.getByRole('button', { name: 'Move or add boxes' }).click();
  await page.getByRole('button', { name: 'Repeat…' }).click();
  const rep = page.getByRole('group', { name: 'Repeat the selected box' });
  await rep.getByLabel('More boxes').fill('3');
  await rep.getByLabel('Going').selectOption('down');
  await rep.getByRole('button', { name: 'Make 3 more' }).click();
  await expect(page.getByText(/^3 boxes made from/)).toBeVisible();
  expect(await count()).toBe(670);

  // Copy and paste: a second examiner signature box on page 6, under the first. Shortcuts do nothing while typing.
  const sig = tpl.fields.find((f: any) => f.pdfName === 'tp_signature');
  expect(sig).toMatchObject({ type: 'signature', signer: 'examiner' });
  for (let i = 0; i < 5; i++) await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByText('Page 6 of 6')).toBeVisible();
  await page.getByRole('button', { name: `Place of ${sig.label}`, exact: true }).click();
  await page.keyboard.press('Control+c');
  await expect(page.getByText(`Copied “${sig.label}”. Paste with Ctrl+V.`)).toBeVisible();
  await page.getByRole('group', { name: /^Field \d+:/ }).first().getByLabel('Label').click();
  await page.keyboard.press('Control+v');
  expect(await count()).toBe(670);
  await page.getByRole('button', { name: `Place of ${sig.label}`, exact: true }).click();
  await page.getByRole('button', { name: 'Paste', exact: true }).click();
  await expect(page.getByText(/^Pasted “/)).toBeVisible();
  expect(await count()).toBe(671);

  await page.getByLabel(/Renews this binder item/).selectOption(String(item.itemId));
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  const saved = (await admin.api.get(`/forms/templates/${id}`)).fields as any[];
  const pasted = saved[saved.length - 1];
  expect(pasted).toMatchObject({ type: 'signature', signer: 'examiner', place: { page: 5, x: sig.place.x, w: sig.place.w, h: sig.place.h } });
  expect(pasted.place.y).toBeCloseTo(sig.place.y - sig.place.h - 2, 1);
  expect(pasted.pdfName).toBeUndefined();
  const repeated = saved.filter((f) => f.place?.page === 0 && f.place.x === cell.place.x && !f.pdfName);
  expect(repeated.map((f) => f.place.y)).toEqual([1, 2, 3].map((i) => cell.place.y - i * cell.place.h));
  await expect(publish).toBeEnabled();
  await publish.click();
  await expect(page.getByText(/Published as version 1/)).toBeVisible();

  // A training captain fills it on the page, down to page 6.
  const tc = await pageAs(browser, TC);
  await tc.page.goto(`/pilots/${pid}/check`);
  await tc.page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await expect(tc.page.getByRole('img', { name: 'Form, page 6' })).toBeVisible({ timeout: 30_000 });
  await expect(tc.page.locator('[data-key]')).toHaveCount(671);
  const box = (k: string) => tc.page.locator(`[data-key="${k}"]`);
  const key = (pdfName: string) => saved.find((f) => f.pdfName === pdfName)!.key;
  await box(key('p1_r1_s1')).selectOption('3');
  // Radio buttons clear each other.
  const pic = saved.find((f) => f.pdfName === 'position' && f.pdfOption === 'PIC')!, sic = saved.find((f) => f.pdfName === 'position' && f.pdfOption === 'SIC')!;
  await box(pic.key).check();
  await box(sic.key).check();
  await expect(box(pic.key)).not.toBeChecked();
  await box(key('p6_r20_s5')).scrollIntoViewIfNeeded();
  await box(key('p6_r20_s5')).selectOption('B1');

  // Sign the first examiner box in the signing window; the second takes the same signature with one tap.
  await box(sig.key).click();
  const win = tc.page.getByRole('dialog', { name: `Sign: ${sig.label}` });
  await expect(win).toBeVisible();
  const pad = (await win.getByLabel('Sign here').boundingBox())!;
  await tc.page.mouse.move(pad.x + 40, pad.y + pad.height / 2);
  await tc.page.mouse.down();
  for (let i = 1; i <= 14; i++) await tc.page.mouse.move(pad.x + 40 + i * 18, pad.y + pad.height / 2 + (i % 2 ? 20 : -20));
  await tc.page.mouse.up();
  await win.getByRole('button', { name: 'Use this signature' }).click();
  await expect(win).toHaveCount(0);
  await expect(box(sig.key).getByRole('img')).toBeVisible();
  await expect(box(pasted.key)).toHaveText('Tap to put your signature here');
  await box(pasted.key).click();
  await expect(tc.page.getByRole('dialog')).toHaveCount(0);
  await expect(box(pasted.key).getByRole('img')).toBeVisible();
  // A signed box offers to take it out or sign again.
  await box(pasted.key).click();
  await expect(tc.page.getByRole('dialog').getByRole('button', { name: 'Take it out of this box' })).toBeVisible();
  await tc.page.getByRole('dialog').getByRole('button', { name: 'Keep it' }).click();

  await tc.page.getByRole('button', { name: 'Validate', exact: true }).click();
  await expect(tc.page.locator('.flash.ok')).toContainText('Signed and locked.', { timeout: 30_000 });
  const sub = (await tc.api.get<any[]>(`/pilots/${pid}/forms`)).find((x) => x.template === name)!;
  const filed = (await admin.api.get(`/forms/submissions/${sub.id}`)).data;
  expect(filed).toMatchObject({ [key('p1_r1_s1')]: '3', [key('p6_r20_s5')]: 'B1', [pic.key]: false, [sic.key]: true, [sig.key]: true, [pasted.key]: true, [key('trainee_signature')]: false });
  expect(admin.errors).toEqual([]);
  expect(tc.errors).toEqual([]);
});
