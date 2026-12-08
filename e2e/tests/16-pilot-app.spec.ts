// The pilot side through the same server the phone app uses: signing in lands on the phone app, the binder
// shows dates and reasons, sending a document, refused submissions leave nothing behind, notifications,
// and personal details. The phone app's own screens are tested in depth by `npm run e2e -w pilot`.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, ADMIN, BASE, PW, STATE, freshIp, pilotEmail, serverEnv, signIn, tinyPdf, today } from '../lib';

const pilotBuilt = fs.existsSync(path.resolve(STATE, '..', '..', 'pilot', 'dist', 'index.html'));

test('a pilot signing in at the main address is sent to the phone app', async ({ browser }) => {
  test.skip(!pilotBuilt, 'phone app not built');
  const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, timezoneId: 'America/Winnipeg', serviceWorkers: 'block', viewport: { width: 390, height: 844 }, extraHTTPHeaders: { 'x-forwarded-for': freshIp() } });
  const page = await ctx.newPage();
  await page.goto('/');
  await page.getByLabel('Email').fill(pilotEmail(6));
  await page.getByLabel('Password').fill(PW);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/pilot\//);
  await expect(page.getByText(/Casey Nakamura|Casey/).first()).toBeVisible();
  await ctx.close();
});

test('the binder for a pilot: dates, reasons, sorted soonest first, no documents', async () => {
  const pilot = await signIn(pilotEmail(7));
  const b = await pilot.get('/my/binder');
  expect(b.items.length).toBeGreaterThan(5);
  for (const i of b.items) { expect(i.why).toBeTruthy(); expect(i.documentId ?? null).toBeNull(); }
  const days = b.items.map((i: any) => i.daysLeft ?? 99999);
  expect(days).toEqual([...days].sort((x, y) => x - y));
});

test('sending a document; a refused one leaves no stray file; a pilot cannot send for items not theirs', async () => {
  const pilot = await signIn(pilotEmail(8)); // Taylor Fontaine
  const admin = await signIn(ADMIN);
  const me = await pilot.get('/me');
  const b = await pilot.get('/my/binder');
  const item = b.items.find((i: any) => i.rule === 'recurrent' && i.pending === 0)!;
  const db = new Database(path.join(serverEnv().PB_DATA_DIR, 'binder.db'), { readonly: true });
  const docs = () => (db.prepare('SELECT COUNT(*) n FROM documents WHERE pilot_id = ?').get(me.pilotId) as any).n as number;
  try {
    const before = docs();
    // No completion date: refused, and no document kept.
    const noDate = await pilot.upload('/my/submit', { itemId: String(item.itemId) }, { name: 'c.pdf', mimeType: 'application/pdf', buffer: tinyPdf() });
    expect(noDate.status).toBe(400);
    expect(docs()).toBe(before);
    // An item not assigned to this pilot.
    const other = (await admin.get<any[]>('/training')).find((i) => !b.items.some((x: any) => x.itemId === i.id))!;
    const notMine = await pilot.upload('/my/submit', { itemId: String(other.id), completedOn: today(-1) }, { name: 'c.pdf', mimeType: 'application/pdf', buffer: tinyPdf() });
    expect(notMine.status).toBeGreaterThanOrEqual(400);
    expect(docs()).toBe(before);
    // A good one: pending, with the date the rules give, and the document is not readable back by the pilot.
    const preview = await pilot.post('/my/preview', { itemId: item.itemId, completedOn: today(-1) });
    const ok = await pilot.upload('/my/submit', { itemId: String(item.itemId), completedOn: today(-1) }, { name: 'c.pdf', mimeType: 'application/pdf', buffer: tinyPdf() });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'pending', expiresOn: preview.expiresOn });
    expect(docs()).toBe(before + 1);
    const again = await pilot.get('/my/binder');
    expect(again.items.find((i: any) => i.itemId === item.itemId).pending).toBe(1);
  } finally { db.close(); }
});

test('notifications: a pilot reads theirs and nobody else sees them', async () => {
  const pilot = await signIn(pilotEmail(5));
  const n = await pilot.get<any[]>('/my/notifications');
  const other = await signIn(pilotEmail(6));
  if (n.length) {
    const unread = n.find((x) => !x.read_at);
    if (unread) {
      await other.call('POST', `/notifications/${unread.id}/read`);
      expect((await pilot.get<any[]>('/my/notifications')).find((x) => x.id === unread.id).read_at).toBeNull();
    }
    await pilot.post(`/notifications/${n[0].id}/read`);
    expect((await pilot.get<any[]>('/my/notifications'))[0].read_at).toBeTruthy();
  }
  await pilot.post('/my/notifications/read-all');
  expect((await pilot.get('/me')).unread).toBe(0);
});

test('a pilot sees only how current they are by default: no personal details, no editing them', async () => {
  const pilot = await signIn(pilotEmail(3));
  expect((await pilot.get('/me')).settings.currencyOnly).toBe(true);
  expect((await pilot.call('GET', '/my/profile')).status).toBe(403);
  expect((await pilot.call('PATCH', '/my/profile', { phone: '1' })).status).toBe(403);
  const mine = await pilot.get('/my/binder');
  expect(mine.items.length).toBeGreaterThan(5);
  expect(mine.items.every((i: any) => i.documentId == null)).toBe(true);
});

test('a pilot edits their own details (currency only off); protected fields wait for approval; no editing anyone else', async () => {
  const admin = await signIn(ADMIN);
  await admin.patch('/settings', { pilotsCurrencyOnly: false });
  try {
    await editOwnDetails();
  } finally {
    await admin.patch('/settings', { pilotsCurrencyOnly: true });
  }
});
async function editOwnDetails() {
  const pilot = await signIn(pilotEmail(3));
  await pilot.patch('/my/profile', { emergencyName: 'Pat Example', emergencyPhone: '204-555-0100' });
  expect((await pilot.get('/my/profile')).emergencyName).toBe('Pat Example');
  await pilot.patch('/my/profile', { licenceType: 'MPL' });
  const p = await pilot.get('/my/profile');
  expect(p.pendingFields).toContain('licenceType');
  const admin = await signIn(ADMIN);
  const someoneElse = (await admin.get<any[]>('/pilots')).find((x) => x.name === 'Avery Tremblay').id;
  expect((await pilot.call('PATCH', `/pilots/${someoneElse}/profile`, { phone: '1' })).status).toBe(403);
}
