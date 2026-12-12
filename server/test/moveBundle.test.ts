// Moving from the beta to the real server (lib/moveBundle.ts): the people ticked come over with their access, binder,
// records and documents; demo people and secrets never do; the AeroStudies choices wait for the new connection.
import { describe, it, expect, afterEach } from 'vitest';
import { testApp, pdfBytes } from './helpers/app.js';
import { createRecord, decideRecord } from '../src/lib/records.js';
import { applyCarriedAero, carriedAero } from '../src/lib/moveBundle.js';
import { setProfile, getProfile, type PilotRow } from '../src/lib/pilots.js';
import { setAccess } from '../src/security/access.js';
import { nowIso } from '../src/db/db.js';

type T = Awaited<ReturnType<typeof testApp>>;
const open: T[] = [];
afterEach(async () => { while (open.length) await open.pop()!.close(); });
const app = async () => { const t = await testApp(); open.push(t); return t; };
const n = (t: T, sql: string, ...a: unknown[]) => (t.db.prepare(sql).get(...a) as { n: number }).n;

async function beta() {
  const t = await app();
  const adminId = t.addUser('admin@demo.local', 'admin');
  const item = t.addItem('Annual CRM', { section: '23', any: ['BE20 Captain'] });
  t.addPilot('Demo Pilot', ['BE20 Captain'], 'pilot1@demo.local');
  const cheryl = t.addPilot('Cheryl Example', ['BE20 Captain'], 'cheryl@missinippiair.ca');
  setAccess(t.db, cheryl.uid, ['chief_pilot'], []);
  setProfile(t.db, t.ctx.key, cheryl.pid, { dob: '1980-04-02', phone: '306-555-0101' });
  const doc = t.ctx.docs.stage({ pilotId: cheryl.pid, sectionId: null, filename: 'crm.pdf', data: pdfBytes(800), uploadedBy: adminId });
  const rec = createRecord(t.db, t.ctx.key, { pilotId: cheryl.pid, itemId: item, completedOn: '2026-11-03', documentId: doc.id }, adminId);
  decideRecord(t.db, rec.id, adminId, true, undefined, { imported: true });
  // AeroStudies on the beta: one course counts for the CRM item, one person matched by hand.
  const conn = Number(t.db.prepare("INSERT INTO lms_connections (status, auto_approve, auto_assign, created_by, created_at) VALUES ('connected', 1, 1, ?, ?)").run(adminId, nowIso()).lastInsertRowid);
  t.db.prepare("INSERT INTO lms_courses (connection_id, module_id, name, seen_at) VALUES (?, '501', 'CRM Initial', ?)").run(conn, nowIso());
  t.db.prepare("INSERT INTO lms_course_items (connection_id, module_id, item_id, first) VALUES (?, '501', ?, 1)").run(conn, item);
  t.db.prepare("INSERT INTO lms_people (connection_id, lms_user_id, email, name, pilot_id, matched_by, seen_at) VALUES (?, 'u77', 'cheryl.other@gmail.com', 'Cheryl', ?, 'manual', ?)").run(conn, cheryl.pid, nowIso());
  t.db.prepare("INSERT INTO lms_record_courses (record_id, module_id) VALUES (?, '501')").run(rec.id);
  t.db.prepare('UPDATE lms_connections SET keep_in_step = 1 WHERE id = ?').run(conn);
  t.db.prepare("INSERT INTO lms_doc_types (connection_id, document_id, name, seen_at) VALUES (?, 'd9', 'Medical Certificate - Class 1', ?)").run(conn, nowIso());
  t.db.prepare("INSERT INTO lms_item_docs (connection_id, item_id, document_id) VALUES (?, ?, 'd9')").run(conn, item);
  t.db.prepare("INSERT INTO lms_accounts (connection_id, pilot_id, lms_user_id, created_here, updated_at) VALUES (?, ?, 'u77', 1, ?)").run(conn, cheryl.pid, nowIso());
  return { t, cheryl, admin: await t.login('admin@demo.local') };
}

