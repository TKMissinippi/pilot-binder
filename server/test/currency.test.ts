// "Pilots see only how current they are" (Admin settings, on by default): of their binder, a pilot sees each item's
// status and dates. They keep their own personal details, send documents to the approval queue and sign forms they
// are asked to, and open nothing that is filed: no documents, no records with their notes and history. Enforced on
// the server.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp, pdfBytes } from './helpers/app.js';
import { updateSettings, getSettings } from '../src/lib/settings.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

async function setup() {
  const med = t.addItem('Medical certificate', { section: '01', rule: 'document', any: ['BE20'], personal: true });
  const ppc = t.addItem('BE20 PPC', { section: '15', months: 12, any: ['BE20'] });
  const cpr = t.addItem('CPR / First Aid', { section: '02', months: 36, any: ['BE20'] });
  const p = t.addPilot('Pat Pilot', ['BE20']);
  for (const i of [med, ppc, cpr]) t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, i);
  t.addUser('a@x.ca', 'admin');
  t.addUser('tc@x.ca', 'training_captain', 'BE20');
  t.addUser('chief@x.ca', 'chief_pilot');
  t.addUser('aud@x.ca', 'auditor');
  const admin = await t.login('a@x.ca');
  const pilot = await t.login(p.email);
  // The pilot sends their medical; the admin approves it. The office files the PPC with its document.
  const sent = await pilot.upload('/api/my/submit', pdfBytes(), 'medical.pdf', { itemId: String(med), documentExpiry: '2027-06-01' });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  expect((await admin.post(`/api/records/${sent.body.recordId}/decide`, { approve: true })).status).toBe(200);
  const medDoc = (t.db.prepare('SELECT document_id FROM records WHERE id = ?').get(sent.body.recordId) as { document_id: number }).document_id;
  const up = await admin.upload(`/api/pilots/${p.pid}/documents`, pdfBytes(), 'ppc.pdf', { itemId: String(ppc) });
  const rec = await admin.post('/api/records', { pilotId: p.pid, itemId: ppc, completedOn: '2026-11-20', documentId: up.body.id, note: 'Steep turns marginal' });
  expect(rec.status, JSON.stringify(rec.body)).toBe(200);
  await (await t.login('chief@x.ca')).post(`/api/records/${rec.body.id}/decide`, { approve: true });
  await admin.patch(`/api/pilots/${p.pid}/profile`, { phone: '204-555-0100', passportNumber: 'AB123456' });
  return { med, ppc, cpr, p, admin, pilot, medDoc, ppcDoc: up.body.id as number };
}

