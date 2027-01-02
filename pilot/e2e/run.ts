// End-to-end check of the pilot phone app against the REAL server (same code as production: Fastify app,
// SQLite database, rules engine, local document store), in a phone-sized Chromium with touch and a fake camera.
//
//   npm run e2e -w pilot          (builds the phone app first; builds the admin app too if it is missing)
//   E2E_HEADED=1 npm run e2e -w pilot   to watch it
//
// Each check prints PASS/FAIL; the process exits 1 if any failed. Screenshots go to pilot/e2e/screenshots/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, devices, type Page, type BrowserContext } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import { loadConfig } from '../../server/src/config.js';
import { openDb, nowIso } from '../../server/src/db/db.js';
import { makeContext } from '../../server/src/bootstrap.js';
import { buildApp } from '../../server/src/app.js';
import { memoryMailer } from '../../server/src/lib/mailer.js';
import { LocalStore } from '../../server/src/storage/local.js';
import { seedDemo } from '../../server/src/lib/demo.js';
import { writeY4m, scenePixels } from './fake-video';
import { desks, card, type SceneOpts } from '../test/scenes';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const shots = path.join(here, 'screenshots');
fs.rmSync(shots, { recursive: true, force: true });
fs.mkdirSync(shots, { recursive: true });

if (!fs.existsSync(path.join(root, 'web/dist/index.html'))) execSync('npm run build -w web', { cwd: root, stdio: 'inherit' });
if (!fs.existsSync(path.join(root, 'pilot/dist/index.html'))) execSync('npm run build -w pilot', { cwd: root, stdio: 'inherit' });

// ---------- A real server on a free port, with demo data ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-e2e-'));
const port = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const cfg = loadConfig({ dataDir: dir, backupDir: path.join(dir, 'backups'), masterKey: crypto.randomBytes(32), publicUrl: base, storage: { kind: 'local' }, authModes: ['local'], entra: undefined, devInsecureCookies: true, port, host: '127.0.0.1' });
const db = openDb(dir, cfg.masterKey);
const ctx = makeContext(cfg, { db, mailer: memoryMailer(), store: new LocalStore(dir) });
const demo = await seedDemo(db, cfg.masterKey);
// The demo people have used PTR before: the first-time tour plays only where a check makes someone new (newToPtr).
db.prepare('UPDATE users SET tour_seen_at = ?').run(new Date().toISOString());
const app = await buildApp(ctx, { logger: false, webDir: path.join(root, 'web/dist'), pilotDir: path.join(root, 'pilot/dist') });
const pushed: unknown[] = [];
app.push.setSender(async (_s, payload) => { pushed.push(JSON.parse(payload)); return { statusCode: 201 }; });
await app.listen({ port, host: '127.0.0.1' });

const PILOT = 'pilot1@demo.local';
const pilot = db.prepare('SELECT u.id AS uid, p.id AS pid, p.name FROM users u JOIN pilots p ON p.user_id = u.id WHERE u.email = ?').get(PILOT) as { uid: number; pid: number; name: string };
/** Makes the pilot someone who has never seen the tour, so it plays by itself on their next open. */
const newToPtr = () => db.prepare('UPDATE users SET tour_seen_at = NULL WHERE id = ?').run(pilot.uid);

// ---------- Tiny runner ----------
let failed = 0;
const results: string[] = [];
// One pilot does in a few minutes here what takes a real one weeks, and the server lets a person make 600 requests a
// minute. A quick computer reaches that, so a check starts only when there is room left for it.
let asked: number[] = [];
app.server.on('request', () => { asked.push(Date.now()); });
async function room() {
  for (;;) {
    asked = asked.filter((t) => t > Date.now() - 61_000);
    if (asked.length < 380) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
async function check(name: string, fn: () => Promise<void>) {
  await room();
  try { await fn(); results.push(`PASS  ${name}`); console.log(`PASS  ${name}`); }
  catch (e) { failed++; results.push(`FAIL  ${name}: ${(e as Error).message.split('\n')[0]}`); console.log(`FAIL  ${name}\n      ${(e as Error).stack?.split('\n').slice(0, 4).join('\n      ')}`); }
}
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: false });

