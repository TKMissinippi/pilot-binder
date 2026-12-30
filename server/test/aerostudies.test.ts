import { createRecord, decideRecord } from '../src/lib/records.js';
import { guessCountsAs, needFor } from '../src/integrations/aerostudies/links.js';
import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { fakeAero, type FakeAero } from './helpers/fakeAero.js';
import { syncAllPilots } from '../src/lib/assignment.js';
import { setAeroAdapter } from '../src/integrations/aerostudies/routes.js';
import { httpAdapter, fillMissing, readCompletion, readProgress, toIso, DEFAULT_PATHS, type AeroConfig } from '../src/integrations/aerostudies/adapter.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T | null = null;
afterEach(async () => { await t?.close(); t = null; });

async function setup() {
  t = await testApp();
  const aero = fakeAero();
  setAeroAdapter(t.ctx, aero);
  t.addUser('admin@x.ca', 'admin');
  t.addUser('chief@x.ca', 'chief_pilot');
  const pilot = t.addPilot('Ann Able', ['BE20 Captain'], 'ann@x.ca');
  const other = t.addPilot('Bob Baker', ['BE20 Captain'], 'bob@x.ca');
  const item = t.addItem('Dangerous Goods', { section: '15', months: 24, any: ['BE20'] });
  syncAllPilots(t.db, 'test');
  const admin = await t.login('admin@x.ca');
  return { t, aero, pilot, other, item, admin };
}

/** Registers and approves (following the redirect back like a browser). The older tests below were written for
 *  filing straight in as approved, so that switch is turned on unless `queue` is asked for (the default since then). */
async function connect(admin: Awaited<ReturnType<T['login']>>, o: { queue?: boolean; recent?: boolean } = {}) {
  expect((await admin.post('/api/integrations/aerostudies/register')).status).toBe(200);
  const { url } = (await admin.post('/api/integrations/aerostudies/approve')).body as { url: string };
  const state = new URL(url).searchParams.get('state')!;
  const back = await admin.get(`/api/integrations/aerostudies/callback?code=good-code&state=${state}`);
  expect(back.status).toBe(302);
  expect(back.raw.headers.location).toBe('/integrations?aerostudies=connected');
  if (!o.queue) expect((await admin.patch('/api/integrations/aerostudies/settings', { autoApprove: true })).status).toBe(200);
  // The tests below use fixed dates: as if AeroStudies had been connected long before them.
  if (!o.recent) t!.db.prepare("UPDATE lms_connections SET connected_at = '2020-01-01T00:00:00.000Z'").run();
}

const done = (aero: FakeAero, o: { user: string; email: string | null; module: string; at: string; percent?: number }) =>
  aero.completions.push({ key: `t:${o.user}-${o.module}-${o.at}`, lmsUserId: o.user, email: o.email, name: o.user, moduleId: o.module, moduleName: 'DG', percent: o.percent ?? 100, completedAt: (o.percent ?? 100) >= 100 ? o.at : null });

