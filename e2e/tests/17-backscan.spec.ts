// Back-scanning a paper binder: print separator sheets, upload the scan, see it read and split, correct the split,
// file a document as a paper record, skip the rest, and find it in the binder.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { test, expect, ADMIN, CHIEF, go, pageAs, pilotId } from '../lib';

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

  await page.getByLabel('Scanned binder (PDF)').setInputFiles({ name: 'casey binder.pdf', mimeType: 'application/pdf', buffer: pdf });
  await expect(page.getByText(/casey binder\.pdf uploaded/)).toBeVisible();
  const row = page.getByRole('table', { name: 'Scans' }).getByRole('row', { name: /casey binder\.pdf/ });
  // Read in the background: the list refreshes by itself.
  await expect(row).toContainText('2 documents to check and file', { timeout: 90_000 });
  await row.getByRole('button', { name: 'Open' }).click();

  const docs = page.getByRole('region', { name: 'Documents to file' }).getByRole('article');
  await expect(docs).toHaveCount(2);
  const first = docs.nth(0);
  await expect(first).toContainText('Looks like: Medical certificate');
  await expect(first.getByLabel('Pilot')).toHaveValue(String(id));
  await expect(first.getByLabel('Training item')).toHaveValue(/\d+/);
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
  await docs.nth(0).getByRole('button', { name: 'Skip' }).click();
  await expect(page.getByText('Everything in this scan is filed or skipped. The scan is finished.')).toBeVisible();
  await expect(page.getByRole('table', { name: 'Filed and skipped' })).toContainText('Filed');

  // The record waits for a second person: not the admin who filed it, but the chief pilot can approve it.
  await go(page, '/approvals');
  const mine = page.getByRole('heading', { name: /Waiting for someone else/ }).locator('..');
  await expect(mine).toContainText('Casey Nakamura');
  await expect(mine).toContainText('Medical certificate');
  const chief = await pageAs(browser, CHIEF);
  await go(chief.page, '/approvals');
  await chief.page.getByRole('button', { name: /Casey Nakamura · Medical certificate/ }).filter({ hasText: 'from the paper binder' }).first().click();
  await expect(chief.page.getByText(/From the paper binder \(back-scan/)).toBeVisible();
  await chief.page.getByRole('button', { name: 'Approve and file' }).click();
  await expect(chief.page.getByRole('status')).toContainText('approved');

  // In the binder: the record's history says it came from the paper binder (filed as current, or as history
  // behind a newer medical already on file).
  await go(page, `/pilots/${id}`);
  const medId = (await api.get<any>(`/pilots/${id}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.name === 'Medical certificate').itemId;
  const medRow = page.locator(`#item-${medId}`);
  await medRow.getByRole('button', { name: 'History' }).click();
  await expect(page.getByRole('dialog', { name: 'History: Medical certificate' })).toContainText('From the paper binder');
  expect(errors).toEqual([]);
  expect(chief.errors).toEqual([]);
});

test('back-scanning is for administrators only', async ({ browser }) => {
  const { page, api } = await pageAs(browser, CHIEF);
  expect((await api.call('GET', '/backscan')).status).toBe(403);
  await go(page, '/approvals');
  await expect(page.getByRole('link', { name: 'Back-scan paper binders' })).toHaveCount(0);
});