describe('pilots see only how current they are', () => {
  it('is on unless an admin turns it off', () => {
    expect(getSettings(t.db).pilotsCurrencyOnly).toBe(true);
  });

  it('shows the pilot each item with its status and dates, and nothing filed', async () => {
    const s = await setup();
    const me = (await s.pilot.get('/api/me')).body;
    expect(me.settings.currencyOnly).toBe(true);
    const b = (await s.pilot.get('/api/my/binder')).body;
    expect(b.currencyOnly).toBe(true);
    const by = Object.fromEntries(b.items.map((i: any) => [i.name, i]));
    expect(by['Medical certificate']).toMatchObject({ status: expect.any(String), expiresOn: '2027-06-01', documentId: null });
    expect(by['BE20 PPC']).toMatchObject({ completedOn: '2026-11-20', expiresOn: expect.any(String), documentId: null });
    expect(by['CPR / First Aid']).toMatchObject({ status: 'missing', documentId: null });
    expect(JSON.stringify(b)).not.toMatch(/Steep turns/);

    // Documents, the book, the binder itself, record history and forms: refused on the server.
    for (const url of [`/api/documents/${s.medDoc}`, `/api/documents/${s.ppcDoc}`, `/api/documents/${s.medDoc}?download=1`,
      `/api/pilots/${s.p.pid}`, `/api/pilots/${s.p.pid}/book`, `/api/pilots/${s.p.pid}/items/${s.med}/history`, `/api/pilots/${s.p.pid}/forms`,
      `/api/pilots/${s.p.pid}/audit-pack.pdf`, '/api/documents/search?q=medical', '/api/currency', '/api/pilots']) {
      expect((await s.pilot.get(url)).status, url).toBe(403);
    }
    // Their own personal details stay theirs: they see them and change them (date of birth still waits for approval).
    expect((await s.pilot.get('/api/my/profile')).body).toMatchObject({ passportNumber: 'AB123456', phone: '204-555-0100' });
    expect((await s.pilot.patch('/api/my/profile', { phone: '204-555-0199', dob: '1980-01-01' })).body).toMatchObject({ saved: ['phone'], waitingForApproval: ['dob'] });
  });

  it('still lets the pilot send a document to the approval queue and follow what happened to it', async () => {
    const s = await setup();
    const r = await s.pilot.upload('/api/my/submit', pdfBytes(), 'cpr.pdf', { itemId: String(s.cpr), completedOn: '2026-11-20' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'pending', expiresOn: expect.any(String) });
    expect((await s.pilot.post('/api/my/preview', { itemId: s.cpr, completedOn: '2026-11-20' })).status).toBe(200);
    const subs = (await s.pilot.get('/api/my/submissions')).body;
    expect(subs.map((x: any) => [x.item, x.status])).toContainEqual(['CPR / First Aid', 'pending']);
    // What they just sent is not theirs to open again either.
    const doc = (t.db.prepare('SELECT document_id FROM records WHERE id = ?').get(r.body.recordId) as { document_id: number }).document_id;
    expect((await s.pilot.get(`/api/documents/${doc}`)).status).toBe(403);
    // Staff still see it in the approval queue, with the document.
    const q = (await s.admin.get('/api/approvals')).body.find((x: any) => x.id === r.body.recordId);
    expect(q).toMatchObject({ canSeeDocument: true, document_id: doc });
  });

  it('leaves staff as they were, and a training captain follows their own binder as a pilot does', async () => {
    const s = await setup();
    const chief = await t.login('chief@x.ca');
    const aud = await t.login('aud@x.ca');
    for (const c of [s.admin, chief, aud]) {
      expect((await c.get(`/api/pilots/${s.p.pid}`)).status).toBe(200);
      expect((await c.get(`/api/documents/${s.medDoc}`)).status).toBe(200);
    }
    expect((await s.admin.get(`/api/pilots/${s.p.pid}/profile`)).body.passportNumber).toBe('AB123456');
    const tc = await t.login('tc@x.ca');
    expect((await tc.get(`/api/documents/${s.ppcDoc}`)).status).toBe(200);

    // A pilot who is also a training captain: their fleet's pilots as before, their own binder as a pilot sees it.
    t.db.prepare("UPDATE users SET role = 'training_captain', fleet = 'BE20' WHERE id = ?").run(s.p.uid);
    t.db.prepare("INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, 'training_captain')").run(s.p.uid);
    const other = t.addPilot('Lee Other', ['BE20']);
    const tcPilot = await t.login(s.p.email);
    expect((await tcPilot.get('/api/pilots')).body.map((x: any) => x.name)).toEqual(['Lee Other']);
    expect((await tcPilot.get(`/api/pilots/${other.pid}`)).status).toBe(200);
    expect((await tcPilot.get(`/api/pilots/${s.p.pid}`)).status).toBe(403);
    expect((await tcPilot.get(`/api/documents/${s.medDoc}`)).status).toBe(403);
    expect((await tcPilot.get('/api/my/binder')).status).toBe(200);
  });

  it('turned off, the pilot opens the documents they send again', async () => {
    const s = await setup();
    updateSettings(t.db, { pilotsCurrencyOnly: false });
    expect((await s.pilot.get('/api/me')).body.settings.currencyOnly).toBe(false);
    expect((await s.pilot.get(`/api/documents/${s.medDoc}`)).status).toBe(200);
    expect((await s.pilot.get(`/api/documents/${s.ppcDoc}`)).status).toBe(403); // the office's still stays closed
    expect((await s.pilot.get('/api/my/profile')).body.passportNumber).toBe('AB123456');
    const b = (await s.pilot.get('/api/my/binder')).body;
    expect(b.items.find((i: any) => i.itemId === s.med).documentId).toBe(s.medDoc);
    // And back on: at once, no restart.
    updateSettings(t.db, { pilotsCurrencyOnly: true });
    expect((await s.pilot.get(`/api/documents/${s.medDoc}`)).status).toBe(403);
  });

  it('is an admin setting, and changing it is logged', async () => {
    const s = await setup();
    expect((await s.pilot.patch('/api/settings', { pilotsCurrencyOnly: false })).status).toBe(403);
    expect((await s.admin.patch('/api/settings', { pilotsCurrencyOnly: false })).status).toBe(200);
    expect(getSettings(t.db).pilotsCurrencyOnly).toBe(false);
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'settings.updated' ORDER BY id DESC LIMIT 1").get() as { detail: string };
    expect(log.detail).toContain('pilotsCurrencyOnly');
  });
});
