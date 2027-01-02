// Several kinds of access on one account: a line pilot who is also a training captain on two aircraft, a chief
// pilot who also trains. What each role refuses, it still refuses when held with others.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { makeActor, makePolicy, hatFor } from '../src/security/permissions.js';
import { accessOf, actorFor } from '../src/security/access.js';
import { planReminders } from '../src/lib/reminders.js';
import { updateSettings } from '../src/lib/settings.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let ppc: number, med: number, c550: number, van: number;
let p1: ReturnType<T['addPilot']>, p2: ReturnType<T['addPilot']>, p3: ReturnType<T['addPilot']>;
let adminId: number, chiefId: number;
const names = (b: any) => b.body.sections.flatMap((s: any) => s.items.map((i: any) => i.name));

beforeEach(async () => {
  t = await testApp();
  adminId = t.addUser('admin@x.ca', 'admin'); chiefId = t.addUser('chief@x.ca', 'chief_pilot');
  const all = ['BE20 Captain', 'BE20 F/O', 'C550 Captain', 'C208B Captain'];
  ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain', 'BE20 F/O'] });
  med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: all, personal: true });
  c550 = t.addItem('C550 PPC', { section: '17', any: ['C550 Captain'] });
  van = t.addItem('C208B PPC', { section: '17', any: ['C208B Captain'] });
  p1 = t.addPilot('Pat One', ['BE20 Captain']);
  p2 = t.addPilot('Lee Two', ['C550 Captain']);
  p3 = t.addPilot('Van Three', ['C208B Captain']);
  const assign = t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')");
  for (const [p, items] of [[p1.pid, [ppc, med]], [p2.pid, [c550, med]], [p3.pid, [van, med]]] as [number, number[]][]) for (const i of items) assign.run(p, i);
});
afterEach(async () => { await t.close(); });

describe('a pilot who is also a training captain', () => {
  it('is promoted from the Users screen, keeps their own binder, and is signed out by the change', async () => {
    const admin = await t.login('admin@x.ca');
    const before = await t.login(p1.email);
    const r = await admin.patch(`/api/users/${p1.uid}`, { roles: ['pilot', 'training_captain'], fleets: ['C550', 'BE20'] });
    expect(r.body).toMatchObject({ ok: true, signedOut: true });
    expect((await before.get('/api/me')).status).toBe(401);
    const row = (await admin.get('/api/users')).body.find((u: any) => u.id === p1.uid);
    expect(row).toMatchObject({ role: 'training_captain', roles: ['training_captain', 'pilot'], fleets: ['BE20', 'C550'], fleet: 'BE20', positions: ['BE20 Captain'] });
    const me = (await (await t.login(p1.email)).get('/api/me')).body;
    expect(me).toMatchObject({ role: 'training_captain', roles: ['training_captain', 'pilot'], fleets: ['BE20', 'C550'], pilotId: p1.pid });
  });

  it('sees the pilots of every aircraft they train on, never their medicals, and nobody on other aircraft', async () => {
    t.db.prepare("UPDATE users SET role = 'training_captain', fleet = 'BE20' WHERE id = ?").run(p1.uid);
    t.db.prepare("INSERT INTO user_fleets VALUES (?, 'C550')").run(p1.uid);
    const tc = await t.login(p1.email);
    const lee = await tc.get(`/api/pilots/${p2.pid}`);
    expect(names(lee)).toEqual(['C550 PPC']);
    expect((await tc.post('/api/records', { pilotId: p2.pid, itemId: med, documentExpiry: '2027-01-01' })).status).toBe(403);
    expect((await tc.get(`/api/pilots/${p2.pid}/profile`)).status).toBe(403);
    expect((await tc.get(`/api/pilots/${p3.pid}`)).status).toBe(403);
    // Their own binder is not in their list while pilots see only how current they are (the default); it is with that off.
    expect((await tc.get('/api/pilots')).body.map((p: any) => p.name).sort()).toEqual(['Lee Two']);
    updateSettings(t.db, { pilotsCurrencyOnly: false });
    expect((await tc.get('/api/pilots')).body.map((p: any) => p.name).sort()).toEqual(['Lee Two', 'Pat One']);
    expect((await tc.post('/api/records', { pilotId: p2.pid, itemId: c550, completedOn: '2026-11-01' })).status).toBe(200);
  });

  it('sees their own binder as its pilot: their own medical is there (with currency only off), and they never approve their own record', async () => {
    updateSettings(t.db, { pilotsCurrencyOnly: false });
    t.db.prepare("UPDATE users SET role = 'training_captain', fleet = 'BE20' WHERE id = ?").run(p1.uid);
    const tc = await t.login(p1.email);
    expect(names(await tc.get(`/api/pilots/${p1.pid}`)).sort()).toEqual(['BE20 PPC', 'Medical certificate']);
    expect((await tc.get('/api/my/binder')).status).toBe(200);
    expect((await tc.get(`/api/pilots/${p1.pid}/profile`)).status).toBe(200);
    // A record about them, entered by the chief pilot: theirs to see, not theirs to approve.
    const chief = await t.login('chief@x.ca');
    const rec = await chief.post('/api/records', { pilotId: p1.pid, itemId: ppc, completedOn: '2026-11-01' });
    expect((await tc.post(`/api/records/${rec.body.id}/decide`, { approve: true })).status).toBe(403);
    const a = actorFor(t.db, p1.uid);
    expect(hatFor(a, p1.pid)).toBe('pilot');
    expect(hatFor(a, p2.pid)).toBe('training_captain');
  });

  it('goes back to plain pilot when training captain is taken away', async () => {
    const admin = await t.login('admin@x.ca');
    await admin.patch(`/api/users/${p1.uid}`, { roles: ['training_captain'], fleets: ['C550'] });
    expect((await (await t.login(p1.email)).get(`/api/pilots/${p2.pid}`)).status).toBe(200);
    await admin.patch(`/api/users/${p1.uid}`, { roles: [] });
    expect(accessOf(t.db, p1.uid)).toEqual({ roles: ['pilot'], fleets: [] });
    expect(t.db.prepare('SELECT fleet FROM users WHERE id = ?').get(p1.uid)).toEqual({ fleet: null });
    const pilot = await t.login(p1.email);
    expect((await pilot.get(`/api/pilots/${p2.pid}`)).status).toBe(403);
    // Pilots see only how current they are (the default): My Binder, not the binder itself.
    expect((await pilot.get(`/api/pilots/${p1.pid}`)).status).toBe(403);
    expect((await pilot.get('/api/my/binder')).status).toBe(200);
    updateSettings(t.db, { pilotsCurrencyOnly: false });
    expect((await pilot.get(`/api/pilots/${p1.pid}`)).status).toBe(200);
  });
});

