// Getting a binder to complete: progress counts, who files each item, "not applicable" for one pilot, the
// dashboard's one line per pilot, approving with the date on the document, and signing in by setting a password.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp, pdfBytes } from './helpers/app.js';
import { issueLink } from '../src/security/auth.js';
import { updateSettings } from '../src/lib/settings.js';
import { planReminders } from '../src/lib/reminders.js';
import { defaultSuppliedBy } from '../src/lib/binder.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

/** A pilot with four items: a medical (they send it), a PPC (the office), CPR (section 02, they send it) and a ground course. */
function setup() {
  const med = t.addItem('Medical certificate', { section: '01', rule: 'document', any: ['BE20'], personal: true });
  const ppc = t.addItem('BE20 PPC', { section: '15', months: 12, any: ['BE20'] });
  const cpr = t.addItem('CPR / First Aid', { section: '02', months: 36, any: ['BE20'] });
  const ground = t.addItem('BE20 Ground school', { section: '11', months: 12, any: ['BE20'] });
  const p = t.addPilot('Pat Pilot', ['BE20']);
  for (const i of [med, ppc, cpr, ground]) t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, i);
  return { med, ppc, cpr, ground, ...p };
}
const approved = (pid: number, item: number, completed: string, expires: string | null, by: number) =>
  t.db.prepare("INSERT INTO records (pilot_id, item_id, completed_on, expires_on, status, entered_by, created_at) VALUES (?,?,?,?, 'approved', ?, 'x')").run(pid, item, completed, expires, by);

describe('binder progress', () => {
  it('counts items on file, waiting and to do, overall, per section and on the phone', async () => {
    const s = setup();
    const admin = t.addUser('a@x.ca', 'admin');
    approved(s.pid, s.ppc, '2026-06-01', '2099-07-01', admin);
    approved(s.pid, s.ground, '2020-01-01', '2021-02-01', admin); // expired: not counted as on file
    const a = await t.login('a@x.ca');
    const pilot = await t.login(s.email);
    expect((await pilot.upload('/api/my/submit', pdfBytes(), 'cpr.pdf', { itemId: String(s.cpr), completedOn: '2026-11-20' })).status).toBe(200);

    const b = (await a.get(`/api/pilots/${s.pid}`)).body;
    expect(b.progress).toEqual({ total: 4, done: 1, waiting: 1, todo: 2, expired: 1, na: 0 });
    const sec = Object.fromEntries(b.sections.map((x: any) => [x.num, x.progress]));
    expect(sec['15']).toMatchObject({ total: 1, done: 1 });
    expect(sec['02']).toMatchObject({ total: 1, done: 0, waiting: 1 });
    expect(sec['11']).toMatchObject({ total: 1, done: 0, expired: 1 });

    const mine = (await pilot.get('/api/my/binder')).body;
    expect(mine.progress).toMatchObject({ total: 4, done: 1, waiting: 1 });
    const by = Object.fromEntries(mine.items.map((i: any) => [i.name, i.by]));
    expect(by).toEqual({ 'Medical certificate': 'pilot', 'CPR / First Aid': 'pilot', 'BE20 PPC': 'office', 'BE20 Ground school': 'office' });

    const list = (await a.get('/api/pilots')).body.find((x: any) => x.id === s.pid);
    expect(list.progress).toMatchObject({ total: 4, done: 1 });
  });

  it('works out who files an item, and an admin can say otherwise', async () => {
    expect(defaultSuppliedBy({ personal: false, rule: 'medical', sectionNum: '03' })).toBe('pilot');
    expect(defaultSuppliedBy({ personal: false, rule: 'document', sectionNum: '01' })).toBe('pilot');
    expect(defaultSuppliedBy({ personal: true, rule: 'initial', sectionNum: '03' })).toBe('pilot');
    expect(defaultSuppliedBy({ personal: false, rule: 'recurrent', sectionNum: '02' })).toBe('pilot');
    expect(defaultSuppliedBy({ personal: false, rule: 'recurrent', sectionNum: '15' })).toBe('office');
    const s = setup();
    t.addUser('a@x.ca', 'admin');
    const a = await t.login('a@x.ca');
    const item = (await a.get('/api/training')).body.find((i: any) => i.id === s.ground);
    expect(item).toMatchObject({ suppliedBy: null, suppliedByAuto: 'office' });
    const body = { name: item.name, sectionId: item.section_id, rule: item.rule, months: item.months, anyTags: item.anyTags, allTags: [], alternates: [], suppliedBy: 'pilot' };
    expect((await a.put(`/api/training/${s.ground}`, body)).status).toBe(200);
    const pilot = await t.login(s.email);
    expect((await pilot.get('/api/my/binder')).body.items.find((i: any) => i.itemId === s.ground).by).toBe('pilot');
    // A check form that files the item makes it the office's, whatever its kind.
    t.db.prepare("INSERT INTO form_templates (name, item_id, fields) VALUES ('CPR sign-off', ?, '[]')").run(s.cpr);
    expect((await pilot.get('/api/my/binder')).body.items.find((i: any) => i.itemId === s.cpr).by).toBe('office');
  });
});

