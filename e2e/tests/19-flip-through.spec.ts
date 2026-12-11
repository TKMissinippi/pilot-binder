// The flip-through view: a pilot's binder as a book. Real documents drawn by pdf.js in the browser (a two-page
// certificate and a black-and-white feeder scan with an accented name), page turns by key, swipe and tab,
// "not on file" pages, the remembered choice, the audit trail, and what a training captain may see.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { test, expect, ADMIN, CHIEF, TC, pageAs, pilotId, signIn, today } from '../lib';
import type { Locator, Page } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
// The made-up certificate saved the way feeder scanners do in black-and-white mode (CCITT Group 4).
const G4 = fs.readFileSync(path.join(here, '..', '..', 'server', 'test', 'fixtures', 'scan-medical-g4.pdf'));

async function twoPages() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  for (const n of [1, 2]) pdf.addPage([612, 792]).drawText(`FLIP TEST CERTIFICATE PAGE ${n}`, { x: 60, y: 700, size: 24, font });
  return Buffer.from(await pdf.save());
}

/** Dark pixels on a drawn page: proof it shows the document, not an empty canvas. */
const ink = (canvas: Locator) => canvas.evaluate((c: HTMLCanvasElement) => {
  const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 300) n++;
  return n;
});
const counter = async (page: Page) => Number((await page.getByText(/^Page \d+/).textContent())!.match(/Page (\d+)/)![1]);

test('flip through a binder: cover, sections, real documents, missing pages, turning, audit', async ({ browser }) => {
  test.setTimeout(150_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const pid = await pilotId(api, 'Alex Gauthier');
  const before = await api.get(`/pilots/${pid}/book`);

  // A two-page certificate for a recurrent item, approved by someone else, and an old scan filed to section 03.
  const item = before.sections.flatMap((s: any) => s.items.map((i: any) => ({ ...i, sec: s }))).find((i: any) => i.sec.num && /PPC|Recurrent|CRM|Dangerous/i.test(i.name))
    ?? before.sections[0].items[0];
  const up = await api.upload(`/pilots/${pid}/documents`, { itemId: String(item.itemId) }, { name: 'flip test certificate.pdf', mimeType: 'application/pdf', buffer: await twoPages() });
  expect(up.status).toBe(200);
  const rec = await api.post('/records', { pilotId: pid, itemId: item.itemId, completedOn: today(-3), documentId: up.body.id, documentExpiry: item.rule === 'document' ? today(300) : null });
  await (await signIn(CHIEF)).post(`/records/${rec.id}/decide`, { approve: true });
  const sections = await api.get<{ id: number; num: string }[]>('/sections');
  const scanName = 'Médical — ancien (numérisé).pdf';
  expect((await api.upload(`/pilots/${pid}/documents`, { sectionId: String(sections.find((s) => s.num === '03')!.id) }, { name: scanName, mimeType: 'application/pdf', buffer: G4 })).status).toBe(200);

  await page.goto(`/pilots/${pid}`);
  await page.getByRole('button', { name: 'Flip through' }).click();
  const cover = page.getByRole('article', { name: 'Cover' });
  await expect(cover.getByRole('heading', { name: 'Alex Gauthier' })).toBeVisible();
  await expect(cover).toContainText('BE20');

  // The section's tab opens its divider; the item's row opens its certificate, drawn on screen.
  const tabs = page.getByRole('navigation', { name: 'Sections' });
  await tabs.getByRole('button', { name: new RegExp(`^${item.sec.num}`) }).click();
  const divider = page.getByRole('article', { name: new RegExp(`^Section ${item.sec.num}`) });
  await expect(divider).toBeVisible();
  await expect(tabs.getByRole('button', { name: new RegExp(`^${item.sec.num}`) })).toHaveAttribute('aria-current', 'true');
  await divider.getByRole('button', { name: item.name, exact: true }).click();
  const p1 = page.getByRole('article', { name: `${item.name}, page 1 of 2` });
  await expect(p1).toBeVisible();
  await expect(p1).toContainText('v');
  await expect(p1.locator('.pdf-page')).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  expect(await ink(p1.locator('canvas'))).toBeGreaterThan(200);
  // Wide screen: both pages of the certificate side by side.
  const p2 = page.getByRole('article', { name: `${item.name}, page 2 of 2` });
  await expect(p2.locator('.pdf-page')).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });

  // Turning: arrow keys, the page edge, and a swipe.
  let at = await counter(page);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => counter(page)).toBe(at + 2);
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect.poll(() => counter(page)).toBe(at);
  const desk = page.locator('.book-desk');
  const box = (await desk.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => counter(page)).toBe(at + 2);

  // A missing item has its own page.
  const book = await api.get(`/pilots/${pid}/book`);
  const missing = book.sections.flatMap((s: any) => s.items.map((i: any) => ({ ...i, sec: s }))).find((i: any) => !i.documents.length && i.status === 'missing');
  if (missing) {
    await tabs.getByRole('button', { name: new RegExp(`^${missing.sec.num}`) }).click();
    await page.getByRole('article', { name: new RegExp(`^Section ${missing.sec.num}`) }).getByRole('button', { name: missing.name, exact: true }).click();
    await expect(page.getByRole('article', { name: `${missing.name}: not on file` })).toContainText('Not on file');
  }

  // Other documents: the black-and-white scan, accented name and all, decoded and drawn in the browser.
  await tabs.getByRole('button', { name: /^Other/ }).click();
  await expect(page.getByRole('article', { name: 'Other documents' })).toContainText(scanName);
  const scan = page.getByRole('article', { name: `${scanName}, page 1 of 1` });
  await expect(scan.locator('.pdf-page')).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  expect(await ink(scan.locator('canvas'))).toBeGreaterThan(200);
  // "Open this document on its own" serves the file under its own name.
  const own = await page.request.get(await page.getByRole('link', { name: 'Open this document on its own' }).getAttribute('href') as string);
  expect(own.status()).toBe(200);
  expect(own.headers()['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent(scanName).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`);

  // The choice is remembered.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Flip through' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('article', { name: 'Cover' })).toBeVisible();

  // Each opening is in the audit log, and the pages fetched for it are marked as part of the book.
  const flips = await api.get<any[]>(`/audit?action=binder.flipped&entityId=${pid}&limit=5`);
  expect(flips.length).toBeGreaterThanOrEqual(2);
  const views = await api.get<any[]>('/audit?action=document.viewed&limit=50');
  expect(views.some((v) => JSON.parse(v.detail).via === 'book' && JSON.parse(v.detail).pilotId === pid)).toBe(true);
  expect(errors).toEqual([]);
});

