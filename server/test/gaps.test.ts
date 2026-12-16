// The permission and data gaps found in the December 2026 audit (issues 2, 4, 6, 17 and 18).
import { describe, it, expect, afterEach } from 'vitest';
import { saveText, type DocText } from '../src/lib/doctext.js';
import { applySync } from '../src/lib/assignment.js';
import { testApp, pdfBytes } from './helpers/app.js';
import { today } from '../src/rules/dates.js';

const text = (s: string): DocText => ({ pages: [{ w: 612, h: 792, source: 'ocr', words: s.split(' ').map((t, i) => ({ t, x: i * 10, y: 700, w: 9, h: 10 })) }], confidence: 90 });
// Days from the server's today (its time zone), not the test machine's: they differ for a few hours after midnight UTC.
const isoDaysFromNow = (n: number) => { const d = new Date(`${today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

let t: Awaited<ReturnType<typeof testApp>>;
afterEach(async () => { await t?.close(); });

async function setup() {
  t = await testApp();
  const { db } = t;
  t.addUser('admin@x.ca', 'admin');
  t.addUser('chief@x.ca', 'chief_pilot');
  t.addUser('tc@x.ca', 'training_captain', 'BE20');
  const p = t.addPilot('Pat Pilot', ['BE20 Captain']);
  const medical = t.addItem('Medical certificate', { section: '01', rule: 'document', personal: true, any: ['BE20 Captain'] });
  const ppc = t.addItem('BE20 PPC', { section: '15', any: ['BE20 Captain'] });
  const licence = t.addItem('Pilot licence', { section: '01', rule: 'document', any: ['BE20 Captain'] });
  applySync(db, p.pid, 'test');
  db.prepare("UPDATE training_items SET supplied_by = 'office' WHERE id = ?").run(ppc);
  return { p, medical, ppc, licence };
}

describe('a document is only as visible as every record it is attached to (issue 2)', () => {
  it('a training captain cannot reach a medical through search, attaching or the approval queue', async () => {
    const { p, medical, ppc } = await setup();
    const pilot = await t.login(p.email);
    const sent = await pilot.upload('/api/my/submit', pdfBytes(), 'medical.pdf', { itemId: String(medical), documentExpiry: isoDaysFromNow(300) });
    expect(sent.status).toBe(200);
    const docId = (t.db.prepare('SELECT document_id FROM records WHERE id = ?').get(sent.body.recordId) as { document_id: number }).document_id;
    saveText(t.db, t.ctx.key, docId, text('Medical Certificate Category 1 Date of examination'));

    const tc = await t.login('tc@x.ca');
    // Attaching someone else's medical to a PPC record is refused.
    const attach = await tc.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: isoDaysFromNow(-3), documentId: docId });
    expect(attach.status).toBe(403);

    // Even if it were attached by someone who may (the chief pilot), the captain still sees nothing of it.
    const chief = await t.login('chief@x.ca');
    const viaChief = await chief.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: isoDaysFromNow(-3), documentId: docId });
    expect(viaChief.status).toBe(200);
    expect((await tc.get('/api/documents/search?q=medical%20examination')).body.results).toEqual([]);
    expect((await tc.get(`/api/documents/${docId}`)).status).toBe(403);
    const queue = (await tc.get('/api/approvals')).body as any[];
    const row = queue.find((r) => r.id === viaChief.body.id);
    expect(row).toBeTruthy();
    expect(row.document_id).toBeNull();
    expect(row.read).toBeNull();
    expect(row.canSeeDocument).toBe(false);

    // The chief pilot still finds and opens it.
    expect((await chief.get('/api/documents/search?q=medical%20examination')).body.results).toHaveLength(1);
    expect((await chief.get(`/api/documents/${docId}`)).status).toBe(200);
  });

  it('a pilot cannot open an office-filed document by attaching it to their own item', async () => {
    const { p, licence, ppc } = await setup();
    const admin = await t.login('admin@x.ca');
    const up = await admin.upload(`/api/pilots/${p.pid}/documents`, pdfBytes(), 'ppc.pdf', { itemId: String(ppc) });
    expect(up.status).toBe(200);
    const rec = await admin.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: isoDaysFromNow(-2), documentId: up.body.id });
    expect(rec.status).toBe(200);
    const pilot = await t.login(p.email);
    expect((await pilot.post('/api/records', { pilotId: p.pid, itemId: licence, completedOn: isoDaysFromNow(-2), documentId: up.body.id })).status).toBe(403);
    expect((await pilot.get(`/api/documents/${up.body.id}`)).status).toBe(403);
  });
});

describe('completion dates in the future are refused when first entered (issue 4)', () => {
  it('on the office screen and the phone, though the what-if preview still works', async () => {
    const { p, ppc, medical } = await setup();
    const admin = await t.login('admin@x.ca');
    const later = isoDaysFromNow(400);
    const r = await admin.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: later });
    expect(r.status).toBe(400);
    expect(r.body.message ?? r.body.error).toMatch(/future/);
    expect((await admin.post('/api/records/preview', { pilotId: p.pid, itemId: ppc, completedOn: later })).status).toBe(200); // a what-if only
    expect((await admin.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: isoDaysFromNow(0) })).status).toBe(200);

    const pilot = await t.login(p.email);
    const sent = await pilot.upload('/api/my/submit', pdfBytes(), 'm.pdf', { itemId: String(medical), completedOn: later, documentExpiry: isoDaysFromNow(500) });
    expect(sent.status).toBe(400);
    expect(t.db.prepare('SELECT COUNT(*) n FROM documents').get()).toEqual({ n: 0 }); // nothing left behind
  });
});

describe('pilots do not start corrections on office-filed records (issue 18)', () => {
  it('refuses a pilot correcting a check, allows their own document and staff corrections', async () => {
    const { p, ppc, licence } = await setup();
    const admin = await t.login('admin@x.ca');
    const chief = await t.login('chief@x.ca');
    const approved = async (itemId: number, extra: object = {}) => {
      const r = await admin.post('/api/records', { pilotId: p.pid, itemId, completedOn: isoDaysFromNow(-5), ...extra });
      expect((await chief.post(`/api/records/${r.body.id}/decide`, { approve: true })).status).toBe(200);
      return r.body.id as number;
    };
    const check = await approved(ppc);
    const lic = await approved(licence, { documentExpiry: isoDaysFromNow(900) });
    const pilot = await t.login(p.email);
    const no = await pilot.post(`/api/records/${check}/correct`, { completedOn: isoDaysFromNow(-4) });
    expect(no.status).toBe(403);
    expect((await pilot.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: isoDaysFromNow(-4) })).status).toBe(403);
    expect((await pilot.post(`/api/records/${lic}/correct`, { documentExpiry: isoDaysFromNow(950) })).status).toBe(200);
    expect((await admin.post(`/api/records/${check}/correct`, { completedOn: isoDaysFromNow(-4) })).status).toBe(200);
  });
});

describe('counts that agree (issue 6)', () => {
  it('the dashboard says how many records this person can approve, the same number as the queue badge', async () => {
    const { p, ppc, licence } = await setup();
    t.twoPeopleForAdmins();
    const admin = await t.login('admin@x.ca');
    const chief = await t.login('chief@x.ca');
    await admin.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: isoDaysFromNow(-5) });
    await chief.post('/api/records', { pilotId: p.pid, itemId: licence, completedOn: isoDaysFromNow(-5), documentExpiry: isoDaysFromNow(900) });
    const d = (await admin.get('/api/dashboard')).body;
    const badge = ((await admin.get('/api/approvals')).body as any[]).filter((r) => r.canApprove).length;
    expect(d.counts.pending).toBe(2);
    expect(d.pendingForYou).toBe(1);
    expect(badge).toBe(d.pendingForYou);
  });
});

describe('Training Master corrections (issue 17)', () => {
  it('background checks are personal, so a training captain never sees them; licences stay visible', async () => {
    const { p, licence } = await setup();
    const crc = t.addItem('Criminal record check', { section: '03', rule: 'initial', any: ['BE20 Captain'] });
    // What migration 13 does to an install that already has the item.
    t.db.prepare("UPDATE training_items SET personal = 1 WHERE lower(name) LIKE '%criminal record%'").run();
    applySync(t.db, p.pid, 'test');
    const tc = await t.login('tc@x.ca');
    const items = ((await tc.get(`/api/pilots/${p.pid}`)).body.sections as any[]).flatMap((s) => s.items).map((i: any) => i.itemId);
    expect(items).toContain(licence);
    expect(items).not.toContain(crc);
  });
});

describe('a correction that waited while a newer record was approved', () => {
  it('is filed as history, and the newer record stays the current one', async () => {
    const { p, ppc } = await setup();
    const admin = await t.login('admin@x.ca');
    const chief = await t.login('chief@x.ca');
    const old = await admin.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: isoDaysFromNow(-400) });
    expect((await chief.post(`/api/records/${old.body.id}/decide`, { approve: true })).status).toBe(200);
    // A correction of the old record is sent and sits in the queue...
    const fix = await admin.post(`/api/records/${old.body.id}/correct`, { completedOn: isoDaysFromNow(-399) });
    expect(fix.status).toBe(200);
    // ...and meanwhile the renewal is entered and approved.
    const renewal = await admin.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: isoDaysFromNow(-5) });
    expect((await chief.post(`/api/records/${renewal.body.id}/decide`, { approve: true })).status).toBe(200);
    const done = await chief.post(`/api/records/${fix.body.id}/decide`, { approve: true });
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('superseded');
    const status = (id: number) => (t.db.prepare('SELECT status FROM records WHERE id = ?').get(id) as { status: string }).status;
    expect(status(renewal.body.id)).toBe('approved');
    expect(status(fix.body.id)).toBe('superseded');
  });
});

describe('odd requests are refused, not a server error', () => {
  it('a date that does not exist, and the audit pack of a pilot that does not exist', async () => {
    const { p, ppc } = await setup();
    const admin = await t.login('admin@x.ca');
    expect((await admin.get('/api/reminders/preview?date=2026-02-30')).status).toBe(400);
    expect((await admin.get('/api/reminders/preview?date=2026-02-28')).status).toBe(200);
    expect((await admin.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: '2026-02-30' })).status).toBe(400);
    expect((await admin.get('/api/pilots/999999/audit-pack.pdf')).status).toBe(404);
  });
});

describe('working medicals out again', () => {
  it('leaves a hand-set expiry alone and is not stopped by a missing date of birth', async () => {
    const { p } = await setup();
    const { recalcMedicals } = await import('../src/lib/records.js');
    const { setProfile } = await import('../src/lib/pilots.js');
    const med = t.addItem('Medical (age-based)', { section: '01', rule: 'medical', personal: true, any: ['BE20 Captain'] });
    applySync(t.db, p.pid, 'test');
    setProfile(t.db, t.ctx.key, p.pid, { dob: '1980-05-05' });
    const admin = await t.login('admin@x.ca');
    const chief = await t.login('chief@x.ca');
    const adminId = (t.db.prepare("SELECT id FROM users WHERE email = 'admin@x.ca'").get() as { id: number }).id;
    const approved = async (body: object) => {
      const r = await admin.post('/api/records', { pilotId: p.pid, itemId: med, ...body });
      expect(r.status).toBe(200);
      expect((await chief.post(`/api/records/${r.body.id}/decide`, { approve: true })).status).toBe(200);
    };
    const spp = (on: number) => t.db.prepare('UPDATE pilots SET single_pilot_pax = ? WHERE id = ?').run(on, p.pid);
    // A date set by hand stays when single-pilot flying changes the rule (6 months instead of 12 at 40 and over).
    await approved({ completedOn: isoDaysFromNow(-30), overrideExpiry: isoDaysFromNow(200), overrideReason: 'From the paper certificate' });
    spp(1);
    expect(recalcMedicals(t.db, t.ctx.key, p.pid, 'test', adminId)).toBe(0);
    // One worked out by the rules is queued as a correction...
    spp(0);
    await approved({ completedOn: isoDaysFromNow(-10) });
    spp(1);
    expect(recalcMedicals(t.db, t.ctx.key, p.pid, 'test', adminId)).toBe(1);
    const queued = (t.db.prepare("SELECT id FROM records WHERE status = 'pending'").get() as { id: number }).id;
    expect((await chief.post(`/api/records/${queued}/decide`, { approve: false, note: 'test' })).status).toBe(200);
    // ...and a medical that can't be worked out (no date of birth any more) keeps its date instead of throwing.
    setProfile(t.db, t.ctx.key, p.pid, { dob: '' });
    expect(recalcMedicals(t.db, t.ctx.key, p.pid, 'test', adminId)).toBe(0);
  });
});

describe('offboarded, reinstated and offboarded again', () => {
  it('every document still opens, from the first time away and the second', async () => {
    const { p, licence } = await setup();
    const admin = await t.login('admin@x.ca');
    const pilot = await t.login(p.email);
    const send = async () => {
      const r = await pilot.upload('/api/my/submit', pdfBytes(), 'licence.pdf', { itemId: String(licence), documentExpiry: isoDaysFromNow(300) });
      expect(r.status).toBe(200);
      const id = (t.db.prepare('SELECT document_id FROM records WHERE id = ?').get(r.body.recordId) as { document_id: number }).document_id;
      await t.ctx.docs.flush(id);
      return id;
    };
    const first = await send();
    expect((await admin.post(`/api/pilots/${p.pid}/offboard`, { reason: 'Season over' })).body.foldersMoved).toBe(true);
    expect((await admin.post(`/api/pilots/${p.pid}/reinstate`, {})).status).toBe(200);
    // Away again with nothing new filed: the files are already archived and stay where they are.
    expect((await admin.post(`/api/pilots/${p.pid}/offboard`, { reason: 'Season over' })).body.foldersMoved).toBe(true);
    expect((await t.ctx.docs.read(first))!.source).toBe('primary');
    expect((await admin.post(`/api/pilots/${p.pid}/reinstate`, {})).status).toBe(200);
    // And once more with a new document on file.
    const pilot2 = await t.login(p.email);
    const r = await pilot2.upload('/api/my/submit', pdfBytes(), 'licence.pdf', { itemId: String(licence), documentExpiry: isoDaysFromNow(400) });
    expect(r.status).toBe(200);
    const second = (t.db.prepare('SELECT document_id FROM records WHERE id = ?').get(r.body.recordId) as { document_id: number }).document_id;
    await t.ctx.docs.flush(second);
    expect((await admin.post(`/api/pilots/${p.pid}/offboard`, { reason: 'Left' })).body.foldersMoved).toBe(true);
    for (const id of [first, second]) expect((await t.ctx.docs.read(id))!.source).toBe('primary');
  });
});

describe('offboarding never locks the office out', () => {
  it('not your own binder, and an admin only by another admin', async () => {
    const { p } = await setup();
    const adminId = (t.db.prepare("SELECT id FROM users WHERE email = 'admin@x.ca'").get() as { id: number }).id;
    // The admin also flies: a binder on the same account.
    const own = Number(t.db.prepare("INSERT INTO pilots (user_id, name, folder) VALUES (?, 'Admin Flyer', 'Admin_Flyer')").run(adminId).lastInsertRowid);
    const admin = await t.login('admin@x.ca');
    const chief = await t.login('chief@x.ca');
    const mine = await admin.post(`/api/pilots/${own}/offboard`, { reason: 'Stopped flying' });
    expect(mine.status).toBe(400);
    expect(mine.body.error).toMatch(/your own binder/);
    // A chief pilot (set to offboard pilots by default) cannot turn off an admin's account this way.
    expect((await chief.post(`/api/pilots/${own}/offboard`, { reason: 'Stopped flying' })).status).toBe(403);
    // Another admin can.
    t.addUser('admin2@x.ca', 'admin');
    const admin2 = await t.login('admin2@x.ca');
    expect((await admin2.post(`/api/pilots/${own}/offboard`, { reason: 'Stopped flying' })).status).toBe(200);
    expect((t.db.prepare('SELECT status FROM users WHERE id = ?').get(adminId) as { status: string }).status).toBe('disabled');
    // Nor can a chief pilot turn that admin's account back on by reinstating the binder.
    expect((await chief.post(`/api/pilots/${own}/reinstate`, {})).status).toBe(403);
    expect((t.db.prepare('SELECT status FROM users WHERE id = ?').get(adminId) as { status: string }).status).toBe('disabled');
    // An ordinary pilot is offboarded as before.
    expect((await admin2.post(`/api/pilots/${p.pid}/offboard`, { reason: 'Left' })).status).toBe(200);
  });
});

describe('putting a training item back from a backup', () => {
  it('keeps who files it (the recover screen does not send it)', async () => {
    const { ppc } = await setup();
    const admin = await t.login('admin@x.ca');
    const cur = (await admin.get('/api/training')).body.find((i: any) => i.id === ppc);
    expect(cur.suppliedBy).toBe('office');
    const body = { name: cur.name, sectionId: cur.section_id, rule: cur.rule, months: cur.months, strict: cur.strict, essential: cur.essential, personal: cur.personal, active: cur.active,
      manualRef: cur.manual_ref, notes: 'changed back', anyTags: cur.anyTags, allTags: cur.allTags, alternates: cur.alternates };
    expect((await admin.put(`/api/training/${ppc}`, body)).status).toBe(200);
    expect((await admin.get('/api/training')).body.find((i: any) => i.id === ppc)).toMatchObject({ notes: 'changed back', suppliedBy: 'office' });
    // Sent as "automatic", it is cleared.
    expect((await admin.put(`/api/training/${ppc}`, { ...body, suppliedBy: null })).status).toBe(200);
    expect((await admin.get('/api/training')).body.find((i: any) => i.id === ppc).suppliedBy).toBeNull();
  });
});
