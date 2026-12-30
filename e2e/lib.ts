// Shared helpers for the end-to-end tests: signed-in API clients for each role, signed-in browser pages,
// a TOTP code generator (what an authenticator app does), and a console-error watcher.
import { test as base, expect, request, type APIRequestContext, type Browser, type Locator, type Page } from '@playwright/test';

// Every browser context and API client a test opens is closed when the test ends.
const open: { close(): Promise<unknown> }[] = [];
export const test = base.extend<{ cleanup: void }>({
  cleanup: [async ({}, use) => { await use(); while (open.length) await open.pop()!.close().catch(() => {}); }, { auto: true }],
});
export { expect };
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFile } from '../server/src/db/encrypt';

const here = path.dirname(fileURLToPath(import.meta.url));
export const STATE = path.join(here, '.state');
export const BASE = `https://127.0.0.1:${Number(process.env.PB_E2E_PORT ?? 8555)}`;
export const PW = 'Demo-binder-2026!';
export const ADMIN = 'admin@demo.local';
export const CHIEF = 'chief@demo.local';
export const TC = 'tc.be20@demo.local';
export const AUDITOR = 'auditor@demo.local';
export const pilotEmail = (n: number) => `pilot${n}@demo.local`;
export const serverEnv = () => JSON.parse(fs.readFileSync(path.join(STATE, 'env.json'), 'utf8')) as Record<string, string>;

/** The test server's database (or one restored from its backup), opened with its master key: the file is encrypted. */
export const openServerDb = (o: { dir?: string; readonly?: boolean } = {}) => openFile(path.join(o.dir ?? serverEnv().PB_DATA_DIR, 'binder.db'), Buffer.from(serverEnv().PB_MASTER_KEY, 'base64'), { readonly: !!o.readonly });

/** Today in the server's time zone (America/Winnipeg), as the server computes "today". */
/** The server's time zone (PB_TIMEZONE default). Browsers in the tests use it too, so "today" is the same day on
 *  both sides even in the hours when UTC has already moved to the next day. */
export const TZ = 'America/Winnipeg';
export function today(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A date as the web app shows it: "Mar 15, 2026". */
export const fmt = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}`;
export const uniq = (p: string) => `${p} ${crypto.randomBytes(3).toString('hex')}`;

// ---- TOTP, as an authenticator app computes it ----
function base32Decode(s: string) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, val = 0; const out: number[] = [];
  for (const ch of s.replace(/=+$/, '').toUpperCase()) { val = (val << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export function totp(secret: string, t = Date.now()) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(t / 30_000)));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
const secretsFile = path.join(STATE, 'totp.json');
export const savedSecret = (email: string): string | undefined => (fs.existsSync(secretsFile) ? JSON.parse(fs.readFileSync(secretsFile, 'utf8'))[email] : undefined);
export function saveSecret(email: string, secret: string | null) {
  const all = fs.existsSync(secretsFile) ? JSON.parse(fs.readFileSync(secretsFile, 'utf8')) : {};
  if (secret) all[email] = secret; else delete all[email];
  fs.writeFileSync(secretsFile, JSON.stringify(all));
}
/** Waits for the next 30-second window, so a fresh code is used (codes can't be used twice). */
export async function nextWindow() { await new Promise((r) => setTimeout(r, 30_000 - (Date.now() % 30_000) + 300)); }

// ---- API clients ----
let ipSeq = Math.floor(Math.random() * 200) * 250;
export const freshIp = () => { ipSeq++; return `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${(ipSeq & 255) || 1}`; };

export interface Res<T = any> { status: number; body: T }
export class Api {
  constructor(public ctx: APIRequestContext, public ip: string) {}
  async call<T = any>(method: string, url: string, data?: unknown, headers: Record<string, string> = {}): Promise<Res<T>> {
    const r = await this.ctx.fetch(`/api${url}`, { method, data: data as any, headers, failOnStatusCode: false });
    const ct = r.headers()['content-type'] ?? '';
    return { status: r.status(), body: ct.includes('json') ? await r.json() : await r.body() as any };
  }
  /** Calls and expects success; fails the test with the server's message otherwise. */
  async ok<T = any>(method: string, url: string, data?: unknown): Promise<T> {
    const r = await this.call<T>(method, url, data);
    expect(r.status, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`).toBeLessThan(300);
    return r.body;
  }
  get<T = any>(u: string) { return this.ok<T>('GET', u); }
  post<T = any>(u: string, b: unknown = {}) { return this.ok<T>('POST', u, b); }
  put<T = any>(u: string, b: unknown) { return this.ok<T>('PUT', u, b); }
  patch<T = any>(u: string, b: unknown) { return this.ok<T>('PATCH', u, b); }
  del<T = any>(u: string) { return this.ok<T>('DELETE', u); }
  async upload(url: string, fields: Record<string, string>, file: { name: string; mimeType: string; buffer: Buffer }) {
    const r = await this.ctx.post(`/api${url}`, { multipart: { ...fields, file }, failOnStatusCode: false });
    const ct = r.headers()['content-type'] ?? '';
    return { status: r.status(), body: ct.includes('json') ? await r.json() : await r.text() } as Res;
  }
  dispose() { return this.ctx.dispose(); }
}

