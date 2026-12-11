import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp, pdfBytes } from './helpers/app.js';
import { collectSecurityAlerts } from '../src/lib/securityAlerts.js';
import { updateSettings } from '../src/lib/settings.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

describe('the binder as a book (flip-through view)', () => {
  async function setup() {
    t.addUser('admin@x.ca', 'admin'); t.addUser('admin2@x.ca', 'admin');
    t.addUser('tc@x.ca', 'training_captain', 'BE20'); t.addUser('tc550@x.ca', 'training_captain', 'C550'); t.addUser('aud@x.ca', 'auditor');
    const ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
    const med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain'], personal: true });
    const crm = t.addItem('CRM', { section: '15', any: ['BE20 Captain'] });
    const p = t.addPilot('Pat Example', ['BE20 Captain']);
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x'), (?, ?, 'active', 'x'), (?, ?, 'active', 'x')").run(p.pid, ppc, p.pid, med, p.pid, crm);
    const admin = await t.login('admin@x.ca');
    const admin2 = await t.login('admin2@x.ca');
    // Two versions of the PPC (each with its document) and a medical; CRM is never done.
    const file = async (itemId: number, completedOn: string, extra: Record<string, unknown> = {}) => {
      const up = await admin.upload(`/api/pilots/${p.pid}/documents`, pdfBytes(), 'scan.pdf', { itemId: String(itemId) });
      const r = await admin.post('/api/records', { pilotId: p.pid, itemId, completedOn, documentId: up.body.id, ...extra });
      expect((await admin2.post(`/api/records/${r.body.id}/decide`, { approve: true })).status).toBe(200);
      return up.body.id as number;
    };
    const ppcOld = await file(ppc, '2025-11-10');
    const ppcNew = await file(ppc, '2026-11-12');
    const medDoc = await file(med, '2026-06-01', { documentExpiry: '2027-06-30' });
    // A letter filed to a section without a record.
    const loose = (await admin.upload(`/api/pilots/${p.pid}/documents`, pdfBytes(), 'letter.pdf', { sectionId: String(t.db.prepare("SELECT id FROM sections WHERE num = '15'").pluck().get()) })).body.id as number;
    return { p, ppc, med, crm, admin, ppcOld, ppcNew, medDoc, loose };
  }

  it('lays out cover, sections, the latest document of each item and missing items, and logs the opening', async () => {
    const s = await setup();
    const b = await s.admin.get(`/api/pilots/${s.p.pid}/book`);
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ name: 'Pat Example', fleets: ['BE20'], documents: 3 });
    expect(b.body.counts.missing).toBe(1);
    const items = Object.fromEntries(b.body.sections.flatMap((x: any) => x.items).map((i: any) => [i.name, i]));
    // Only the latest PPC is in the binder; the earlier one is kept on file as history, counted but not shown.
    expect(items['BE20 PPC'].documents.map((d: any) => [d.id, d.current, d.version])).toEqual([[s.ppcNew, true, 2]]);
    expect(items['BE20 PPC'].earlier).toBe(1);
    expect(t.db.prepare('SELECT status FROM records WHERE document_id = ?').pluck().get(s.ppcOld)).toBe('superseded');
    expect((await s.admin.get(`/api/pilots/${s.p.pid}/items/${s.ppc}/history`)).body.map((h: any) => h.documentId ?? h.document_id)).toContain(s.ppcOld);
    expect(items['Medical certificate'].documents.map((d: any) => d.id)).toEqual([s.medDoc]);
    expect(items['CRM']).toMatchObject({ status: 'missing', documents: [] });
    expect(b.body.other.map((d: any) => d.id)).toEqual([s.loose]);
    const log = t.db.prepare("SELECT actor_id, entity_id, detail FROM audit_log WHERE action = 'binder.flipped'").all() as any[];
    expect(log).toHaveLength(1);
    expect(log[0].entity_id).toBe(String(s.p.pid));
    expect(JSON.parse(log[0].detail)).toEqual({ documents: 3 });
  });

  it('does not show an older document when the latest record was filed without one', async () => {
    const s = await setup();
    const r = await s.admin.post('/api/records', { pilotId: s.p.pid, itemId: s.ppc, completedOn: '2026-12-01' });
    expect((await (await t.login('admin2@x.ca')).post(`/api/records/${r.body.id}/decide`, { approve: true })).status).toBe(200);
    const b = await s.admin.get(`/api/pilots/${s.p.pid}/book`);
    const ppc = b.body.sections.flatMap((x: any) => x.items).find((i: any) => i.name === 'BE20 PPC');
    expect(ppc).toMatchObject({ completedOn: '2026-12-01', documents: [], earlier: 2 });
  });

  it('shows each person only what they may open: captains their fleet without medicals, pilots their own personal documents only', async () => {
    const s = await setup();
    const tc = await t.login('tc@x.ca');
    const b = await tc.get(`/api/pilots/${s.p.pid}/book`);
    expect(b.status).toBe(200);
    const names = b.body.sections.flatMap((x: any) => x.items.map((i: any) => i.name));
    expect(names).toContain('BE20 PPC');
    expect(names).not.toContain('Medical certificate');
    expect(b.body.other).toEqual([]); // the letter was uploaded by the admin
    expect(b.body.base).toBeNull();   // no personal details for captains
    expect((await (await t.login('tc550@x.ca')).get(`/api/pilots/${s.p.pid}/book`)).status).toBe(403);
    expect((await (await t.login('aud@x.ca')).get(`/api/pilots/${s.p.pid}/book`)).status).toBe(200);
    const pilot = await t.login(s.p.email);
    // Pilots see only how current they are (the default): no book, no documents.
    expect((await pilot.get(`/api/pilots/${s.p.pid}/book`)).status).toBe(403);
    expect((await pilot.get(`/api/documents/${s.medDoc}`)).status).toBe(403);
    // With that off, a pilot leafs through their own binder, with only their own personal documents in it.
    updateSettings(t.db, { pilotsCurrencyOnly: false });
    const own = await pilot.get(`/api/pilots/${s.p.pid}/book`);
    expect(own.status).toBe(200);
    const ownDocs = own.body.sections.flatMap((x: any) => x.items.map((i: any) => [i.name, i.documents.length]));
    expect(Object.fromEntries(ownDocs)).toMatchObject({ 'BE20 PPC': 0, 'Medical certificate': 1 });
    expect(own.body.other).toEqual([]); // the letter was uploaded by the admin
  });

  it('counts a binder leafed through as one in the security alert, only after it was really opened as a book', async () => {
    const s = await setup();
    collectSecurityAlerts(t.db); // first run starts from now
    const docs = [s.ppcNew, s.ppcOld, s.medDoc, s.loose];
    // Asking with ?via=book without opening the book first is logged as an ordinary view.
    expect((await s.admin.get(`/api/documents/${s.ppcNew}?via=book`)).status).toBe(200);
    const last = () => JSON.parse((t.db.prepare("SELECT detail FROM audit_log WHERE action = 'document.viewed' ORDER BY id DESC LIMIT 1").get() as any).detail);
    expect(last().via).toBeUndefined();
    await s.admin.get(`/api/pilots/${s.p.pid}/book`);
    for (let i = 0; i < 15; i++) for (const d of docs) expect((await s.admin.get(`/api/documents/${d}?via=book`)).status).toBe(200);
    expect(last().via).toBe('book');
    // 60 page fetches from one binder plus one ordinary view: below the threshold of 40.
    expect(collectSecurityAlerts(t.db).alerts.join('\n')).not.toMatch(/admin opened/);
    // Documents opened one by one still count each.
    for (let i = 0; i < 40; i++) await s.admin.get(`/api/documents/${s.ppcOld}`);
    expect(collectSecurityAlerts(t.db).alerts.join('\n')).toMatch(/admin opened 40 documents/);
  });

  it('serves documents whose names have accents or dashes (the header used to fail with a server error)', async () => {
    const s = await setup();
    const up = await s.admin.upload(`/api/pilots/${s.p.pid}/documents`, pdfBytes(), 'Médical — Bélanger 2026.pdf', { itemId: String(s.med) });
    expect(up.status).toBe(200);
    const r = await s.admin.get(`/api/documents/${up.body.id}?via=book`);
    expect(r.status).toBe(200);
    expect(r.raw.headers['content-disposition']).toBe(`inline; filename="Medical _ Belanger 2026.pdf"; filename*=UTF-8''M%C3%A9dical%20%E2%80%94%20B%C3%A9langer%202026.pdf`);
  });
});
