// Reports page: the 30/60/90-day expiry report (chosen sections and pilots) and the item check (who is valid for
// the chosen items). Both on a fixed date so the bands never drift.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { PDFDocument } from 'pdf-lib';
import ExcelJS from 'exceljs';
import { parseTrainingExport, reportFromExport } from '../src/lib/trainingExport.js';
import { bandOf, isAircraftTraining, isLeftOut } from '../src/lib/reports.js';
import { byTraining, entriesOf } from '../src/lib/reportPdf.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

const ON = '2027-01-01';
function setup() {
  const admin = t.addUser('a@x.ca', 'admin');
  const med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20', 'C208B'], personal: true });
  const ppc = t.addItem('BE20 PPC', { section: '15', months: 12, any: ['BE20'] });
  const cpr = t.addItem('CPR / First Aid', { section: '02', months: 36, any: ['BE20', 'C208B'] });
  const ann = t.addPilot('Ann Able', ['BE20']);
  const bob = t.addPilot('Bob Baker', ['BE20']);
  const cat = t.addPilot('Cat Cole', ['C208B']);
  const assign = (pid: number, item: number) => t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(pid, item);
  const rec = (pid: number, item: number, expires: string) => t.db.prepare("INSERT INTO records (pilot_id, item_id, completed_on, expires_on, status, version, entered_by, created_at) VALUES (?, ?, '2026-01-01', ?, 'approved', 1, ?, 'x')").run(pid, item, expires, admin);
  for (const p of [ann, bob]) { assign(p.pid, med); assign(p.pid, ppc); assign(p.pid, cpr); }
  assign(cat.pid, med); assign(cat.pid, cpr);
  rec(ann.pid, med, '2027-01-20');   // 19 days: 0-30
  rec(ann.pid, ppc, '2027-02-20');   // 50 days: 31-60
  rec(ann.pid, cpr, '2027-03-20');   // 78 days: 61-90
  rec(bob.pid, ppc, '2026-12-15');   // expired
  rec(bob.pid, cpr, '2028-01-01');   // well beyond 90 days
  rec(cat.pid, cpr, '2027-01-10');   // 9 days
  return { med, ppc, cpr, ann, bob, cat };
}

describe('30/60/90-day expiry report', () => {
  it('puts each item in its band', () => {
    expect([bandOf(-3), bandOf(0), bandOf(1), bandOf(30), bandOf(31), bandOf(60), bandOf(61), bandOf(90), bandOf(91)])
      .toEqual(['expired', 'expired', 'd30', 'd30', 'd60', 'd60', 'd90', 'd90', 'later']);
  });

  it('lists what expires within the window, for all pilots and sections by default', async () => {
    const s = setup();
    const admin = await t.login('a@x.ca');
    const r = await admin.get(`/api/reports/expiry?on=${ON}&days=90`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.map((x: any) => `${x.pilot}|${x.item}|${x.band}`)).toEqual([
      'Bob Baker|BE20 PPC|expired', 'Cat Cole|CPR / First Aid|d30', 'Ann Able|Medical certificate|d30', 'Ann Able|BE20 PPC|d60', 'Ann Able|CPR / First Aid|d90',
    ]);
    expect(r.body.totals).toMatchObject({ expired: 1, d30: 2, d60: 1, d90: 1 });
    expect(r.body.missing).toEqual([]);
    // 30 days only, without what has already expired.
    const r30 = await admin.get(`/api/reports/expiry?on=${ON}&days=30&expired=0`);
    expect(r30.body.rows.map((x: any) => x.item)).toEqual(['CPR / First Aid', 'Medical certificate']);
    void s;
  });

  it('checks only the chosen sections and pilots, and can add what is not done', async () => {
    const s = setup();
    const admin = await t.login('a@x.ca');
    const r = await admin.get(`/api/reports/expiry?on=${ON}&days=90&sections=02,03&pilots=${s.ann.pid},${s.cat.pid}&missing=1`);
    expect(r.body.rows.map((x: any) => `${x.pilot}|${x.item}`)).toEqual(['Cat Cole|CPR / First Aid', 'Ann Able|Medical certificate', 'Ann Able|CPR / First Aid']);
    expect(r.body.pilots.map((p: any) => p.name)).toEqual(['Ann Able', 'Cat Cole']);
    expect(r.body.missing.map((x: any) => `${x.pilot}|${x.item}`)).toEqual(['Cat Cole|Medical certificate']);
  });

  it('keeps medicals and other fleets from a training captain, and is refused to pilots', async () => {
    const s = setup();
    t.addUser('tc@x.ca', 'training_captain', 'BE20');
    const tc = await t.login('tc@x.ca');
    const r = await tc.get(`/api/reports/expiry?on=${ON}&days=90`);
    expect(r.status).toBe(200);
    expect(r.body.rows.some((x: any) => x.item === 'Medical certificate')).toBe(false);
    expect(r.body.rows.some((x: any) => x.pilot === 'Cat Cole')).toBe(false);
    const opts = (await tc.get('/api/reports/options')).body;
    expect(opts.items.map((i: any) => i.name)).not.toContain('Medical certificate');
    const pilot = await t.login(s.ann.email);
    for (const u of ['/api/reports/options', '/api/reports/expiry', `/api/reports/items?items=${s.ppc}`]) expect((await pilot.get(u)).status, u).toBe(403);
  });
});