describe('taking access away', () => {
  // Reported on the beta: a pilot given Admin still had admin after Admin was taken off. Every chip, taken off a
  // pilot who held it, is gone from their next sign-in, and their old sign-in is ended.
  for (const [role, fleets, staffOnly] of [
    ['admin', [], '/api/users'],
    ['chief_pilot', [], `/api/pilots/P2/profile`],
    ['training_captain', ['C550'], `/api/pilots/P2`],
  ] as [string, string[], string][]) {
    it(`${role}: gone at the next sign-in, and the old sign-in ends`, async () => {
      const admin = await t.login('admin@x.ca');
      const url = staffOnly.replace('P2', String(p2.pid));
      expect((await admin.patch(`/api/users/${p1.uid}`, { roles: [role], fleets })).status).toBe(200);
      const held = await t.login(p1.email);
      expect((await held.get('/api/me')).body.roles).toContain(role);
      expect((await held.get(url)).status).toBe(200);
      expect((await admin.patch(`/api/users/${p1.uid}`, { roles: [] })).body).toMatchObject({ ok: true, signedOut: true });
      expect((await held.get('/api/me')).status).toBe(401);
      const again = await t.login(p1.email);
      expect((await again.get('/api/me')).body.roles).toEqual(['pilot']);
      expect((await again.get(url)).status).toBe(403);
      expect(accessOf(t.db, p1.uid).roles).toEqual(['pilot']);
    });
  }
});