const browser = await chromium.launch({
  headless: !process.env.E2E_HEADED, executablePath: process.env.PB_E2E_CHROME || undefined,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const phone = devices['iPhone 13'];
async function newPhone(): Promise<{ c: BrowserContext; page: Page; errors: string[] }> {
  // Chromium with an iPhone-sized screen, touch and a mobile user agent (WebKit-only quirks are covered in the notes).
  const c = await browser.newContext({ ...phone, userAgent: devices['Pixel 7'].userAgent, baseURL: base, permissions: ['camera', 'notifications'] });
  const page = await c.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/401|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  return { c, page, errors };
}
/** iPad mini (6th generation): 744 x 1133 points in portrait, touch, Retina. */
async function newTablet(landscape = false): Promise<{ c: BrowserContext; page: Page; errors: string[] }> {
  const viewport = landscape ? { width: 1133, height: 744 } : { width: 744, height: 1133 };
  const c = await browser.newContext({ viewport, screen: viewport, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: devices['Galaxy Tab S4'].userAgent, baseURL: base, permissions: ['camera', 'notifications'] });
  const page = await c.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/401|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  return { c, page, errors };
}
/** Nothing sticks out sideways (no horizontal scrolling on a phone or tablet). */
async function noSidewaysScroll(page: Page, where: string) {
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  assert.ok(o.sw <= o.w + 1, `${where}: page is ${o.sw}px wide on a ${o.w}px screen`);
}

async function signIn(page: Page, email = PILOT) {
  await page.goto('/pilot/');
  await page.waitForURL(/\/signin/);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(demo.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** A photo of a white page with "text" lines, tilted on a dark table, made in the browser as a JPEG. */
async function pagePhoto(page: Page): Promise<Buffer> {
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 1200; c.height = 1600;
    const x = c.getContext('2d')!;
    x.fillStyle = '#3a3329'; x.fillRect(0, 0, 1200, 1600);
    x.save(); x.translate(600, 800); x.rotate(-0.08);
    x.fillStyle = '#f4f1ea'; x.fillRect(-430, -580, 860, 1160);
    x.fillStyle = '#222';
    for (let i = 0; i < 22; i++) x.fillRect(-370, -520 + i * 48, 500 + ((i * 97) % 220), 12);
    x.restore();
    return c.toDataURL('image/jpeg', 0.9).split(',')[1];
  });
  return Buffer.from(b64, 'base64');
}

// ---------- The checks ----------
const { c: ctxA, page, errors } = await newPhone();

await check('opening the app signed out goes to the sign-in page, and signing in comes back to the phone app', async () => {
  await signIn(page);
  await page.waitForURL(`${base}/pilot/`);
  await page.getByTestId('overall').waitFor();
  await shot(page, '01-status');
});

await check('the Binder tab shows the same items and dates as the server', async () => {
  const binder = await (await page.request.get('/api/my/binder')).json();
  assert.ok(binder.items.length > 0, 'demo pilot has items');
  await page.getByRole('link', { name: 'Binder' }).click();
  await page.getByTestId('binder').waitFor();
  const rows = page.locator('.item-row');
  assert.equal(await rows.count(), binder.items.length);
  const soonest = binder.items.find((i: any) => i.expiresOn);
  // Find: narrows to the item by name, and says so when nothing matches.
  if (soonest) { await page.getByLabel('Find an item').fill(soonest.name); await page.getByText(soonest.name, { exact: true }).first().waitFor({ state: 'visible' }); }
  await page.getByLabel('Find an item').fill('zzzz');
  await page.getByText('No item by that name').waitFor();
  await page.getByLabel('Find an item').fill('');
  // A number on the status card opens the binder on just those.
  await page.getByRole('link', { name: 'Status' }).click();
  await page.locator('.hero-counts').getByRole('button', { name: /Missing/ }).click();
  await page.waitForURL(/binder\?show=missing/);
  assert.equal(await rows.count(), binder.items.filter((i: any) => i.status === 'missing').length, 'only the missing ones');
  await noSidewaysScroll(page, 'binder');
  await shot(page, '01b-binder-missing');
  assert.equal(await page.locator('a[href*="/documents/"], iframe, embed').count(), 0, 'no documents shown to pilots');
});

await check('item detail opens, explains the date and goes back', async () => {
  await page.locator('.item-row:visible').first().click();
  await page.waitForURL(/\/pilot\/item\/\d+/);
  await page.getByText('Renews', { exact: true }).waitFor();
  await shot(page, '02-item');
  await page.getByRole('button', { name: 'Back' }).click();
  await page.waitForURL(/binder\?show=missing/);
  assert.equal(await page.getByRole('button', { name: /^Missing/ }).getAttribute('aria-pressed'), 'true', 'Back returns to the same list');
});

await check('binder sections start folded; an office-filed item offers nothing to send', async () => {
  await page.goto('/pilot/binder');
  const current = page.locator('details.sec').first();
  await current.waitFor();
  assert.equal(await current.getAttribute('open'), null, 'a section starts collapsed');
  await current.locator('summary').click();
  assert.notEqual(await current.getAttribute('open'), null, 'tapping opens it');
  await current.locator('summary').click();
  const binder = await (await page.request.get('/api/my/binder')).json();
  const officeItem = binder.items.find((i: any) => i.by === 'office');
  const pilotItem = binder.items.find((i: any) => i.by === 'pilot' && i.status !== 'na');
  await page.goto(`/pilot/item/${officeItem.itemId}`);
  await page.getByTestId('office-files').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Scan and send', exact: true }).count(), 0, 'no scan button on an office-filed item');
  await shot(page, '02b-office-item');
  await page.goto(`/pilot/item/${pilotItem.itemId}`);
  await page.getByRole('button', { name: 'Scan and send', exact: true }).waitFor();
  await page.goto('/pilot/');
  await page.getByTestId('overall').waitFor();
});

let recurrentItem: { itemId: number; name: string };
await check('scanner: camera photo, edge adjust, second page from photos, one PDF sent to the approval queue', async () => {
  const binder = await (await page.request.get('/api/my/binder')).json();
  // Something the pilot sends themselves (an outside course such as CPR / First Aid), not a check the office files.
  recurrentItem = binder.items.find((i: any) => i.rule === 'recurrent' && i.by === 'pilot');
  assert.ok(recurrentItem, 'a recurrent item the pilot sends');
  await page.getByRole('link', { name: 'Scan' }).click();
  await page.waitForURL(/\/pilot\/scan/);
  await shot(page, '03-scan-empty');
  // Page 1: the live camera (Chromium's fake camera).
  await page.getByRole('button', { name: 'Open camera' }).click();
  const shutter = page.getByRole('button', { name: 'Take photo' });
  await shutter.waitFor();
  await page.waitForFunction(() => !(document.querySelector('.shutter') as HTMLButtonElement)?.disabled);
  await shot(page, '04-camera');
  await shutter.click();
  await page.getByRole('button', { name: 'Use page' }).waitFor();
  // Drag the top-left corner inwards with a touch-style pointer.
  const svg = page.getByTestId('crop-svg');
  const box = (await svg.boundingBox())!;
  const tl = await page.evaluate(() => { const c = document.querySelector('[data-testid=crop-svg] circle')!; return { x: Number(c.getAttribute('cx')), y: Number(c.getAttribute('cy')) }; });
  await page.mouse.move(box.x + tl.x, box.y + tl.y);
  await page.mouse.down();
  await page.mouse.move(box.x + tl.x + 30, box.y + tl.y + 30, { steps: 5 });
  await page.mouse.up();
  const tl2 = await page.evaluate(() => Number(document.querySelector('[data-testid=crop-svg] circle')!.getAttribute('cx')));
  assert.ok(Math.abs(tl2 - (tl.x + 30)) < 3, `corner moved (${tl.x} -> ${tl2})`);
  await shot(page, '05-crop');
  await page.getByRole('button', { name: 'Use page' }).click();
  // Back at the camera, with one page; finish.
  await page.getByText('1 page').waitFor();
  await page.getByRole('button', { name: 'Done' }).click();
  // Page 2: a photo of a tilted page, picked from the phone's photos. The page finder should find its edges.
  const photo = await pagePhoto(page);
  await page.getByTestId('pick-photos').setInputFiles({ name: 'IMG_0001.jpg', mimeType: 'image/jpeg', buffer: photo });
  await page.getByRole('button', { name: 'Use page' }).waitFor();
  const found = await page.evaluate(() => [...document.querySelectorAll('[data-testid=crop-svg] circle')].map((c) => [Number(c.getAttribute('cx')), Number(c.getAttribute('cy'))]));
  const w = (await svg.boundingBox())!.width;
  // A default crop is an exact 6% inset; a detected page is tilted, so its top corners differ in height.
  assert.ok(Math.abs(found[0][1] - found[1][1]) > w * 0.02, `page edges detected (corners ${JSON.stringify(found)})`);
  // The corner overlay must sit exactly on the photo (same size and place).
  const ib = (await page.locator('.crop-img img').boundingBox())!, sb = (await svg.boundingBox())!;
  assert.ok(Math.abs(ib.x - sb.x) < 1 && Math.abs(ib.width - sb.width) < 1 && Math.abs(ib.height - sb.height) < 1, `overlay aligned with photo (${JSON.stringify(ib)} vs ${JSON.stringify(sb)})`);
  await shot(page, '06-crop-detected');
  await page.getByRole('button', { name: 'Use page' }).click();
  await page.getByText('2 pages').waitFor();
  await shot(page, '07-pages');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  // Only what the pilot sends is offered: no checks or training the office files.
  const offered = await page.getByTestId('item-select').locator('option').evaluateAll((os) => os.map((o) => Number((o as HTMLOptionElement).value)).filter(Boolean));
  const officeIds = binder.items.filter((i: any) => i.by === 'office').map((i: any) => i.itemId);
  assert.ok(officeIds.length > 0, 'demo pilot has office-filed items');
  assert.equal(offered.filter((id) => officeIds.includes(id)).length, 0, 'no office-filed item in "What is this document?"');
  assert.equal(offered.length, binder.items.filter((i: any) => i.by === 'pilot' && i.status !== 'na').length, 'every item the pilot sends is offered');
  await page.getByTestId('item-select').selectOption(String(recurrentItem.itemId));
  await page.getByTestId('date').fill(new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10));
  await page.getByTestId('preview-date').waitFor();
  await shot(page, '08-send');
  await page.getByRole('button', { name: 'Send for approval' }).click();
  await page.getByRole('heading', { name: 'Sent for approval' }).waitFor({ timeout: 30_000 });
  await shot(page, '09-sent');
  // On the server: a pending record with a 2-page PDF in the document store.
  const rec = db.prepare("SELECT id, document_id, status FROM records WHERE pilot_id = ? AND item_id = ? ORDER BY id DESC LIMIT 1").get(pilot.pid, recurrentItem.itemId) as any;
  assert.equal(rec.status, 'pending');
  const doc = await ctx.docs.read(rec.document_id);
  assert.equal(doc!.mime, 'application/pdf');
  const pdf = await PDFDocument.load(doc!.data);
  assert.equal(pdf.getPageCount(), 2);
  assert.ok(doc!.data.length < 6 * 1024 * 1024, `PDF is a sensible size (${doc!.data.length} bytes)`);
  fs.writeFileSync(path.join(shots, 'sent.pdf'), doc!.data);
});

await check('the sent item shows as waiting for approval, and the admin approval queue has it', async () => {
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByTestId('sent-summary').locator('[data-result=waiting]').first().waitFor();
  const queue = db.prepare("SELECT COUNT(*) n FROM records WHERE pilot_id = ? AND status = 'pending'").get(pilot.pid) as { n: number };
  assert.ok(queue.n >= 1);
});

await check('an unsent scan survives closing the app, and is offered again', async () => {
  await page.goto('/pilot/scan');
  await page.getByTestId('pick-photos').setInputFiles({ name: 'IMG_0002.jpg', mimeType: 'image/jpeg', buffer: await pagePhoto(page) });
  await page.getByRole('button', { name: 'Use page' }).click();
  await page.getByText('1 page', { exact: true }).waitFor();
  await page.waitForTimeout(300); // saved in the background
  await page.goto('/pilot/');
  await page.getByTestId('unsent').click();
  await page.getByText('Not sent yet. Saved on this phone.').waitFor();
  await page.getByText('1 page', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Remove page 1' }).click(); // leave nothing behind for the next checks
  await page.waitForTimeout(300);
});

await check('a rejected document shows the reason and a way to send it again', async () => {
  const rec = db.prepare("SELECT id FROM records WHERE pilot_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").get(pilot.pid) as { id: number };
  const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@demo.local'").get() as { id: number };
  db.prepare("UPDATE records SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = 'Page 2 is blurry, please rescan' WHERE id = ?").run(admin.id, nowIso(), rec.id);
  await page.goto('/pilot/');
  // Said at the top of the To do list; one tap opens the result with the reviewer's reason and what to do.
  await page.getByTestId('sent-back-alert').click();
  await page.waitForURL(new RegExp(`/pilot/sent/r${rec.id}$`));
  await page.getByTestId('sent-result').getByText('Sent back').waitFor();
  await page.getByTestId('sent-reason').getByText('Page 2 is blurry, please rescan').waitFor();
  await page.getByTestId('sent-reason').getByText('Demo Admin').waitFor();
  await noSidewaysScroll(page, 'sent back');
  await shot(page, '11b-sent-back');
  await page.goto('/pilot/sent');
  await page.getByTestId('sent-needs').getByText('Page 2 is blurry').waitFor();
  await noSidewaysScroll(page, 'sent list');
  await shot(page, '11c-sent-list');
  await page.getByTestId('sent-needs').locator('.list-row').first().click();
  await page.getByRole('button', { name: 'Scan and send again' }).click();
  await page.waitForURL(/\/pilot\/scan\?item=\d+/);
});

/** It is on the screen, and nothing lies over it. */
async function inSight(p: Page, l: ReturnType<Page['locator']>, what: string) {
  const ok = await l.evaluate((e) => { const r = e.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!top && e.contains(top); });
  assert.ok(ok, `${what} can be seen`);
}

await check('a scan left unsent shows on Status at once, and goes once its pages are removed; the missing-date message is in sight', async () => {
  await page.goto('/pilot/scan');
  await page.getByTestId('pick-photos').setInputFiles({ name: 'IMG_0003.jpg', mimeType: 'image/jpeg', buffer: await pagePhoto(page) });
  await page.getByRole('button', { name: 'Use page' }).click();
  await page.getByText('1 page', { exact: true }).waitFor();
  await page.waitForTimeout(300); // saved in the background
  await page.getByRole('link', { name: 'Status' }).click(); // no reload
  await page.getByTestId('unsent').click();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByTestId('item-select').selectOption(String(recurrentItem.itemId));
  await page.getByRole('button', { name: 'Send for approval' }).click();
  await inSight(page, page.locator('.flash.err'), 'the missing-date message');
  // Opened again for something else: it says what the pages were scanned for.
  const other = (await (await page.request.get('/api/my/binder')).json()).items.find((i: any) => i.by === 'pilot' && i.status !== 'na' && i.itemId !== recurrentItem.itemId);
  await page.waitForTimeout(300);
  await page.goto(`/pilot/scan?item=${other.itemId}`);
  await page.getByText(`Scanned for ${recurrentItem.name}.`).waitFor();
  await page.getByRole('button', { name: 'Remove page 1' }).click();
  await page.waitForTimeout(300);
  await page.getByRole('link', { name: 'Status' }).click();
  await page.getByTestId('overall').waitFor();
  await page.getByTestId('unsent').waitFor({ state: 'detached' });
});

await check('Back returns to the same place and filter; tapping Binder again shows everything', async () => {
  await page.goto('/pilot/');
  await page.getByTestId('overall').waitFor();
  const main = page.locator('main');
  await main.evaluate((m) => m.scrollTo(0, 400));
  const at = await main.evaluate((m) => m.scrollTop);
  assert.ok(at > 100, 'Status scrolls');
  await page.evaluate(() => (document.querySelector('[data-testid=running-out] .list-row, [data-testid=todo] .list-row') as HTMLElement).click());
  await page.waitForURL(/\/pilot\/(item|sent)\//);
  await page.goBack();
  await page.getByTestId('overall').waitFor();
  await expect_poll(async () => Math.abs((await main.evaluate((m) => m.scrollTop)) - at) < 3, 'Status is where it was left');
  await main.evaluate((m) => m.scrollTo(0, 0));
  await page.locator('.hero-counts').getByRole('button', { name: /Missing/ }).click();
  await page.waitForURL(/show=missing/);
  await page.getByRole('link', { name: 'Binder' }).click();
  await expect_poll(async () => (await page.getByRole('button', { name: /^All/ }).getAttribute('aria-pressed')) === 'true', 'the Binder tab shows all');
});

await check('a reminder opens what it is about, without loading the app again', async () => {
  const item = (await (await page.request.get('/api/my/binder')).json()).items.find((i: any) => i.expiresOn);
  const rule = db.prepare('SELECT id FROM reminder_rules LIMIT 1').get() as { id: number };
  const add = db.prepare("INSERT INTO notifications (rule_id, user_id, recipient, channel, subject, body, dedupe_key, created_at, status, link) VALUES (?, ?, 'x', 'app', ?, 'e2e', ?, ?, 'delivered', ?)");
  add.run(rule.id, pilot.uid, `${item.name} (e2e)`, `${rule.id}|${pilot.pid}|${item.itemId}|${item.expiresOn}:d30|app|${pilot.uid}`, nowIso(), null);
  add.run(null, pilot.uid, 'To read and sign: e2e', `e2e-read-${Date.now()}`, nowIso(), '/my-reading');
  await page.goto('/pilot/alerts');
  let loads = 0;
  const count = (r: { isNavigationRequest(): boolean }) => { if (r.isNavigationRequest()) loads++; };
  page.on('request', count);
  await page.getByText(`${item.name} (e2e)`).click();
  await page.waitForURL(new RegExp(`/pilot/item/${item.itemId}$`));
  await page.getByRole('button', { name: 'Back' }).click();
  await page.getByText('To read and sign: e2e').click();
  await page.waitForURL(/\/pilot\/my-reading$/);
  page.off('request', count);
  assert.equal(loads, 0, 'the app was not loaded again');
});

await check('with no signal, the app still opens and shows the last dates it saw', async () => {
  await page.goto('/pilot/');
  await page.getByTestId('overall').waitFor();
  await page.waitForTimeout(1500); // service worker caches the app files
  await ctxA.setOffline(true);
  await page.reload();
  await page.getByText(/Offline\. Dates from/).waitFor({ timeout: 10_000 });
  assert.ok(await page.locator('.brand img').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0), 'logo shows offline');
  await shot(page, '12-offline');
  await ctxA.setOffline(false);
  await page.reload();
  await page.getByTestId('overall').waitFor();
  assert.equal(await page.getByText(/Offline\./).count(), 0);
});

await check('a PDF file can be sent instead of scanning', async () => {
  await page.goto(`/pilot/scan?item=${recurrentItem.itemId}`); // deep link + reload works
  const pdf = await PDFDocument.create(); pdf.addPage([612, 792]);
  await page.getByTestId('pick-pdf').setInputFiles({ name: 'certificate.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  assert.equal(await page.getByTestId('item-select').inputValue(), String(recurrentItem.itemId), 'item from the link is preselected');
  // The date starts blank, never today, and sending without it says what is missing.
  assert.equal(await page.getByTestId('date').inputValue(), '', 'the date is not guessed');
  await page.getByRole('button', { name: 'Send for approval' }).click();
  await page.getByText('Enter the date completed shown on the document.').waitFor();
  await page.getByTestId('date').fill(new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10));
  await page.getByTestId('preview-date').waitFor();
  // The red message goes away once the date is entered.
  assert.equal(await page.getByText('Enter the date completed shown on the document.').count(), 0, 'missing-date message cleared');
  await page.getByRole('button', { name: 'Send for approval' }).click();
  await page.getByRole('heading', { name: 'Sent for approval' }).waitFor();
});

await check('"Scan another document" starts with nothing chosen, so the next one is not sent as the same item', async () => {
  await page.getByRole('button', { name: 'Scan another document' }).click();
  const pdf = await PDFDocument.create(); pdf.addPage([612, 792]);
  await page.getByTestId('pick-pdf').setInputFiles({ name: 'whmis.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  assert.equal(await page.getByTestId('item-select').inputValue(), '', 'the last item is not carried over');
  assert.ok(!page.url().includes('item='), 'the link to the last item is gone');
});

await check('a document-type item asks for the printed expiry and refuses to send without it', async () => {
  const binder = await (await page.request.get('/api/my/binder')).json();
  const docItem = binder.items.find((i: any) => i.rule === 'document');
  if (!docItem) return; // demo catalogue without one
  await page.goto(`/pilot/scan?item=${docItem.itemId}`);
  const pdf = await PDFDocument.create(); pdf.addPage([612, 792]);
  await page.getByTestId('pick-pdf').setInputFiles({ name: 'passport.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  await page.getByText('Expiry date printed on it').waitFor();
  await page.getByRole('button', { name: 'Send for approval' }).click();
  await page.getByText('Enter the expiry date printed on the document.').waitFor();
});

await check('my information: a phone number saves at once; date of birth goes to approval', async () => {
  await page.goto('/pilot/me');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Phone', { exact: true }).fill('306-555-0142');
  await page.getByLabel(/Date of birth/).fill('1980-05-17');
  // Refused: said beside Save, though the form is long. Saved: said at the top, which is where the screen is.
  await page.getByLabel('Personal email').fill('a@b');
  await page.getByRole('button', { name: 'Save' }).click();
  await inSight(page, page.locator('.flash.err'), 'why it was not saved');
  await page.getByLabel('Personal email').fill('');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText(/sent to the office for approval/).waitFor();
  await inSight(page, page.locator('.flash.ok'), 'that it was saved');
  await page.getByText('306-555-0142').waitFor();
  await page.getByText('Change waiting for approval').waitFor();
  await shot(page, '10-profile');
  const pend = db.prepare("SELECT field FROM profile_changes WHERE pilot_id = ? AND status = 'pending'").all(pilot.pid) as { field: string }[];
  assert.deepEqual(pend.map((p) => p.field), ['dob']);
});

await check('reminders: unread badge, open one, mark all read', async () => {
  const add = db.prepare("INSERT INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?, 'x', 'app', ?, ?, ?, ?, 'delivered')");
  add.run(pilot.uid, 'Medical expires in 30 days', 'Your medical expires on Jan 3, 2027. Book your exam.', `e2e-1-${Date.now()}`, nowIso());
  add.run(pilot.uid, 'PPC due in 60 days', 'Your PPC expires on Feb 2, 2027.', `e2e-2-${Date.now()}`, nowIso());
  await page.goto('/pilot/');
  await page.locator('[data-tour=alerts] .tab-badge').waitFor();
  await page.getByRole('link', { name: /Reminders/ }).click();
  await page.getByText('Medical expires in 30 days').click();
  await page.getByRole('button', { name: 'Mark all read' }).click();
  await page.waitForFunction(() => !document.querySelector('.notices li.unread'));
  await page.waitForFunction(() => !document.querySelector('[data-tour=alerts] .tab-badge'));
  await page.getByTestId('push-state').waitFor();
  await shot(page, '11-reminders');
});

await check('reminders reach a phone with notifications on (server push sweep)', async () => {
  // Real push services are not reachable from the test machine, so subscribe through the API as a phone would.
  const r = await page.request.post('/api/my/push', { headers: { 'x-pb-request': '1', origin: base }, data: { endpoint: 'https://fcm.googleapis.com/fcm/send/e2e', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } } });
  assert.equal(r.status(), 200);
  db.prepare("INSERT INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?, 'x', 'app', 'Passport expires in 90 days', 'Renew it soon.', ?, ?, 'delivered')").run(pilot.uid, `e2e-3-${Date.now()}`, nowIso());
  await app.push.sweep();
  assert.ok(pushed.some((p: any) => p.title === 'Passport expires in 90 days'));
});

// ---------- "Put it on your phone": the card and the steps for each kind of device ----------
const UA = {
  iphone18: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  iphone26: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15',
  samsung: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
};
const STANDALONE = "Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true, configurable: true })";
/** A signed-in browser that says it is the given device, on the status screen. */
async function asDevice(o: { ua: string; viewport?: { width: number; height: number }; init?: string }) {
  const c = await browser.newContext({ ...phone, ...(o.viewport ? { viewport: o.viewport, screen: o.viewport } : {}), userAgent: o.ua, baseURL: base, storageState: await ctxA.storageState() });
  if (o.init) await c.addInitScript({ content: o.init });
  const p = await c.newPage();
  await p.goto('/pilot/');
  await p.getByTestId('overall').waitFor();
  return { c, p };
}
/** The arrow sits in the named corner of the screen and the steps window does not cover it. */
async function arrowAt(p: Page, where: 'top-right' | 'bottom-center' | 'bottom-right') {
  const box = async (t: string) => { const b = (await p.getByTestId(t).boundingBox())!; return { l: b.x, r: b.x + b.width, t: b.y, b: b.y + b.height }; };
  await p.evaluate(() => document.querySelectorAll('.ig-arrow').forEach((e) => { (e as HTMLElement).style.animation = 'none'; })); // measured standing still
  const g = { a: await box('install-arrow'), s: await box('install-guide'), ...(await p.evaluate(() => ({ w: innerWidth, h: innerHeight }))) };
  const cx = (g.a.l + g.a.r) / 2;
  if (where === 'top-right') assert.ok(g.a.t < 40 && g.a.r > g.w - 20 && g.s.t >= g.a.b - 16, `arrow at the top right, steps below it: ${JSON.stringify(g)}`);
  else {
    assert.ok(g.a.b > g.h - 40 && g.s.b <= g.a.t + 16, `arrow at the bottom, steps above it: ${JSON.stringify(g)}`);
    if (where === 'bottom-center') assert.ok(Math.abs(cx - g.w / 2) < 4, `arrow in the middle: ${cx} of ${g.w}`);
    else assert.ok(g.a.r > g.w - 20, `arrow at the right: ${g.a.r} of ${g.w}`);
  }
  assert.ok(g.s.t >= 0 && g.s.b <= g.h, 'the whole steps window is on the screen');
}

await check('Android: the app passes Chrome\'s own "can this be installed" test', async () => {
  // A normal (not private) browser window: Chrome never installs from a private one, and the test windows above are.
  const c = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-install-')), { ...phone, userAgent: devices['Pixel 7'].userAgent, baseURL: base, headless: !process.env.E2E_HEADED, executablePath: process.env.PB_E2E_CHROME || undefined });
  await c.addCookies((await ctxA.storageState()).cookies);
  const p = c.pages()[0] ?? await c.newPage();
  await p.goto('/pilot/');
  await p.getByTestId('overall').waitFor();
  const cdp = await c.newCDPSession(p);
  const m = await cdp.send('Page.getAppManifest');
  assert.equal(JSON.stringify(m.errors), '[]');
  assert.match(m.url, /\/pilot\/manifest\.webmanifest$/);
  const r = await cdp.send('Page.getInstallabilityErrors');
  assert.equal(JSON.stringify(r.installabilityErrors), '[]');
  await c.close();
});

await check('Android Chrome: the card shows where to tap, and the Install button opens the phone\'s own Install window', async () => {
  const { c, p } = await asDevice({ ua: devices['Pixel 7'].userAgent });
  const card = p.getByTestId('install-card');
  await card.getByText('Put My Binder on your phone').waitFor();
  await noSidewaysScroll(p, 'status with the install card');
  await shot(p, '40-install-android-card');
  // Before Chrome offers its Install window: the written steps, with the arrow at the ⋮ menu.
  await card.getByRole('button', { name: 'Show me where to tap' }).click();
  const guide = p.getByTestId('install-guide');
  assert.equal(await guide.getAttribute('data-device'), 'android');
  await guide.getByText('Tap ⋮ at the top right').waitFor();
  await guide.getByText('Tap Add to Home screen.').waitFor();
  await arrowAt(p, 'top-right');
  await shot(p, '41-install-android-steps');
  await p.keyboard.press('Escape');
  await guide.waitFor({ state: 'detached' });
  // Chrome offers it (the event a real Android phone sends): the card's button becomes Install and opens Chrome's own
  // Install window straight away. Saying no there leaves the written steps; saying yes shows it is installed.
  for (const outcome of ['dismissed', 'accepted']) {
    await p.evaluate((outcome) => {
      const w = window as unknown as { prompted: number; held: boolean };
      const e = new Event('beforeinstallprompt', { cancelable: true }) as Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };
      e.prompt = async () => { w.prompted = (w.prompted ?? 0) + 1; };
      e.userChoice = Promise.resolve({ outcome });
      window.dispatchEvent(e);
      w.held = e.defaultPrevented;
    }, outcome);
    assert.equal(await p.evaluate(() => (window as unknown as { held: boolean }).held), true, "Chrome's own small bar is held back for our button");
    if (outcome === 'dismissed') await shot(p, '42-install-android-button');
    await card.getByRole('button', { name: 'Install', exact: true }).click();
    if (outcome === 'dismissed') {
      await guide.getByText('Tap Add to Home screen.').waitFor();
      await guide.getByText('Close for now').click();
    }
  }
  await guide.getByText('My Binder is installed').waitFor();
  assert.equal(await p.evaluate(() => (window as unknown as { prompted: number }).prompted), 2);
  await shot(p, '43-install-android-done');
  await guide.getByText('Close', { exact: true }).click();
  await card.waitFor({ state: 'detached' });
  await c.close();
});

await check('iPhone, iPad and Samsung: each gets its own steps and the arrow in the right place', async () => {
  for (const [name, o, first, where] of [
    ['iphone', { ua: UA.iphone18 }, 'Tap Share in the middle of the bar at the bottom', 'bottom-center'],
    ['iphone-ios26', { ua: UA.iphone26 }, 'Tap ⋯ at the bottom right of the screen, then tap Share.', 'bottom-right'],
    ['ipad', { ua: UA.ipad, viewport: { width: 744, height: 1133 }, init: "Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }); Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 });" }, 'Tap Share at the top of the screen', 'top-right'],
    ['samsung', { ua: UA.samsung }, 'Tap the three lines at the bottom right', 'bottom-right'],
  ] as const) {
    const { c, p } = await asDevice(o);
    await p.getByTestId('install-show').click();
    const guide = p.getByTestId('install-guide');
    await guide.getByText(first).waitFor();
    if (name !== 'samsung') await guide.getByText('Add to Home Screen.', { exact: false }).first().waitFor();
    await arrowAt(p, where);
    await noSidewaysScroll(p, `${name} install steps`);
    await shot(p, `44-install-${name}`);
    await c.close();
  }
});

await check('the install card is gone once the app runs from the home screen, stays closed after ✕, and My info keeps the steps', async () => {
  const home = await asDevice({ ua: UA.iphone18, init: STANDALONE });
  assert.equal(await home.p.getByTestId('install-card').count(), 0, 'no card in the installed app');
  await home.p.goto('/pilot/me');
  await home.p.getByRole('button', { name: 'Sign out' }).waitFor();
  assert.equal(await home.p.getByTestId('install-card').count(), 0, 'nor in My info');
  await home.c.close();
  const { c, p } = await asDevice({ ua: devices['Pixel 7'].userAgent });
  await p.getByTestId('install-card').getByRole('button', { name: 'Hide this' }).click();
  await p.reload();
  await p.getByTestId('overall').waitFor();
  assert.equal(await p.getByTestId('install-card').count(), 0, 'still closed after opening the app again');
  await p.goto('/pilot/me');
  await p.getByTestId('install-card').getByRole('button', { name: 'Show me where to tap' }).click();
  await p.getByTestId('install-guide').waitFor();
  await c.close();
});

// ---------- "Show me around": the tour of the phone app ----------
/** The lit-up box sits on the thing the step is about. */
async function litOn(p: Page, selector: string) {
  await expect_poll(async () => {
    const l = (await p.getByTestId('tour-light').boundingBox())!, t = (await p.locator(selector).first().boundingBox())!;
    const near = (a: number, b: number) => Math.abs(a - b) <= 8; // the ring is 6px wider than the thing, less at the screen's edge
    return near(l.x, t.x) && near(l.y, t.y) && near(l.x + l.width, t.x + t.width) && near(l.y + l.height, t.y + t.height);
  }, `lit up: ${selector}`);
}
async function expect_poll(f: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 40; i++) { if (await f().catch(() => false)) return; await new Promise((r) => setTimeout(r, 100)); }
  assert.fail(what);
}

await check('the tour starts by itself the first time the installed app is opened, points at each tab, and does not come back', async () => {
  newToPtr();
  const { c, p } = await asDevice({ ua: UA.iphone18, init: STANDALONE });
  const tour = p.getByTestId('tour');
  await tour.getByText('Welcome to PTR').waitFor();
  await tour.getByText('1 of 7').waitFor();
  await shot(p, '45-tour-welcome');
  const next = p.getByTestId('tour-next');
  for (const [title, target] of [['Your status', '[data-tour=overall]'], ['Scan and send', '[data-tour=scan]'], ['After you send', '[data-tour=waiting]'], ['Something to read', '[data-tour=status]'], ['Reminders', '[data-tour=alerts]'], ['My info', '[data-tour=me]']] as const) {
    await next.click();
    await tour.getByRole('heading', { name: title }).waitFor();
    await litOn(p, target);
    // The window never covers what it points at.
    const card = (await tour.getByRole('dialog').boundingBox())!, light = (await p.getByTestId('tour-light').boundingBox())!;
    assert.ok(card.y + card.height <= light.y || light.y + light.height <= card.y, `${title}: the window is clear of the lit-up part`);
    assert.ok(card.y >= 0 && card.y + card.height <= p.viewportSize()!.height, `${title}: the window is on the screen`);
    if (title === 'Your status') await shot(p, '46-tour-status');
    if (title === 'Scan and send') await shot(p, '47-tour-scan');
  }
  await tour.getByRole('button', { name: 'Back' }).click();
  await tour.getByRole('heading', { name: 'Reminders' }).waitFor();
  await next.click();
  await tour.getByRole('button', { name: 'Done' }).click();
  await tour.waitFor({ state: 'detached' });
  await p.reload();
  await p.getByTestId('overall').waitFor();
  assert.equal(await tour.count(), 0, 'seen once');
  // No way to play it again: it is only for someone new (Taiyo, 18 Dec 2026).
  await p.goto('/pilot/me');
  await p.getByRole('button', { name: 'Sign out' }).waitFor();
  assert.equal(await p.getByRole('button', { name: 'Show me around' }).count(), 0, 'no Show me around in My info');
  await c.close();
});

await check('in a browser too, someone new gets the tour by itself; Skip ends it for good, on every device', async () => {
  newToPtr();
  const { c, p } = await asDevice({ ua: devices['Pixel 7'].userAgent });
  const tour = p.getByTestId('tour');
  await tour.getByText('Welcome to PTR').waitFor();
  await tour.getByRole('button', { name: 'Skip' }).click();
  await tour.waitFor({ state: 'detached' });
  await p.reload();
  await p.getByTestId('overall').waitFor();
  assert.equal(await tour.count(), 0, 'not again');
  await c.close();
  const other = await asDevice({ ua: UA.iphone18, init: STANDALONE });
  await other.p.getByTestId('overall').waitFor();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await other.p.getByTestId('tour').count(), 0, 'nor on another device');
  await other.c.close();
});

await check('signing out removes the saved dates from the phone', async () => {
  await page.goto('/pilot/me');
  assert.ok(await page.evaluate(() => !!localStorage.getItem('pb.pilot.binder')));
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/signin/);
  assert.equal(await page.evaluate(() => localStorage.getItem('pb.pilot.binder')), null);
  await signIn(page);
  await page.waitForURL(`${base}/pilot/`);
});

await check('when the session ends, the app sends the pilot back to sign in', async () => {
  await page.getByTestId('overall').waitFor();
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ?').run(nowIso(), pilot.uid);
  await page.getByRole('link', { name: /Reminders/ }).click(); // its next request gets "please sign in"
  await page.waitForURL(/\/signin/);
});

await check('staff who open /pilot/ are sent to the admin app', async () => {
  const { c, page: p2 } = await newPhone();
  await signIn(p2, 'admin@demo.local');
  await p2.goto('/pilot/');
  await p2.waitForURL((u) => !u.pathname.startsWith('/pilot'));
  await c.close();
});

await check('the app installs: manifest, icons and service worker are served', async () => {
  const m = await (await page.request.get('/pilot/manifest.webmanifest')).json();
  assert.equal(m.start_url, '/pilot/');
  for (const i of m.icons) assert.equal((await page.request.get(i.src)).status(), 200, i.src);
  const sw = await page.request.get('/pilot/sw.js');
  assert.equal(sw.status(), 200);
  assert.match(sw.headers()['content-type'] ?? '', /javascript/);
});

// ---------- iPad mini (used for flight tests) ----------
const tablet = await newTablet();
await check('iPad mini portrait: side navigation, wide readable screens, nothing cut off', async () => {
  const { page: t } = tablet;
  await signIn(t);
  await t.waitForURL(`${base}/pilot/`);
  await t.getByTestId('overall').waitFor();
  const nav = (await t.locator('nav.tabs').boundingBox())!;
  assert.ok(nav.x === 0 && nav.width < 140 && nav.height > 1000, `navigation runs down the left side (${JSON.stringify(nav)})`);
  const main = (await t.locator('main .screen').first().boundingBox())!;
  assert.ok(main.width > 560, `content uses the width (${main.width}px)`);
  await noSidewaysScroll(t, 'status');
  await shot(t, 'ipad-01-status-portrait');
  await t.getByRole('link', { name: 'Binder' }).click();
  await t.locator('details.sec > summary').first().click();
  await t.locator('.item-row:visible').first().click();
  await t.getByText('Renews', { exact: true }).waitFor();
  await noSidewaysScroll(t, 'item');
  await shot(t, 'ipad-02-item-portrait');
  for (const [tab, name] of [['Scan', 'scan'], ['Reminders', 'reminders'], ['My info', 'me']] as const) {
    await t.getByRole('link', { name: new RegExp(tab) }).click();
    await t.waitForURL(new RegExp(`/pilot/${name === 'me' ? 'me' : name === 'reminders' ? 'alerts' : 'scan'}`));
    await t.waitForTimeout(300);
    await noSidewaysScroll(t, name);
    await shot(t, `ipad-03-${name}-portrait`);
  }
});

await check('iPad mini landscape: the list and the chosen item side by side, and it follows rotation', async () => {
  const { page: t } = tablet;
  await t.setViewportSize({ width: 1133, height: 744 });
  await t.goto('/pilot/');
  await t.getByTestId('overall').waitFor();
  // Status uses the whole width; the binder is a list with the chosen item beside it.
  assert.equal(await t.locator('.split').count(), 0);
  await t.getByRole('link', { name: 'Binder' }).click();
  await t.locator('.split-empty').waitFor();
  await t.locator('details.sec > summary').first().click();
  const first = t.locator('.item-row:visible').first();
  const name = (await first.locator('.row-title').textContent())!;
  await first.click();
  await t.waitForURL(/\/pilot\/item\/\d+/);
  await t.locator('.split-detail').getByRole('heading', { name }).waitFor();
  assert.equal(await t.locator('.split-list .list-row.selected').count(), 1, 'chosen row is highlighted');
  const l = (await t.locator('.split-list').boundingBox())!, d = (await t.locator('.split-detail').boundingBox())!;
  assert.ok(d.x >= l.x + l.width - 1 && d.width > 500, 'detail pane is to the right of the list');
  await noSidewaysScroll(t, 'split');
  await shot(t, 'ipad-04-split-landscape');
  // Opened from somewhere else, an item far down the binder is in view in the list.
  const far = (await (await t.request.get('/api/my/binder')).json()).items.sort((a: any, b: any) => b.pos - a.pos)[0];
  await t.goto(`/pilot/item/${far.itemId}`);
  await t.locator('.split-list .list-row.selected').waitFor();
  await expect_poll(async () => { const b = (await t.locator('.split-list .list-row.selected').boundingBox())!; return b.y >= 0 && b.y + b.height <= 744; }, 'the chosen item is in view in the list');
  // Turn back to portrait: the item fills the screen with a Back button.
  await t.setViewportSize({ width: 744, height: 1133 });
  await t.getByRole('button', { name: 'Back' }).waitFor();
  assert.equal(await t.locator('.split').count(), 0);
});

await check('iPad mini landscape: scanning with the camera works and the edges line up', async () => {
  const { page: t } = tablet;
  await t.setViewportSize({ width: 1133, height: 744 });
  await t.goto('/pilot/scan');
  await t.getByRole('button', { name: 'Open camera' }).click();
  await t.waitForFunction(() => !(document.querySelector('.shutter') as HTMLButtonElement)?.disabled);
  await shot(t, 'ipad-05-camera-landscape');
  await t.getByRole('button', { name: 'Take photo' }).click();
  await t.getByRole('button', { name: 'Use page' }).waitFor();
  const ib = (await t.locator('.crop-img img').boundingBox())!, sb = (await t.getByTestId('crop-svg').boundingBox())!;
  assert.ok(Math.abs(ib.width - sb.width) < 1 && Math.abs(ib.height - sb.height) < 1 && ib.height <= 744, 'overlay matches the photo and fits the screen');
  await shot(t, 'ipad-06-crop-landscape');
  await t.getByRole('button', { name: 'Use page' }).click();
  await t.getByRole('button', { name: 'Done' }).click();
  await t.getByText('1 page', { exact: true }).waitFor();
  await noSidewaysScroll(t, 'pages');
  await t.getByRole('button', { name: 'Remove page 1' }).click();
});

await check('the phone layout is unchanged by the tablet styles', async () => {
  await signIn(page); // the earlier check ended this phone's session
  await page.getByTestId('overall').waitFor();
  const nav = (await page.locator('nav.tabs').boundingBox())!;
  const vh = page.viewportSize()!.height;
  assert.ok(Math.abs(nav.y + nav.height - vh) < 2 && nav.width > 380 && nav.height < 100, `tab bar along the bottom on a phone (${JSON.stringify(nav)})`);
  await noSidewaysScroll(page, 'phone status');
});

await check('the tab bar stays pinned to the bottom while scrolling, when the screen changes height, and under the beta banner', async () => {
  const bar = async () => { const b = (await page.locator('nav.tabs').boundingBox())!; return { bottom: b.y + b.height, vh: page.viewportSize()!.height }; };
  // The page itself does not scroll (iPhone Safari moved a position: fixed bar when its toolbar or keyboard changed
  // the screen height); the list scrolls inside <main>.
  await page.locator('main').evaluate((m) => m.scrollTo(0, m.scrollHeight / 2));
  assert.equal(await page.evaluate(() => document.scrollingElement!.scrollTop), 0, 'the page itself does not scroll');
  assert.ok(await page.locator('main').evaluate((m) => m.scrollTop > 100), 'the list scrolls inside main');
  let b = await bar(); assert.ok(Math.abs(b.bottom - b.vh) < 2, `bar at the bottom mid-scroll (${JSON.stringify(b)})`);
  await shot(page, '17-tabs-mid-scroll');
  // The toolbar or the keyboard shrinking the screen, then giving it back.
  await page.setViewportSize({ width: 390, height: 500 });
  b = await bar(); assert.ok(Math.abs(b.bottom - b.vh) < 2, `bar at the bottom of a shorter screen (${JSON.stringify(b)})`);
  await page.setViewportSize({ width: 390, height: 664 });
  b = await bar(); assert.ok(Math.abs(b.bottom - b.vh) < 2, `bar at the bottom after it grows back (${JSON.stringify(b)})`);
  // The hosted beta adds a banner above the app.
  await page.evaluate(() => document.body.insertAdjacentHTML('afterbegin', '<div role="note" style="background:#b42318;color:#fff;padding:6px 12px">BETA – demo data</div>'));
  await page.locator('main').evaluate((m) => m.scrollTo(0, m.scrollHeight / 2));
  b = await bar(); assert.ok(Math.abs(b.bottom - b.vh) < 2, `bar at the bottom under the beta banner (${JSON.stringify(b)})`);
  assert.equal(await page.evaluate(() => document.scrollingElement!.scrollTop), 0, 'still no page scroll with the banner');
  await shot(page, '18-tabs-beta-banner');
  // Going to another tab starts at the top of that screen.
  await page.getByRole('link', { name: 'Reminders' }).click();
  assert.equal(await page.locator('main').evaluate((m) => m.scrollTop), 0, 'new screen starts at the top');
});

/** Every tab's icon and label sit fully inside the bar, and the bar fully inside the part of the screen that is drawn. */
async function tabsFit(p: Page, where: string) {
  type Box = { top: number; bottom: number; h: number };
  // A string, not a function: tsx would add helpers to a function that the page does not have.
  const r = await p.evaluate(`(() => {
    const box = (e) => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, h: b.height }; };
    const nav = document.querySelector('nav.tabs');
    return {
      vh: window.innerHeight, nav: box(nav),
      tabs: [...nav.querySelectorAll('a')].map((a) => ({ label: a.textContent.trim(), icon: box(a.querySelector('.tab-icon')), text: box(a.querySelector('span:last-child')), svg: !!a.querySelector('.tab-icon svg') })),
    };
  })()`) as { vh: number; nav: Box; tabs: { label: string; icon: Box; text: Box; svg: boolean }[] };
  assert.ok(r.nav.bottom <= r.vh + 0.5, `${where}: bar ends inside the drawn screen (${r.nav.bottom} > ${r.vh})`);
  assert.equal(r.tabs.length, 5, `${where}: five tabs`);
  for (const t of r.tabs) {
    assert.ok(t.svg, `${where}: ${t.label} icon is drawn, not a text symbol that iOS turns into an emoji`);
    for (const [what, b] of [['icon', t.icon], ['label', t.text]] as const) {
      assert.ok(b.h >= 10, `${where}: ${t.label} ${what} has height (${b.h})`);
      assert.ok(b.top >= r.nav.top && b.bottom <= r.nav.bottom + 0.5 && b.bottom <= r.vh + 0.5, `${where}: ${t.label} ${what} inside the bar and on screen (${JSON.stringify(b)}, bar ${JSON.stringify(r.nav)}, screen ${r.vh})`);
    }
  }
  return r;
}

await check('the tab bar is sized like a phone\'s own: about 49pt, never more than 12% of the screen, on small and large phones', async () => {
  for (const [name, dev] of [['small-phone', devices['iPhone SE']], ['large-phone', devices['iPhone 15 Pro Max']]] as const) {
    const c = await browser.newContext({ ...dev, userAgent: devices['Pixel 7'].userAgent, baseURL: base });
    const p = await c.newPage();
    await signIn(p);
    await p.getByTestId('overall').waitFor();
    await shot(p, `19-tabs-${name}`);
    const nav = (await p.locator('nav.tabs').boundingBox())!;
    const vh = p.viewportSize()!.height;
    assert.ok(Math.abs(nav.y + nav.height - vh) < 2, `${name}: bar at the bottom`);
    assert.ok(nav.height <= 51 && nav.height <= vh * 0.12, `${name}: bar ${nav.height}px tall on a ${vh}px screen`);
    // As on an iPhone with a home bar (Chromium has no safe area): 49pt of buttons plus 34pt for the home bar.
    await tabsFit(p, name);
    await p.evaluate(() => document.documentElement.style.setProperty('--safe-b', '34px')); // the CSP refuses an injected <style>
    await shot(p, `19-tabs-${name}-home-bar`);
    await tabsFit(p, `${name} with home bar`);
    const withBar = (await p.locator('nav.tabs').boundingBox())!;
    assert.ok(withBar.height <= 84 && withBar.height <= vh * 0.12, `${name}: bar with home bar ${withBar.height}px tall on a ${vh}px screen`);
    await c.close();
  }
});


await check('tab bar icons and labels are never cut off, on an iPhone home-screen app whose viewport stops short of the screen', async () => {
  // The case from an iPhone 16 Pro Max (440 x 956): iOS gave the home-screen app a 894px viewport, 62px (the status bar)
  // short, and drew nothing below it. The page used to be stretched to 956px, which put the labels and the bottom half
  // of the icons in that blank strip, with an empty band where the rest of the bar should be.
  let session: Awaited<ReturnType<BrowserContext['storageState']>> | undefined; // one sign-in: they are limited per minute
  for (const [name, vw, vh, sh] of [['16-pro-max', 440, 894, 956], ['15', 393, 793, 852], ['se', 375, 647, 667]] as const) {
    const c = await browser.newContext({ viewport: { width: vw, height: vh }, screen: { width: vw, height: sh }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, userAgent: devices['iPhone 15 Pro Max'].userAgent, baseURL: base, storageState: session });
    await c.addInitScript({ content: `Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true, configurable: true });` });
    const p = await c.newPage();
    if (session) await p.goto('/pilot/'); else { await signIn(p); }
    await p.getByTestId('overall').waitFor();
    session ??= await c.storageState();
    // Chromium has no safe area: give the bar the iPhone's 34pt home bar, as iOS's env() would.
    await p.evaluate(() => document.documentElement.style.setProperty('--home-bar', '34px')); // the CSP refuses an injected <style>
    await p.evaluate(() => document.body.insertAdjacentHTML('afterbegin', '<div role="note" style="background:#b42318;color:#fff;padding:6px 12px">BETA – demo data</div>'));
    const body = await p.evaluate(() => document.body.getBoundingClientRect().bottom);
    assert.ok(body <= vh + 0.5, `${name}: page not stretched past the viewport (${body} > ${vh})`);
    const r = await tabsFit(p, name);
    assert.ok(Math.abs(r.nav.bottom - vh) < 2, `${name}: bar along the bottom of the viewport`);
    if (name === '16-pro-max') {
      assert.ok(r.nav.h <= 51, `${name}: the blank strip already covers the home bar, so no second band (${r.nav.h}px)`);
      await shot(p, '19-tabs-home-screen-app-short-viewport');
    }
    await c.close();
  }
});

// A business card lying on a white desk, shot with the phone upright (the case that came out uncropped and grey).
const CARD_SCENE: SceneOpts = {
  w: 720, h: 1280, doc: card, desk: desks.white, shadow: true, light: 0.2, noise: 6,
  quad: [{ x: 95, y: 420 }, { x: 640, y: 395 }, { x: 655, y: 735 }, { x: 80, y: 760 }],
};
/** The scene as a JPEG, made in the browser. */
async function scenePhoto(p: Page, o: SceneOpts): Promise<Buffer> {
  const b64 = await p.evaluate(({ w, h, data }) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), w, h), 0, 0);
    return c.toDataURL('image/jpeg', 0.9).split(',')[1];
  }, { w: o.w, h: o.h, data: [...scenePixels(o)] });
  return Buffer.from(b64, 'base64');
}
/** Share of a page image that is white paper, and of it that is near-black ink. */
async function pageLook(p: Page) {
  return p.locator('.thumbs img').last().evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const x = c.getContext('2d')!; x.drawImage(img, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data;
    let white = 0, grey = 0, n = 0;
    for (let i = 0; i < d.length; i += 16) { n++; if (d[i] > 235) white++; else if (d[i] > 60) grey++; }
    return { w: img.naturalWidth, h: img.naturalHeight, white: white / n, grey: grey / n };
  });
}

