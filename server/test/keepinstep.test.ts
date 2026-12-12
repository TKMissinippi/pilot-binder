// Keep in step: pilots' AeroStudies accounts and their licence, medical and passport dates, from a preview an admin
// ticks. AeroStudies is the in-memory stand-in (helpers/fakeAero.ts); the request shapes are checked against a fake
// fetch at the end.
import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { fakeAero } from './helpers/fakeAero.js';
import { createRecord, decideRecord } from '../src/lib/records.js';
import { setAeroAdapter } from '../src/integrations/aerostudies/routes.js';
import { fillKnown, readDocTypes, readDocument, httpAdapter, loadAeroConfig } from '../src/integrations/aerostudies/adapter.js';
import { splitName, suggestType } from '../src/integrations/aerostudies/keepInStep.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T | null = null;
afterEach(async () => { await t?.close(); t = null; });
const A = '/api/integrations/aerostudies';

async function ready() {
  t = await testApp();
  const aero = fakeAero();
  setAeroAdapter(t.ctx, aero);
  const adminId = t.addUser('admin@x.ca', 'admin');
  t.addUser('chief@x.ca', 'chief_pilot');
  t.addUser('second@x.ca', 'admin');
  const ann = t.addPilot('Ann Able', ['BE20 Captain'], 'ann@x.ca');
  const bob = t.addPilot('Bob Baker', ['BE20 Captain'], 'bob@x.ca');
  // Ann is already in AeroStudies (matched by e-mail on the first sync); Bob is not.
  aero.accounts.set('77', { email: 'ann@x.ca', firstName: 'Ann', lastName: 'Able', suspended: false });
  const licence = t.addItem('Pilot Licence', { section: '25', rule: 'document' });
  t.db.prepare("UPDATE training_items SET kind_id = (SELECT id FROM item_kinds WHERE key = 'licence') WHERE id = ?").run(licence);
  const admin = await t.login('admin@x.ca');
  await admin.post(`${A}/register`);
  const { url } = (await admin.post(`${A}/approve`)).body as { url: string };
  await admin.get(`${A}/callback?code=good-code&state=${new URL(url).searchParams.get('state')}`);
  await admin.post(`${A}/sync`);
  const approved = (pilotId: number, completedOn: string, expires: string) => {
    const r = createRecord(t!.db, t!.ctx.key, { pilotId, itemId: licence, completedOn, documentExpiry: expires }, adminId);
    decideRecord(t!.db, r.id, adminId, true, 'test', { imported: true });
    return r.id;
  };
  return { t, aero, ann, bob, licence, admin, adminId, approved };
}
const ids = (b: any) => b.changes.map((x: any) => x.id).sort();