describe('AeroStudies connection', () => {
  it('is for admins only and never shows a key or token', async () => {
    const { t, admin } = await setup();
    const chief = await t.login('chief@x.ca');
    expect((await chief.get('/api/integrations/aerostudies')).status).toBe(403);
    expect((await chief.post('/api/integrations/aerostudies/sync')).status).toBe(403);
    await connect(admin);
    const page = await admin.get('/api/integrations/aerostudies');
    expect(page.status).toBe(200);
    expect(page.body.connection.status).toBe('connected');
    expect(page.body.setup.redirectUri).toBe('https://binder.test/api/integrations/aerostudies/callback');
    const text = JSON.stringify(page.body);
    for (const secret of ['secret-1', 'at-1', 'rt-1', 'client-1']) expect(text).not.toContain(secret);
    const stored = t.db.prepare('SELECT client_enc, tokens_enc FROM lms_connections').get() as any;
    expect(stored.client_enc).not.toContain('secret-1');
    expect(stored.tokens_enc).not.toContain('at-1');
  });

  it('refuses an approval with the wrong state, and says why when the API Access ID is missing', async () => {
    const { t, aero, admin } = await setup();
    aero.apiIdSet = false;
    const r = await admin.post('/api/integrations/aerostudies/register');
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/API Access ID/);
    aero.apiIdSet = true;
    await admin.post('/api/integrations/aerostudies/register');
    await admin.post('/api/integrations/aerostudies/approve');
    const bad = await admin.get('/api/integrations/aerostudies/callback?code=good-code&state=forged');
    expect(bad.raw.headers.location).toMatch(/aerostudies=error/);
    expect((t.db.prepare('SELECT status FROM lms_connections').get() as any).status).toBe('registered');
    const denied = await admin.get('/api/integrations/aerostudies/callback?error=access_denied');
    expect(denied.raw.headers.location).toMatch(/not%20approved/);
  });

  it('files a finished course in the binder once the course is matched to a training item', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'Dangerous Goods Recurrent', status: 'published' }];
    done(aero, { user: '77', email: 'ANN@x.ca', module: '501', at: '2026-11-27T21:00:23.000Z' });
    await connect(admin);
    let s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s).toMatchObject({ ok: true, courses: 1, seen: 1, filed: 0, waiting: 1 });
    let page = (await admin.get('/api/integrations/aerostudies')).body;
    expect(page.people[0]).toMatchObject({ pilot_id: pilot.pid, matched_by: 'email' });
    expect(page.completions[0].state).toBe('waiting_course');

    expect((await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item })).status).toBe(200);
    expect((await admin.put(`/api/integrations/aerostudies/courses/501/items/${item}`, { first: true })).status).toBe(200); // the one course for it
    s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s).toMatchObject({ ok: true, filed: 1, waiting: 0 });
    const rec = t.db.prepare('SELECT * FROM records WHERE pilot_id = ? AND item_id = ?').get(pilot.pid, item) as any;
    expect(rec).toMatchObject({ status: 'approved', source: 'aerostudies', completed_on: '2026-11-27' });
    // The expiry is the binder's own rule (24-month recurrent: to the 1st of the month after), not AeroStudies'.
    expect(rec.expires_on).toBe('2028-12-01');
    const doc = t.db.prepare('SELECT d.filename, s.num FROM documents d JOIN sections s ON s.id = d.section_id WHERE d.id = ?').get(rec.document_id) as any;
    expect(doc).toMatchObject({ filename: 'Dangerous Goods - AeroStudies certificate.pdf', num: '15' });
    const bytes = await t.ctx.docs.read(rec.document_id);
    expect(bytes!.data.subarray(0, 4).toString()).toBe('%PDF');
    const binder = (await admin.get(`/api/pilots/${pilot.pid}`)).body;
    expect(JSON.stringify(binder)).toContain('"lms":"AeroStudies"');
    expect(t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'aerostudies.filed'").get()).toEqual({ n: 1 });

    // Syncing again changes nothing.
    s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s.filed).toBe(0);
    expect(t.db.prepare('SELECT COUNT(*) n FROM records WHERE pilot_id = ?').get(pilot.pid)).toEqual({ n: 1 });
    expect(aero.calls.filter((c) => c.startsWith('listCompletions')).at(-1)).toBe('listCompletions since 2026-11-26');
  });

  it('files older courses too: current ones as usual, expired or outdated ones as history with both dates', async () => {
    const { t, aero, pilot, other, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: daysAgo(400) }); // 24-month item: still current
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: daysAgo(500) }); // older than that one
    done(aero, { user: '88', email: 'bob@x.ca', module: '501', at: daysAgo(1200) }); // expired
    await connect(admin, { recent: true });
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(0); // the course is not matched yet
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(3);
    const ann = t.db.prepare('SELECT completed_on, expires_on, status, decision_note FROM records WHERE pilot_id = ? AND item_id = ? ORDER BY completed_on').all(pilot.pid, item) as any[];
    expect(ann.map((r) => r.status)).toEqual(['superseded', 'approved']);
    expect(ann[0].decision_note).toMatch(/newer course from AeroStudies/);
    expect(ann[0].expires_on).toBeTruthy();
    const bob = t.db.prepare('SELECT completed_on, expires_on, status, decision_note FROM records WHERE pilot_id = ?').all(other.pid) as any[];
    expect(bob).toHaveLength(1);
    expect(bob[0]).toMatchObject({ status: 'superseded' });
    expect(bob[0].expires_on < bob[0].completed_on.replace(/^\d{4}/, (y: string) => String(+y + 3))).toBe(true);
    expect(bob[0].decision_note).toMatch(/expired/);
    // Nothing is left waiting, and the next sync changes nothing.
    expect(t.db.prepare("SELECT COUNT(*) n FROM lms_completions WHERE state <> 'filed'").get()).toEqual({ n: 0 });
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(0);
  });

  it('never puts an older expired course in the approval queue, and keeps courses AeroStudies no longer lists', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    aero.completions.push({ key: 't:old', lmsUserId: '77', email: 'ann@x.ca', name: 'Ann', moduleId: '420', moduleName: 'DG 2022 (retired)', percent: 100, completedAt: daysAgo(1100) });
    await connect(admin, { queue: true, recent: true });
    await admin.post('/api/integrations/aerostudies/sync');
    const course = (await admin.get('/api/integrations/aerostudies')).body.courses.find((k: any) => k.module_id === '420');
    expect(course).toMatchObject({ name: 'DG 2022 (retired)', active: 0 });
    expect((await admin.put('/api/integrations/aerostudies/courses/420', { itemId: item })).status).toBe(200);
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    expect(t.db.prepare('SELECT status FROM records WHERE pilot_id = ? AND item_id = ?').all(pilot.pid, item)).toEqual([{ status: 'superseded' }]);
  });

  it('files courses an earlier version left out for their age', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: new Date(Date.now() - 200 * 86_400_000).toISOString() });
    await connect(admin, { recent: true });
    await admin.post('/api/integrations/aerostudies/sync');
    t.db.prepare("UPDATE lms_completions SET state = 'skipped', note = 'Finished more than 30 days before AeroStudies was connected, so left out. Put it back to file it.'").run();
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    expect(t.db.prepare('SELECT status FROM records WHERE pilot_id = ? AND item_id = ?').all(pilot.pid, item)).toEqual([{ status: 'approved' }]);
  });

  it('reads nobody\'s training until an admin matches a person whose e-mail matches no pilot', async () => {
    const { t, aero, other, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    done(aero, { user: '90', email: 'robert.personal@example.com', module: '501', at: '2026-10-02T15:00:00.000Z' });
    await connect(admin);
    await admin.post('/api/integrations/aerostudies/sync');
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    let s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s).toMatchObject({ seen: 0, filed: 0 });
    const page = (await admin.get('/api/integrations/aerostudies')).body;
    expect(page.people[0]).toMatchObject({ lms_user_id: '90', email: 'robert.personal@example.com', pilot_id: null });
    expect((await admin.put('/api/integrations/aerostudies/people/90', { pilotId: other.pid })).status).toBe(200);
    s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s.filed).toBe(1);
    expect((t.db.prepare('SELECT status FROM records WHERE pilot_id = ?').get(other.pid) as any).status).toBe('approved');
  });

  it('follows a course from in progress to finished as one entry', async () => {
    const { t, aero, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    aero.completions.push({ key: 'u:77|m:501|d:open', lmsUserId: '77', email: 'ann@x.ca', moduleId: '501', percent: 40, completedAt: null });
    await connect(admin);
    await admin.post('/api/integrations/aerostudies/sync');
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    expect((t.db.prepare('SELECT state, percent FROM lms_completions').all())).toEqual([{ state: 'in_progress', percent: 40 }]);
    aero.completions = [{ key: 'u:77|m:501|d:2026-12-01T10:00:00.000Z', lmsUserId: '77', email: 'ann@x.ca', moduleId: '501', percent: 100, completedAt: '2026-12-01T10:00:00.000Z' }];
    const s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s.filed).toBe(1);
    expect(t.db.prepare('SELECT state, percent FROM lms_completions').all()).toEqual([{ state: 'filed', percent: 100 }]);
  });

  it('puts a finished course in the approval queue by default, in the pilot\'s name, so the admin who connected can approve it', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: '2026-11-27T21:00:00.000Z' });
    await connect(admin, { queue: true });
    expect((await admin.get('/api/integrations/aerostudies')).body.connection.autoApprove).toBe(false);
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    const rec = t.db.prepare('SELECT id, status, source, entered_by, document_id FROM records WHERE pilot_id = ?').get(pilot.pid) as any;
    expect(rec).toMatchObject({ status: 'pending', source: 'aerostudies', entered_by: pilot.uid });
    expect(rec.document_id).toBeTruthy();
    const queue = (await admin.get('/api/approvals')).body as any[];
    const q = queue.find((x) => x.id === rec.id);
    expect(q).toMatchObject({ source: 'aerostudies', canApprove: true });
    expect((await admin.post(`/api/records/${rec.id}/decide`, { approve: true })).status).toBe(200);
    // Sent again by AeroStudies (a new id for the same day): not filed twice.
    aero.completions.push({ ...aero.completions[0], key: 't:again' });
    await admin.post('/api/integrations/aerostudies/sync');
    expect(t.db.prepare('SELECT COUNT(*) n FROM records WHERE pilot_id = ?').get(pilot.pid)).toEqual({ n: 1 });
  });

  it('syncs at once when AeroStudies calls back, with no sign-in, using nothing from the call', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    const path = '/api/integrations/aerostudies/callback';
    const send = (payload: unknown, type = 'application/json') => t.app.inject({ method: 'POST', url: path, headers: { 'content-type': type }, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) });
    expect((await send({})).statusCode).toBe(404); // not set up yet
    await connect(admin, { queue: true });
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: '2026-11-27T21:00:00.000Z' });
    // A call that claims something else entirely: still only a sync, which files what AeroStudies itself lists.
    const r = await send({ event: 'training.completed', data: { userID: 99, moduleID: 999, email: 'bob@x.ca' } });
    expect(r.statusCode).toBe(200);
    for (let i = 0; i < 100 && !(t.db.prepare('SELECT COUNT(*) n FROM records').get() as any).n; i++) await new Promise((res) => setTimeout(res, 20));
    expect(t.db.prepare('SELECT pilot_id, status FROM records').all()).toEqual([{ pilot_id: pilot.pid, status: 'pending' }]);
    const c = t.db.prepare('SELECT events_count, last_event_shape FROM lms_connections').get() as any;
    expect(c.events_count).toBe(1);
    expect(c.last_event_shape).toContain('event');
    expect(c.last_event_shape).not.toContain('training.completed');
    expect(c.last_event_shape).not.toContain('bob@x.ca');
    expect((await admin.get('/api/integrations/aerostudies')).body.connection).toMatchObject({ events_count: 1 });
    // A form post is read too. The approval return (GET) still needs the admin's sign-in.
    expect((await send('event=x&id=1', 'application/x-www-form-urlencoded')).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: `${path}?code=x&state=y` })).statusCode).toBe(401);
    // Disconnected: not accepted.
    await admin.del('/api/integrations/aerostudies');
    expect((await send({})).statusCode).toBe(404);
  });

  it('leaves records for approval when auto-filing is off', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: '2026-11-27T21:00:00.000Z' });
    await connect(admin);
    await admin.post('/api/integrations/aerostudies/sync');
    await admin.patch('/api/integrations/aerostudies/settings', { autoApprove: false });
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    await admin.post('/api/integrations/aerostudies/sync');
    expect((t.db.prepare('SELECT status FROM records WHERE pilot_id = ?').get(pilot.pid) as any).status).toBe('pending');
    // Someone other than the admin who set it up approves it.
    const chief = await t.login('chief@x.ca');
    const queue = (await chief.get('/api/approvals')).body as any[];
    expect(queue.some((q) => q.canApprove)).toBe(true);
  });

  it('retries a certificate that fails, and files without it after a few tries', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: '2026-11-27T21:00:00.000Z' });
    await connect(admin);
    await admin.post('/api/integrations/aerostudies/sync');
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    aero.failCertificates = 1;
    let s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s).toMatchObject({ filed: 0, waiting: 1 });
    s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s.filed).toBe(1);
    expect((t.db.prepare('SELECT document_id FROM records WHERE pilot_id = ?').get(pilot.pid) as any).document_id).not.toBeNull();

    aero.failCertificates = 99;
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: '2026-12-03T09:00:00.000Z' });
    for (let i = 0; i < 4; i++) await admin.post('/api/integrations/aerostudies/sync');
    s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s.filed).toBe(1);
    const latest = t.db.prepare("SELECT document_id, note FROM records WHERE pilot_id = ? AND status = 'approved'").get(pilot.pid) as any;
    expect(latest.document_id).toBeNull();
    expect(latest.note).toMatch(/could not be fetched after 5 tries/);
  });

  it('refreshes stale access, and asks for approval again when AeroStudies refuses', async () => {
    const { t, aero, admin } = await setup();
    await connect(admin);
    aero.expire();
    let s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s.ok).toBe(true);
    expect(aero.calls).toContain('refresh');
    // The refresh token is refused too: the connection needs approving again, and the admins are told.
    aero.expire();
    t.db.prepare('UPDATE lms_connections SET tokens_enc = NULL').run();
    s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s.ok).toBe(false);
    expect((t.db.prepare('SELECT status FROM lms_connections').get() as any).status).toBe('needs_reauth');
    expect(t.db.prepare("SELECT COUNT(*) n FROM notifications WHERE subject LIKE 'AeroStudies needs%'").get()).toEqual({ n: 1 });
    // Approving again picks up where it left off.
    const { url } = (await admin.post('/api/integrations/aerostudies/approve')).body;
    await admin.get(`/api/integrations/aerostudies/callback?code=good-code&state=${new URL(url).searchParams.get('state')}`);
    // ...and keeps the day it was first connected, so the 30-day line for old certificates does not move.
    expect(t.db.prepare('SELECT status, connected_at FROM lms_connections').get()).toEqual({ status: 'connected', connected_at: '2020-01-01T00:00:00.000Z' });
  });

  it('refreshes once when a sync and a pilot both find the access stale at the same moment', async () => {
    const { t, aero, admin } = await setup();
    await connect(admin);
    const { accessFor, currentConnection } = await import('../src/integrations/aerostudies/sync.js');
    const { aeroDeps } = await import('../src/integrations/aerostudies/routes.js');
    const d = aeroDeps(t.ctx);
    const c = currentConnection(t.db)!;
    const stale = await accessFor(d, c);
    aero.expire();
    aero.calls.length = 0;
    const [a, b] = await Promise.all([accessFor(d, c, stale), accessFor(d, c, stale)]);
    expect(aero.calls.filter((x) => x === 'refresh')).toHaveLength(1);
    expect(a.accessToken).toBe(b.accessToken);
    // A caller that comes later with the old access gets what the first refresh stored, with no second refresh.
    expect((await accessFor(d, c, stale)).accessToken).toBe(a.accessToken);
    expect(aero.calls.filter((x) => x === 'refresh')).toHaveLength(1);
  });

  it('files only the certificate from the list (no exam report), and shows the tokens AeroStudies has left', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'Dangerous Goods Recurrent' }];
    aero.tokens = [{ kind: 'Student', total: 130, used: 24, available: 106 }, { kind: 'Module', total: 50, used: 2, available: 48 }];
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: '2026-11-27T21:00:23.000Z' });
    await connect(admin);
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    const rec = t.db.prepare('SELECT document_id FROM records WHERE pilot_id = ? AND item_id = ?').get(pilot.pid, item) as any;
    const { PDFDocument } = await import('pdf-lib');
    expect((await PDFDocument.load((await t.ctx.docs.read(rec.document_id))!.data)).getPageCount()).toBe(1); // the certificate alone
    expect(aero.calls.some((x) => x.startsWith('exam'))).toBe(false); // the exam report is never asked for
    const page = (await admin.get('/api/integrations/aerostudies')).body;
    expect(page.connection.tokens).toEqual(aero.tokens);
    expect(JSON.stringify(page)).not.toContain('tokens_json');
  });

  it('disconnects without touching what was filed', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: '2026-11-27T21:00:00.000Z' });
    await connect(admin);
    await admin.post('/api/integrations/aerostudies/sync');
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    await admin.post('/api/integrations/aerostudies/sync');
    expect((await admin.del('/api/integrations/aerostudies')).status).toBe(200);
    expect((t.db.prepare('SELECT status, client_enc, tokens_enc FROM lms_connections').get())).toEqual({ status: 'disconnected', client_enc: null, tokens_enc: null });
    expect(t.db.prepare("SELECT COUNT(*) n FROM records WHERE pilot_id = ? AND status = 'approved'").get(pilot.pid)).toEqual({ n: 1 });
    expect((await admin.get('/api/integrations/aerostudies')).body.connection).toBeNull();
  });
});