describe('Move to the real server', () => {
  it('lists the people with demo ones marked, and exports only the people ticked', async () => {
    const b = await beta();
    const people = (await b.admin.get('/api/training-setup/people')).body as { email: string; demo: boolean; records: number; documents: number }[];
    expect(people.find((p) => p.email === 'cheryl@missinippiair.ca')).toEqual(expect.objectContaining({ demo: false, records: 1, documents: 1 }));
    expect(people.find((p) => p.email === 'pilot1@demo.local')?.demo).toBe(true);
    const ex = await b.admin.post('/api/training-setup/move-export', { userIds: [b.cheryl.uid] });
    expect(ex.status).toBe(200);
    expect(ex.raw.headers['content-disposition']).toMatch(/move-to-server-\d{4}-\d\d-\d\d\.json/);
    const text = ex.raw.body;
    expect(text).not.toMatch(/demo\.local|Demo Pilot|password|client_enc|tokens/i);
    const file = JSON.parse(text);
    expect(file.people).toHaveLength(1);
    expect(file.aerostudies).toEqual(expect.objectContaining({ autoApprove: true, autoAssign: true, links: [expect.objectContaining({ moduleId: '501', item: 'Annual CRM', first: true })], matches: [{ lmsUserId: 'u77', email: 'cheryl@missinippiair.ca' }],
      keepInStep: true, itemDocs: [{ item: 'Annual CRM', documentId: 'd9', name: 'Medical Certificate - Class 1' }], accounts: [{ lmsUserId: 'u77', email: 'cheryl@missinippiair.ca', createdHere: true }] }));
  });

  it('brings the people, their binder and documents into a new install, once', async () => {
    const b = await beta();
    const file = JSON.parse((await b.admin.post('/api/training-setup/move-export', { userIds: [b.cheryl.uid] })).raw.body);
    const prod = await app();
    prod.addUser('taiyo@x.ca', 'admin');
    const admin = await prod.login('taiyo@x.ca');

    const pv = await admin.post('/api/training-setup/move-preview', file);
    expect(pv.status).toBe(200);
    expect(pv.body.result.people).toEqual([expect.objectContaining({ email: 'cheryl@missinippiair.ca', account: 'added', binder: 'added', records: 1, documents: 1 })]);
    expect(n(prod, "SELECT COUNT(*) n FROM users WHERE email = 'cheryl@missinippiair.ca'")).toBe(0);
    expect(n(prod, 'SELECT COUNT(*) n FROM documents')).toBe(0);

    const im = await admin.post('/api/training-setup/move-import', file);
    expect(im.status).toBe(200);
    const u = prod.db.prepare("SELECT id, status, role, password_hash FROM users WHERE email = 'cheryl@missinippiair.ca'").get() as any;
    expect(u).toEqual(expect.objectContaining({ status: 'invited', role: 'chief_pilot', password_hash: null }));
    const p = prod.db.prepare('SELECT * FROM pilots WHERE user_id = ?').get(u.id) as PilotRow;
    expect(getProfile(prod.ctx.key, p)).toEqual({ dob: '1980-04-02', phone: '306-555-0101' });
    expect((prod.db.prepare('SELECT t.name FROM pilot_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.pilot_id = ?').all(p.id) as { name: string }[]).map((x) => x.name)).toEqual(expect.arrayContaining(['BE20', 'Captain']));
    const r = prod.db.prepare('SELECT r.*, c.module_id FROM records r LEFT JOIN lms_record_courses c ON c.record_id = r.id WHERE r.pilot_id = ?').get(p.id) as any;
    expect(r).toEqual(expect.objectContaining({ status: 'approved', completed_on: '2026-11-03', module_id: '501' }));
    expect(r.decision_note).toMatch(/Brought over from the beta/);
    const d = await prod.ctx.docs.read(r.document_id);
    expect(d!.data.equals((await b.t.ctx.docs.read(1))!.data)).toBe(true);
    expect(n(prod, "SELECT COUNT(*) n FROM assignments WHERE pilot_id = ? AND status = 'active'", p.id)).toBeGreaterThan(0);
    expect(n(prod, "SELECT COUNT(*) n FROM audit_log WHERE action = 'move.imported'")).toBe(1);

    // Again: nothing more.
    const again = await admin.post('/api/training-setup/move-import', file);
    expect(again.body.result.people).toEqual([expect.objectContaining({ account: 'kept', binder: 'kept', records: 0 })]);
    expect(n(prod, 'SELECT COUNT(*) n FROM records')).toBe(1);
    expect(n(prod, 'SELECT COUNT(*) n FROM documents')).toBe(1);
  });

  it('never takes access away from someone already on the new server', async () => {
    const b = await beta();
    const file = JSON.parse((await b.admin.post('/api/training-setup/move-export', { userIds: [b.cheryl.uid] })).raw.body);
    const prod = await app();
    prod.addUser('taiyo@x.ca', 'admin');
    prod.addUser('cheryl@missinippiair.ca', 'admin');
    const admin = await prod.login('taiyo@x.ca');
    await admin.post('/api/training-setup/move-import', file);
    const u = prod.db.prepare("SELECT id, role, status FROM users WHERE email = 'cheryl@missinippiair.ca'").get() as any;
    expect(u).toEqual(expect.objectContaining({ role: 'admin', status: 'active' }));
    expect(n(prod, 'SELECT COUNT(*) n FROM user_roles WHERE user_id = ? AND role = ?', u.id, 'chief_pilot')).toBe(1);
    expect(n(prod, 'SELECT COUNT(*) n FROM pilots WHERE user_id = ?', u.id)).toBe(1); // their binder is added to the account
  });

  it('keeps the AeroStudies choices until the new server is connected and lists its courses', async () => {
    const b = await beta();
    const file = JSON.parse((await b.admin.post('/api/training-setup/move-export', { userIds: [b.cheryl.uid] })).raw.body);
    const prod = await app();
    const adminId = prod.addUser('taiyo@x.ca', 'admin');
    const admin = await prod.login('taiyo@x.ca');
    const im = await admin.post('/api/training-setup/move-import', file);
    expect(im.body.result.aerostudies).toEqual({ links: 1, matches: 1, documents: 1, waits: true, syncByItselfWasOn: true });
    expect(carriedAero(prod.db)).not.toBeNull();
    expect(applyCarriedAero(prod.db, null)).toBeNull(); // not connected yet

    const conn = Number(prod.db.prepare("INSERT INTO lms_connections (status, auto_approve, auto_assign, created_by, created_at) VALUES ('connected', 0, 0, ?, ?)").run(adminId, nowIso()).lastInsertRowid);
    expect(applyCarriedAero(prod.db, conn)).toBeNull(); // no courses seen yet
    prod.db.prepare("INSERT INTO lms_courses (connection_id, module_id, name, seen_at) VALUES (?, '501', 'CRM Initial', ?)").run(conn, nowIso());
    prod.db.prepare("INSERT INTO lms_people (connection_id, lms_user_id, email, name, seen_at) VALUES (?, 'u77', 'cheryl.other@gmail.com', 'Cheryl', ?)").run(conn, nowIso());
    expect(applyCarriedAero(prod.db, conn)).toEqual({ links: 1, matches: 1, skipped: [] });
    expect(prod.db.prepare('SELECT auto_approve, auto_assign FROM lms_connections WHERE id = ?').get(conn)).toEqual({ auto_approve: 1, auto_assign: 1 });
    expect(prod.db.prepare('SELECT module_id, first FROM lms_course_items WHERE connection_id = ?').all(conn)).toEqual([{ module_id: '501', first: 1 }]);
    expect(n(prod, "SELECT COUNT(*) n FROM lms_people WHERE lms_user_id = 'u77' AND matched_by = 'manual' AND pilot_id IS NOT NULL")).toBe(1);
    expect(prod.db.prepare('SELECT document_id FROM lms_item_docs WHERE connection_id = ?').all(conn)).toEqual([{ document_id: 'd9' }]);
    expect(prod.db.prepare('SELECT lms_user_id, created_here FROM lms_accounts WHERE connection_id = ?').all(conn)).toEqual([{ lms_user_id: 'u77', created_here: 1 }]);
    expect(prod.db.prepare('SELECT keep_in_step FROM lms_connections WHERE id = ?').get(conn)).toEqual({ keep_in_step: 0 }); // left for an admin
    expect(carriedAero(prod.db)).toBeNull(); // once
  });

  it('is for admins only, and refuses a file that is not a move file', async () => {
    const b = await beta();
    b.t.addUser('chief@x.ca', 'chief_pilot');
    const chief = await b.t.login('chief@x.ca');
    expect((await chief.get('/api/training-setup/people')).status).toBe(403);
    expect((await chief.post('/api/training-setup/move-export', { userIds: [] })).status).toBe(403);
    expect((await b.admin.post('/api/training-setup/move-preview', { hello: 1 })).status).toBe(400);
  });
});