describe('Keep in step: accounts', () => {
  it('previews without writing, then makes only what was ticked, and never the same account twice', async () => {
    const { t, aero, ann, bob, admin } = await ready();
    const chief = await t.login('chief@x.ca');
    expect((await chief.get(`${A}/step`)).status).toBe(403);
    expect((await chief.post(`${A}/step/apply`, { ids: [`create:${bob.pid}`] })).status).toBe(403);

    const before = aero.calls.length;
    const p = (await admin.get(`${A}/step`)).body;
    expect(p.changes).toMatchObject([{ id: `create:${bob.pid}`, kind: 'create', pilot: 'Bob Baker', ticked: true, to: 'Bob Baker, bob@x.ca' }]);
    expect(p.changes[0].p).toBeUndefined(); // internals stay on the server
    expect(aero.calls.slice(before).filter((c) => /create|update|suspend|assign/i.test(c))).toEqual([]);
    expect(aero.accounts.size).toBe(1);

    // Someone makes Bob's account in Ascent between the preview and Apply: it is linked, not made again.
    aero.accounts.set('88', { email: 'BOB@x.ca', firstName: 'Bob', lastName: 'Baker', suspended: false });
    const r = (await admin.post(`${A}/step/apply`, { ids: [`create:${bob.pid}`] })).body;
    expect(r.results).toEqual([{ id: `create:${bob.pid}`, ok: true, text: 'AeroStudies already had bob@x.ca: linked to it, nothing new made.' }]);
    expect(aero.calls.filter((c) => c.startsWith('createPerson'))).toEqual([]);
    expect(aero.accounts.size).toBe(2);
    expect(t.db.prepare('SELECT pilot_id, matched_by FROM lms_people WHERE lms_user_id = ?').get('88')).toEqual({ pilot_id: bob.pid, matched_by: 'manual' });
    expect((await admin.get(`${A}/step`)).body.changes).toEqual([]);
    expect(ann.pid).toBeGreaterThan(0);
    expect(t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'aerostudies.account_linked'").get()).toEqual({ n: 1 });
  });

  it('creates the account when AeroStudies has nobody with that e-mail; pilots with no e-mail or one name are listed, not made', async () => {
    const { t, aero, bob, admin } = await ready();
    t.addPilot('Cher', [], 'cher@x.ca');
    const dan = t.addPilot('Dan Dee', [], 'dan@x.ca');
    t.db.prepare('UPDATE pilots SET user_id = NULL WHERE id = ?').run(dan.pid);
    const p = (await admin.get(`${A}/step`)).body;
    expect(ids(p)).toEqual([`create:${bob.pid}`]);
    expect(p.notes.map((n: any) => `${n.pilot}: ${n.text}`)).toEqual(expect.arrayContaining([expect.stringMatching(/^Cher: PTR has one name/), expect.stringMatching(/^Dan Dee: No e-mail in PTR/)]));
    const r = (await admin.post(`${A}/step/apply`, { ids: [`create:${bob.pid}`] })).body;
    expect(r.results[0]).toMatchObject({ ok: true, text: 'Account made for bob@x.ca.' });
    expect([...aero.accounts.values()].find((a) => a.email === 'bob@x.ca')).toMatchObject({ firstName: 'Bob', lastName: 'Baker' });
    // Pressed twice (an old page): nothing more is made.
    const again = (await admin.post(`${A}/step/apply`, { ids: [`create:${bob.pid}`] })).body;
    expect(again.results).toEqual([{ id: `create:${bob.pid}`, ok: true, text: 'Nothing to do any more: it is already the same in both.' }]);
    expect(aero.calls.filter((c) => c.startsWith('createPerson'))).toHaveLength(1);
  });

  it('suspends an offboarded pilot, takes off only its own suspension on reinstating, and never archives', async () => {
    const { t, aero, ann, bob, admin } = await ready();
    expect((await admin.post(`/api/pilots/${ann.pid}/offboard`, { reason: 'Left the company' })).status).toBe(200);
    await admin.post(`${A}/sync`); // the e-mail match ends for an offboarded pilot
    const p = (await admin.get(`${A}/step`)).body;
    expect(p.changes.find((x: any) => x.pilotId === ann.pid)).toMatchObject({ id: `suspend:${ann.pid}`, ticked: true, from: 'ann@x.ca' });
    await admin.post(`${A}/step/apply`, { ids: [`suspend:${ann.pid}`] });
    expect(aero.accounts.get('77')!.suspended).toBe(true);
    expect((await admin.get(`${A}/step`)).body.changes.find((x: any) => x.pilotId === ann.pid)).toBeUndefined();

    await admin.post(`/api/pilots/${ann.pid}/reinstate`);
    const back = (await admin.get(`${A}/step`)).body;
    expect(back.changes.find((x: any) => x.pilotId === ann.pid)).toMatchObject({ id: `unsuspend:${ann.pid}`, ticked: true });
    await admin.post(`${A}/step/apply`, { ids: [`unsuspend:${ann.pid}`] });
    expect(aero.accounts.get('77')!.suspended).toBe(false);
    expect((await admin.get(`${A}/step`)).body.changes.find((x: any) => x.pilotId === ann.pid)).toBeUndefined();
    expect(aero.calls.some((c) => /archive|delete/i.test(c))).toBe(false);
    expect(bob.pid).toBeGreaterThan(0);
  });

  it('offers a new sign-in e-mail and a name change unticked, and makes them only when ticked', async () => {
    const { t, aero, ann, admin } = await ready();
    t.db.prepare("UPDATE users SET email = 'ann.able@missinippiair.ca' WHERE email = 'ann@x.ca'").run();
    t.db.prepare("UPDATE lms_people SET pilot_id = ?, matched_by = 'manual' WHERE lms_user_id = '77'").run(ann.pid);
    t.db.prepare("UPDATE pilots SET name = 'Ann B. Able' WHERE id = ?").run(ann.pid);
    const p = (await admin.get(`${A}/step`)).body;
    expect(p.changes.filter((x: any) => x.pilotId === ann.pid)).toMatchObject([
      { id: `email:${ann.pid}`, ticked: false, from: 'ann@x.ca', to: 'ann.able@missinippiair.ca' },
      { id: `name:${ann.pid}`, ticked: false, from: 'Ann Able', to: 'Ann B. Able' },
    ]);
    await admin.post(`${A}/step/apply`, { ids: [`email:${ann.pid}`] });
    expect(aero.accounts.get('77')).toMatchObject({ email: 'ann.able@missinippiair.ca', firstName: 'Ann', lastName: 'Able' });
    expect(ids((await admin.get(`${A}/step`)).body).filter((x: string) => x.endsWith(`:${ann.pid}`))).toEqual([`name:${ann.pid}`]);
  });
});

describe('Keep in step: licences, medicals and passports', () => {
  it('links an item to a document type (made in AeroStudies if needed) and puts the approved dates on it', async () => {
    const { t, aero, ann, licence, admin, approved } = await ready();
    aero.docTypes = [{ id: '4', name: 'Medical Certificate - Class 1' }, { id: '1638', name: 'Pilot licence' }];
    const first = (await admin.get(`${A}/step`)).body;
    expect(first.items.find((i: any) => i.id === licence)).toMatchObject({ documentId: null, suggested: { id: '1638', name: 'Pilot licence' } });
    expect((await admin.put(`${A}/step/items/${licence}`, { documentId: '999' })).status).toBe(404);
    expect((await admin.put(`${A}/step/items/${licence}`, { documentId: '1638' })).status).toBe(200);

    const rec = approved(ann.pid, '2024-03-01', '2029-03-01');
    const p = (await admin.get(`${A}/step`)).body;
    expect(p.changes.find((x: any) => x.itemId === licence)).toMatchObject({ id: `doc_add:${ann.pid}:${licence}`, ticked: true, to: 'issued Mar 1, 2024, expires Mar 1, 2029' });
    const r = (await admin.post(`${A}/step/apply`, { ids: [`doc_add:${ann.pid}:${licence}`] })).body;
    expect(r.results[0]).toMatchObject({ ok: true, text: 'AeroStudies now shows Pilot Licence issued Mar 1, 2024, expires Mar 1, 2029.' });
    expect(aero.documents).toMatchObject([{ userId: '77', documentId: '1638', issued: '2024-03-01', expires: '2029-03-01' }]);
    expect(t.db.prepare('SELECT record_id FROM lms_doc_sent WHERE pilot_id = ?').get(ann.pid)).toEqual({ record_id: rec });
    expect((await admin.get(`${A}/step`)).body.changes.filter((x: any) => x.itemId)).toEqual([]);

    // A new type, made once: pressed again, the one of the same name is used.
    const med = t.addItem('Medical Certificate Cat 3', { section: '25', rule: 'medical' });
    t.db.prepare("UPDATE training_items SET kind_id = (SELECT id FROM item_kinds WHERE key = 'medical') WHERE id = ?").run(med);
    const made = (await admin.post(`${A}/step/items/${med}/create`)).body;
    expect(made).toMatchObject({ ok: true, name: 'Medical Certificate Cat 3' });
    expect((await admin.post(`${A}/step/items/${med}/create`)).body.documentId).toBe(made.documentId);
    expect(aero.calls.filter((c) => c.startsWith('createDocType'))).toHaveLength(1);
    // Company training is not a document: it cannot be linked.
    const crm = t.addItem('CRM', { section: '15' });
    expect((await admin.put(`${A}/step/items/${crm}`, { documentId: '4' })).status).toBe(404);
  });

  it('the binder wins a disagreement; a newer document in AeroStudies waits in the approval queue, once', async () => {
    const { t, aero, ann, licence, admin, approved } = await ready();
    aero.docTypes = [{ id: '1638', name: 'Pilot licence' }];
    await admin.put(`${A}/step/items/${licence}`, { documentId: '1638' });
    approved(ann.pid, '2024-03-01', '2029-03-01');

    // Older (or just different) in AeroStudies: corrected to the binder's.
    aero.documents.push({ assignmentId: '20335', userId: '77', documentId: '1638', issued: '2019-03-01', expires: '2024-03-01', active: true });
    const docs = (b: any) => b.changes.filter((x: any) => x.itemId);
    let p = (await admin.get(`${A}/step`)).body;
    expect(docs(p)).toMatchObject([{ id: `doc_update:${ann.pid}:${licence}`, from: 'issued Mar 1, 2019, expires Mar 1, 2024', to: 'issued Mar 1, 2024, expires Mar 1, 2029', ticked: true }]);
    await admin.post(`${A}/step/apply`, { ids: [`doc_update:${ann.pid}:${licence}`] });
    expect(aero.documents[0]).toMatchObject({ issued: '2024-03-01', expires: '2029-03-01' });

    // Renewed in AeroStudies: never copied over the binder. It goes into the approval queue, in the pilot's name.
    aero.documents[0].issued = '2026-11-01'; aero.documents[0].expires = '2031-11-01';
    p = (await admin.get(`${A}/step`)).body;
    expect(docs(p)).toMatchObject([{ id: `doc_in:${ann.pid}:${licence}`, kind: 'doc_in', from: 'PTR: issued Mar 1, 2024, expires Mar 1, 2029', to: 'AeroStudies: issued Nov 1, 2026, expires Nov 1, 2031', ticked: true }]);
    const r = (await admin.post(`${A}/step/apply`, { ids: [`doc_in:${ann.pid}:${licence}`] })).body;
    expect(r.results[0]).toMatchObject({ ok: true, text: 'In the approval queue, would expire Nov 1, 2031.' });
    const rec = t.db.prepare("SELECT r.id, r.status, r.source, r.completed_on, r.expires_on, u.email FROM records r JOIN users u ON u.id = r.entered_by WHERE r.pilot_id = ? AND r.status = 'pending'").get(ann.pid) as any;
    expect(rec).toMatchObject({ status: 'pending', source: 'aerostudies', completed_on: '2026-11-01', expires_on: '2031-11-01', email: 'ann@x.ca' });
    expect(t.db.prepare("SELECT expires_on FROM records WHERE pilot_id = ? AND status = 'approved'").get(ann.pid)).toEqual({ expires_on: '2029-03-01' });
    // While it waits, nothing is offered: not again, and not the old dates over AeroStudies' new ones.
    expect(docs((await admin.get(`${A}/step`)).body)).toEqual([]);

    // Sent back by an approver: the binder's dates stand, and are put on AeroStudies.
    const second = await t.login('second@x.ca');
    expect((await second.post(`/api/records/${rec.id}/decide`, { approve: false, note: 'Not the licence on file' })).status).toBe(200);
    p = (await admin.get(`${A}/step`)).body;
    expect(docs(p)).toMatchObject([{ id: `doc_update:${ann.pid}:${licence}`, to: 'issued Mar 1, 2024, expires Mar 1, 2029' }]);
    expect(docs(p)[0].why).toMatch(/sent back/);
  });

  it('approved from AeroStudies, both sides agree; a write AeroStudies says yes to but does not keep is reported', async () => {
    const { t, aero, ann, licence, admin, approved } = await ready();
    aero.docTypes = [{ id: '1638', name: 'Pilot licence' }];
    await admin.put(`${A}/step/items/${licence}`, { documentId: '1638' });
    aero.documents.push({ assignmentId: '20335', userId: '77', documentId: '1638', issued: '2026-11-01', expires: '2031-11-01', active: true });
    await admin.post(`${A}/step/apply`, { ids: [`doc_in:${ann.pid}:${licence}`] });
    const rec = t.db.prepare("SELECT id FROM records WHERE pilot_id = ? AND status = 'pending'").get(ann.pid) as { id: number };
    const second = await t.login('second@x.ca');
    expect((await second.post(`/api/records/${rec.id}/decide`, { approve: true })).status).toBe(200);
    expect((await admin.get(`${A}/step`)).body.changes.filter((x: any) => x.itemId)).toEqual([]);

    // An inactive (old) document is not compared; a write that does not land is a failure, in plain words.
    aero.documents[0].active = false;
    aero.dropDocWrites = true;
    const r = (await admin.post(`${A}/step/apply`, { ids: [`doc_add:${ann.pid}:${licence}`] })).body;
    expect(r.results[0].ok).toBe(false);
    expect(r.results[0].text).toMatch(/AeroStudies said yes, but does not show those dates/);
    expect(t.db.prepare('SELECT COUNT(*) n FROM lms_doc_sent').get()).toEqual({ n: 0 });
    expect(approved).toBeTypeOf('function');
  });
});

describe('Keep in step by itself', () => {
  it('is off until switched on; then makes only the changes ticked by itself, at most every 15 minutes', async () => {
    const { t, aero, ann, bob, admin } = await ready();
    t.db.prepare("UPDATE users SET email = 'ann.able@missinippiair.ca' WHERE email = 'ann@x.ca'").run();
    t.db.prepare("UPDATE lms_people SET pilot_id = ?, matched_by = 'manual' WHERE lms_user_id = '77'").run(ann.pid);
    await admin.post(`${A}/sync`);
    expect(aero.calls.filter((c) => c.startsWith('createPerson'))).toEqual([]);

    expect((await admin.patch(`${A}/settings`, { keepInStep: true })).status).toBe(200);
    expect((await admin.get(A)).body.connection.keepInStep).toBe(true);
    await admin.post(`${A}/sync`);
    expect(aero.calls.filter((c) => c.startsWith('createPerson'))).toEqual(['createPerson bob@x.ca']);
    // The e-mail change is never made by itself.
    expect(aero.accounts.get('77')!.email).toBe('ann@x.ca');
    const step = (await admin.get(`${A}/step`)).body;
    expect(step.stepNote).toBe('1 of 1 change made.');
    expect(ids(step)).toEqual([`email:${ann.pid}`]);
    await admin.post(`${A}/sync`);
    expect(aero.calls.filter((c) => c.startsWith('findPerson'))).toHaveLength(1);
    expect(bob.pid).toBeGreaterThan(0);
  });
});

describe('Keep in step: reading and asking AeroStudies', () => {
  it('reads its document types and documents as its guide shows them', () => {
    expect(readDocTypes({ status: 'success', data: { 4: 'Medical Certificate - Class 1', 468: 'Passport' } })).toEqual([{ id: '4', name: 'Medical Certificate - Class 1' }, { id: '468', name: 'Passport' }]);
    expect(readDocument({ LicenseAndEndorsement: { courseID: 7120, userID: 38576, active: 0, date_expiry: '2019-04-01 00:00:00', expiration_date: '2019-04-01 00:00:00', date_issued: '2014-04-01 00:00:00', documentID: 588 }, DocumentName: { documentID: 588, document_name: 'TDG Certificate' } }))
      .toEqual({ assignmentId: '7120', documentId: '588', name: 'TDG Certificate', issued: '2014-04-01', expires: '2019-04-01', active: false });
    expect(readDocument({ LicenseAndEndorsement: { courseID: 1, documentID: 2, date_issued: '0000-00-00 00:00:00', date_expiry: null } })).toMatchObject({ issued: null, expires: null, active: true });
  });

  it('fills in a field AeroStudies says is missing, under its own name', () => {
    expect(fillKnown({ userId: 5 }, ['LicenseAndEndorsement.userID', 'documentId', 'password'], { userid: 5, documentid: 9 })).toEqual({ userId: 5, LicenseAndEndorsement: { userID: 5 }, documentId: 9 });
    expect(fillKnown({ userId: 5 }, ['password'], { userid: 5 })).toBeNull();
  });

  it('names and suggestions', () => {
    expect(splitName('Avery J. Matched')).toEqual({ firstName: 'Avery J.', lastName: 'Matched' });
    expect(splitName('Cher')).toBeNull();
    expect(suggestType('Medical Certificate Cat 1', [{ id: '4', name: 'Medical Certificate - Class 1' }, { id: '5', name: 'Passport' }])).toEqual({ id: '4', name: 'Medical Certificate - Class 1' });
    expect(suggestType('Restricted Operator Certificate', [{ id: '5', name: 'Passport' }])).toBeNull();
  });

  it('over HTTPS: sends both shapes, fills a missing field once, and never reads a refusal as done', async () => {
    const sent: { url: string; body: any }[] = [];
    const answers: any[] = [
      { 'User.password': ['The user.password field is required.'] },                         // create: refused, no status
      { status: 'success', data: [{ LicenseAndEndorsement: { courseID: 1, documentID: 4 } }] }, // listAssigned
      { 'LicenseAndEndorsement.dateIssued': ['The date issued field is required.'] },           // assign: a field it names
      { status: 'success', data: { LicenseAndEndorsement: { courseID: 20335, documentID: 4, userID: 7 } } },
    ];
    const fetchFn = (async (url: string, init: any) => {
      sent.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify(answers.shift()), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const a = httpAdapter({ ...loadAeroConfig(), retryWaitMs: 1 }, fetchFn);
    const tok = { accessToken: 'x' };
    await expect(a.directory.createPerson(tok, { email: 'b@x.ca', firstName: 'Bob', lastName: 'Baker' })).rejects.toThrow(/password field is required/);
    expect(sent[0]).toMatchObject({ url: 'https://api.aerostudies.com/api/users/create', body: { email: 'b@x.ca', firstName: 'Bob', User: { email: 'b@x.ca' }, UserProfile: { first_name: 'Bob', last_name: 'Baker' } } });
    expect(await a.directory.listDocuments(tok, '7')).toMatchObject([{ assignmentId: '1', documentId: '4' }]);
    expect(await a.directory.assignDocument(tok, '7', '4', { issued: '2024-03-01', expires: '2029-03-01' })).toBe('20335');
    expect(sent[2].body).toMatchObject({ userId: 7, documentId: 4, date_expiry: '2029-03-01', LicenseAndEndorsement: { userID: 7, documentID: 4, date_issued: '2024-03-01' } });
    expect(sent[3].body.LicenseAndEndorsement.dateIssued).toBe('2024-03-01');
    expect(sent).toHaveLength(4);
  });
});