describe('AeroStudies enrolments (Training API, as Cirro does it)', () => {
  async function ready(o: { queue?: boolean } = {}) {
    const s = await setup();
    s.aero.courses = [{ id: '501', name: 'Dangerous Goods Recurrent' }];
    await connect(s.admin, { queue: o.queue ?? true });
    await s.admin.put('/api/integrations/aerostudies/courses/501', { itemId: s.item });
    await s.admin.post('/api/integrations/aerostudies/sync');
    // The one course for this item, whatever its name says: first time and renewing alike.
    await s.admin.put(`/api/integrations/aerostudies/courses/501/items/${s.item}`, { first: true });
    return s;
  }

  it('lets a pilot start the course from their binder, and puts only the certificate in the approval queue when it is finished', async () => {
    const { t, aero, pilot, item, admin } = await ready();
    const ann = await t.login('ann@x.ca');
    const before = (await ann.get('/api/my/binder')).body.items.find((i: any) => i.itemId === item);
    expect(before.course).toEqual({ name: 'Dangerous Goods Recurrent', enrolled: false, percent: 0 });

    const start = await ann.post(`/api/my/courses/${item}/start`);
    expect(start.status).toBe(200);
    // The pilot's own one-time sign-in link from AeroStudies.
    expect(start.body.url).toBe('https://ascent.example.test/main/auth/otp/x-1-1');
    const a = aero.assignments.get('x-1')!;
    expect(a).toMatchObject({ email: 'ann@x.ca', moduleId: '501' });
    // Starting again goes back to the same course: no second assignment, and a fresh link (the last one works once).
    expect((await ann.post(`/api/my/courses/${item}/start`)).body.url).toBe('https://ascent.example.test/main/auth/otp/x-1-2');
    expect(aero.assignments.size).toBe(1);
    const stored = t.db.prepare('SELECT token_enc, link_enc FROM lms_enrolments').get() as any;
    expect(JSON.stringify(stored)).not.toContain('x-1');
    expect(stored.link_enc).toBeNull(); // the link is never kept
    expect(JSON.stringify((await admin.get('/api/integrations/aerostudies')).body)).not.toContain('auth/otp');

    // Not finished: nothing filed.
    await admin.post('/api/integrations/aerostudies/sync');
    expect(t.db.prepare('SELECT COUNT(*) n FROM records WHERE pilot_id = ?').get(pilot.pid)).toEqual({ n: 0 });

    aero.finish('x-1', '2026-12-08T17:30:00.000Z');
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    const rec = t.db.prepare('SELECT * FROM records WHERE pilot_id = ? AND item_id = ?').get(pilot.pid, item) as any;
    expect(rec).toMatchObject({ status: 'pending', source: 'aerostudies', entered_by: pilot.uid, completed_on: '2026-12-08' });
    const pdf = await t.ctx.docs.read(rec.document_id);
    const { PDFDocument } = await import('pdf-lib');
    expect((await PDFDocument.load(pdf!.data)).getPageCount()).toBe(1); // the certificate alone, no exam report
    expect(aero.calls.some((x) => x.startsWith('exam'))).toBe(false);
    const page = (await admin.get('/api/integrations/aerostudies')).body;
    expect(page.enrolments[0]).toMatchObject({ pilot: 'Ann Able', course: 'Dangerous Goods Recurrent', state: 'filed', percent: 100, record_id: rec.id });
    expect((await ann.get('/api/my/binder')).body.items.find((i: any) => i.itemId === item).course.enrolled).toBe(false);

    // Checked again: not filed twice.
    await admin.post('/api/integrations/aerostudies/sync');
    expect(t.db.prepare('SELECT COUNT(*) n FROM records WHERE pilot_id = ?').get(pilot.pid)).toEqual({ n: 1 });
  });

  it('refuses a course for an item that is not the pilot\'s, and shows nothing when AeroStudies is not connected', async () => {
    const { t, aero, item } = await setup();
    const ann = await t.login('ann@x.ca');
    expect((await ann.get('/api/my/binder')).body.items.find((i: any) => i.itemId === item).course).toBeNull();
    expect((await ann.post(`/api/my/courses/${item}/start`)).status).toBe(400);
    const other = t.addItem('Something else', { section: '15', months: 12, any: [] });
    expect((await ann.post(`/api/my/courses/${other}/start`)).body.error).toMatch(/not one of your requirements/);
    expect(aero.assignments.size).toBe(0);
  });

  it('lets an admin enrol a pilot and withdraw the enrolment', async () => {
    const { t, aero, other, admin } = await ready();
    const chief = await t.login('chief@x.ca');
    expect((await chief.post('/api/integrations/aerostudies/enrolments', { pilotId: other.pid, moduleId: '501' })).status).toBe(403);
    const r = await admin.post('/api/integrations/aerostudies/enrolments', { pilotId: other.pid, moduleId: '501' });
    expect(r.status).toBe(200);
    expect(aero.assignments.get('x-1')).toMatchObject({ email: 'bob@x.ca' });
    // No sign-in link is made for an admin: it would sign its holder in to AeroStudies as the pilot.
    expect(aero.links).toBe(0);
    expect(JSON.stringify(r.body)).not.toMatch(/link|url/i);
    expect((await admin.del(`/api/integrations/aerostudies/enrolments/${r.body.id}`)).status).toBe(200);
    expect(aero.assignments.get('x-1')!.withdrawn).toBe(true);
    expect((t.db.prepare('SELECT state FROM lms_enrolments WHERE id = ?').get(r.body.id) as any).state).toBe('withdrawn');
    expect((await admin.del(`/api/integrations/aerostudies/enrolments/${r.body.id}`)).status).toBe(400);
  });

  it('assigns again an enrolment AeroStudies never really took, by itself, and says so if AeroStudies refuses', async () => {
    const { t, aero, item, admin } = await ready();
    const ann = await t.login('ann@x.ca');
    await ann.post(`/api/my/courses/${item}/start`);
    // As the enrolments open on 9 December 2026 are marked: the assignment may never have landed.
    t.db.prepare('UPDATE lms_enrolments SET assign_again = 1').run();
    await admin.post('/api/integrations/aerostudies/sync');
    expect(aero.calls.filter((c: string) => c.startsWith('assign ')).length).toBe(2);
    expect(t.db.prepare('SELECT assign_again, state FROM lms_enrolments').get()).toEqual({ assign_again: 0, state: 'enrolled' });
    // The pilot's next Start opens the newly assigned course, with no third assignment.
    expect((await ann.post(`/api/my/courses/${item}/start`)).status).toBe(200);
    expect(aero.calls.filter((c: string) => c.startsWith('assign ')).length).toBe(2);

    // AeroStudies refuses: written on the enrolment, not tried on every sync, and shown to the pilot who tries.
    t.db.prepare('UPDATE lms_enrolments SET assign_again = 1').run();
    const { AeroError } = await import('../src/integrations/aerostudies/adapter.js');
    aero.assignTraining = async () => { aero.calls.push('assign refused'); throw new AeroError('AeroStudies answered 200: The module id field is required.', 422, false, true); };
    await admin.post('/api/integrations/aerostudies/sync');
    await admin.post('/api/integrations/aerostudies/sync');
    expect(aero.calls.filter((c: string) => c === 'assign refused').length).toBe(1);
    expect(t.db.prepare('SELECT assign_again, note FROM lms_enrolments').get()).toMatchObject({ assign_again: 2, note: expect.stringMatching(/has not assigned this course \(.*module id field is required/) });
    // (the course is not on their training, so the press tries the assignment once more)
    aero.trainingProgress = async () => { throw new AeroError('AeroStudies answered 404: Training not found.', 404, false, true); };
    const again = await ann.post(`/api/my/courses/${item}/start`);
    expect(again.status).toBe(400);
    expect(again.body.error).toMatch(/module id field is required/);
  });

  it('checks the course is really on the pilot\'s training before opening it, assigns it again if not, and never opens a page that would error', async () => {
    const { t, aero, item } = await ready();
    const ann = await t.login('ann@x.ca');
    const { AeroError } = await import('../src/integrations/aerostudies/adapter.js');
    const assigns = () => aero.calls.filter((c: string) => c.startsWith('assign ')).length;
    expect((await ann.post(`/api/my/courses/${item}/start`)).body.url).not.toMatch(/\?list$/);
    expect(assigns()).toBe(1);

    // Taken away in Ascent (or never landed): AeroStudies no longer shows it. The pilot's next press assigns it again
    // to the same person and opens the course.
    const real = aero.trainingProgress;
    let gone = 1;
    aero.trainingProgress = async (tk, token) => { if (gone-- > 0) throw new AeroError('AeroStudies answered 404: Training not found.', 404, false, true); return real(tk, token); };
    let r = await ann.post(`/api/my/courses/${item}/start`);
    expect(r.status).toBe(200);
    expect(r.body.url).not.toMatch(/\?list$/);
    expect(assigns()).toBe(2);
    expect(t.db.prepare('SELECT COUNT(*) n FROM lms_enrolments').get()).toEqual({ n: 1 });

    // AeroStudies takes the assignment but still cannot show the course: the pilot lands on their training list, not
    // on the course page, and the enrolment says why.
    aero.trainingProgress = async () => { throw new AeroError("AeroStudies' answer about this course's progress has none of the fields expected (it sent: {foo}).", 422, false, true); };
    r = await ann.post(`/api/my/courses/${item}/start`);
    expect(r.status).toBe(200);
    expect(r.body.url).toMatch(/\?list$/);
    expect((t.db.prepare('SELECT note FROM lms_enrolments').get() as any).note).toMatch(/does not show this course's progress \(.*none of the fields expected.*training list/);

    // AeroStudies refuses the assignment: the pilot is told in its words, and gets no link.
    aero.assignTraining = async () => { throw new AeroError('AeroStudies answered 200: The assignments field is required.', 422, false, true); };
    r = await ann.post(`/api/my/courses/${item}/start`);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/assignments field is required/);

    // Shown again: the note goes, and the course opens.
    aero.trainingProgress = real;
    r = await ann.post(`/api/my/courses/${item}/start`);
    expect(r.body.url).not.toMatch(/\?list$/);
    expect((t.db.prepare('SELECT note FROM lms_enrolments').get() as any).note).toBeNull();
  });

  it('makes one assignment when Start the course is pressed twice at once', async () => {
    const { t, aero, item } = await ready();
    const ann = await t.login('ann@x.ca');
    const [a, b] = await Promise.all([ann.post(`/api/my/courses/${item}/start`), ann.post(`/api/my/courses/${item}/start`)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(aero.assignments.size).toBe(1);
    expect(t.db.prepare('SELECT COUNT(*) n FROM lms_enrolments').get()).toEqual({ n: 1 });
  });

  it('enrols the AeroStudies person an admin matched to the pilot, whatever their e-mail there', async () => {
    const { t, aero, other, admin } = await ready();
    aero.unknown.add('bob@x.ca'); // AeroStudies knows Bob under another address
    done(aero, { user: '88', email: 'robert@elsewhere.ca', module: '999', at: '2026-11-01T10:00:00.000Z', percent: 10 });
    aero.completions.at(-1)!.completedAt = null;
    // Read for a matched person only, so the people list is what brings him in.
    await admin.post('/api/integrations/aerostudies/sync');
    expect((await admin.put('/api/integrations/aerostudies/people/88', { pilotId: other.pid })).status).toBe(200);
    const r = await admin.post('/api/integrations/aerostudies/enrolments', { pilotId: other.pid, moduleId: '501' });
    expect(r.status).toBe(200);
    expect(aero.assignments.get('x-1')).toMatchObject({ email: 'user:88', moduleId: '501' });
    expect(t.db.prepare('SELECT lms_user_id, assigned_here FROM lms_enrolments').get()).toEqual({ lms_user_id: '88', assigned_here: 1 });
  });

  it('does not file an earlier finish of the same course again, and files the new one', async () => {
    const { t, aero, pilot, item, admin } = await ready();
    const ann = await t.login('ann@x.ca');
    // Ann took this same course last year: AeroStudies still shows that finish until she finishes it again.
    aero.before.set('501', { complete: true, percent: 100, completedAt: '2025-12-01T15:00:00.000Z' });
    expect((await ann.post(`/api/my/courses/${item}/start`)).status).toBe(200);
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(0);
    expect(t.db.prepare('SELECT COUNT(*) n FROM records WHERE pilot_id = ?').get(pilot.pid)).toEqual({ n: 0 });
    const page = (await admin.get('/api/integrations/aerostudies')).body;
    expect(page.enrolments[0]).toMatchObject({ state: 'enrolled', percent: 0 });
    expect(page.enrolments[0].note).toMatch(/earlier finish/);
    aero.finish('x-1', '2026-12-08T17:30:00.000Z');
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    expect(t.db.prepare('SELECT completed_on FROM records WHERE pilot_id = ? AND item_id = ?').get(pilot.pid, item)).toEqual({ completed_on: '2026-12-08' });
  });

  it('says so when AeroStudies will not assign a finished course again, and leaves a course the office assigned alone', async () => {
    const { t, aero, other, item, admin } = await ready();
    const ann = await t.login('ann@x.ca');
    aero.alreadyAssigned.add('501');
    aero.before.set('501', { complete: true, percent: 100, completedAt: '2025-12-01T15:00:00.000Z' });
    const r = await ann.post(`/api/my/courses/${item}/start`);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/already finished on .*2025.* did not assign it again/);
    expect(t.db.prepare('SELECT COUNT(*) n FROM lms_enrolments').get()).toEqual({ n: 0 });
    // Assigned by the office and not finished: the binder follows that one, and withdrawing it here leaves it there.
    aero.before.delete('501');
    const e = await admin.post('/api/integrations/aerostudies/enrolments', { pilotId: other.pid, moduleId: '501' });
    expect(e.status).toBe(200);
    expect((await admin.del(`/api/integrations/aerostudies/enrolments/${e.body.id}`)).status).toBe(200);
    expect(aero.calls.filter((c) => c.startsWith('withdraw'))).toEqual([]);
    expect(t.db.prepare('SELECT state, note FROM lms_enrolments WHERE id = ?').get(e.body.id)).toMatchObject({ state: 'withdrawn', note: expect.stringMatching(/still assigned there/) });
  });

  it('closes an enrolment in the binder when AeroStudies says there is nothing to withdraw', async () => {
    const { t, aero, other, admin } = await ready();
    const e = await admin.post('/api/integrations/aerostudies/enrolments', { pilotId: other.pid, moduleId: '501' });
    const { AeroError } = await import('../src/integrations/aerostudies/adapter.js');
    aero.withdrawTraining = async () => { throw new AeroError('AeroStudies answered 400 at /training/withdraw: Training is not assigned to this user', 400, false, true); };
    expect((await admin.del(`/api/integrations/aerostudies/enrolments/${e.body.id}`)).status).toBe(200);
    expect(t.db.prepare('SELECT state, note FROM lms_enrolments WHERE id = ?').get(e.body.id)).toMatchObject({ state: 'withdrawn', note: expect.stringMatching(/not assigned to this user/) });
    // AeroStudies down (no answer of its own): nothing is closed.
    const e2 = await admin.post('/api/integrations/aerostudies/enrolments', { pilotId: other.pid, moduleId: '501' });
    aero.withdrawTraining = async () => { throw new AeroError('AeroStudies answered 503', 503); };
    expect((await admin.del(`/api/integrations/aerostudies/enrolments/${e2.body.id}`)).status).toBe(400);
    expect((t.db.prepare('SELECT state FROM lms_enrolments WHERE id = ?').get(e2.body.id) as any).state).toBe('enrolled');
  });

  it('keeps checking enrolments when AeroStudies has no list of finished courses', async () => {
    const { t, aero, pilot, item, admin } = await ready({ queue: false });
    const ann = await t.login('ann@x.ca');
    await ann.post(`/api/my/courses/${item}/start`);
    aero.listCompletions = async () => { const { AeroError } = await import('../src/integrations/aerostudies/adapter.js'); throw new AeroError('AeroStudies has none of the addresses tried for listTraining', 404); };
    aero.finish('x-1');
    aero.noExam = true;
    const s = (await admin.post('/api/integrations/aerostudies/sync')).body;
    expect(s).toMatchObject({ ok: true, filed: 1 });
    expect(t.db.prepare('SELECT status FROM records WHERE pilot_id = ? AND item_id = ?').get(pilot.pid, item)).toEqual({ status: 'approved' });
    expect((await admin.get('/api/integrations/aerostudies')).body.connection.last_error).toMatch(/listTraining/);
  });
});

describe('AeroStudies over HTTPS (API v4)', () => {
  const cfg: AeroConfig = { apiId: 'api-id', baseUrl: 'https://ascent.example.test', oauthUrl: 'https://api.example.test', apiUrls: ['https://api.example.test/api'], paths: DEFAULT_PATHS, syncMinutes: 10, retryWaitMs: 1 };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  type Seen = { url: string; body: any; auth?: string; type?: string };
  const recorder = (answer: (s: Seen) => Response | Promise<Response>) => {
    const seen: Seen[] = [];
    const f = (async (url: any, init: any) => {
      const s = { url: String(url), body: init?.body ? JSON.parse(init.body) : null, auth: init?.headers?.authorization, type: init?.headers?.['content-type'] };
      seen.push(s);
      return answer(s);
    }) as any;
    return { seen, f };
  };

  it('sends the documented OAuth requests as JSON to api.aerostudies.com', async () => {
    const { seen, f } = recorder((s) => s.url.endsWith('/oauth/register') ? json({ client_id: 'c', client_secret: 's' }) : json({ access_token: 'A', refresh_token: 'R', expires_in: 3600 }));
    const a = httpAdapter(cfg, f);
    expect(await a.register({ companyName: 'Co', applicationName: 'PTR', redirectUri: 'https://b/cb' })).toEqual({ clientId: 'c', clientSecret: 's', callbacks: true });
    expect(seen[0]).toMatchObject({ url: 'https://api.example.test/oauth/register', type: 'application/json' });
    expect(seen[0].body).toMatchObject({ apiId: 'api-id', companyName: 'Co', applicationName: 'PTR', redirect_uri: 'https://b/cb', callbackEnabled: true, callbackUri: 'https://b/cb' });
    const url = new URL(a.authorizeUrl({ clientId: 'c', clientSecret: 's' }, 'https://b/cb', 'st'));
    expect(`${url.origin}${url.pathname}`).toBe('https://api.example.test/oauth/authorize');
    expect([...url.searchParams.keys()]).toEqual(['client_id', 'redirect_uri', 'state']);
    const tk = await a.exchangeCode({ clientId: 'c', clientSecret: 's' }, 'CODE', 'https://b/cb');
    expect(tk.accessToken).toBe('A');
    expect(seen[1]).toMatchObject({ url: 'https://api.example.test/oauth/token', body: { grant_type: 'authorization_code', code: 'CODE', client_id: 'c', client_secret: 's', redirect_uri: 'https://b/cb' } });
  });

  it('registers without callbacks if AeroStudies refuses them, and says what AeroStudies answered', async () => {
    let refuse = false;
    const { seen, f } = recorder((s) => refuse && s.body.callbackEnabled ? json({ status: 'error', message: 'callbacks are not available' }, 422) : json({ client_id: 'c', client_secret: 's' }));
    const a = httpAdapter(cfg, f);
    const o = { companyName: 'Co', applicationName: 'PTR', redirectUri: 'https://b/cb' };
    refuse = true;
    expect(await a.register(o)).toMatchObject({ clientId: 'c', callbacks: false });
    expect(seen.map((x) => x.body.callbackEnabled)).toEqual([true, false]);
    const b = httpAdapter(cfg, (async () => new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', { status: 502 })) as any);
    await expect(b.register(o)).rejects.toThrow('AeroStudies answered 502 at https://api.example.test/oauth/register: 502 Bad Gateway');
  });

  it('lists AeroStudies\' people, and reads training for the people asked about, with the token as a Bearer header', async () => {
    const { seen, f } = recorder((s) => {
      if (s.url.endsWith('/users/listAll')) return json({ status: 'success', data: [{ userID: 7, email: 'A@x.ca', first_name: 'A', last_name: 'B' }, { userID: 8, email: 'stranger@x.ca' }] });
      if (s.url.endsWith('/training/progress/users')) return json({ status: 'success', data: [
        { Student: { firstName: 'A', lastName: 'B', email: 'a@x.ca' }, Module: { id: 5, name: 'DG' }, Progress: { isComplete: true, percentComplete: 100, dateCompleted: '2026-11-27 21:00:23', certificatePdfLink: 'https://ascent.example.test/cert.pdf' } },
        { Student: { firstName: 'A', lastName: 'B', email: 'a@x.ca' }, Module: { id: 6, name: 'CRM' }, Progress: { isComplete: false, percentComplete: 40, dateCompleted: '0000-00-00 00:00:00' } },
      ], pagination: { current_page: 1, last_page: 1 } });
      return new Response('nope', { status: 404 });
    });
    const a = httpAdapter(cfg, f);
    expect(await a.listPeople({ accessToken: 'A' })).toEqual([{ id: '7', email: 'A@x.ca', name: 'A B' }, { id: '8', email: 'stranger@x.ca', name: null }]);
    const list = await a.listCompletions({ accessToken: 'A' }, { people: [{ id: '7', email: 'A@x.ca', name: 'A B' }] });
    expect(seen.map((x) => x.url)).toEqual(['https://api.example.test/api/users/listAll', 'https://api.example.test/api/training/progress/users']);
    expect(seen.every((x) => x.auth === 'Bearer A' && x.type === 'application/json')).toBe(true);
    expect(seen[1].body).toMatchObject({ userIds: [7], page: 1, per_page: 100 });
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ lmsUserId: '7', email: 'a@x.ca', name: 'A B', moduleId: '5', percent: 100, completedAt: '2026-11-27T21:00:23.000Z' });
    expect(list[1]).toMatchObject({ moduleId: '6', percent: 40, completedAt: null });
    expect(a.setup().shapes.progressUsers).toContain('Student');
    expect(a.setup().shapes.progressUsers).not.toContain('a@x.ca');
  });

  it('assigns a course to the person AeroStudies has for the pilot\'s e-mail, and checks it with the same person and course', async () => {
    const { seen, f } = recorder((s) => {
      if (s.url.endsWith('/users/getByEmail')) return s.body.email === 'ann@x.ca' ? json({ status: 'success', data: { userID: 41, email: 'ann@x.ca' } }) : json({ status: 'error', message: 'User not found' }, 404);
      if (s.url.endsWith('/training/assign')) return json({ status: 'success', data: null });
      if (s.url.endsWith('/training/progress')) return json({ status: 'success', data: { Progress: { isComplete: true, percentComplete: 100, dateCompleted: '2026-12-08 17:30:00' } } });
      if (s.url.endsWith('/users/generateOtp')) return json({ status: 'success', data: { link: `http://ascent.aerostudies.com/main/auth/otp/one-time-${s.body.userId}?redirect=x`, expires: '2026-12-09T05:00:00Z' } });
      return json({ status: 'success', data: null });
    });
    const a = httpAdapter(cfg, f);
    const got = await a.assignTraining({ accessToken: 'A' }, { emails: ['old@x.ca', 'ann@x.ca'], moduleId: '501' });
    // Assigning makes no sign-in link: that is asked for apart, only when the pilot opens the course.
    expect(seen.map((x) => x.url.replace('https://api.example.test/api', ''))).toEqual(['/users/getByEmail', '/users/getByEmail', '/training/assign']);
    expect(seen[2].body).toMatchObject({ userId: 41, trainingId: 501, moduleId: 501, courseID: 501 });
    expect(got).toMatchObject({ userId: '41', already: false });
    // AeroStudies' one-time sign-in link for that person (made https), fresh each time the pilot opens it.
    // Signs them in and opens the course itself: the redirect is Ascent's course page, base64, as AeroStudies' example.
    const page = 'https://ascent.example.test/student/learn/501';
    expect(await a.signInLink({ accessToken: 'A' }, got.token)).toBe(`https://ascent.aerostudies.com/main/auth/otp/one-time-41?redirect=${encodeURIComponent(Buffer.from(page).toString('base64'))}`);
    expect(seen.at(-1)).toMatchObject({ url: 'https://api.example.test/api/users/generateOtp', body: { userId: 41, redirect: page } });
    // No link from AeroStudies: the course page itself (Ascent asks them to sign in), never an error for the pilot.
    const bare = httpAdapter(cfg, recorder(() => json({ status: 'error', message: 'nope' }, 400)).f);
    expect(await bare.signInLink({ accessToken: 'A' }, got.token)).toBe(page);
    // A person the binder already knows is assigned by their id, with no look-up by e-mail.
    seen.length = 0;
    await a.assignTraining({ accessToken: 'A' }, { userId: '77', emails: ['ann@x.ca'], moduleId: '501' });
    expect(seen.map((x) => [x.url.replace('https://api.example.test/api', ''), x.body])).toEqual([['/training/assign', expect.objectContaining({ userId: 77, trainingId: 501, moduleId: 501, courseID: 501 })]]);
    expect(await a.trainingProgress({ accessToken: 'A' }, got.token)).toEqual({ complete: true, percent: 100, completedAt: '2026-12-08T17:30:00.000Z' });
    expect(seen.at(-1)!.body).toEqual({ userId: 41, trainingId: 501, moduleId: 501, courseID: 501 });
    await expect(a.assignTraining({ accessToken: 'A' }, { emails: ['nobody@x.ca'], moduleId: '501' })).rejects.toThrow(/Nobody in AeroStudies uses nobody@x.ca/);
  });

  it('opens the page AeroStudies names on assigning, and takes an answer that only lists what is wrong as a refusal', async () => {
    const b64 = (x: string) => Buffer.from(x).toString('base64');
    const opened = (link: string) => Buffer.from(new URL(link).searchParams.get('redirect') ?? '', 'base64').toString();
    const r = recorder((s) => {
      if (s.url.endsWith('/training/assign')) return json({ status: 'success', data: { link: `https://ascent.aerostudies.com/main/auth/signin?redirect=${encodeURIComponent(b64('/student/learn/31033'))}` } });
      if (s.url.endsWith('/users/generateOtp')) return json({ status: 'success', data: { link: `https://ascent.aerostudies.com/main/auth/otp/one-time-${s.body.userId}` } });
      return new Response('nope', { status: 404 });
    });
    const a = httpAdapter(cfg, r.f);
    const got = await a.assignTraining({ accessToken: 'A' }, { userId: '41', emails: [], moduleId: '73224' });
    // The course goes under both names: the guide says trainingId, /training/progress asks for moduleId.
    expect(r.seen[0].body).toMatchObject({ userId: 41, trainingId: 73224, moduleId: 73224 });
    expect(opened(await a.signInLink({ accessToken: 'A' }, got.token))).toBe('https://ascent.example.test/student/learn/31033');
    expect(a.setup().said.assign).toBe('success');

    // 200 with nothing but the fields that are wrong (what /training/progress sent on the beta) is a refusal, never
    // "assigned" and never "0%". AeroStudies' words are kept for Technical details, without anyone's e-mail.
    const no = httpAdapter(cfg, recorder(() => json({ moduleId: ['The module id field is required for ann@x.ca.'] })).f);
    await expect(no.assignTraining({ accessToken: 'A' }, { userId: '41', emails: [], moduleId: '73224' })).rejects.toThrow(/The module id field is required/);
    await expect(no.trainingProgress({ accessToken: 'A' }, got.token)).rejects.toThrow(/The module id field is required/);
    expect(no.setup().said.progress).toContain('required for (e-mail)');
  });

  it('never takes a refusal for done: 200 with status "failed" is an error, and says what AeroStudies said', async () => {
    const refuse = (answer: Response) => httpAdapter(cfg, recorder((s) => s.url.endsWith('/training/assign') ? answer.clone() : json({ status: 'success', data: null })).f)
      .assignTraining({ accessToken: 'A' }, { userId: '41', emails: [], moduleId: '501' });
    await expect(refuse(json({ status: 'failed', data: { trainingId: ['The selected training id is invalid.'] } }))).rejects.toThrow(/The selected training id is invalid/);
    await expect(refuse(json({ status: 'error', error: 'validation_error', message: 'Validation failed', errors: { userId: ['User is archived.'] } }, 422))).rejects.toThrow(/Validation failed.*User is archived/);
    // "Already assigned", said by AeroStudies itself, is the one refusal that carries on, and is reported as such.
    await expect(refuse(json({ status: 'error', message: 'This training has already been assigned to the user' }, 400))).resolves.toMatchObject({ already: true });
    // A page from a broken server that happens to say "already" is not.
    await expect(refuse(new Response('<h1>Session already closed</h1>', { status: 500 }))).rejects.toThrow(/answered 500/);
  });

  it('tries once more when AeroStudies is busy, but never repeats an assignment that may have gone through', async () => {
    let n = 0;
    const busy = recorder(() => ++n === 1 ? new Response('slow down', { status: 429, headers: { 'retry-after': '0' } }) : json({ status: 'success', data: [] }));
    expect(await httpAdapter(cfg, busy.f).listPeople({ accessToken: 'A' })).toEqual([]);
    expect(busy.seen).toHaveLength(2);
    n = 0;
    const down = recorder((s) => s.url.endsWith('/training/assign') ? new Response('bad gateway', { status: 502 }) : ++n === 1 ? new Response('bad gateway', { status: 502 }) : json({ status: 'success', data: [{ userID: 1 }] }));
    const a = httpAdapter(cfg, down.f);
    expect(await a.listPeople({ accessToken: 'A' })).toHaveLength(1); // a read: tried again
    await expect(a.assignTraining({ accessToken: 'A' }, { userId: '41', emails: [], moduleId: '501' })).rejects.toThrow(/answered 502/);
    expect(down.seen.filter((x) => x.url.endsWith('/training/assign'))).toHaveLength(1); // a change: sent once
  });

  it('assigns with the assignments list AeroStudies asks for, and fills in a field AeroStudies says is missing', async () => {
    const who = { userId: '41', emails: [], moduleId: '501' };
    const c = { userId: 41, trainingId: 501, moduleId: 501, courseID: 501 };
    // AeroStudies as it answered on the beta (9 December 2026): 200, no status, only what is wrong with each field.
    // First "The assignments field is required.", then "The assignments.0.courseID field is required."
    const real = recorder((s) => !Array.isArray(s.body.assignments) ? json({ assignments: ['The assignments field is required.'] })
      : s.body.assignments[0]?.courseID == null ? json({ 'assignments.0.courseID': ['The assignments.0.courseID field is required.'] })
      : json({ status: 'success', data: null }));
    expect(await httpAdapter(cfg, real.f).assignTraining({ accessToken: 'A' }, who)).toMatchObject({ userId: '41', already: false });
    // Taken first time: one call, one assignment.
    expect(real.seen.map((x) => x.body)).toEqual([{ ...c, assignments: [{ ...c, courseId: 501 }] }]);

    // A field under another name still: AeroStudies names it, the binder fills it in and asks once more.
    const other = recorder((s) => s.body.assignments?.[0]?.module_id == null || s.body.user_id == null
      ? json({ 'assignments.0.module_id': ['The assignments.0.module id field is required.'], user_id: ['The user id field is required.'] })
      : json({ status: 'success', data: null }));
    await httpAdapter(cfg, other.f).assignTraining({ accessToken: 'A' }, who);
    expect(other.seen).toHaveLength(2);
    expect(other.seen[1].body).toMatchObject({ user_id: 41, assignments: [{ module_id: 501, courseID: 501 }] });

    // A field the binder has no value for: refused, in AeroStudies' words, after the documented body was tried too.
    const never = recorder((s) => json(Array.isArray(s.body.assignments) ? { 'assignments.0.dueDate': ['The assignments.0.dueDate field is required.'] } : { assignments: ['The assignments field is required.'] }));
    await expect(httpAdapter(cfg, never.f).assignTraining({ accessToken: 'A' }, who)).rejects.toThrow(/assignments\.0\.dueDate field is required/);
    expect(never.seen).toHaveLength(2);
    // Any other refusal stops at once: an assignment is never repeated after an answer that may have gone through.
    const down = recorder(() => json({ status: 'error', message: 'Server error' }, 500));
    await expect(httpAdapter(cfg, down.f).assignTraining({ accessToken: 'A' }, who)).rejects.toThrow(/Server error/);
    expect(down.seen).toHaveLength(1);
  });

  it('fills in only fields it knows, wherever AeroStudies says they are missing', () => {
    const b = { userId: 41, moduleId: 501, withdraws: [501] };
    expect(fillMissing(b, ['withdraws.0.courseID', 'userID', 'Training.id'])).toEqual({ userId: 41, userID: 41, moduleId: 501, withdraws: [{ courseID: 501 }] });
    expect(fillMissing(b, ['course_id'])).toMatchObject({ course_id: 501 });
    expect(fillMissing(b, ['moduleId', 'userId'])).toBeNull();          // already there
    expect(fillMissing(b, ['dueDate', 'withdraws.0.reason'])).toBeNull(); // nothing the binder knows
    expect(b).toEqual({ userId: 41, moduleId: 501, withdraws: [501] });   // the request given is left as it was
  });

  it('never reads an answer it cannot understand as assigned or as 0%', async () => {
    // "success" that lists what was not assigned is a refusal, said in AeroStudies' words, and not tried again.
    const half = recorder(() => json({ status: 'success', data: { assigned: [], failed: [{ moduleId: 501, reason: 'No tokens available' }] } }));
    const a = httpAdapter(cfg, half.f);
    await expect(a.assignTraining({ accessToken: 'A' }, { userId: '41', emails: [], moduleId: '501' })).rejects.toThrow(/did not assign the course: .*No tokens available/);
    expect(half.seen).toHaveLength(1);
    expect(a.setup().said.assign).toMatch(/^accepted, but: /);
    // ... unless what it says is that the course is assigned already: then that assignment is followed.
    const dup = httpAdapter(cfg, recorder(() => json({ status: 'success', data: { failed: ['User is already assigned to this module'] } })).f);
    expect(await dup.assignTraining({ accessToken: 'A' }, { userId: '41', emails: [], moduleId: '501' })).toMatchObject({ already: true });
    // An empty "failed" list is not a failure.
    const ok = httpAdapter(cfg, recorder(() => json({ status: 'success', data: { assigned: [501], failed: [] } })).f);
    expect(await ok.assignTraining({ accessToken: 'A' }, { userId: '41', emails: [], moduleId: '501' })).toMatchObject({ already: false });

    // Progress: an answer with none of the progress fields is an error, not 0%.
    expect(() => readProgress({ Module: { id: 501 } })).toThrow(/none of the fields expected \(it sent: \{Module: \{id\}\}\)/);
    expect(() => readProgress(null)).toThrow(/none of the fields expected/);
    expect(() => readProgress([])).toThrow(/none of the fields expected/);
    // Both spellings AeroStudies uses are read (v4 camelCase, v5 snake_case), and a course not started yet is 0%.
    expect(readProgress({ Progress: { isComplete: false, percentComplete: 0, dateCompleted: '0000-00-00 00:00:00' } })).toEqual({ complete: false, percent: 0, completedAt: null });
    expect(readProgress({ progress: { is_complete: false, percentage_complete: 45, date_completed: null, date_assigned: '2024-12-01T08:00:00' } })).toEqual({ complete: false, percent: 45, completedAt: null });
    expect(readProgress({ progress: { date_assigned: '2024-12-01T08:00:00' } })).toEqual({ complete: false, percent: 0, completedAt: null });

    // The sign-in link without the course page: no redirect is asked for or added.
    const otp = recorder((s) => s.url.endsWith('/users/generateOtp') ? json({ status: 'success', data: { link: 'https://ascent.aerostudies.com/main/auth/otp/abc' } }) : json({ status: 'success', data: null }));
    const o = httpAdapter(cfg, otp.f);
    const got = await o.assignTraining({ accessToken: 'A' }, { userId: '41', emails: [], moduleId: '501' });
    expect(await o.signInLink({ accessToken: 'A' }, got.token, { course: false })).toBe('https://ascent.aerostudies.com/main/auth/otp/abc');
    expect(otp.seen.at(-1)!.body).toEqual({ userId: 41 });
  });

  it('withdraws with the withdraws list AeroStudies asks for, trying the next shape only on a 422', async () => {
    const tok = JSON.stringify({ u: '41', m: '501' });
    const strict = recorder((s) => Array.isArray(s.body.withdraws) && typeof s.body.withdraws[0] === 'number' ? json({ status: 'success', data: true }) : json({ message: 'The withdraws field is required.' }, 422));
    await httpAdapter(cfg, strict.f).withdrawTraining({ accessToken: 'A' }, tok);
    expect(strict.seen.map((x) => x.body)).toEqual([
      { userId: 41, trainingId: 501, moduleId: 501, courseID: 501, withdraws: [{ userId: 41, trainingId: 501, moduleId: 501, courseID: 501 }] },
      { userId: 41, trainingId: 501, moduleId: 501, courseID: 501, withdraws: [501] },
    ]);
    const first = recorder(() => json({ status: 'success', data: true }));
    await httpAdapter(cfg, first.f).withdrawTraining({ accessToken: 'A' }, tok);
    expect(first.seen).toHaveLength(1);
    const never = recorder(() => json({ message: 'The withdraws field is required.' }, 422));
    await expect(httpAdapter(cfg, never.f).withdrawTraining({ accessToken: 'A' }, tok)).rejects.toThrow(/withdraws field is required/);
    expect(never.seen).toHaveLength(3);
    const other = recorder(() => json({ message: 'Server error' }, 500));
    await expect(httpAdapter(cfg, other.f).withdrawTraining({ accessToken: 'A' }, tok)).rejects.toThrow(/500/);
    expect(other.seen).toHaveLength(1);
  });

  it('tells "AeroStudies says no such thing" apart from a wrong address', async () => {
    const a = httpAdapter(cfg, recorder(() => json({ status: 'error', message: 'Training not found for this user' }, 404)).f);
    const e = await a.trainingProgress({ accessToken: 'A' }, JSON.stringify({ u: '41', m: '501' })).catch((x) => x);
    expect(e).toMatchObject({ answered: true, status: 404 });
    expect(e.message).toMatch(/Training not found for this user/);
    expect(e.message).not.toMatch(/PB_AEROSTUDIES_PATHS/);
  });

  it('never guesses whose training a row is: people sharing an e-mail are asked for one at a time', async () => {
    const { seen, f } = recorder((s) => json({ status: 'success', data: s.body.userIds.includes(9)
      ? [{ Student: { email: 'solo@x.ca' }, Module: { id: 5 }, Progress: { isComplete: false, percentComplete: 10 } }, { Student: { email: 'who@x.ca' }, Module: { id: 5 }, Progress: { isComplete: false, percentComplete: 10 } }]
      : [{ Student: { email: 'shared@x.ca' }, Module: { id: 5 }, Progress: { isComplete: true, percentComplete: 100, dateCompleted: '2026-11-27 21:00:23' } }], pagination: { current_page: 1, last_page: 1 } }));
    const a = httpAdapter(cfg, f);
    const list = await a.listCompletions({ accessToken: 'A' }, { people: [{ id: '7', email: 'shared@x.ca', name: null }, { id: '8', email: 'Shared@x.ca', name: null }, { id: '9', email: 'solo@x.ca', name: null }, { id: '11', email: 'other@x.ca', name: null }, { id: '10', email: null, name: null }] });
    expect(seen.map((x) => x.body.userIds)).toEqual([[9, 11], [7], [8], [10]]);
    expect(list.map((c) => [c.lmsUserId, c.moduleId])).toEqual([['9', '5'], ['7', '5'], ['8', '5'], ['10', '5']]);
    expect(a.setup().shapes.progressUnplaced).toMatch(/^1 row/); // who@x.ca is nobody asked about: left out, and counted
  });

  it('reads the exam report and the tokens left, and does without the tokens if AeroStudies will not say', async () => {
    const { seen, f } = recorder((s) => {
      if (s.url.endsWith('/training/generateExamDetailPdf')) return json({ status: 'success', data: { examPdfLink: 'https://ascent.example.test/exam.pdf' } });
      if (s.url.endsWith('/tokens/inventory')) return json({ status: 'success', data: [{ Total: 130, Used: 24, Available: 106, tokenType: 'Student' }, { Total: 50, Used: 2, Available: 48, tokenType: 'Module' }] });
      return new Response('%PDF-1.4 exam', { status: 200 });
    });
    const a = httpAdapter(cfg, f);
    expect((await a.examReport({ accessToken: 'A' }, { key: 'k', lmsUserId: '41', moduleId: '501', percent: 100 }))!.toString()).toBe('%PDF-1.4 exam');
    expect(seen[0].body).toEqual({ userId: 41, trainingId: 501, moduleId: 501, courseID: 501 });
    expect(await a.tokenInventory({ accessToken: 'A' })).toEqual([{ kind: 'Student', total: 130, used: 24, available: 106 }, { kind: 'Module', total: 50, used: 2, available: 48 }]);
    expect(await httpAdapter(cfg, recorder(() => json({ status: 'error', message: 'Forbidden' }, 403)).f).tokenInventory({ accessToken: 'A' })).toBeNull();
  });

  it('lists published courses only', async () => {
    const { f } = recorder(() => json({ status: 'success', data: [
      { Course: { courseID: 1, course_name: 'Published', status: 1 } },
      { Course: { courseID: 2, course_name: 'Draft', status: 0 } },
      { Course: { courseID: 3, course_name: 'Archived', status: 2 } },
    ] }));
    expect((await httpAdapter(cfg, f).listCourses({ accessToken: 'A' })).map((c) => c.name)).toEqual(['Published']);
  });

  it('treats 401 as an expired approval, and gives up clearly when the address is wrong', async () => {
    const a = httpAdapter(cfg, (async () => new Response('', { status: 401 })) as any);
    await expect(a.listCourses({ accessToken: 'A' })).rejects.toMatchObject({ expired: true });
    const b = httpAdapter(cfg, (async () => new Response('nope', { status: 404 })) as any);
    await expect(b.listCourses({ accessToken: 'A' })).rejects.toThrow(/PB_AEROSTUDIES_PATHS/);
  });

  it('reads the answers in their documented shapes', () => {
    expect(readCompletion({ userId: '3', courseID: '9', percentComplete: 55 })).toMatchObject({ lmsUserId: '3', moduleId: '9', percent: 55, completedAt: null });
    expect(readCompletion({ nothing: 1 })).toBeNull();
    // 100% of the online part with the practical still to confirm: AeroStudies says not complete, so not finished.
    const hybrid = { isComplete: false, percentComplete: 100, dateCompleted: '2026-11-27 21:00:23' };
    expect(readCompletion({ userId: '3', courseID: '9', Progress: hybrid })).toMatchObject({ percent: 99, completedAt: null });
    expect(readProgress({ Progress: hybrid })).toEqual({ complete: false, percent: 99, completedAt: null });
    expect(readProgress({ Progress: { ...hybrid, isComplete: true } })).toEqual({ complete: true, percent: 100, completedAt: '2026-11-27T21:00:23.000Z' });
    expect(toIso('1764277223')).toBe('2025-11-27T21:00:23.000Z');
    expect(toIso('2026-11-27T21:00:23Z')).toBe('2026-11-27T21:00:23.000Z');
  });
});

describe('AeroStudies course links', () => {
  async function linked() {
    const s = await setup();
    const be20 = s.t.addItem('BE20 MEL course certificate', { section: '15', months: 12, any: ['BE20'] });
    const c208 = s.t.addItem('C208B MEL course certificate', { section: '15', months: 12, any: ['C208B'] });
    syncAllPilots(s.t.db, 'test');
    return { ...s, be20, c208 };
  }

  it('files a course that counts for several items only against the ones the pilot holds', async () => {
    const { t, aero, pilot, admin, be20, c208 } = await linked();
    aero.courses = [{ id: '601', name: 'MEL 2026' }];
    await connect(admin);
    expect((await admin.put('/api/integrations/aerostudies/courses/601', { itemIds: [be20, c208] })).status).toBe(200);
    done(aero, { user: '77', email: 'ann@x.ca', module: '601', at: '2026-11-27T21:00:23.000Z' });
    await admin.post('/api/integrations/aerostudies/sync');
    expect(t.db.prepare('SELECT item_id FROM records WHERE pilot_id = ? AND source = ?').all(pilot.pid, 'aerostudies')).toEqual([{ item_id: be20 }]);
    const page = (await admin.get('/api/integrations/aerostudies')).body;
    expect(page.courses.find((k: any) => k.module_id === '601').item_ids).toEqual([be20, c208]);
    // Not used: no links, and nothing more is filed.
    expect((await admin.put('/api/integrations/aerostudies/courses/601', { itemIds: [] })).status).toBe(200);
    expect(t.db.prepare('SELECT COUNT(*) n FROM lms_course_items').get()).toEqual({ n: 0 });
  });

  it('waits, and says why, when the pilot holds none of the items a course counts for', async () => {
    const { t, aero, admin, c208 } = await linked();
    const other = t.addItem('C550 MEL course certificate', { section: '15', months: 12, any: ['C208B'] });
    aero.courses = [{ id: '601', name: 'MEL 2026' }];
    await connect(admin);
    await admin.put('/api/integrations/aerostudies/courses/601', { itemIds: [c208, other] });
    done(aero, { user: '77', email: 'ann@x.ca', module: '601', at: '2026-11-27T21:00:23.000Z' });
    await admin.post('/api/integrations/aerostudies/sync');
    const x = t.db.prepare('SELECT state, note FROM lms_completions').get() as any;
    expect(x.state).toBe('waiting_course');
    expect(x.note).toMatch(/none of them is on this pilot's requirements/);
  });

  it('gives a pilot the newest course when several count for one item', async () => {
    const { t, aero, item, admin } = await setup();
    aero.courses = [
      { id: '700', name: 'Dangerous Goods 2025', createdOn: '2025-01-10' },
      { id: '650', name: 'Dangerous Goods 2026', createdOn: '2026-01-10' },
    ];
    await connect(admin, { queue: true });
    await admin.post('/api/integrations/aerostudies/sync');
    await admin.post('/api/integrations/aerostudies/courses/links', { add: [{ moduleId: '700', itemId: item }, { moduleId: '650', itemId: item }] });
    const ann = await t.login('ann@x.ca');
    expect((await ann.get('/api/my/binder')).body.items.find((i: any) => i.itemId === item).course.name).toBe('Dangerous Goods 2026');
    expect((await ann.post(`/api/my/courses/${item}/start`)).status).toBe(200);
    expect([...aero.assignments.values()][0].moduleId).toBe('650');
    const page = (await admin.get('/api/integrations/aerostudies')).body;
    expect(page.plans).toEqual([{ itemId: item, noFirst: false, after: null, courses: [
      { moduleId: '650', name: 'Dangerous Goods 2026', active: true, createdOn: '2026-01-10', first: true, next: null, given: true },
      { moduleId: '700', name: 'Dangerous Goods 2025', active: true, createdOn: '2025-01-10', first: true, next: null, given: false },
    ] }]);
  });

  /** One CRM item with the three-course loop, set the way the page sets it. */
  async function setupLoop() {
    const s = await setup();
    s.aero.courses = [{ id: '901', name: 'CRM-Initial', createdOn: '2026-08-31' }, { id: '902', name: 'CRM-1st year', createdOn: '2026-08-31' }, { id: '903', name: 'CRM-2nd year', createdOn: '2026-08-31' }];
    await connect(s.admin);
    await s.admin.post('/api/integrations/aerostudies/sync');
    await s.admin.post('/api/integrations/aerostudies/courses/links', { add: ['902', '903', '901'].map((moduleId) => ({ moduleId, itemId: s.item })) });
    for (const [from, to] of [['901', '902'], ['902', '903'], ['903', '901']]) expect((await s.admin.put(`/api/integrations/aerostudies/courses/${from}/items/${s.item}`, { next: to })).status).toBe(200);
    const held = (pid: number, completedOn: string) => {
      const by = (s.t.db.prepare("SELECT id FROM users WHERE email = 'admin@x.ca'").get() as { id: number }).id;
      const rec = createRecord(s.t.db, s.t.ctx.key, { pilotId: pid, itemId: s.item, completedOn, documentId: null, note: 'test' }, by);
      decideRecord(s.t.db, rec.id, by, true, 'test', { imported: true });
    };
    return { ...s, held };
  }

  /** One item with an initial and a recurrent course, linked by name. on: Ann's record for it, finished that day. */
  async function pair(o: { queue?: boolean } = {}) {
    const s = await setup();
    s.aero.courses = [
      { id: '801', name: 'Airborne Icing Module & Exam Initial 2025 (1hour)', createdOn: '2025-01-10' },
      { id: '802', name: 'Airborne Icing Module & Exam Recurrent 2025 (30mins)', createdOn: '2025-01-10' },
    ];
    await connect(s.admin, { queue: o.queue ?? true });
    await s.admin.post('/api/integrations/aerostudies/sync');
    await s.admin.post('/api/integrations/aerostudies/courses/links', { add: [{ moduleId: '801', itemId: s.item }, { moduleId: '802', itemId: s.item }] });
    const held = (pid: number, completedOn: string) => {
      const by = (s.t.db.prepare("SELECT id FROM users WHERE email = 'admin@x.ca'").get() as { id: number }).id;
      const rec = createRecord(s.t.db, s.t.ctx.key, { pilotId: pid, itemId: s.item, completedOn, documentId: null, note: 'test' }, by);
      decideRecord(s.t.db, rec.id, by, true, 'test', { imported: true });
      return rec;
    };
    const given = async (email: string) => (await (await s.t.login(email)).get('/api/my/binder')).body.items.find((i: any) => i.itemId === s.item).course;
    return { ...s, held, given };
  }

  it('places a new link in the item\'s plan from the course name, and keeps the plan when the course\'s items change', async () => {
    const { admin, item, t } = await pair();
    const plan = () => Object.fromEntries((t.db.prepare('SELECT module_id, first, next_module_id FROM lms_course_items WHERE item_id = ?').all(item) as any[]).map((r) => [r.module_id, [r.first, r.next_module_id]]));
    // The initial course comes first and is followed by the recurrent one, which repeats.
    expect(plan()).toEqual({ 801: [1, '802'], 802: [0, null] });
    expect(guessCountsAs('Dangerous Goods 2026')).toBe('both');
    expect(guessCountsAs('CRM Initial & Recurrent')).toBe('both');
    const other = t.addItem('Ground Icing', { section: '15', months: 12, any: ['BE20'] });
    await admin.put('/api/integrations/aerostudies/courses/802', { itemIds: [item, other] });
    expect(plan()).toEqual({ 801: [1, '802'], 802: [0, null] });
    expect((await admin.put(`/api/integrations/aerostudies/courses/801/items/${other}`, { first: true })).status).toBe(404);
    expect((await admin.put(`/api/integrations/aerostudies/courses/802/items/${item}`, { next: 'nope' })).status).toBe(404);
    // Taking the recurrent course out: the initial one repeats itself.
    await admin.put('/api/integrations/aerostudies/courses/802', { itemIds: [] });
    expect(plan()).toEqual({ 801: [1, null] });
  });

  it('saves an item\'s whole plan in one go: steps, what comes after, and older versions that still count', async () => {
    const { t, aero, admin, item } = await setupLoop();
    aero.courses.push({ id: '904', name: 'CRM-2nd year 2027', createdOn: '2027-01-01' }, { id: '905', name: 'Something else', createdOn: '2026-01-01' });
    await admin.post('/api/integrations/aerostudies/sync');
    const plan = () => Object.fromEntries((t.db.prepare('SELECT module_id, first, next_module_id FROM lms_course_items WHERE item_id = ? ORDER BY module_id').all(item) as any[]).map((r) => [r.module_id, [r.first, r.next_module_id]]));
    const save = (body: unknown) => admin.put(`/api/integrations/aerostudies/items/${item}/plan`, body);
    // Initial, then 1st year, then back to 1st year: the 2nd year course stops counting.
    expect((await save({ steps: ['901', '902'], after: null, keep: [] })).status).toBe(200);
    expect(plan()).toEqual({ 901: [1, '902'], 902: [0, null] });
    expect((await admin.get('/api/integrations/aerostudies')).body.plans[0]).toMatchObject({ noFirst: false, after: null });
    // The three-course loop, with last year's 2nd year course kept: it follows the same plan as the new one.
    expect((await save({ steps: ['901', '902', '904'], after: '902', keep: ['903'] })).status).toBe(200);
    expect(plan()).toEqual({ 901: [1, '902'], 902: [0, '904'], 903: [0, '902'], 904: [0, '902'] });
    const p = (await admin.get('/api/integrations/aerostudies')).body.plans[0];
    expect(p.after).toBe('902');
    expect(p.courses.filter((k: any) => k.given).map((k: any) => k.moduleId)).toEqual(['901', '902', '904']);
    // Going back to a course that is not a step, or naming a course AeroStudies does not have, changes nothing.
    expect((await save({ steps: ['901'], after: '905', keep: [] })).status).toBe(400);
    expect((await save({ steps: ['901', 'nope'], after: null, keep: [] })).status).toBe(400);
    expect(plan()).toEqual({ 901: [1, '902'], 902: [0, '904'], 903: [0, '902'], 904: [0, '902'] });
    // Every course off the item.
    expect((await save({ steps: [], after: null, keep: [] })).status).toBe(200);
    expect(plan()).toEqual({});
    expect((await (await t.login('chief@x.ca')).put(`/api/integrations/aerostudies/items/${item}/plan`, { steps: [], after: null })).status).toBe(403);
  });

  it('follows a loop of courses like AeroStudies\' Auto Recurrent: CRM-Initial, 1st year, 2nd year, and round again', async () => {
    const { t, aero, admin, item, pilot, other, held } = await setupLoop();
    const given = async (email: string) => (await (await t.login(email)).get('/api/my/binder')).body.items.find((i: any) => i.itemId === item).course?.name;
    expect((await admin.get('/api/integrations/aerostudies')).body.plans[0].courses.map((k: any) => [k.name, k.first, k.next])).toEqual([['CRM-Initial', true, '902'], ['CRM-1st year', false, '903'], ['CRM-2nd year', false, '901']]);
    expect(await given('ann@x.ca')).toBe('CRM-Initial'); // never held it
    held(other.pid, new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10)); // on file from paper: which course is not known
    expect(await given('bob@x.ca')).toBe('CRM-1st year');
    // Ann finishes each course in turn; every one is filed against the same item, and the next one is offered.
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    for (const [module, daysAgo, next] of [['901', 30, 'CRM-1st year'], ['902', 20, 'CRM-2nd year'], ['903', 10, 'CRM-Initial']] as const) {
      done(aero, { user: '77', email: 'ann@x.ca', module, at: at(daysAgo) });
      expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
      expect(await given('ann@x.ca')).toBe(next);
    }
    expect(t.db.prepare("SELECT COUNT(*) n FROM records WHERE pilot_id = ? AND item_id = ? AND status IN ('approved','superseded')").get(pilot.pid, item)).toEqual({ n: 3 });
    expect((t.db.prepare('SELECT note FROM records WHERE pilot_id = ? AND item_id = ? ORDER BY completed_on').all(pilot.pid, item) as any[]).map((r) => /CHECK/.test(r.note))).toEqual([false, false, false]);
  });

  it('assigns the next course by itself when an item comes up for renewal, once, and only when switched on', async () => {
    const { t, aero, admin, item, other, held } = await setupLoop();
    // Bob's CRM (24 months in this test) runs out in about a month; Ann has never held it.
    const d = new Date(); d.setUTCMonth(d.getUTCMonth() - 23);
    held(other.pid, d.toISOString().slice(0, 10));
    await admin.post('/api/integrations/aerostudies/sync');
    expect(aero.assignments.size).toBe(0);
    expect((await admin.patch('/api/integrations/aerostudies/settings', { autoAssign: true })).status).toBe(200);
    expect((await admin.get('/api/integrations/aerostudies')).body.connection).toMatchObject({ autoAssign: true, autoApprove: true });
    await admin.post('/api/integrations/aerostudies/sync');
    await admin.post('/api/integrations/aerostudies/sync');
    expect([...aero.assignments.values()].map((a) => [a.email, a.moduleId])).toEqual([['bob@x.ca', '902']]);
    expect(aero.links).toBe(0); // no sign-in link is made until Bob opens it himself
    const bob = await t.login('bob@x.ca');
    expect((await bob.get('/api/my/binder')).body.items.find((i: any) => i.itemId === item).course).toMatchObject({ name: 'CRM-1st year', enrolled: true });
    // Withdrawn by an admin: not assigned again for the same record.
    const id = (t.db.prepare('SELECT id FROM lms_enrolments').get() as any).id;
    expect((await admin.del(`/api/integrations/aerostudies/enrolments/${id}`)).status).toBe(200);
    await admin.post('/api/integrations/aerostudies/sync');
    expect(aero.assignments.size).toBe(1);
  });

  it('gives the initial course to a pilot who never held the item or lapsed past the rule, and the recurrent to the rest', async () => {
    const { t, aero, admin, item, pilot, other, held, given } = await pair();
    // Ann never held it. Bob holds it (the item is 24 months, so this one is current).
    held(other.pid, new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10));
    expect((await given('ann@x.ca')).name).toMatch(/Initial/);
    expect((await given('bob@x.ca')).name).toMatch(/Recurrent/);
    const check = (await admin.get(`/api/integrations/aerostudies/items/${item}/check`)).body.pilots;
    expect(check.find((p: any) => p.id === pilot.pid)).toMatchObject({ need: 'initial', why: 'Never held it', course: expect.stringMatching(/Initial/) });
    expect(check.find((p: any) => p.id === other.pid)).toMatchObject({ need: 'recurrent', course: expect.stringMatching(/Recurrent/) });
    const ann = await t.login('ann@x.ca');
    expect((await ann.post(`/api/my/courses/${item}/start`)).status).toBe(200);
    expect([...aero.assignments.values()].map((a) => a.moduleId)).toEqual(['801']);
    // Expired, but inside the 24-month lapse: still the recurrent. Past it: the initial again (TPM 2.8.4).
    expect(needFor(t.db, other.pid, item, '2030-01-01').need).toBe('recurrent');
    expect(needFor(t.db, other.pid, item, '2032-01-01').need).toBe('initial');
    expect(needFor(t.db, other.pid, item).need).toBe('recurrent');
  });

  it('never gives a recurrent-only course to a pilot who needs the initial, and says so', async () => {
    const { t, aero, admin, item, other, held, given } = await pair();
    await admin.put('/api/integrations/aerostudies/courses/801', { itemIds: [] }); // only the recurrent is linked now
    expect(await given('ann@x.ca')).toMatchObject({ name: '', blocked: expect.stringMatching(/first course/) });
    const ann = await t.login('ann@x.ca');
    const start = await ann.post(`/api/my/courses/${item}/start`);
    expect(start.status).toBeGreaterThanOrEqual(400);
    expect(aero.assignments.size).toBe(0);
    expect((await admin.get('/api/integrations/aerostudies')).body.plans[0]).toMatchObject({ noFirst: true });
    // The other way round is fine: someone renewing, with only an initial course linked, is given the initial.
    held(other.pid, new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10));
    await admin.put('/api/integrations/aerostudies/courses/802', { itemIds: [] });
    await admin.post('/api/integrations/aerostudies/courses/links', { add: [{ moduleId: '801', itemId: item }] });
    expect((await given('bob@x.ca')).name).toMatch(/Initial/);
  });

  it('files the initial and the recurrent course against the same item, and notes which one it was', async () => {
    const { t, aero, admin, item, pilot, other, held } = await pair({ queue: false });
    held(other.pid, '2026-01-15');
    const at = '2026-11-27T21:00:00.000Z';
    done(aero, { user: '77', email: 'ann@x.ca', module: '802', at });
    done(aero, { user: '78', email: 'bob@x.ca', module: '802', at });
    done(aero, { user: '77', email: 'ann@x.ca', module: '801', at: '2026-11-20T21:00:00.000Z' });
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(3);
    const recs = (pid: number) => t.db.prepare("SELECT status, note, completed_on FROM records WHERE pilot_id = ? AND item_id = ? AND source = 'aerostudies' ORDER BY completed_on").all(pid, item) as any[];
    // Bob held it: his recurrent is filed as approved. Ann's initial too, so the recurrent after it is fine as well.
    expect(recs(other.pid)[0]).toMatchObject({ status: 'approved' });
    expect(recs(other.pid)[0].note).not.toMatch(/CHECK/);
    expect(recs(pilot.pid).map((r) => r.note).join(' ')).toMatch(/First course/);
    expect(recs(pilot.pid).map((r) => r.note).join(' ')).not.toMatch(/CHECK/);
  });

  it('holds a recurrent course finished by a pilot who needed the initial for approval, with a warning, even when filing as approved', async () => {
    const { t, aero, admin, item, pilot } = await pair({ queue: false });
    done(aero, { user: '77', email: 'ann@x.ca', module: '802', at: '2026-11-27T21:00:00.000Z' });
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    const rec = t.db.prepare('SELECT status, note, entered_by FROM records WHERE pilot_id = ? AND item_id = ?').get(pilot.pid, item) as any;
    expect(rec).toMatchObject({ status: 'pending', entered_by: pilot.uid, note: expect.stringMatching(/CHECK: this pilot needed the first course/) });
  });

  it('suggests a new version of a linked course for the same items', async () => {
    const { aero, admin, be20, c208 } = await linked();
    aero.courses = [{ id: '601', name: 'MEL 2026' }, { id: '602', name: 'MEL 2027 (Eff. 01/27)' }, { id: '603', name: 'MEL Recurrent 2027' }];
    await connect(admin);
    await admin.put('/api/integrations/aerostudies/courses/601', { itemIds: [be20, c208] });
    const page = (await admin.get('/api/integrations/aerostudies')).body;
    expect(page.suggestions.map((x: any) => [x.moduleId, x.itemId, x.why])).toEqual([['602', be20, 'version'], ['602', c208, 'version']]);
    expect((await admin.post('/api/integrations/aerostudies/courses/links', { add: page.suggestions.map((x: any) => ({ moduleId: x.moduleId, itemId: x.itemId })) })).body.added).toBe(2);
    expect((await admin.get('/api/integrations/aerostudies')).body.suggestions).toEqual([]);
  });

  it('suggests links from the Training Master and changes nothing until they are accepted', async () => {
    const { t, aero, admin, be20, c208, item } = await linked();
    aero.courses = [{ id: '601', name: 'MEL 2026' }, { id: '610', name: 'Dangerous Goods' }, { id: '611', name: 'Old archived thing' }];
    await connect(admin);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Online vs off-line');
    ws.addRow([]);
    ws.addRow(['Online vs off-line training']);
    ws.addRow(['PTR section', 'Required item', 'Applies to', 'Validity', 'Delivery', 'Aerostudies module – initial', 'Aerostudies module – recurrent', 'Other module', 'Other module 2', 'Notes']);
    ws.addRow(['15', 'BE20 MEL course certificate', '', '', 'Online module', 'MEL 2026', 'MEL Recurrent 2026']);
    ws.addRow(['15', 'c208b mel course  certificate', '', '', 'Online module', 'MEL 2026']);
    ws.addRow(['15', 'Dangerous Goods', '', '', 'Online module', 'Dangerous Goods', '—']);
    ws.addRow(['15', 'Not in the binder', '', '', 'Online module', 'MEL 2026']);
    ws.addRow(['15', 'Survival', '', '', 'Off-line', '']);
    const ar = wb.addWorksheet('Auto Recurrent setup');
    ar.addRow(['Auto Recurrent setup']);
    ar.addRow(['#', 'Chain', 'Aerostudies module', 'Done', 'Step 8: Assign']);
    ar.addRow([1, 'Same module', 'Dangerous Goods', '', 'Same Module Again']);
    ar.addRow([2, 'MEL', 'MEL 2026', '', 'Module: MEL Recurrent 2026']);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const r = await admin.upload('/api/integrations/aerostudies/courses/suggest', buf, 'Training Master.xlsx');
    expect(r.status).toBe(200);
    // The order from the Auto Recurrent sheet: the initial module first; what follows, where that course is published.
    expect(r.body.plan).toEqual([{ moduleId: '601', itemId: be20, first: true }, { moduleId: '601', itemId: c208, first: true }, { moduleId: '610', itemId: item, first: true, next: null }]);
    expect(r.body.suggestions.map((x: any) => [x.moduleId, x.itemId])).toEqual([['601', be20], ['601', c208], ['610', item]]);
    expect(r.body.itemsNotFound).toEqual(['Not in the binder']);
    expect(r.body.modulesNotFound).toEqual(['MEL Recurrent 2026']);
    expect(t.db.prepare('SELECT COUNT(*) n FROM lms_course_items').get()).toEqual({ n: 0 });
    await admin.post('/api/integrations/aerostudies/courses/links', { add: r.body.suggestions.map((x: any) => ({ moduleId: x.moduleId, itemId: x.itemId })) });
    expect(t.db.prepare('SELECT COUNT(*) n FROM lms_course_items').get()).toEqual({ n: 3 });
    const again = await admin.upload('/api/integrations/aerostudies/courses/suggest', buf, 'Training Master.xlsx');
    expect(again.body.suggestions).toEqual([]);
    expect(again.body.alreadyLinked).toBe(3);
    expect((await admin.upload('/api/integrations/aerostudies/courses/suggest', Buffer.from('nope'), 'x.xlsx')).status).toBe(400);
  });
});