describe('what combining roles can and cannot do', () => {
  it('gives everything either role allows, and loosens neither role', () => {
    const policy = makePolicy(t.db);
    const rec = (by: number, pilot: number) => ({ record: { entered_by: by, pilot_id: pilot } });
    const tcPilot = makeActor({ id: p1.uid, name: 'Pat', roles: ['training_captain'], fleets: ['BE20', 'C550'], pilotId: p1.pid });
    expect(tcPilot.roles).toEqual(['training_captain', 'pilot']);
    expect(policy.can(tcPilot, 'record.view', { pilotId: p2.pid, itemId: c550 })).toBe(true);
    expect(policy.can(tcPilot, 'record.view', { pilotId: p2.pid, itemId: med })).toBe(false);
    expect(policy.can(tcPilot, 'document.view', { pilotId: p2.pid, itemId: med })).toBe(false);
    expect(policy.canSeeDocumentOf(tcPilot, p2.pid, [c550, med])).toBe(false);
    expect(policy.can(tcPilot, 'pilot.viewProfile', { pilotId: p2.pid })).toBe(false);
    expect(policy.can(tcPilot, 'record.view', { pilotId: p3.pid, itemId: van })).toBe(false);
    // Their own: only how current they are by default (no records or documents), everything of theirs with it off.
    expect(policy.can(tcPilot, 'record.view', { pilotId: p1.pid, itemId: med })).toBe(false);
    expect(policy.can(tcPilot, 'pilot.view', { pilotId: p1.pid })).toBe(true);
    updateSettings(t.db, { pilotsCurrencyOnly: false });
    expect(policy.can(tcPilot, 'record.view', { pilotId: p1.pid, itemId: med })).toBe(true);
    expect(policy.can(tcPilot, 'record.approve', { pilotId: p1.pid, itemId: ppc, ...rec(chiefId, p1.pid) })).toBe(false);
    expect(policy.can(tcPilot, 'record.approve', { pilotId: p2.pid, itemId: c550, ...rec(p1.uid, p2.pid) })).toBe(false);
    expect(policy.can(tcPilot, 'record.approve', { pilotId: p2.pid, itemId: c550, ...rec(chiefId, p2.pid) })).toBe(true);
    expect(policy.can(tcPilot, 'users.manage')).toBe(false);

    // A chief pilot who also trains: the chief pilot's reach, and still no approving what they entered.
    const chiefTc = makeActor({ id: chiefId, name: 'Chief', roles: ['chief_pilot', 'training_captain'], fleets: ['BE20'] });
    expect(chiefTc.role).toBe('chief_pilot');
    expect(policy.can(chiefTc, 'document.view', { pilotId: p2.pid, itemId: med })).toBe(true);
    expect(policy.can(chiefTc, 'record.approve', { pilotId: p2.pid, itemId: c550, ...rec(chiefId, p2.pid) })).toBe(false);
    expect(policy.can(chiefTc, 'users.manage')).toBe(false);

    // An admin who flies approves a record about themselves (Access levels, on by default), whoever entered it.
    const adminPilot = makeActor({ id: adminId, name: 'Admin', roles: ['admin', 'chief_pilot'], pilotId: p3.pid });
    expect(policy.can(adminPilot, 'record.approve', { pilotId: p3.pid, itemId: van, ...rec(adminId, p3.pid) })).toBe(true);
    expect(policy.can(adminPilot, 'record.approve', { pilotId: p3.pid, itemId: van, ...rec(chiefId, p3.pid) })).toBe(true);
    // A chief pilot who flies never does: their chief pilot access does not loosen it.
    const chiefPilot = makeActor({ id: chiefId, name: 'Chief', roles: ['chief_pilot'], pilotId: p3.pid });
    expect(policy.can(chiefPilot, 'record.approve', { pilotId: p3.pid, itemId: van, ...rec(adminId, p3.pid) })).toBe(false);
    expect(policy.can(adminPilot, 'record.approve', { pilotId: p2.pid, itemId: c550, ...rec(chiefId, p2.pid) })).toBe(true);

    // Aircraft are kept only while they are a training captain.
    expect(makeActor({ id: 1, name: 'x', roles: ['chief_pilot'], fleets: ['BE20'] }).fleets).toEqual([]);
  });

  it('a chief pilot who is also a training captain hears reminders meant for either', async () => {
    const admin = await t.login('admin@x.ca');
    await admin.patch(`/api/users/${chiefId}`, { roles: ['chief_pilot', 'training_captain'], fleets: ['BE20'] });
    t.db.prepare("INSERT INTO records (pilot_id, item_id, completed_on, expires_on, status, version, entered_by, created_at) VALUES (?, ?, '2025-12-01', date('now', '+10 days'), 'approved', 1, ?, 'x')").run(p1.pid, ppc, adminId);
    t.db.prepare(`UPDATE reminder_rules SET recipients = '["training_captain"]'`).run();
    const toChief = planReminders(t.db).filter((n) => n.userId === chiefId);
    expect(toChief.length).toBeGreaterThan(0);
    expect(toChief.every((n) => n.pilot === 'Pat One' && n.item === 'BE20 PPC')).toBe(true);
  });
});