describe('not applicable for one pilot', () => {
  it('needs an admin and a reason, stops it counting as missing and stops reminders, and is audited and undone', async () => {
    const s = setup();
    t.addUser('a@x.ca', 'admin');
    t.addUser('c@x.ca', 'chief_pilot');
    const a = await t.login('a@x.ca');
    const chief = await t.login('c@x.ca');
    const pilot = await t.login(s.email);
    const url = `/api/pilots/${s.pid}/items/${s.cpr}/not-applicable`;
    expect((await chief.put(url, { reason: 'Holds a current certificate from the RCAF' })).status).toBe(403);
    expect((await pilot.put(url, { reason: 'Holds a current certificate from the RCAF' })).status).toBe(403);
    expect((await a.put(url, { reason: '' })).status).toBe(400);
    expect((await a.put(url, { reason: 'Holds a current certificate from the RCAF' })).status).toBe(200);

    const item = (await a.get(`/api/pilots/${s.pid}`)).body.sections.flatMap((x: any) => x.items).find((i: any) => i.itemId === s.cpr);
    expect(item).toMatchObject({ status: 'na', na: { reason: 'Holds a current certificate from the RCAF', byName: 'a' } });
    expect((await a.get(`/api/pilots/${s.pid}`)).body.progress).toMatchObject({ total: 4, done: 1, na: 1 });
    const dash = (await a.get('/api/dashboard')).body;
    expect(dash.missing.map((m: any) => m.itemId)).not.toContain(s.cpr);
    t.db.prepare("INSERT INTO reminder_rules (name, scope_type, days_before, recipients, channels, message) VALUES ('New', 'assigned', '[]', '[\"pilot\"]', '[\"app\"]', 'x')").run();
    expect(planReminders(t.db).map((n) => n.itemId)).not.toContain(s.cpr);
    expect(planReminders(t.db).map((n) => n.itemId)).toContain(s.med);
    expect((await pilot.get('/api/my/binder')).body.items.find((i: any) => i.itemId === s.cpr)).toMatchObject({ status: 'na', naReason: 'Holds a current certificate from the RCAF' });

    expect((await a.del(url)).status).toBe(200);
    expect((await a.get(`/api/pilots/${s.pid}`)).body.sections.flatMap((x: any) => x.items).find((i: any) => i.itemId === s.cpr).status).toBe('missing');
    const log = t.db.prepare("SELECT action, detail FROM audit_log WHERE action LIKE 'item.%' ORDER BY id").all() as any[];
    expect(log.map((l) => l.action)).toEqual(['item.marked_not_applicable', 'item.not_applicable_removed']);
    expect(log[0].detail).toContain('RCAF');
  });
});

describe('dashboard', () => {
  it('gives one progress line per pilot whose binder is still being filled', async () => {
    const s = setup();
    t.addUser('a@x.ca', 'admin');
    const a = await t.login('a@x.ca');
    const d = (await a.get('/api/dashboard')).body;
    expect(d.missing).toHaveLength(4);
    expect(d.progress).toEqual([expect.objectContaining({ pilotId: s.pid, pilot: 'Pat Pilot', total: 4, done: 0, todo: 4 })]);
  });
});

describe('approving with the date on the document', () => {
  it('works the expiry out again from the corrected date, says so on the record, and audits it', async () => {
    const s = setup();
    t.addUser('a@x.ca', 'admin');
    const a = await t.login('a@x.ca');
    const pilot = await t.login(s.email);
    const sent = await pilot.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(s.ppc), completedOn: '2026-11-20' });
    const id = sent.body.recordId;
    expect((await a.post(`/api/records/${id}/decide`, { approve: false, fix: { completedOn: '2026-10-14' }, note: 'x' })).status).toBe(400);
    expect((await a.post(`/api/records/${id}/decide`, { approve: true, fix: { completedOn: '2999-01-01' } })).status).toBe(400);
    const r = await a.post(`/api/records/${id}/decide`, { approve: true, fix: { completedOn: '2026-10-14' } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'approved', expiresOn: '2027-11-01' });
    const rec = t.db.prepare('SELECT * FROM records WHERE id = ?').get(id) as any;
    expect(rec).toMatchObject({ status: 'approved', completed_on: '2026-10-14', expires_on: '2027-11-01' });
    expect(rec.explanation).toMatch(/Date corrected from the document by a when approving: completed date 2026-11-20 → 2026-10-14/);
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'record.date_corrected'").get() as any;
    expect(JSON.parse(log.detail)).toMatchObject({ before: { completedOn: '2026-11-20' }, expiresOn: '2027-11-01' });
  });
});