describe('AeroStudies people after an email change', () => {
  it('drops an e-mail match when the pilot no longer uses that e-mail, and matches the new one', async () => {
    const { t, aero, pilot, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: '2026-11-27T21:00:23.000Z', percent: 10 });
    await connect(admin);
    await admin.post('/api/integrations/aerostudies/sync');
    expect(t.db.prepare("SELECT pilot_id, matched_by FROM lms_people WHERE lms_user_id = '77'").get()).toEqual({ pilot_id: pilot.pid, matched_by: 'email' });
    expect((await admin.post(`/api/users/${pilot.uid}/email`, { email: 'ann.new@x.ca' })).status).toBe(200);
    await admin.post('/api/integrations/aerostudies/sync');
    expect(t.db.prepare("SELECT pilot_id, matched_by FROM lms_people WHERE lms_user_id = '77'").get()).toEqual({ pilot_id: null, matched_by: null });
    aero.completions[0].email = 'ann.new@x.ca';
    await admin.post('/api/integrations/aerostudies/sync');
    expect(t.db.prepare("SELECT pilot_id, matched_by FROM lms_people WHERE lms_user_id = '77'").get()).toEqual({ pilot_id: pilot.pid, matched_by: 'email' });
  });
});

describe('AeroStudies tables', () => {
  it('moves the old one-item links over, and runs again safely after the beta reset empties settings', async () => {
    const { t, aero, admin, item } = await setup();
    aero.courses = [{ id: '501', name: 'Dangerous Goods' }];
    await connect(admin);
    const { ensureLmsSchema } = await import('../src/integrations/aerostudies/schema.js');
    t.db.prepare("UPDATE lms_courses SET item_id = ? WHERE module_id = '501'").run(item);
    t.db.prepare("DELETE FROM settings WHERE key = 'aerostudies.schema'").run();
    expect(() => ensureLmsSchema(t.db)).not.toThrow();
    expect(t.db.prepare('SELECT module_id, item_id FROM lms_course_items').all()).toEqual([{ module_id: '501', item_id: item }]);
  });
});