test('a training captain flips through their fleet only, without medical items', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, TC);
  const admin = await signIn(ADMIN);
  const be20 = await pilotId(admin, 'Alex Gauthier');
  const c550 = await pilotId(admin, 'Sam Okafor');
  const book = await api.get(`/pilots/${be20}/book`);
  const names = book.sections.flatMap((s: any) => s.items.map((i: any) => i.name));
  expect(names.length).toBeGreaterThan(0);
  expect(names).not.toContain('Medical certificate');
  expect((await api.call('GET', `/pilots/${c550}/book`)).status).toBe(403);
  await page.goto(`/pilots/${be20}`);
  await page.getByRole('button', { name: 'Flip through' }).click();
  await expect(page.getByRole('article', { name: 'Cover' })).toBeVisible();
  await expect(page.getByRole('article', { name: 'Cover' })).toContainText('Not recorded'); // no personal details for captains
  expect(errors).toEqual([]);
});

test('only the latest training is in the book; the earlier version is kept as history', async ({ browser }) => {
  test.setTimeout(120_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const pid = await pilotId(api, 'Alex Gauthier');
  const before = await api.get(`/pilots/${pid}/book`);
  const item = before.sections.flatMap((s: any) => s.items.map((i: any) => ({ ...i, sec: s }))).find((i: any) => i.sec.num && /Dangerous|CRM|Recurrent/i.test(i.name))
    ?? before.sections[0].items[0];
  const chief = await signIn(CHIEF);
  const file = async (completedOn: string, name: string) => {
    const up = await api.upload(`/pilots/${pid}/documents`, { itemId: String(item.itemId) }, { name, mimeType: 'application/pdf', buffer: await twoPages() });
    const rec = await api.post('/records', { pilotId: pid, itemId: item.itemId, completedOn, documentId: up.body.id, documentExpiry: item.rule === 'document' ? today(300) : null });
    await chief.post(`/records/${rec.id}/decide`, { approve: true });
    return up.body.id as number;
  };
  const oldDoc = await file(today(-200), 'earlier certificate.pdf');
  const newDoc = await file(today(-2), 'latest certificate.pdf');

  const book = await api.get(`/pilots/${pid}/book`);
  const got = book.sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === item.itemId);
  expect(got.documents.map((d: any) => d.id)).toEqual([newDoc]);
  expect(got.earlier).toBeGreaterThanOrEqual(1);
  // Still on file: History lists the earlier record with its document.
  const hist = await api.get<any[]>(`/pilots/${pid}/items/${item.itemId}/history`);
  expect(hist.map((h) => h.document_id)).toContain(oldDoc);

  await page.goto(`/pilots/${pid}`);
  await page.getByRole('button', { name: 'Flip through' }).click();
  const tabs = page.getByRole('navigation', { name: 'Sections' });
  await tabs.getByRole('button', { name: new RegExp(`^${item.sec.num}`) }).click();
  await page.getByRole('article', { name: new RegExp(`^Section ${item.sec.num}`) }).getByRole('button', { name: item.name, exact: true }).click();
  const p1 = page.getByRole('article', { name: `${item.name}, page 1 of 2` });
  await expect(p1).toContainText(/earlier versions? kept as history/);
  await expect(page.getByText('Older version')).toHaveCount(0);
  expect(errors).toEqual([]);
});