await check('scanner: a white card on a white desk is found, straightened, and comes out white with dark text', async () => {
  await page.goto('/pilot/scan'); // still signed in from the check before
  await page.getByTestId('pick-photos').setInputFiles({ name: 'card.jpg', mimeType: 'image/jpeg', buffer: await scenePhoto(page, CARD_SCENE) });
  await page.getByText('Edges found.').waitFor();
  await shot(page, '19-card-edges-found');
  await page.getByRole('button', { name: 'Use page' }).click();
  await page.getByText('1 page', { exact: true }).waitFor();
  const look = await pageLook(page);
  await shot(page, '20-card-page');
  assert.ok(look.w > look.h * 1.4, `card comes out landscape, cropped to the card (${look.w}x${look.h})`);
  assert.ok(look.white > 0.45, `paper is white, not grey (${JSON.stringify(look)})`);
  await page.getByRole('button', { name: 'Remove page 1' }).click();
  await page.waitForTimeout(300);
});

await check('live camera: outlines the document it sees and takes the photo by itself when held still', async () => {
  const feed = path.join(dir, 'card.y4m');
  writeY4m(feed, CARD_SCENE);
  const b = await chromium.launch({ headless: true, executablePath: process.env.PB_E2E_CHROME || undefined, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${feed}`] });
  try {
    const c = await b.newContext({ ...phone, userAgent: devices['Pixel 7'].userAgent, baseURL: base, permissions: ['camera'] });
    const p = await c.newPage();
    await signIn(p);
    await p.getByTestId('overall').waitFor();
    await p.goto('/pilot/scan');
    // As on the hosted beta: its banner sits above the app.
    await p.evaluate(() => document.body.insertAdjacentHTML('afterbegin', '<div role="note" style="background:#b42318;color:#fff;padding:6px 12px">BETA – demo data</div>'));
    await p.getByRole('button', { name: 'Open camera' }).click();
    await p.getByTestId('live-outline').waitFor({ timeout: 10_000 });
    // The camera has the whole screen: no tab bar or banner over its controls (on an iPhone the tab bar covered the
    // shutter, Cancel and Auto), and each control is the thing under a finger at its centre.
    assert.equal(await p.locator('nav.tabs').isVisible(), false, 'tab bar hidden while the camera is open');
    assert.equal(await p.getByText('BETA – demo data').isVisible(), false, 'beta banner hidden while the camera is open');
    for (const name of ['Take photo', 'Cancel', 'Take the photo automatically']) {
      const btn = p.getByRole('button', { name });
      const bb = (await btn.boundingBox())!;
      assert.ok(bb.y + bb.height <= p.viewportSize()!.height, `${name} fully on screen`);
      assert.ok(await btn.evaluate((el, c) => el.contains(document.elementFromPoint(c.x, c.y)), { x: bb.x + bb.width / 2, y: bb.y + bb.height / 2 }), `${name} is not covered`);
    }
    // The outline sits on the card's corners (screen = video scaled to cover the space, centred).
    const err = await p.evaluate((truth) => {
      const v = document.querySelector('.camera video') as HTMLVideoElement;
      const k = Math.max(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight);
      const ox = (v.clientWidth - v.videoWidth * k) / 2, oy = (v.clientHeight - v.videoHeight * k) / 2;
      const pts = document.querySelector('[data-testid=live-outline] polygon')!.getAttribute('points')!.split(' ').map((s) => s.split(',').map(Number));
      return Math.max(...pts.map(([x, y], i) => Math.hypot((x - ox) / k - truth[i].x, (y - oy) / k - truth[i].y)));
    }, CARD_SCENE.quad);
    assert.ok(err < 20, `live outline on the card's corners (off by ${err.toFixed(1)} video pixels)`);
    await shot(p, '21-live-outline');
    // Auto is on: no button pressed, the crop screen opens with the edges already on the card.
    await p.getByText('Edges found.').waitFor({ timeout: 10_000 });
    await shot(p, '22-auto-captured');
    assert.equal(await p.locator('nav.tabs').isVisible(), false, 'tab bar hidden on the crop screen');
    await p.getByRole('button', { name: 'Use page' }).click();
    await p.getByRole('button', { name: 'Done' }).click();
    await p.getByText('1 page', { exact: true }).waitFor();
    assert.equal(await p.locator('nav.tabs').isVisible(), true, 'tab bar back after the camera closes');
    assert.equal(await p.getByText('BETA – demo data').isVisible(), true, 'beta banner back after the camera closes');
    const look = await pageLook(p);
    assert.ok(look.w > look.h * 1.4 && look.white > 0.45, `straightened white card (${JSON.stringify(look)})`);
    await p.getByRole('button', { name: 'Remove page 1' }).click();
    await p.waitForTimeout(300);
    // With Auto off, nothing is taken until the button is pressed.
    await p.getByRole('button', { name: 'Open camera' }).click();
    await p.getByRole('button', { name: 'Take the photo automatically' }).click();
    await p.getByTestId('live-outline').waitFor({ timeout: 10_000 });
    await p.waitForTimeout(2500);
    assert.equal(await p.getByText('Edges found.').count(), 0, 'no photo taken with Auto off');
    await p.getByRole('button', { name: 'Take photo' }).click();
    await p.getByText('Edges found.').waitFor();
    await c.close();
  } finally { await b.close(); }
});

await check('admin site: Add record can scan the paper with the camera (auto-crop and auto-capture), saved as one PDF', async () => {
  const feed = path.join(dir, 'card-admin.y4m');
  writeY4m(feed, CARD_SCENE);
  const b = await chromium.launch({ headless: true, executablePath: process.env.PB_E2E_CHROME || undefined, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${feed}`] });
  try {
    const c = await b.newContext({ viewport: { width: 1400, height: 900 }, baseURL: base, permissions: ['camera'] });
    const p = await c.newPage();
    const errs: string[] = [];
    p.on('pageerror', (e) => errs.push(e.message));
    await signIn(p, 'admin@demo.local');
    await p.waitForURL((u) => !u.pathname.startsWith('/signin') && !u.pathname.startsWith('/pilot'));
    await p.goto(`/pilots/${pilot.pid}`);
    const binder = await (await p.request.get(`/api/pilots/${pilot.pid}`, { headers: { 'x-pb-request': '1' } })).json();
    const item = binder.sections.flatMap((s: any) => s.items).find((i: any) => i.assignment === 'active' && i.rule === 'recurrent' && !i.na)!;
    const sec = binder.sections.find((s: any) => s.items.some((i: any) => i.itemId === item.itemId));
    await p.getByRole('navigation', { name: 'Binder sections' }).getByRole('button', { name: new RegExp(`^${sec.num}`) }).click();
    // Add record shows on the row when the item needs one, otherwise it is under the row's ⋯ menu.
    const row = p.locator(`#item-${item.itemId}`);
    if (!(await row.getByRole('button', { name: 'Add record' }).isVisible())) await row.locator('.row-menu > summary').click();
    await row.getByRole('button', { name: 'Add record' }).click();
    const rec = p.getByRole('dialog', { name: `Add record: ${item.name}` });
    await rec.getByLabel('Date completed').fill('2026-03-15');
    await shot(p, '40-admin-add-record');
    await rec.getByRole('button', { name: 'Scan with camera' }).click();
    await p.getByTestId('live-outline').waitFor({ timeout: 10_000 });
    await shot(p, '41-admin-camera');
    // On a computer screen the whole webcam picture shows (nothing cut off) and the outline still sits on the card.
    const off = await p.evaluate((truth) => {
      const v = document.querySelector('.camera video') as HTMLVideoElement;
      const k = Math.min(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight);
      const ox = (v.clientWidth - v.videoWidth * k) / 2, oy = (v.clientHeight - v.videoHeight * k) / 2;
      const pts = document.querySelector('[data-testid=live-outline] polygon')!.getAttribute('points')!.split(' ').map((s) => s.split(',').map(Number));
      return { fit: getComputedStyle(v).objectFit, err: Math.max(...pts.map(([x, y], i) => Math.hypot((x - ox) / k - truth[i].x, (y - oy) / k - truth[i].y))) };
    }, CARD_SCENE.quad);
    assert.equal(off.fit, 'contain');
    assert.ok(off.err < 20, `outline on the card's corners (off by ${off.err.toFixed(1)} video pixels)`);
    // Auto is on: the photo is taken by itself and the edges are found on the card.
    await p.getByText('Edges found.').waitFor({ timeout: 10_000 });
    await shot(p, '42-admin-crop');
    await p.getByRole('button', { name: 'Use page' }).click();
    // The camera opens again for the next page; Escape closes it and leaves the record dialog open.
    await p.getByRole('button', { name: 'Done' }).waitFor();
    await p.keyboard.press('Escape');
    await rec.getByText('1 scanned page, saved as one PDF.').waitFor();
    assert.equal(await rec.isVisible(), true, 'Escape on the camera did not close the record');
    await shot(p, '43-admin-scanned');
    await rec.getByRole('button', { name: 'Save for approval' }).click();
    await p.getByText(`${item.name} saved. Someone else must approve it before it counts.`).waitFor();
    const r = db.prepare("SELECT d.mime, d.size, d.filename FROM records r JOIN documents d ON d.id = r.document_id WHERE r.pilot_id = ? AND r.item_id = ? ORDER BY r.id DESC").get(pilot.pid, item.itemId) as { mime: string; size: number; filename: string } | undefined;
    assert.ok(r, 'the record has the scanned document');
    assert.equal(r!.mime, 'application/pdf');
    assert.match(r!.filename, /\.pdf$/);
    assert.deepEqual(errs, []);
    await c.close();
  } finally { await b.close(); }
});

await check('no script errors on any screen', async () => {
  assert.deepEqual([...errors, ...tablet.errors], []);
});
await tablet.c.close();

await ctxA.close();
await browser.close();
await app.close();
db.close();
fs.rmSync(dir, { recursive: true, force: true });
fs.writeFileSync(path.join(shots, 'results.txt'), results.join('\n') + '\n');
console.log(`\n${results.length - failed} passed, ${failed} failed. Screenshots: ${path.relative(root, shots)}`);
process.exit(failed ? 1 : 0);
