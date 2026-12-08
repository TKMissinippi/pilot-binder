// Access levels: what an admin can set for each kind of access, and what no setting changes.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { setLevels, storedLevels, levelReader, RULES } from '../src/security/levels.js';
import { makeActor, makePolicy } from '../src/security/permissions.js';
import { auditSentence } from '../src/lib/auditText.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let ppc: number, med: number;
let p1: ReturnType<T['addPilot']>;
let adminId: number, chiefId: number, tcId: number;

beforeEach(async () => {
  t = await testApp();
  adminId = t.addUser('admin@x.ca', 'admin'); t.addUser('admin2@x.ca', 'admin'); chiefId = t.addUser('chief@x.ca', 'chief_pilot'); tcId = t.addUser('tc@x.ca', 'training_captain', 'BE20');
  ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain'], personal: true });
  p1 = t.addPilot('Pat One', ['BE20 Captain']);
  for (const i of [ppc, med]) t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p1.pid, i);
});
afterEach(async () => { await t.close(); });

const enter = async (who: Awaited<ReturnType<T['login']>>, on = '2026-10-02') => (await who.post('/api/records', { pilotId: p1.pid, itemId: ppc, completedOn: on })).body.id as number;

describe('approving a record they entered themselves', () => {
  it('is on for admins: approved, marked on the record, and said in the audit log and the queue', async () => {
    const admin = await t.login('admin@x.ca');
    expect((await admin.get('/api/me')).body.can).toMatchObject({ approveOwnEntries: true });
    const id = await enter(admin);
    const row = (await admin.get('/api/approvals')).body.find((r: any) => r.id === id);
    expect(row).toMatchObject({ canApprove: true, entered_by_id: adminId });
    expect((await admin.post(`/api/records/${id}/decide`, { approve: true })).body.status).toBe('approved');
    expect(t.db.prepare('SELECT self_approved, decided_by FROM records WHERE id = ?').get(id)).toEqual({ self_approved: 1, decided_by: adminId });
    const log = t.db.prepare("SELECT * FROM audit_log WHERE action = 'record.approved' ORDER BY id DESC LIMIT 1").get() as any;
    expect(auditSentence(t.db, log)).toBe('admin approved BE20 PPC for Pat One (entered and approved by the same person).');
    // A record someone else entered is not marked.
    const id2 = await enter(await t.login('chief@x.ca'), '2026-11-02');
    await admin.post(`/api/records/${id2}/decide`, { approve: true });
    expect(t.db.prepare('SELECT self_approved FROM records WHERE id = ?').get(id2)).toEqual({ self_approved: 0 });
  });

  it('is off for the chief pilot until an admin turns it on, and is never on for a training captain', async () => {
    const admin = await t.login('admin@x.ca'); const chief = await t.login('chief@x.ca'); const tc = await t.login('tc@x.ca');
    const id = await enter(chief);
    expect((await chief.post(`/api/records/${id}/decide`, { approve: true })).status).toBe(403);
    expect((await admin.put('/api/access-levels/chief_pilot', { values: { approveOwn: 'yes' } })).body.changes).toEqual([{ key: 'approveOwn', label: 'Records they entered themselves', from: 'Needs someone else', to: 'Can approve' }]);
    expect((await chief.post(`/api/records/${id}/decide`, { approve: true })).status).toBe(200);
    const mine = await enter(tc, '2026-11-05');
    expect((await tc.post(`/api/records/${mine}/decide`, { approve: true })).status).toBe(403);
    const r = await admin.put('/api/access-levels/training_captain', { values: { approveOwn: 'yes' } });
    expect(r.status).toBe(400);
    expect(r.body.error ?? r.body.message).toMatch(/cannot be changed for this access\. Fixed\. A training captain's entries always need a second person\./);
    expect((await admin.put('/api/access-levels/pilot', { values: { approveOwn: 'yes' } })).status).toBe(400);
    expect((await tc.post(`/api/records/${mine}/decide`, { approve: true })).status).toBe(403);
    // In one batch: the chief's own entry goes through now, the training captain's own never does.
    const again = await enter(chief, '2026-11-20');
    expect((await chief.post('/api/records/approve-batch', { ids: [again] })).body.approved).toBe(1);
    expect((await tc.post('/api/records/approve-batch', { ids: [mine] })).body).toMatchObject({ approved: 0, skipped: [{ id: mine, why: 'you entered it' }] });
  });

  it('can be set back to "needs someone else" for admins', async () => {
    const admin = await t.login('admin@x.ca');
    await admin.put('/api/access-levels/admin', { values: { approveOwn: 'no' } });
    const id = await enter(admin);
    expect((await admin.post(`/api/records/${id}/decide`, { approve: true })).status).toBe(403);
    expect((await (await t.login('admin2@x.ca')).post(`/api/records/${id}/decide`, { approve: true })).status).toBe(200);
    expect((await admin.get('/api/me')).body.can.approveOwnEntries).toBe(false);
  });

  it('covers a record about themselves for admins: approved, marked, and can be switched off', async () => {
    // The admin is also a pilot with a binder of their own, and sends in their own medical.
    const pid = Number(t.db.prepare("INSERT INTO pilots (user_id, name, folder) VALUES (?, 'Admin Flyer', 'Admin_Flyer')").run(adminId).lastInsertRowid);
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(pid, med);
    const admin = await t.login('admin@x.ca');
    const own = await admin.post('/api/records', { pilotId: pid, itemId: med, documentExpiry: '2027-06-01' });
    expect(own.status).toBe(200);
    const queue = (await admin.get('/api/approvals')).body as any[];
    expect(queue.find((r) => r.id === own.body.id)).toMatchObject({ canApprove: true });
    expect((await admin.post(`/api/records/${own.body.id}/decide`, { approve: true })).status).toBe(200);
    expect(t.db.prepare('SELECT self_approved FROM records WHERE id = ?').get(own.body.id)).toEqual({ self_approved: 3 });
    const row = t.db.prepare("SELECT * FROM audit_log WHERE action = 'record.approved' AND entity_id = ? ORDER BY id DESC").get(String(own.body.id)) as any;
    expect(JSON.parse(row.detail)).toMatchObject({ ownEntry: true, aboutSelf: true });
    expect(auditSentence(t.db, row)).toMatch(/entered and approved by the same person; approved by the pilot it is about/);
    // Entered by the chief pilot, approved by the admin it is about: marked as about themselves only.
    const byChief = await (await t.login('chief@x.ca')).post('/api/records', { pilotId: pid, itemId: med, documentExpiry: '2027-07-01' });
    expect((await admin.post(`/api/records/${byChief.body.id}/decide`, { approve: true })).status).toBe(200);
    expect(t.db.prepare('SELECT self_approved FROM records WHERE id = ?').get(byChief.body.id)).toEqual({ self_approved: 2 });
    // Switched off on the Access levels page: someone else must approve it again.
    await admin.put('/api/access-levels/admin', { values: { approveSelf: 'never' } });
    const again = await admin.post('/api/records', { pilotId: pid, itemId: med, documentExpiry: '2027-08-01' });
    expect((await admin.post(`/api/records/${again.body.id}/decide`, { approve: true })).status).toBe(403);
    expect((await admin.post('/api/records/approve-batch', { ids: [again.body.id] })).body).toMatchObject({ approved: 0, skipped: [{ why: 'it is about you' }] });
    expect((await (await t.login('admin2@x.ca')).post(`/api/records/${again.body.id}/decide`, { approve: true })).status).toBe(200);
  });

  it('never covers a record about themselves for a chief pilot, whatever is set', async () => {
    const pid = Number(t.db.prepare("INSERT INTO pilots (user_id, name, folder) VALUES (?, 'Chief Flyer', 'Chief_Flyer')").run(chiefId).lastInsertRowid);
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(pid, med);
    await (await t.login('admin@x.ca')).put('/api/access-levels/chief_pilot', { values: { approveOwn: 'yes' } });
    const chief = await t.login('chief@x.ca');
    const own = await chief.post('/api/records', { pilotId: pid, itemId: med, documentExpiry: '2027-06-01' });
    expect((await chief.post(`/api/records/${own.body.id}/decide`, { approve: true })).status).toBe(403);
    expect(() => setLevels(t.db, 'chief_pilot', { approveSelf: 'yes' })).toThrow(/cannot be changed/);
  });
});

describe('the other choices', () => {
  it('each switch changes what the server allows for that access only', async () => {
    const admin = await t.login('admin@x.ca'); const chief = await t.login('chief@x.ca'); const tc = await t.login('tc@x.ca');
    const set = async (role: string, values: Record<string, string>) => expect((await admin.put(`/api/access-levels/${role}`, { values })).status).toBe(200);
    const pending = await enter(admin);

    // Chief pilot, as shipped: approves others', enters, sees profiles and audit packs; no overrides, no onboarding.
    expect((await chief.get(`/api/pilots/${p1.pid}`)).body.can).toEqual({ enter: true, sign: true, override: false, offboard: false, profile: true, auditPack: true });
    expect((await chief.put(`/api/pilots/${p1.pid}/items/${ppc}/not-applicable`, { reason: 'Not on this type yet' })).status).toBe(403);
    await set('chief_pilot', { naOverride: 'yes', onboard: 'yes', enterRecords: 'no', profileView: 'no', auditPacks: 'no', profileApprove: 'no', checkForms: 'no', approveOthers: 'none' });
    expect((await chief.get(`/api/pilots/${p1.pid}`)).body.can).toEqual({ enter: false, sign: false, override: true, offboard: true, profile: false, auditPack: false });
    expect((await chief.put(`/api/pilots/${p1.pid}/items/${med}/not-applicable`, { reason: 'Not on this type yet' })).status).toBe(200);
    expect((await chief.post('/api/records', { pilotId: p1.pid, itemId: ppc, completedOn: '2026-11-01' })).status).toBe(403);
    expect((await chief.get(`/api/pilots/${p1.pid}/profile`)).status).toBe(403);
    expect((await chief.get('/api/profile-changes')).status).toBe(403);
    expect((await chief.post(`/api/records/${pending}/decide`, { approve: true })).status).toBe(403);
    expect((await chief.get('/api/me')).body.can).toMatchObject({ onboard: true, approveProfile: false });
    expect((await chief.post('/api/pilots', { name: 'New Hire', email: 'new@x.ca', tagIds: [] })).status).toBe(200);
    // Still nothing an admin alone does, and the binder is still theirs to read.
    expect((await chief.get('/api/users')).status).toBe(403);
    expect((await chief.put('/api/access-levels/chief_pilot', { values: { approveOwn: 'yes' } })).status).toBe(403);
    expect((await chief.get(`/api/pilots/${p1.pid}`)).status).toBe(200);

    // Training captain: approving and entering can be switched off; medicals stay closed either way.
    expect((await tc.post(`/api/records/${pending}/decide`, { approve: true })).status).toBe(200);
    const next = await enter(admin, '2026-11-10');
    await set('training_captain', { approveOthers: 'none', enterRecords: 'no', checkForms: 'no' });
    expect((await tc.post(`/api/records/${next}/decide`, { approve: true })).status).toBe(403);
    expect((await tc.post('/api/records', { pilotId: p1.pid, itemId: ppc, completedOn: '2026-11-12' })).status).toBe(403);
    expect((await tc.get(`/api/pilots/${p1.pid}`)).body.can).toMatchObject({ enter: false, sign: false });
    expect((await tc.get(`/api/pilots/${p1.pid}`)).body.sections.flatMap((s: any) => s.items).some((i: any) => i.personal)).toBe(false);
  });

  it('fixed rules cannot be unlocked, even by a setting written by hand or brought back from a backup', () => {
    t.db.prepare("INSERT INTO settings (key, value) VALUES ('access.levels', ?)").run(JSON.stringify({
      training_captain: { approveOwn: 'yes', personalDocs: 'yes', approveOthers: 'all', users: 'yes' }, pilot: { approveOthers: 'all' }, auditor: { enterRecords: 'all' }, chief_pilot: { users: 'yes', manage: 'yes', approveOwn: 'yes' }, nobody: { x: 'y' },
    }));
    expect(storedLevels(t.db)).toEqual({ chief_pilot: { approveOwn: 'yes' } });
    const level = levelReader(t.db);
    expect(level('training_captain', 'approveOwn')).toBe('no');
    expect(level('training_captain', 'approveOthers')).toBe('fleet');
    const policy = makePolicy(t.db);
    const tc = makeActor({ id: tcId, name: 'tc', roles: ['training_captain'], fleets: ['BE20'] });
    expect(policy.can(tc, 'record.approve', { pilotId: p1.pid, itemId: ppc, record: { entered_by: tcId, pilot_id: p1.pid } })).toBe(false);
    expect(policy.can(tc, 'document.view', { pilotId: p1.pid, itemId: med })).toBe(false);
    expect(policy.can(tc, 'users.manage')).toBe(false);
    expect(policy.can(makeActor({ id: chiefId, name: 'c', roles: ['chief_pilot'] }), 'users.manage')).toBe(false);
    expect(policy.can(makeActor({ id: chiefId, name: 'c', roles: ['chief_pilot'] }), 'tags.manage')).toBe(false);
    // Every rule is fixed for pilots and auditors, and "about themselves" is fixed for everyone but admins.
    for (const r of RULES) { expect(r.roles.pilot.choices, r.key).toBeUndefined(); expect(r.roles.auditor.choices, r.key).toBeUndefined(); }
    expect(() => setLevels(t.db, 'training_captain', { approveSelf: 'yes' })).toThrow(/cannot be changed/);
    expect(() => setLevels(t.db, 'admin', { users: 'no' })).toThrow(/cannot be changed/);
  });

  it('the page lists every rule with its choices, and a change is in the audit log in words', async () => {
    const admin = await t.login('admin@x.ca');
    const page = (await admin.get('/api/access-levels')).body;
    expect(page.roles.map((r: any) => [r.role, r.people, r.choices])).toEqual([['admin', 2, 2], ['pilot', 1, 0], ['auditor', 0, 0], ['chief_pilot', 1, 9], ['training_captain', 1, 3]]);
    const own = page.rules.find((r: any) => r.key === 'approveOwn');
    expect(own.byRole.admin).toEqual({ value: 'yes', def: 'yes', choices: ['no', 'yes'], why: null });
    expect(own.byRole.training_captain).toMatchObject({ value: 'no', choices: [], why: "Fixed. A training captain's entries always need a second person." });
    await admin.put('/api/access-levels/chief_pilot', { values: { approveOwn: 'yes', onboard: 'yes', auditPacks: 'yes' } }); // the last is unchanged
    const log = t.db.prepare("SELECT * FROM audit_log WHERE action = 'access.levels_changed'").all() as any[];
    expect(log).toHaveLength(1);
    expect(auditSentence(t.db, log[0])).toBe('admin changed what Chief Pilot can do: Records they entered themselves from "Needs someone else" to "Can approve"; Onboard and offboard pilots from "No" to "Yes".');
    expect((await admin.put('/api/access-levels/chief_pilot', { values: { approveOwn: 'yes' } })).body.changes).toEqual([]);
    expect((await admin.put('/api/access-levels/chief_pilot', { values: { nonsense: 'yes' } })).status).toBe(400);
  });
});