describe('setting a password from an invite', () => {
  it('signs the person in, or takes them to the two-step step when it is on', async () => {
    const uid = Number(t.db.prepare("INSERT INTO users (email, name, role, status) VALUES ('new@x.ca', 'New', 'chief_pilot', 'invited')").run().lastInsertRowid);
    const token = issueLink(t.db, uid, 'invite');
    const r = await t.app.inject({ method: 'POST', url: '/api/auth/redeem', headers: { 'x-pb-request': '1' }, payload: { token, password: 'a much longer pass phrase' } });
    expect(r.json()).toMatchObject({ ok: true, stage: 'full', pilot: false });
    const cookie = r.cookies.find((c) => c.name.endsWith('pb_session'))!;
    const me = await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: `${cookie.name}=${cookie.value}` } });
    expect(me.json().email).toBe('new@x.ca');

    updateSettings(t.db, { twoStepStaff: true });
    const uid2 = Number(t.db.prepare("INSERT INTO users (email, name, role, status) VALUES ('two@x.ca', 'Two', 'chief_pilot', 'invited')").run().lastInsertRowid);
    const r2 = await t.app.inject({ method: 'POST', url: '/api/auth/redeem', headers: { 'x-pb-request': '1' }, payload: { token: issueLink(t.db, uid2, 'invite'), password: 'a much longer pass phrase' } });
    expect(r2.json()).toMatchObject({ stage: 'password', enrolNeeded: true });
    const c2 = r2.cookies.find((c) => c.name.endsWith('pb_session'))!;
    // Not signed in until the code: only the authenticator set-up is open.
    expect((await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: `${c2.name}=${c2.value}` } })).statusCode).toBe(401);
    const enrol = await t.app.inject({ method: 'GET', url: '/api/auth/enrol', headers: { cookie: `${c2.name}=${c2.value}`, 'x-pb-request': '1' } });
    expect(enrol.json().uri).toMatch(/^otpauth:\/\/totp\//);
  });
});

describe('what a pilot may open', () => {
  it('opens only the documents they send, even with pilot document viewing on; staff still open the rest', async () => {
    const s = setup();
    t.addUser('a@x.ca', 'admin');
    t.addUser('tc@x.ca', 'training_captain', 'BE20');
    const a = await t.login('a@x.ca');
    const pilot = await t.login(s.email);
    const up = async (itemId: number, extra: Record<string, string>) => {
      const sent = await pilot.upload('/api/my/submit', pdfBytes(), 'doc.pdf', { itemId: String(itemId), ...extra });
      expect((await a.post(`/api/records/${sent.body.recordId}/decide`, { approve: true })).status).toBe(200);
      return (t.db.prepare('SELECT document_id FROM records WHERE id = ?').get(sent.body.recordId) as any).document_id as number;
    };
    const medDoc = await up(s.med, { documentExpiry: '2027-06-01' });
    const ppcDoc = await up(s.ppc, { completedOn: '2026-11-20' });

    // Off (the default): nothing opens, and no document is offered.
    expect((await pilot.get(`/api/documents/${medDoc}`)).status).toBe(403);
    updateSettings(t.db, { pilotsCanSeeDocs: true });
    // On: their own medical opens; the PPC (filed by the office, with its scores) does not, whatever the client asks.
    expect((await pilot.get(`/api/documents/${medDoc}`)).status).toBe(200);
    expect((await pilot.get(`/api/documents/${ppcDoc}`)).status).toBe(403);
    const mine = (await pilot.get('/api/my/binder')).body.items;
    expect(mine.find((i: any) => i.itemId === s.med).documentId).toBe(medDoc);
    expect(mine.find((i: any) => i.itemId === s.ppc)).toMatchObject({ documentId: null, status: 'current', expiresOn: '2027-12-01' });
    expect((await pilot.get(`/api/pilots/${s.pid}/items/${s.ppc}/history`)).body.every((r: any) => r.document_id === null)).toBe(true);
    // Staff with the permission open it on any device: it is the role that counts, not the screen.
    expect((await a.get(`/api/documents/${ppcDoc}`)).status).toBe(200);
    const tc = await t.login('tc@x.ca');
    expect((await tc.get(`/api/documents/${ppcDoc}`)).status).toBe(200);
    expect((await tc.get(`/api/documents/${medDoc}`)).status).toBe(403); // personal: never for training captains
  });
});