describe('printed expiry report', () => {
  it('is a real PDF, groups by training most urgent first, and is in the audit log', async () => {
    const s = setup();
    const admin = await t.login('a@x.ca');
    const r = await admin.get(`/api/reports/expiry.pdf?on=${ON}&days=90&missing=1`);
    expect(r.status).toBe(200);
    expect(r.raw.headers['content-type']).toContain('application/pdf');
    expect(String(r.raw.headers['content-disposition'])).toContain('Training to plan 90 days');
    const pdf = await PDFDocument.load(r.raw.rawPayload);
    expect(pdf.getPageCount()).toBeGreaterThanOrEqual(1);
    expect(pdf.getTitle()).toContain('Training to plan: next 90 days');
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'report.exported'").get() as { detail: string } | undefined;
    expect(JSON.parse(log!.detail)).toMatchObject({ kind: 'expiry', days: 90 });
    // The planning order: expired first, then not done, then by date.
    const rep = (await admin.get(`/api/reports/expiry?on=${ON}&days=90&missing=1`)).body;
    const groups = byTraining(entriesOf(rep)).map((g) => `${g[0].item}:${g.map((e) => e.pilot).join('+')}`);
    expect(groups[0]).toBe('BE20 PPC:Bob Baker+Ann Able');
    expect(groups).toContain('Medical certificate:Bob Baker+Cat Cole+Ann Able');
    void s;
  });

  it("makes the Practical training report: aircraft training only, no online courses or medicals", async () => {
    const s = setup();
    const ep = t.addItem('BE20 Emergency Procedures practical training insert', { section: '11', months: 12, any: ['BE20'] });
    const efb = t.addItem('Electronic Flight Bag course certificate', { section: '19', months: 12, any: ['BE20'] });
    expect(isAircraftTraining({ name: 'Caravan Technical Ground School', kindKey: 'company', personal: 0 })).toBe(true);
    expect(isAircraftTraining({ name: 'C550 Right Seat Conversion', kindKey: 'check', personal: 0 })).toBe(true);
    expect(isAircraftTraining({ name: 'BE20 de-ice training', kindKey: 'company', personal: 0 })).toBe(true);
    expect(isAircraftTraining({ name: 'Airborne Icing course certificate', kindKey: 'company', personal: 0 })).toBe(false);
    expect(isAircraftTraining({ name: 'C208B AS&GH ground', kindKey: null, personal: 0 })).toBe(true);
    expect(isAircraftTraining({ name: 'YTH AVOP', kindKey: null, personal: 0 })).toBe(true);
    expect(isAircraftTraining({ name: 'BE20 AS&GH (online)', kindKey: null, personal: 0 })).toBe(false);
    expect(isAircraftTraining({ name: 'Medical certificate', kindKey: 'medical', personal: 1 })).toBe(false);
    const admin = await t.login('a@x.ca');
    const opts = (await admin.get('/api/reports/options')).body;
    const aircraft = opts.items.filter((i: any) => i.aircraft).map((i: any) => i.name).sort();
    expect(aircraft).toEqual(['BE20 Emergency Procedures practical training insert', 'BE20 PPC']);
    // Only the chosen items are in the report.
    const r = await admin.get(`/api/reports/expiry?on=${ON}&days=90&items=${s.ppc},${ep}`);
    expect(r.body.rows.map((x: any) => `${x.pilot}|${x.item}`)).toEqual(['Bob Baker|BE20 PPC', 'Ann Able|BE20 PPC']);
    const pdf = await admin.get(`/api/reports/expiry.pdf?on=${ON}&days=90&items=${s.ppc},${ep}&preset=practical`);
    expect(pdf.status).toBe(200);
    expect(String(pdf.raw.headers['content-disposition'])).toContain('Practical training to plan 90 days');
    expect((await PDFDocument.load(pdf.raw.rawPayload)).getTitle()).toContain('Practical training to plan: next 90 days');
    void efb;
  });

  it('leaves the chosen people out of the Practical training report, and only admins change who', async () => {
    const s = setup();
    t.addUser('cp@x.ca', 'chief_pilot');
    const admin = await t.login('a@x.ca');
    expect((await admin.get('/api/reports/options')).body.leftOut).toEqual([]);
    expect((await admin.put('/api/reports/practical/left-out', { names: ['BAKER, BOB', ' ', 'Bob Baker'] })).body.names).toEqual(['BAKER, BOB', 'Bob Baker']);
    expect(isLeftOut(['BAKER, BOB'], 'Bob Baker')).toBe(true);
    const practical = await admin.get(`/api/reports/expiry?on=${ON}&days=90&items=${s.ppc}&preset=practical`);
    expect(practical.body.rows.map((x: any) => x.pilot)).toEqual(['Ann Able']);
    // The everyday report still lists everyone.
    const all = await admin.get(`/api/reports/expiry?on=${ON}&days=90&items=${s.ppc}`);
    expect(all.body.rows.map((x: any) => x.pilot)).toEqual(['Bob Baker', 'Ann Able']);
    const cp = await t.login('cp@x.ca');
    expect((await cp.put('/api/reports/practical/left-out', { names: [] })).status).toBe(403);
  });
});

