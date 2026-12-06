import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { testApp } from './helpers/app.js';
import { closeOcr, eachPdfPage } from '../src/lib/doctext.js';
import { separatorSheets, readPage, type ReadPage } from '../src/lib/backscan.js';
import { auditSentence, type AuditRow } from '../src/lib/auditText.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });
afterAll(async () => { await closeOcr(); });

describe('the company binder layout', () => {
  async function setup() {
    t.addUser('admin@x.ca', 'admin');
    t.addUser('chief@x.ca', 'chief_pilot');
    const med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain'], personal: true });
    const pass = t.addItem('Passport', { section: '01', rule: 'document', any: ['BE20 Captain'], personal: true });
    const lic = t.addItem('Licence', { section: '01', rule: 'document', any: ['BE20 Captain'] });
    const ppc = t.addItem('BE20 PPC', { section: '15', any: ['BE20 Captain'] });
    const crm = t.addItem('Annual CRM', { section: '15', any: ['BE20 Captain'] });
    const p = t.addPilot('Pat Example', ['BE20 Captain']);
    const q = t.addPilot('Sam Other', ['BE20 Captain']);
    for (const pid of [p.pid, q.pid]) for (const item of [med, pass, lic, ppc, crm])
      t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(pid, item);
    const sec = (num: string) => (t.db.prepare('SELECT id AS sid FROM sections WHERE num = ?').get(num) as { sid: number }).sid;
    return { med, pass, lic, ppc, crm, p, q, sec, admin: await t.login('admin@x.ca') };
  }
  const order = (layout: any) => layout.sections.map((s: any) => s.num);

  it('starts in the Training Master order: sections by number, items by name', async () => {
    const s = await setup();
    const r = await s.admin.get('/api/binder-layout');
    expect(r.status).toBe(200);
    expect(r.body.custom).toBe(false);
    expect(order(r.body).slice(0, 4)).toEqual(['01', '02', '03', '04']);
    expect(r.body.sections[0].items.map((i: any) => i.name)).toEqual(['Licence', 'Passport']);
    expect(r.body.sections[0].items[0]).toMatchObject({ pilots: 2 });
  });

  it('saves one order for every pilot, shown in the list view, the flip view, the phone app and the separator sheets', async () => {
    const s = await setup();
    const l = (await s.admin.get('/api/binder-layout')).body;
    // Aeromedical first, then 15, then the rest; Passport before Licence; CRM before the PPC.
    const first = [s.sec('03'), s.sec('15'), s.sec('01')];
    const sections = [...first, ...l.sections.map((x: any) => x.id).filter((id: number) => !first.includes(id))];
    const saved = await s.admin.put('/api/binder-layout', { sections, items: { [s.sec('01')]: [s.pass, s.lic], [s.sec('15')]: [s.crm, s.ppc] } });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ changed: true, layout: { custom: true } });

    for (const pid of [s.p.pid, s.q.pid]) {
      const b = (await s.admin.get(`/api/pilots/${pid}`)).body;
      expect(b.sections.map((x: any) => x.num)).toEqual(['03', '15', '01']);
      expect(b.sections[1].items.map((i: any) => i.name)).toEqual(['Annual CRM', 'BE20 PPC']);
      expect(b.sections[2].items.map((i: any) => i.name)).toEqual(['Passport', 'Licence']);
      const book = (await s.admin.get(`/api/pilots/${pid}/book`)).body;
      expect(book.sections.map((x: any) => x.num)).toEqual(['03', '15', '01']);
      expect(book.sections[2].items.map((i: any) => i.name)).toEqual(['Passport', 'Licence']);
    }
    // The phone app: its list is sorted by date, and pos gives the binder's order for choosing what a scan is.
    const me = await t.login(s.p.email);
    const mine = (await me.get('/api/my/binder')).body.items as any[];
    expect([...mine].sort((a, b) => a.pos - b.pos).map((i) => i.name)).toEqual(['Medical certificate', 'Annual CRM', 'BE20 PPC', 'Passport', 'Licence']);
    // Separator sheets come out in the same order as the binder.
    const pdf = await separatorSheets(t.db, { pilotId: s.p.pid, sectionIds: [s.sec('01'), s.sec('03'), s.sec('15')] });
    const found: ReadPage[] = [];
    await eachPdfPage(pdf, async (pg) => { found.push(await readPage(pg)); });
    expect(found.slice(1).map((r) => (r.sep as any)?.sectionId)).toEqual([s.sec('03'), s.sec('15'), s.sec('01')]);
    // /sections (the drop-downs) and the training list follow it too.
    expect((await s.admin.get('/api/sections')).body.slice(0, 3).map((x: any) => x.num)).toEqual(['03', '15', '01']);
    expect((await s.admin.get('/api/training')).body.map((i: any) => i.name)).toEqual(['Medical certificate', 'Annual CRM', 'BE20 PPC', 'Passport', 'Licence']);
  });

  it('logs each change with the order before and after, in a sentence an auditor can read', async () => {
    const s = await setup();
    const l = (await s.admin.get('/api/binder-layout')).body;
    const ids = l.sections.map((x: any) => x.id);
    const sections = [s.sec('03'), ...ids.filter((id: number) => id !== s.sec('03'))];
    await s.admin.put('/api/binder-layout', { sections, items: { [s.sec('01')]: [s.pass, s.lic] } });
    const row = t.db.prepare("SELECT id, at, actor_label, action, entity, entity_id, detail FROM audit_log WHERE action = 'binder.layout_changed'").get() as AuditRow;
    const d = JSON.parse(row.detail!);
    expect(d.sectionOrder.before.slice(0, 3)).toEqual(['01 Aviation Document Booklet', '02 AOSH', '03 Aeromedical']);
    expect(d.sectionOrder.after.slice(0, 3)).toEqual(['03 Aeromedical', '01 Aviation Document Booklet', '02 AOSH']);
    expect(d.itemOrder).toEqual([{ section: '01 Aviation Document Booklet', before: ['Licence', 'Passport'], after: ['Passport', 'Licence'] }]);
    expect(auditSentence(t.db, row)).toBe('admin changed the binder layout for every pilot: sections now 03 Aeromedical moved from 3rd to 1st; in 01 Aviation Document Booklet, Licence moved from 1st to 2nd.');
    // Saving the same order again logs nothing.
    await s.admin.put('/api/binder-layout', { sections, items: {} });
    expect(t.db.prepare("SELECT COUNT(*) FROM audit_log WHERE action = 'binder.layout_changed'").pluck().get()).toBe(1);
    // Back to the Training Master order, logged too.
    const r = await s.admin.post('/api/binder-layout/reset');
    expect(r.body.layout.custom).toBe(false);
    expect(order(r.body.layout).slice(0, 3)).toEqual(['01', '02', '03']);
    expect(t.db.prepare("SELECT COUNT(*) FROM audit_log WHERE action = 'binder.layout_reset'").pluck().get()).toBe(1);
  });

  it('refuses a layout made from an out-of-date list, and keeps new items after the placed ones', async () => {
    const s = await setup();
    const l = (await s.admin.get('/api/binder-layout')).body;
    const ids = l.sections.map((x: any) => x.id);
    // Someone added an item in section 01 meanwhile.
    const visa = t.addItem('A visa', { section: '01', rule: 'document' });
    const r = await s.admin.put('/api/binder-layout', { sections: ids, items: { [s.sec('01')]: [s.pass, s.lic] } });
    expect(r.status).toBe(409);
    expect(r.body.message ?? r.body.error).toMatch(/changed since/);
    expect((await s.admin.put('/api/binder-layout', { sections: ids.slice(1), items: {} })).status).toBe(409);
    // With the fresh list it saves; an item added afterwards goes after the placed ones even though its name sorts first.
    expect((await s.admin.put('/api/binder-layout', { sections: ids, items: { [s.sec('01')]: [s.pass, s.lic, visa] } })).status).toBe(200);
    t.addItem('Aa first by name', { section: '01', rule: 'document' });
    expect((await s.admin.get('/api/binder-layout')).body.sections[0].items.map((i: any) => i.name)).toEqual(['Passport', 'Licence', 'A visa', 'Aa first by name']);
  });

  it('is for admins only', async () => {
    const s = await setup();
    const chief = await t.login('chief@x.ca');
    expect((await chief.get('/api/binder-layout')).status).toBe(403);
    expect((await chief.put('/api/binder-layout', { sections: [], items: {} })).status).toBe(403);
    const me = await t.login(s.p.email);
    expect((await me.post('/api/binder-layout/reset')).status).toBe(403);
  });
});
