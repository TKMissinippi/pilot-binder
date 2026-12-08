// Back-scanning double-sided paper in two passes: the fronts, then the whole stack turned over and the backs (last
// sheet first). The app pairs each front with its back, shows the pairs to check, and only then splits the scan.
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { test, expect, ADMIN, go, pageAs, pilotId } from '../lib';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCAN = fs.readFileSync(path.join(here, '..', '..', 'server', 'test', 'fixtures', 'scan-medical.pdf'));

function crc32(b: Buffer) {
  let c = ~0;
  for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); }
  return ~c >>> 0;
}

/** A greyscale PNG of a scanned page: paper, with grey lines like a page of print when `lines` is set. */
function scannedPng(lines: boolean) {
  const W = 425, H = 550;
  const raw = Buffer.alloc((W + 1) * H, 250);
  for (let y = 0; y < H; y++) {
    raw[y * (W + 1)] = 0; // no filter
    if (lines && y > 60 && y < 480 && y % 18 < 4) raw.fill(70, y * (W + 1) + 50, y * (W + 1) + 1 + W - 50 - (y % 5) * 30);
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('back-scan double-sided paper in two passes: pair, check, split', async ({ browser }) => {
  test.setTimeout(240_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const id = await pilotId(api, 'Casey Nakamura');
  const sections = await api.get<{ id: number; num: string }[]>('/sections');
  const s01 = 1 + sections.findIndex((s) => s.num === '01');
  const sheets = await PDFDocument.load(await (await api.ctx.get(`/api/backscan/sheets?pilotId=${id}&sections=all&breaks=1`)).body());
  const scan = await PDFDocument.load(SCAN);

  // The stack: pilot sheet, section 01 sheet, a certificate printed on both sides, a break sheet, another certificate
  // printed on both sides. Fronts in order; backs last sheet first, as the feeder gives them after turning it over.
  const fronts = await PDFDocument.create();
  for (const [src, n] of [[sheets, 0], [sheets, s01], [scan, 0], [sheets, 1 + sections.length], [scan, 0]] as const) fronts.addPage((await fronts.copyPages(src, [n]))[0]);
  const backs = await PDFDocument.create();
  for (const lines of [true, false, true, false, false]) {
    const im = await backs.embedPng(scannedPng(lines));
    backs.addPage([612, 792]).drawImage(im, { x: 0, y: 0, width: 612, height: 792 });
  }

  await go(page, '/backscan');
  await page.getByLabel('Two passes, two files: the fronts, then the whole stack turned over for the backs').check();
  await expect(page.getByText('like turning the page of a book')).toBeVisible();
  await page.getByLabel('Fronts (PDF)').setInputFiles({ name: 'casey fronts.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await fronts.save()) });
  await page.getByLabel('Backs (PDF)').setInputFiles({ name: 'casey backs.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await backs.save()) });
  await page.getByRole('button', { name: 'Upload fronts and backs' }).click();
  await expect(page.getByText(/casey fronts\.pdf and casey backs\.pdf uploaded/)).toBeVisible();
  const row = page.getByRole('table', { name: 'Scans' }).getByRole('row', { name: /casey fronts\.pdf/ });
  await expect(row).toContainText('Check the fronts and backs are paired right', { timeout: 120_000 });
  await row.getByRole('button', { name: 'Open' }).click();

  // Each sheet with its front and back. Sheet 3's back is page 8 of the joined scan (the third back from the end).
  await expect(page.getByRole('heading', { name: 'Check the fronts and backs' })).toBeVisible();
  const pairs = page.getByRole('region', { name: 'Sheets' });
  await expect(pairs.locator('.pair')).toHaveCount(5);
  await expect(page.getByText('5 fronts and 5 backs')).toBeVisible();
  await expect(page.getByLabel(/After turning the whole stack over/)).toBeChecked();
  await expect(pairs.getByLabel('Sheet 3')).toContainText('Sheet 3 back');
  await expect(page.locator('.flash.warn')).toHaveCount(0);

  // The wrong order puts a page of print behind a separator sheet: flagged.
  // (Saved as soon as it is chosen: the choice shows once the server has it.)
  await page.getByLabel(/In the same order as the fronts/).click();
  await expect(page.getByLabel(/In the same order as the fronts/)).toBeChecked();
  await expect(page.getByText(/look.? wrongly paired/)).toBeVisible();
  await page.getByLabel(/After turning the whole stack over/).click();
  await expect(page.getByLabel(/After turning the whole stack over/)).toBeChecked();
  await expect(page.getByText(/look.? wrongly paired/)).toHaveCount(0);

  await page.getByRole('button', { name: 'The pairs are right: split into documents' }).click();
  await expect(page.getByText('Paired. Now check and file each document.')).toBeVisible();
  const docs = page.getByRole('region', { name: 'Documents to file' }).getByRole('article');
  await expect(docs).toHaveCount(2);
  // The two-sided certificate is one document, front then back; the section sheet sorted both.
  await expect(docs.nth(0)).toContainText('2 pages');
  await expect(docs.nth(0).locator('figcaption')).toHaveText([/Sheet 3 front/, /Sheet 3 back/]);
  await expect(docs.nth(1).locator('figcaption')).toHaveText([/Sheet 5 front/, /Sheet 5 back/]);
  const groups = page.getByRole('region', { name: 'Documents to file' }).getByRole('heading', { name: /^Section group/ });
  await expect(groups).toHaveCount(1);
  await expect(groups.nth(0)).toContainText('from the section sheet on page 2');
  await expect(page.getByText(/Double-sided, scanned in two passes/)).toBeVisible();

  // Back to the pairs while nothing is filed.
  await page.getByRole('button', { name: 'Check the pairs again' }).click();
  await expect(page.getByRole('heading', { name: 'Check the fronts and backs' })).toBeVisible();
  page.once('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Throw away this scan' }).click();
  await expect(page.getByRole('heading', { name: 'Back-scan paper binders' })).toBeVisible();

  // One file of fronts then backs with a back missing: the counts differ, and it says so.
  const one = await PDFDocument.create();
  for (const p of await one.copyPages(fronts, fronts.getPageIndices())) one.addPage(p);
  for (const p of await one.copyPages(backs, [0, 1, 2, 3])) one.addPage(p); // the pilot sheet's back missed
  await page.getByLabel('Two passes saved as one file: all the fronts, then all the backs').check();
  await page.getByLabel('Fronts then backs, in one PDF').setInputFiles({ name: 'casey both.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await one.save()) });
  const row2 = page.getByRole('table', { name: 'Scans' }).getByRole('row', { name: /casey both\.pdf/ });
  await expect(row2).toContainText('Check the fronts and backs are paired right', { timeout: 120_000 });
  await row2.getByRole('button', { name: 'Open' }).click();
  await expect(page.getByText(/The two passes don.t match: 5 fronts but 4 backs/)).toBeVisible();
  await expect(page.getByLabel('How many pages are fronts (the first pass)')).toHaveValue('5');
  page.once('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Throw away this scan' }).click();
  await expect(page.getByRole('heading', { name: 'Back-scan paper binders' })).toBeVisible();
  expect(errors).toEqual([]);
});