describe('report from a training export (Excel)', () => {
  async function exportFile() {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Report');
    ws.addRow(['Pilot Training Report']); ws.addRow(['Date Printed: 12/14/2026']);
    ws.addRow(['Department', 'Pilot Name', 'Test Date', 'Next Test ', 'Licence Description']);
    const d = (s: string) => new Date(`${s}T00:00:00Z`);
    ws.addRow([null, 'ABLE, ANN', d('2026-01-10'), d('2027-01-15'), 'BE20 PPC']);
    ws.addRow([null, 'ABLE, ANN', d('2026-01-10'), d('2027-01-15'), 'BE20 PPC']); // the same row twice counts once
    ws.addRow([null, 'Bob  Baker', d('2026-02-01'), d('2027-03-01'), 'C208B- AS & GH Practical ']);
    ws.addRow([null, 'Bob  Baker', d('2026-02-01'), d('2027-02-01'), 'AIRBORNE ICING']);
    ws.addRow([null, 'COLE, CAT1', d('2026-06-01'), d('2027-06-01'), 'BE20 PPC']); // past 90 days
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  it('reads Skyline names and courses, and leaves out online courses on the Practical training report', async () => {
    const rows = await parseTrainingExport(await exportFile());
    expect(rows.map((r) => `${r.pilot}|${r.item}|${r.next}`)).toContain('Bob Baker|C208B AS&GH Practical|2027-03-01');
    expect(rows[0].pilot).toBe('Ann Able');
    const all = reportFromExport(rows, { on: ON, days: 90, expired: true, practical: false });
    expect(all.rows.map((r) => `${r.pilot}|${r.item}|${r.band}`)).toEqual(['Ann Able|BE20 PPC|d30', 'Bob Baker|AIRBORNE ICING|d60', 'Bob Baker|C208B AS&GH Practical|d60']);
    const practical = reportFromExport(rows, { on: ON, days: 90, expired: true, practical: true });
    expect(practical.rows.map((r) => r.item)).toEqual(['BE20 PPC', 'C208B AS&GH Practical']);
    const without = reportFromExport(rows, { on: ON, days: 90, expired: true, practical: true, leftOut: ['Ann Able'] });
    expect(without.rows.map((r) => r.pilot)).toEqual(['Bob Baker']);
  });

  it('makes the PDF from an uploaded file, and refuses a file that is not a training report', async () => {
    t.addUser('a@x.ca', 'admin');
    const admin = await t.login('a@x.ca');
    const r = await admin.upload(`/api/reports/expiry/import.pdf?on=${ON}&days=90&preset=practical`, await exportFile(), 'report.xlsx');
    expect(r.status, String(r.raw.body).slice(0, 200)).toBe(200);
    expect(String(r.raw.headers['content-disposition'])).toContain('Practical training to plan 90 days');
    expect((await PDFDocument.load(r.raw.rawPayload)).getPageCount()).toBeGreaterThanOrEqual(1);
    const wb = new ExcelJS.Workbook(); wb.addWorksheet('x').addRow(['Name', 'Date']);
    const bad = await admin.upload(`/api/reports/expiry/import.pdf?on=${ON}`, Buffer.from(await wb.xlsx.writeBuffer()), 'other.xlsx');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/supported training report/);
  });
});

