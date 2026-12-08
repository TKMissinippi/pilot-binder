import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { fakeAero, type FakeAero } from './helpers/fakeAero.js';
import { syncAllPilots } from '../src/lib/assignment.js';
import { setAeroAdapter } from '../src/integrations/aerostudies/routes.js';
import { httpAdapter, readCompletion, toIso, DEFAULT_PATHS, type AeroConfig } from '../src/integrations/aerostudies/adapter.js';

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

  it('leaves out courses finished long before AeroStudies was connected, until an admin puts one back', async () => {
    const { t, aero, pilot, item, admin } = await setup();
    aero.courses = [{ id: '501', name: 'DG' }];
    const old = new Date(Date.now() - 60 * 86_400_000).toISOString();
    const recent = new Date(Date.now() - 5 * 86_400_000).toISOString();
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: old });
    done(aero, { user: '77', email: 'ann@x.ca', module: '501', at: recent });
    await connect(admin, { recent: true });
    await admin.put('/api/integrations/aerostudies/courses/501', { itemId: item });
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    const page = (await admin.get('/api/integrations/aerostudies')).body;
    const skipped = page.completions.find((x: any) => x.state === 'skipped');
    expect(skipped.note).toMatch(/30 days before/);
    expect((await admin.post(`/api/integrations/aerostudies/completions/${skipped.id}/skip`, { skip: false })).status).toBe(200);
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    expect(t.db.prepare('SELECT COUNT(*) n FROM records WHERE pilot_id = ? AND item_id = ?').get(pilot.pid, item)).toEqual({ n: 2 });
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
    expect((t.db.prepare('SELECT status FROM lms_connections').get() as any).status).toBe('connected');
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
    return s;
  }

  it('lets a pilot start the course from their binder, and puts the certificate and exam report in the approval queue when it is finished', async () => {
    const { t, aero, pilot, item, admin } = await ready();
    const ann = await t.login('ann@x.ca');
    const before = (await ann.get('/api/my/binder')).body.items.find((i: any) => i.itemId === item);
    expect(before.course).toEqual({ name: 'Dangerous Goods Recurrent', enrolled: false, percent: 0 });

    const start = await ann.post(`/api/my/courses/${item}/start`);
    expect(start.status).toBe(200);
    expect(start.body.url).toBe('https://ascent.example.test/main/auth/signin?course=501');
    const a = aero.assignments.get('x-1')!;
    expect(a).toMatchObject({ email: 'ann@x.ca', moduleId: '501' });
    // Starting again goes back to the same course: no second assignment (each one uses an AeroStudies token).
    expect((await ann.post(`/api/my/courses/${item}/start`)).body.url).toBe(start.body.url);
    expect(aero.assignments.size).toBe(1);
    const stored = t.db.prepare('SELECT token_enc, link_enc FROM lms_enrolments').get() as any;
    expect(JSON.stringify(stored)).not.toContain('x-1');
    expect(JSON.stringify((await admin.get('/api/integrations/aerostudies')).body)).not.toContain('signin?course');

    // Not finished: nothing filed.
    await admin.post('/api/integrations/aerostudies/sync');
    expect(t.db.prepare('SELECT COUNT(*) n FROM records WHERE pilot_id = ?').get(pilot.pid)).toEqual({ n: 0 });

    aero.finish('x-1', '2026-12-08T17:30:00.000Z');
    expect((await admin.post('/api/integrations/aerostudies/sync')).body.filed).toBe(1);
    const rec = t.db.prepare('SELECT * FROM records WHERE pilot_id = ? AND item_id = ?').get(pilot.pid, item) as any;
    expect(rec).toMatchObject({ status: 'pending', source: 'aerostudies', entered_by: pilot.uid, completed_on: '2026-12-08' });
    const pdf = await t.ctx.docs.read(rec.document_id);
    const { PDFDocument } = await import('pdf-lib');
    expect((await PDFDocument.load(pdf!.data)).getPageCount()).toBe(2); // certificate + exam report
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
    expect((await admin.del(`/api/integrations/aerostudies/enrolments/${r.body.id}`)).status).toBe(200);
    expect(aero.assignments.get('x-1')!.withdrawn).toBe(true);
    expect((t.db.prepare('SELECT state FROM lms_enrolments WHERE id = ?').get(r.body.id) as any).state).toBe('withdrawn');
    expect((await admin.del(`/api/integrations/aerostudies/enrolments/${r.body.id}`)).status).toBe(400);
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
  const cfg: AeroConfig = { apiId: 'api-id', baseUrl: 'https://ascent.example.test', oauthUrl: 'https://api.example.test', apiUrls: ['https://api.example.test/api'], paths: DEFAULT_PATHS, syncMinutes: 10 };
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
      return json({ status: 'success', data: null });
    });
    const a = httpAdapter(cfg, f);
    const got = await a.assignTraining({ accessToken: 'A' }, { emails: ['old@x.ca', 'ann@x.ca'], moduleId: '501' });
    expect(seen.map((x) => x.url.replace('https://api.example.test/api', ''))).toEqual(['/users/getByEmail', '/users/getByEmail', '/training/assign']);
    expect(seen[2].body).toEqual({ userId: 41, trainingId: 501 });
    expect(got.link).toBe(`https://ascent.example.test/main/auth/signin?redirect=${encodeURIComponent(Buffer.from('/student/learn/501').toString('base64'))}`);
    expect(await a.trainingProgress({ accessToken: 'A' }, got.token)).toEqual({ complete: true, percent: 100, completedAt: '2026-12-08T17:30:00.000Z' });
    expect(seen.at(-1)!.body).toEqual({ userId: 41, trainingId: 501 });
    await expect(a.assignTraining({ accessToken: 'A' }, { emails: ['nobody@x.ca'], moduleId: '501' })).rejects.toThrow(/Nobody in AeroStudies uses nobody@x.ca/);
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
    expect(toIso('1764277223')).toBe('2025-11-27T21:00:23.000Z');
    expect(toIso('2026-11-27T21:00:23Z')).toBe('2026-11-27T21:00:23.000Z');
  });
});