export async function anon(ip = freshIp(), extra: Record<string, string> = {}, base = BASE) {
  const ctx = await request.newContext({ baseURL: base, ignoreHTTPSErrors: true, extraHTTPHeaders: { 'x-pb-request': '1', origin: base, 'x-forwarded-for': ip, ...extra } });
  open.push({ close: () => ctx.dispose() });
  return new Api(ctx, ip);
}

/** Signs in through the API like the web app does, including two-step when it is on for this user. */
export async function signIn(email: string, password = PW, ip = freshIp(), base = BASE): Promise<Api> {
  const api = await anon(ip, {}, base);
  const r = await api.call('POST', '/auth/signin', { email, password });
  expect(r.status, `sign in ${email}: ${JSON.stringify(r.body)}`).toBe(200);
  if (r.body.stage === 'password') {
    let secret = savedSecret(email);
    if (r.body.enrolNeeded || !secret) { secret = (await api.get('/auth/enrol')).secret as string; saveSecret(email, secret); }
    let c = await api.call('POST', '/auth/code', { code: totp(secret!) });
    if (c.status !== 200) { await nextWindow(); c = await api.call('POST', '/auth/code', { code: totp(secret!) }); }
    expect(c.status, `two-step for ${email}: ${JSON.stringify(c.body)}`).toBe(200);
  }
  return api;
}

/** A browser page already signed in as this user (cookie copied from an API sign-in). */
/** `tour`: leave the first-time tour to play (37-tour). Otherwise it is marked seen, so it never covers a test's screen. */
export async function pageAs(browser: Browser, email: string, password = PW, opts: { serviceWorkers?: 'allow' | 'block'; tour?: boolean } = {}): Promise<{ page: Page; api: Api; errors: string[] }> {
  const api = await signIn(email, password);
  if (!opts.tour) await api.call('POST', '/me/tour-seen', {}); // an auditor's may be refused: they have no tour anyway
  const storageState = await api.ctx.storageState();
  // Service workers are off unless a test asks: only the no-signal test needs the app stored in the browser.
  const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, serviceWorkers: opts.serviceWorkers ?? 'block', timezoneId: TZ, viewport: { width: 1400, height: 900 }, storageState, extraHTTPHeaders: { 'x-forwarded-for': api.ip } });
  open.push(ctx);
  const page = await ctx.newPage();
  return { page, api, errors: watchErrors(page) };
}

/** Collects console errors, page crashes and failed API calls, to assert none happened. */
// Documents are served into a sandboxed frame on purpose (no scripts); the browser and the test tool report
// their own blocked helper scripts there, which is the sandbox working, not an app error.
const EXPECTED = [/frame is sandboxed/, /context is sandboxed/];
export function watchErrors(page: Page, allow: RegExp[] = []) {
  const errors: string[] = [];
  allow = [...EXPECTED, ...allow];
  const keep = (s: string) => { if (!allow.some((a) => a.test(s))) errors.push(s); };
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) keep(`console: ${m.text()}`); });
  page.on('pageerror', (e) => keep(`page error: ${e.message}`));
  page.on('response', (r) => { if (r.url().includes('/api/') && r.status() >= 500) keep(`${r.status()} ${r.request().method()} ${r.url()}`); });
  return errors;
}