describe('item check', () => {
  it('shows, for the chosen items, who is valid, expired or not done', async () => {
    const s = setup();
    const admin = await t.login('a@x.ca');
    const r = await admin.get(`/api/reports/items?on=${ON}&items=${s.ppc},${s.med}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items.map((i: any) => i.name)).toEqual(['Medical certificate', 'BE20 PPC']);
    const by = Object.fromEntries(r.body.rows.map((x: any) => [x.pilot, x]));
    expect(by['Ann Able'].cells[s.med].standing).toBe('expiring');
    expect(by['Ann Able'].cells[s.ppc]).toMatchObject({ standing: 'valid', expiresOn: '2027-02-20' });
    expect(by['Ann Able']).toMatchObject({ required: 2, valid: 2, complete: true });
    expect(by['Bob Baker'].cells[s.ppc].standing).toBe('expired');
    expect(by['Bob Baker'].cells[s.med].standing).toBe('missing');
    expect(by['Bob Baker'].complete).toBe(false);
    expect(by['Cat Cole'].cells[s.ppc].standing).toBe('not_required');
    expect(r.body.byItem[s.ppc]).toMatchObject({ valid: 1, expired: 1 });
  });

  it('leaves out people who need none of the items, unless everyone is asked for', async () => {
    const s = setup();
    const admin = await t.login('a@x.ca');
    expect((await admin.get(`/api/reports/items?on=${ON}&items=${s.ppc}`)).body.rows.map((x: any) => x.pilot)).toEqual(['Ann Able', 'Bob Baker']);
    expect((await admin.get(`/api/reports/items?on=${ON}&items=${s.ppc}&everyone=1`)).body.rows.map((x: any) => x.pilot)).toEqual(['Ann Able', 'Bob Baker', 'Cat Cole']);
    expect((await admin.get(`/api/reports/items?on=${ON}&items=${s.ppc}&pilots=${s.bob.pid}`)).body.rows.map((x: any) => x.pilot)).toEqual(['Bob Baker']);
    expect((await admin.get('/api/reports/items')).status).toBe(400);
  });
});
