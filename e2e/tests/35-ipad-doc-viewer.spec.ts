// Documents on an iPad open inside the app, in a viewer with a Close button, never by taking the whole window
// over: in the app added to the home screen a PDF opened the usual way has no way back. The binder's View
// button, the audit pack and the pilots' phone app all use it; with a mouse, links still open a new tab or
// download as before (04-binder, 19-flip-through). Made-up data only.
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Browser, Locator } from '@playwright/test';
import { test, expect, ADMIN, BASE, CHIEF, TZ, pilotEmail, pilotId, signIn, today, watchErrors } from '../lib';

const IPAD = { width: 810, height: 1080 };

async function twoPages(title: string) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  for (const n of [1, 2]) pdf.addPage([612, 792]).drawText(`${title} PAGE ${n}`, { x: 60, y: 700, size: 24, font });
  return Buffer.from(await pdf.save());
}

/** A touch-screen iPad, signed in. */
async function ipad(browser: Browser, email: string) {
  const api = await signIn(email);
  const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, serviceWorkers: 'block', timezoneId: TZ, viewport: IPAD, hasTouch: true, isMobile: true,
    storageState: await api.ctx.storageState(), extraHTTPHeaders: { 'x-forwarded-for': api.ip } });
  const page = await ctx.newPage();
  return { ctx, page, api, errors: watchErrors(page) };
}

const ink = (canvas: Locator) => canvas.evaluate((c: HTMLCanvasElement) => {
  const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 300) n++;
  return n;
});

test('on an iPad, View opens the document inside the app and Close goes straight back to the binder', async ({ browser }) => {
  test.setTimeout(90_000);
  const { ctx, page, api, errors } = await ipad(browser, ADMIN);
  const pid = await pilotId(api, 'Alex Gauthier');
  const book = await api.get(`/pilots/${pid}/book`);
  const item = book.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent') ?? book.sections[0].items[0];
  const up = await api.upload(`/pilots/${pid}/documents`, { itemId: String(item.itemId) }, { name: 'ipad viewer test.pdf', mimeType: 'application/pdf', buffer: await twoPages('IPAD VIEWER') });
  expect(up.status).toBe(200);
  const rec = await api.post('/records', { pilotId: pid, itemId: item.itemId, completedOn: today(-2), documentId: up.body.id, documentExpiry: item.rule === 'document' ? today(300) : null });
  await (await signIn(CHIEF)).post(`/records/${rec.id}/decide`, { approve: true });

  await page.goto(`/pilots/${pid}?item=${item.itemId}`);
  const url = page.url();
  const view = page.getByRole('link', { name: 'View', exact: true }).first();
  await expect(view).toBeVisible();
  let popups = 0;
  ctx.on('page', () => { popups++; });
  await view.click();

  const viewer = page.getByRole('dialog');
  await expect(viewer).toContainText('ipad viewer test.pdf');
  await expect(viewer).toContainText('2 pages');
  const first = viewer.getByRole('img', { name: /page 1$/ });
  await expect(first).toBeVisible();
  await expect.poll(() => ink(first), { timeout: 15_000 }).toBeGreaterThan(200);
  await expect(viewer.getByRole('button', { name: 'Save or share' })).toBeEnabled();
  expect(page.url()).toBe(url);
  expect(popups).toBe(0);

  await viewer.getByRole('button', { name: '‹ Close' }).click();
  await expect(viewer).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Alex Gauthier' })).toBeVisible();

  // The audit pack too: in the viewer, not a download that leaves the app.
  await page.getByRole('link', { name: 'Audit pack (PDF)' }).click();
  await expect(viewer).toContainText(/Audit pack Alex.Gauthier .* · \d+ pages/);
  await expect.poll(() => ink(viewer.getByRole('img', { name: /page 1$/ })), { timeout: 20_000 }).toBeGreaterThan(200);
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  expect(popups).toBe(0);
  expect(errors).toEqual([]);
  await ctx.close();
});

test('in the pilots\' phone app, View your document opens in the viewer with a way back', async ({ browser }) => {
  test.setTimeout(90_000);
  const admin = await signIn(ADMIN);
  const chief = await signIn(CHIEF);
  // Pilots open their own documents only when they see more than how current they are.
  await admin.patch('/settings', { pilotsCurrencyOnly: false });
  try {
    const phone = await ipad(browser, pilotEmail(6));
    const me = await phone.api.get('/me');
    // Their own personal documents, here a medical the office filed for them.
    const binder = await admin.get(`/pilots/${me.pilotId}`);
    const item = binder.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'medical' && i.assignment === 'active');
    const up = await admin.upload(`/pilots/${me.pilotId}/documents`, { itemId: String(item.itemId) }, { name: 'my certificate.pdf', mimeType: 'application/pdf', buffer: await twoPages('PILOT VIEWER') });
    const rec = await admin.post('/records', { pilotId: me.pilotId, itemId: item.itemId, completedOn: today(-1), documentId: up.body.id, documentExpiry: item.rule === 'document' ? today(300) : null });
    await chief.post(`/records/${rec.id}/decide`, { approve: true });
    expect((await phone.api.get('/my/binder')).items.find((i: any) => i.itemId === item.itemId).documentId).toBe(up.body.id);

    await phone.page.goto(`/pilot/item/${item.itemId}`);
    await phone.page.getByTestId('view-doc').click();
    const viewer = phone.page.getByRole('dialog');
    await expect(viewer).toContainText('my certificate.pdf');
    await expect.poll(() => ink(viewer.getByRole('img', { name: /page 1$/ })), { timeout: 15_000 }).toBeGreaterThan(200);
    await viewer.getByRole('button', { name: '‹ Close' }).click();
    await expect(viewer).toHaveCount(0);
    await expect(phone.page.getByTestId('view-doc')).toBeVisible();
    expect(phone.errors).toEqual([]);
    await phone.ctx.close();
  } finally {
    await admin.patch('/settings', { pilotsCurrencyOnly: true });
  }
});