describe('the guards on the Users screen', () => {
  it('refuses combinations that make no sense', async () => {
    const admin = await t.login('admin@x.ca');
    const msg = async (id: number, body: unknown) => { const r = await admin.patch(`/api/users/${id}`, body); return r.status === 200 ? 'ok' : `${r.status} ${r.body.error ?? r.body.message}`; };
    expect(await msg(chiefId, { roles: ['auditor', 'chief_pilot'] })).toMatch(/^400 An auditor only reads/);
    expect(await msg(p1.uid, { roles: ['auditor'] })).toMatch(/^400 An auditor only reads/);
    expect(await msg(chiefId, { roles: [] })).toMatch(/^400 Everyone needs at least one kind of access/);
    expect(await msg(chiefId, { roles: ['pilot'] })).toMatch(/^400 Pilots are added from Binders/);
    expect(await msg(chiefId, { roles: ['training_captain'] })).toMatch(/^400 A training captain needs a fleet/);
    expect(await msg(chiefId, { roles: ['training_captain'], fleets: ['B747'] })).toMatch(/^400 B747 is not one of your aircraft/);
    expect(accessOf(t.db, chiefId)).toEqual({ roles: ['chief_pilot'], fleets: [] });
  });

  it('keeps one active admin, whatever else that admin holds', async () => {
    const admin = await t.login('admin@x.ca');
    expect((await admin.patch(`/api/users/${adminId}`, { roles: ['chief_pilot'] })).status).toBe(400);
    expect((await admin.patch(`/api/users/${adminId}`, { roles: ['admin', 'chief_pilot'] })).status).toBe(200);
    expect(t.db.prepare('SELECT role FROM users WHERE id = ?').get(adminId)).toEqual({ role: 'admin' });
    // Adding to their own access does not sign them out. A second admin can be stepped down, the last cannot.
    expect((await admin.get('/api/me')).body.roles).toEqual(['admin', 'chief_pilot']);
    const again = admin;
    expect((await again.patch(`/api/users/${chiefId}`, { roles: ['admin', 'chief_pilot'] })).status).toBe(200);
    expect((await again.patch(`/api/users/${chiefId}`, { roles: ['chief_pilot'] })).status).toBe(200);
    const two = t.addUser('admin2@x.ca', 'admin');
    const other = await t.login('admin2@x.ca');
    expect((await other.patch(`/api/users/${adminId}`, { roles: ['chief_pilot'] })).status).toBe(200);
    expect((await other.patch(`/api/users/${two}`, { status: 'disabled' })).status).toBe(400);
  });

  it('an auditor made staff is no longer cut off on the old end date, and one role and fleet still work as before', async () => {
    const admin = await t.login('admin@x.ca');
    const inAMonth = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const inv = await admin.post('/api/users', { email: 'insp@x.ca', name: 'Inspector', role: 'auditor', accessExpiresAt: inAMonth });
    expect(inv.status).toBe(200);
    await admin.patch(`/api/users/${inv.body.id}`, { role: 'training_captain', fleet: 'C208B' });
    expect(t.db.prepare('SELECT role, fleet, access_expires_at FROM users WHERE id = ?').get(inv.body.id)).toEqual({ role: 'training_captain', fleet: 'C208B', access_expires_at: null });
    const two = await admin.post('/api/users', { email: 'both@x.ca', name: 'Both', roles: ['chief_pilot', 'training_captain'], fleets: ['BE20', 'C208B'] });
    expect(accessOf(t.db, two.body.id)).toEqual({ roles: ['chief_pilot', 'training_captain'], fleets: ['BE20', 'C208B'] });
    expect((await admin.get('/api/users/access-options')).body.fleets).toEqual(['BE20', 'C550', 'C208B']);
    // The audit trail says what they held before and after.
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'user.updated' ORDER BY id DESC LIMIT 1").get() as { detail: string };
    expect(JSON.parse(log.detail).access).toEqual({ before: { roles: ['auditor'], fleets: [] }, after: { roles: ['training_captain'], fleets: ['C208B'] } });
  });
});
