// Back-scanning a paper binder: print separator sheets, upload the scan, see it read and split, correct the split,
// file a document as a paper record, skip the rest, and find it in the binder.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { test, expect, ADMIN, CHIEF, go, pageAs, pilotId, adminsNeedSomeoneElse, rowMenu } from '../lib';

adminsNeedSomeoneElse(); // these tests are about the second pair of eyes

const here = path.dirname(fileURLToPath(import.meta.url));
const SCAN = fs.readFileSync(path.join(here, '..', '..', 'server', 'test', 'fixtures', 'scan-medical.pdf'));

test('back-scan a paper binder: sheets, upload, reading, split, file and skip', async ({ browser }) => {
  test.setTimeout(180_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const id = await pilotId(api, 'Casey Nakamura');
  await go(page, '/backscan');
  await expect(page.getByRole('heading', { name: 'Back-scan paper binders' })).toBeVisible();

  // Separator sheets for the pilot download as a PDF: a pilot sheet, one per section, and break sheets.
  await page.getByLabel('Pilot for the sheets').selectOption(String(id));
  await page.getByLabel('Break sheets').fill('2');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download sheets (PDF)' }).click()]);
  expect(dl.suggestedFilename()).toMatch(/^Separator sheets - .+\.pdf$/);
  const sheets = await PDFDocument.load(fs.readFileSync((await dl.path())!));
  const sections = await api.get<{ id: number; num: string }[]>('/sections');
  expect(sheets.getPageCount()).toBe(1 + sections.length + 2);

  // The "scan": pilot sheet, a certificate, the section 01 sheet, the certificate again.
  const binder = await PDFDocument.create();
  const scan = await PDFDocument.load(SCAN);
  const s01 = 1 + sections.findIndex((s) => s.num === '01');
  for (const [src, n] of [[sheets, 0], [scan, 0], [sheets, s01], [scan, 0]] as const) binder.addPage((await binder.copyPages(src, [n]))[0]);
  const pdf = Buffer.from(await binder.save());

  await page.getByLabel('Scan PDF').setInputFiles({ name: 'casey binder.pdf', mimeType: 'application/pdf', buffer: pdf });
  await expect(page.getByText(/casey binder\.pdf uploaded/)).toBeVisible();
  const row = page.getByRole('table', { name: 'Scans' }).getByRole('row', { name: /casey binder\.pdf/ });
  // Read in the background: the list refreshes by itself.
  await expect(row).toContainText('2 documents to check and file', { timeout: 90_000 });
  await row.getByRole('button', { name: 'Open' }).click();

  const docs = page.getByRole('region', { name: 'Documents to file' }).getByRole('article');
  await expect(docs).toHaveCount(2);
  // Grouped by the section sheets: the document after the section 01 sheet sits under that section's heading.
  const groups = page.getByRole('region', { name: 'Documents to file' }).getByRole('heading', { name: /^Section group/ });
  await expect(groups).toHaveCount(2);
  await expect(groups.nth(0)).toContainText('No section sheet');
  await expect(groups.nth(1)).toContainText(`Section ${sections.find((s) => s.num === '01')!.num}`);
  await expect(groups.nth(1)).toContainText('section sheet on page 3');
  await expect(docs.nth(1)).toContainText(/Section\s*01 /);
  const first = docs.nth(0);
  await expect(first).toContainText('Medical certificate');
  await expect(first.getByLabel('Pilot')).toHaveValue(String(id));
  await expect(first.getByLabel('Training item')).toHaveValue(/\d+/);
  // Read from the page, so marked as suggested; the pilot came from the pilot sheet, so it is not.
  await expect(first.locator('.field > span', { hasText: /^Training item/ })).toContainText('Suggested');
  await expect(first.locator('.field > span', { hasText: /^Pilot/ })).not.toContainText('Suggested');
  await expect(first.getByLabel('Completed / issued')).toHaveValue('2026-03-14');
  await expect(first.getByRole('link', { name: 'Open as PDF' })).toHaveAttribute('href', /\/api\/backscan\/parts\/\d+\/pdf/);

  // Correcting the split: leave a page out, put it back.
  const second = docs.nth(1);
  await second.getByRole('button', { name: 'Leave out' }).click();
  await expect(page.getByText('Page 4 left out.')).toBeVisible();
  await expect(docs).toHaveCount(1);
  await page.getByRole('button', { name: 'Put back' }).click();
  await expect(page.getByText('Page 4 put back.')).toBeVisible();
  // Put back into the document before it in the scan: one document of two pages.
  await expect(docs).toHaveCount(1);
  await expect(docs.nth(0)).toContainText('2 pages');
  await docs.nth(0).getByRole('button', { name: 'Split here' }).click();
  await expect(docs).toHaveCount(2);

  // File the first as a paper record; skip the second. The scan is then finished.
  await docs.nth(0).getByRole('button', { name: 'File in the binder' }).click();
  await expect(page.getByRole('status')).toContainText(/^Filed/);
  await expect(docs).toHaveCount(1);
  // Skipping the last document finishes the scan, so it asks first; the skip can be undone for a week after.
  await docs.nth(0).getByRole('button', { name: 'Skip' }).click();
  const asked = page.getByRole('dialog', { name: 'Skip the last document?' });
  await asked.getByRole('button', { name: 'Cancel' }).click();
  await expect(docs).toHaveCount(1);
  await docs.nth(0).getByRole('button', { name: 'Skip' }).click();
  await asked.getByRole('button', { name: 'Skip and finish' }).click();
  await expect(page.getByText('Scan finished.')).toBeVisible();
  await expect(page.getByText(/The upload is kept until/)).toBeVisible();
  await page.getByRole('button', { name: 'Undo skip' }).click();
  await expect(page.getByText('Back in the list to file.')).toBeVisible();
  await expect(docs).toHaveCount(1);
  await docs.nth(0).getByRole('button', { name: 'Skip' }).click();
  await asked.getByRole('button', { name: 'Skip and finish' }).click();
  await expect(page.getByText('Scan finished.')).toBeVisible();
  await expect(page.getByRole('table', { name: 'Filed and skipped' })).toContainText('Filed');

  // The pages of a finished scan can't be opened one by one, so their pictures are not links.
  await page.getByText(/^Separator sheets \(/).click();
  await expect(page.locator('.bs-seps .thumb').first()).toBeVisible();
  await expect(page.locator('.thumb-open')).toHaveCount(0);

  // The record waits for a second person: not the admin who filed it, but the chief pilot can approve it.
  await go(page, '/approvals');
  const mine = page.getByRole('heading', { name: /Waiting for someone else/ }).locator('..');
  await expect(mine).toContainText('Casey Nakamura');
  await expect(mine).toContainText('Medical certificate');
  const chief = await pageAs(browser, CHIEF);
  await go(chief.page, '/approvals');
  await chief.page.getByRole('button', { name: /Casey Nakamura · Medical certificate/ }).filter({ hasText: 'paper binder' }).first().click();
  await expect(chief.page.getByText(/From the paper binder \(back-scan/)).toBeVisible();
  await chief.page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(chief.page.getByRole('status')).toContainText('approved');

  // In the binder: the record's history says it came from the paper binder (filed as current, or as history
  // behind a newer medical already on file).
  await go(page, `/pilots/${id}`);
  const medId = (await api.get<any>(`/pilots/${id}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.name === 'Medical certificate').itemId;
  const medRow = page.locator(`#item-${medId}`);
  await rowMenu(medRow, 'History');
  await expect(page.getByRole('dialog', { name: 'History: Medical certificate' })).toContainText('From the paper binder');
  expect(errors).toEqual([]);
  expect(chief.errors).toEqual([]);
});

test('separator sheets for only the sections picked', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const id = await pilotId(api, 'Casey Nakamura');
  const sections = await api.get<{ id: number; num: string; name: string }[]>('/sections');
  await go(page, '/backscan');
  await page.getByLabel('Pilot for the sheets').selectOption(String(id));
  await page.getByLabel('Break sheets').fill('0');
  await expect(page.getByText(`Section sheets: all ${sections.length}`)).toBeVisible();
  await page.getByText('Section sheets:').click();
  await page.getByRole('button', { name: 'None' }).click();
  await expect(page.getByText('Section sheets: none')).toBeVisible();
  const two = [sections[0], sections[2]];
  for (const s of two) await page.getByRole('checkbox', { name: `${s.num} ${s.name}` }).check();
  await expect(page.getByText(`Section sheets: 2 of ${sections.length}`)).toBeVisible();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download sheets (PDF)' }).click()]);
  expect((await PDFDocument.load(fs.readFileSync((await dl.path())!))).getPageCount()).toBe(1 + 2);
  // Select all puts every section back.
  await page.getByRole('button', { name: 'Select all' }).click();
  await expect(page.getByText(`Section sheets: all ${sections.length}`)).toBeVisible();
  expect(errors).toEqual([]);
});

test('the item and date chosen for a document stay with its pages when the split changes', async ({ browser }) => {
  test.setTimeout(180_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const id = await pilotId(api, 'Casey Nakamura');
  const sections = await api.get<{ id: number; num: string }[]>('/sections');
  const sheets = await PDFDocument.load(await (await api.ctx.get(`/api/backscan/sheets?pilotId=${id}&sections=all&breaks=2`)).body());
  // Pilot sheet, then three one-page documents with section and break sheets between them: pages 2, 4 and 6.
  const s01 = 1 + sections.findIndex((s) => s.num === '01');
  const brk = 1 + sections.length;
  const scan = await PDFDocument.load(SCAN);
  const binder = await PDFDocument.create();
  for (const [src, n] of [[sheets, 0], [scan, 0], [sheets, s01], [scan, 0], [sheets, brk], [scan, 0]] as const) binder.addPage((await binder.copyPages(src, [n]))[0]);
  await go(page, '/backscan');
  await page.getByLabel('Scan PDF').setInputFiles({ name: 'three docs.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await binder.save()) });
  const row = page.getByRole('table', { name: 'Scans' }).getByRole('row', { name: /three docs\.pdf/ });
  await expect(row).toContainText('3 documents to check and file', { timeout: 90_000 });
  await row.getByRole('button', { name: 'Open' }).click();
  const docs = page.getByRole('region', { name: 'Documents to file' }).getByRole('article');
  await expect(docs).toHaveCount(3);

  // Choose an item and a date for the second document (page 4), then join the first two.
  const items = await api.get<{ id: number; name: string; active: boolean }[]>('/training');
  const other = items.find((i) => i.active && i.name === 'G1 Critical Incident Reporting') ?? items.find((i) => i.active)!;
  await docs.nth(1).getByLabel('Training item').selectOption(String(other.id));
  await docs.nth(1).getByLabel('Completed / issued').fill('2024-07-07');
  await docs.nth(0).getByRole('button', { name: 'Join with the next document' }).click();
  await expect(page.getByText('Joined into one document.')).toBeVisible();
  await expect(docs).toHaveCount(2);
  // The page 6 document keeps what was read from it; it does not take over the choices made for page 4.
  await expect(docs.nth(1)).toContainText('Page 6');
  await expect(docs.nth(1).getByLabel('Training item')).not.toHaveValue(String(other.id));
  await expect(docs.nth(1).getByLabel('Completed / issued')).not.toHaveValue('2024-07-07');
  // Nothing from this scan was filed, so it can go.
  expect((await api.call('DELETE', `/backscan/${page.url().match(/backscan\/(\d+)/)![1]}`)).status).toBe(200);
  expect(errors).toEqual([]);
});

test('with no pilot sheet, what is read from the page is filled in for checking, and can be changed', async ({ browser }) => {
  test.setTimeout(180_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const id = await pilotId(api, 'Casey Nakamura');
  const other = (await api.get<{ id: number; status: string }[]>('/pilots')).find((p) => p.status === 'active' && p.id !== id)!.id;
  // A document with the pilot's name and the dates printed on it, and no separator sheets at all.
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pg = doc.addPage([612, 792]);
  ['MEDICAL CERTIFICATE', 'Name / Nom: NAKAMURA, Casey', 'Date of examination 2026-03-14', 'Date of expiry 2027-03-31']
    .forEach((t, i) => pg.drawText(t, { x: 60, y: 720 - i * 28, size: i ? 13 : 20, font }));
  await go(page, '/backscan');
  await page.getByLabel('Scan PDF').setInputFiles({ name: 'no sheets.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) });
  const row = page.getByRole('table', { name: 'Scans' }).getByRole('row', { name: /no sheets\.pdf/ });
  await expect(row).toContainText('1 document to check and file', { timeout: 90_000 });
  await row.getByRole('button', { name: 'Open' }).click();
  const card = page.getByRole('region', { name: 'Documents to file' }).getByRole('article').first();
  // Filled in from the page, each marked Suggested, and File is ready to press.
  await expect(card.getByLabel('Pilot')).toHaveValue(String(id));
  await expect(card.locator('.field > span', { hasText: /^Pilot/ })).toContainText('Suggested');
  await expect(card.getByLabel('Training item').locator('option:checked')).toHaveText('Medical certificate');
  await expect(card.getByLabel('Completed / issued')).toHaveValue('2026-03-14');
  await expect(card.getByRole('button', { name: 'File in the binder' })).toBeEnabled();
  await expect(card).not.toContainText('Choose the pilot');
  // Changing one is kept, and its Suggested mark goes.
  await card.getByLabel('Pilot').selectOption(String(other));
  await expect(page.getByText('Saved.')).toBeVisible();
  await expect(card.getByLabel('Pilot')).toHaveValue(String(other));
  await expect(card.locator('.field > span', { hasText: /^Pilot/ })).not.toContainText('Suggested');
  expect((await api.call('DELETE', `/backscan/${page.url().match(/backscan\/(\d+)/)![1]}`)).status).toBe(200);
  expect(errors).toEqual([]);
});

test('back-scanning is for administrators only', async ({ browser }) => {
  const { page, api } = await pageAs(browser, CHIEF);
  expect((await api.call('GET', '/backscan')).status).toBe(403);
  await go(page, '/approvals');
  await expect(page.getByRole('link', { name: 'Back-scan paper binders' })).toHaveCount(0);
});

test('a stack scanned with no separator sheets is split on screen, each document with a suggested section', async ({ browser }) => {
  test.setTimeout(180_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const id = await pilotId(api, 'Casey Nakamura');
  const sections = await api.get<{ id: number; num: string; name: string }[]>('/sections');
  const dg = sections.find((s) => s.num === '07')!;
  // The stack: a scanned medical certificate, a two-page check report, a dangerous goods certificate and a letter.
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage((await doc.copyPages(await PDFDocument.load(SCAN), [0]))[0]);
  for (const lines of [
    ['Line check report', 'Page 1 of 2', 'A made-up report for testing.'],
    ['Line check report', 'Page 2 of 2', 'Signed by a made-up check pilot.'],
    ['DANGEROUS GOODS', 'Certificate of training', 'Completed 2025-02-10 by a made-up pilot.'],
    ['A made-up letter with nothing to go by.'],
  ]) { const pg = doc.addPage([612, 792]); lines.forEach((l, i) => pg.drawText(l, { x: 50, y: 730 - i * 26, size: i === 0 ? 18 : 12, font })); }

  await go(page, '/backscan');
  await page.getByLabel('Pilot for the scan').selectOption(String(id));
  await page.getByLabel('Scan PDF').setInputFiles({ name: 'whole stack.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) });
  const row = page.getByRole('table', { name: 'Scans' }).getByRole('row', { name: /whole stack\.pdf/ });
  await expect(row).toContainText('1 document to check and file', { timeout: 90_000 });
  await row.getByRole('button', { name: 'Open' }).click();

  // No sheets were found, so the scan opens ready to split: every page, large, in one long document.
  await expect(page.getByRole('heading', { name: 'Split into documents' })).toBeVisible();
  const bar = page.getByRole('region', { name: 'Save the split' });
  await expect(bar).toContainText('1 document from 5 pages');
  await expect(page.getByRole('list', { name: 'Pages of the scan' }).getByRole('listitem')).toHaveCount(5);
  // The page is drawn large from the scan itself.
  await expect(page.locator('.bsplit-paper[data-state="ready"]').first()).toBeVisible({ timeout: 30_000 });

  // PTR marks where a document seems to start (page 1 of 2, a heading), never the "page 2 of 2".
  await expect(page.getByRole('status')).toContainText('2 pages look like the start of a new document');
  await expect(page.getByRole('button', { name: 'New document starts at page 2' })).toContainText('page 1 of 2');
  await expect(page.getByRole('button', { name: 'New document starts at page 3' })).not.toContainText('Looks like');
  await page.getByRole('button', { name: 'Split at all 2' }).click();
  await expect(bar).toContainText('3 documents from 5 pages');
  // The letter is cut off by hand, undone, and cut off again.
  await page.getByRole('button', { name: 'New document starts at page 5' }).click();
  await expect(bar).toContainText('4 documents');
  await bar.getByRole('button', { name: 'Undo' }).click();
  await expect(bar).toContainText('3 documents');
  await page.getByRole('button', { name: 'New document starts at page 5' }).click();
  // A page is left out and put back.
  await page.getByRole('button', { name: 'Leave out page 3' }).click();
  await expect(bar).toContainText('4 documents from 4 pages');
  await page.getByRole('button', { name: 'Put page 3 back' }).click();
  await expect(bar).toContainText('4 documents from 5 pages');

  // Each document says what it looks like and where it would go, as soon as it is cut out.
  await expect(page.getByRole('group', { name: 'Document 1' })).toContainText('Medical certificate');
  await expect(page.getByRole('group', { name: 'Document 1' })).toContainText(/\d\d [A-Z]/);
  await expect(page.getByRole('group', { name: 'Document 3' })).toContainText(`${dg.num} ${dg.name}`);
  await expect(page.getByRole('group', { name: 'Document 4' })).toContainText('No section suggested');
  // Joining and splitting again from the document's own header.
  await page.getByRole('button', { name: 'Join document 4 with the one above' }).click();
  await expect(bar).toContainText('3 documents');
  await page.getByRole('button', { name: 'New document starts at page 5' }).click();

  // Nothing is saved until Done; then each document is checked and filed as before, the section filled in to check.
  expect((await api.get<any>(`/backscan/${(await api.get<any>('/backscan')).batches[0].id}`)).parts).toHaveLength(1);
  await bar.getByRole('button', { name: 'Save 4 documents' }).click();
  await expect(page.getByText('Split into 4 documents.')).toBeVisible();
  const docs = page.getByRole('region', { name: 'Documents to file' }).getByRole('article');
  await expect(docs).toHaveCount(4);
  await expect(docs.nth(0)).toContainText('Medical certificate');
  // The dangerous goods certificate is headed for section 07, by the item it looks like or by the section's name.
  await expect(docs.nth(2)).toContainText(`${dg.num} ${dg.name}`);
  // It can be opened again to change the split, and left without saving.
  await page.getByRole('button', { name: 'Split pages' }).click();
  await expect(page.getByRole('region', { name: 'Save the split' })).toContainText('4 documents from 5 pages');
  await page.getByRole('region', { name: 'Save the split' }).getByRole('button', { name: 'Cancel' }).click();
  await expect(docs).toHaveCount(4);
  await api.ok('DELETE', `/backscan/${(await api.get<any>('/backscan')).batches[0].id}`);
  expect(errors).toEqual([]);
});