/** Client-side navigation, like clicking a link in the app. */
export async function go(page: Page, p: string) {
  if (!page.url().startsWith(BASE)) { await page.goto(p); return; }
  await page.evaluate((x) => { history.pushState(null, '', x); dispatchEvent(new Event('pb:nav')); }, p);
}

export const tinyPdf = (title = 'Test certificate') => Buffer.from(
  `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 12 Tf 20 100 Td (${title}) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`);
export const tinyPng = () => Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** Looks up a demo pilot's id by name through the admin API. */
export async function pilotId(api: Api, name: string): Promise<number> {
  const all = await api.get<{ id: number; name: string }[]>('/pilots?status=all');
  const p = all.find((x) => x.name === name);
  if (!p) throw new Error(`No pilot ${name}`);
  return p.id;
}
export async function tagId(api: Api, name: string): Promise<number> {
  const t = (await api.get<{ id: number; name: string }[]>('/tags')).find((x) => x.name === name);
  if (!t) throw new Error(`No tag ${name}`);
  return t.id;
}

/** For a file whose tests are about the second pair of eyes: sets admins to "needs someone else" (Access levels)
 *  for each test and puts the shipped setting back afterwards. As shipped, an admin approves their own entries. */
export function adminsNeedSomeoneElse() {
  const set = async (v: 'no' | 'yes') => { await (await signIn(ADMIN)).put('/access-levels/admin', { values: { approveOwn: v } }); };
  test.beforeEach(() => set('no'));
  test.afterEach(() => set('yes'));
}

/** Opens the check form editor with its list of every box showing (on a PDF form it is folded away until asked for:
 *  the page is the editor). For tests that set boxes up through their cards. */
export async function showBoxList(page: Page) {
  await page.addInitScript(() => localStorage.setItem('pb.formBoxList', 'open'));
}

/** Check form for a pilot: picks the form to fill in from the list. */
export const pickForm = (page: Page, name: string) => page.getByRole('region', { name: 'Pick a form' }).getByRole('button').filter({ has: page.getByText(name, { exact: true }) }).click();
/** The button that checks the form and sends it: beside the form on a wide screen, above it on a tablet. */
export const validate = (page: Page) => page.getByRole('button', { name: /^Validate/ }).first().click();
/** Check form templates: New form, then the blank PDF. */
export async function uploadForm(page: Page, file: { name: string; mimeType: string; buffer: Buffer }, name?: string) {
  await page.getByRole('button', { name: 'New form' }).click();
  if (name) await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Blank form (PDF)').setInputFiles(file);
}
/** The form template editor's tabs: Layout, Details and signing, Versions. */
export const formTab = (page: Page, name: 'Layout' | 'Details and signing' | 'Versions') => page.getByRole('tab', { name: new RegExp(`^${name}`) }).click();

/** The pilot page's More menu (Edit tags, Remove…, Reinstate, past records): opens it, then picks one. */
export async function pilotMore(page: Page, name: string | RegExp) {
  await page.locator('.more-menu:not(.row-menu) > summary').click();
  return page.locator('.more-menu:not(.row-menu) .menu').getByRole(typeof name === 'string' && name === 'Audit pack with past records' ? 'link' : 'button', { name, exact: typeof name === 'string' }).click();
}
/** A binder row's ⋯ menu (History, Not applicable, Open document, Add record when not needed): opens it, then picks one. */
export async function rowMenu(row: Locator, name: string) {
  await row.locator('.row-menu > summary').click();
  return row.locator('.row-menu .menu').getByRole(name === 'Open document' ? 'link' : 'button', { name, exact: true }).click();
}
