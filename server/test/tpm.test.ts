// Validity rules checked against Missinippi's Training Programs Manual, Edition 2 Amendment 3 (22 Sept 2025), and the
// Training Master workbook. Where the two disagree the TPM wins. Chapter 10 sets each program's cycle; 2.8.1 says a
// 12, 24 or 36 month item runs to the 1st of the 13th, 25th or 37th month; 2.8.2 keeps the anniversary when the renewal
// is done within 90 days before it; 2.8.4 sends training expired 24 months or more back to the initial course.
import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import catalog from '../src/demo/catalog.json' with { type: 'json' };
import { computeExpiry } from '../src/rules/engine.js';
import { parseWorkbook } from '../src/lib/importMaster.js';

const settings = { renewalWindowDays: 90 };
const pilot = { dob: '1985-06-15', licenceType: 'CPL' as const, singlePilotPax: false };

type Rule = { rule: string; months?: number; strict?: boolean; fleets?: string[]; all?: string[] };
const ALL = ['BE20', 'C550', 'C208B'];
const R = (months: number, ref: string, o: Partial<Rule> = {}): [Rule, string] => [{ rule: 'recurrent', months, strict: false, ...o }, ref];
const I = (ref: string, o: Partial<Rule> = {}): [Rule, string] => [{ rule: 'initial', ...o }, ref];

// Every catalog item that the TPM gives a cycle for. Items the TPM does not cover (company or PTR-only items such
// as CASAP, Harassment, Respirator, TKS) keep the Training Master's values and are not listed here.
const TPM: Record<string, [Rule, string]> = {
  'CPR / First Aid': R(36, '10.1 First Aid Training 36 months; 5.11.1 all pilots'),
  'WHMIS CCOHS': R(24, '10.1 AOSH 24 months'),
  'Heavy lifting course certificate': R(24, '10.1 AOSH 24 months (loading & lifting)'),
  'Work Place Emergency & Fire protection': R(24, '10.1 AOSH 24 months'),
  'Work Place – YWG course certificate': R(24, '10.1 AOSH 24 months'),
  // Medevac pilots on any aircraft (Taiyo, 5 Dec 2026).
  'Aeromedical certificate and exam': I('10.1 Aeromedical Training initial only; 6.2 medevac pilots', { all: ['Medevac'] }),
  'Company Indoctrination certificate': I('10.1 initial only'),
  'Survival course certificate': I('10.1 Survival Equipment initial only'),
  'Disabilities course certificate': R(36, '10.1 Disabilities-Related Services 36 months'),
  'Fatigue Management course certificate': R(12, '10.1 Fatigue Management & Air Trail 12 months'),
  'Safe movement of passengers course certificate': I('10.1 initial only'),
  'BE20 gravel runway operations': I('10.2 Gravel Runways initial only', { fleets: ['BE20'] }),
  'C208B gravel runway operations': I('10.4 Gravel Runways initial only', { fleets: ['C208B'] }),
  'Surface Contamination course certificate': R(12, '10.1 Aeroplane Surface Contamination 12 months'),
  'Airborne Icing course certificate': R(12, '10.1 Airborne Icing 12 months'),
  'MCM course certificate': R(36, '10.1 Maintenance Control Manual 36 months'),
  'CARS course certificate': I('10.1 PRM Logbook Entry Requirements / CARS initial only'),
  'BE20 MEL course certificate': R(12, '10.1 MEL 12 months', { fleets: ['BE20'] }),
  'C550 MEL course certificate': R(12, '10.1 MEL 12 months', { fleets: ['C550'] }),
  'C208B MEL course certificate': R(12, '10.1 MEL 12 months', { fleets: ['C208B'] }),
  // 5.9 and 10.1 defer to the DG training program: the DG certificate runs 24 months to the day.
  'Dangerous Goods Certificate': R(24, '10.1 TDG 24 months, per the DG program', { strict: true }),
  'Dangerous Goods course certificate': R(24, '10.1 TDG 24 months, per the DG program', { strict: true }),
  'Dangerous Goods wallet card': R(24, '10.1 TDG 24 months, per the DG program', { strict: true }),
  'High Altitude course certificate': R(36, '10.1 High Altitude 36 months'),
  'Northern Domestic Airspace (NDA)': I('10.1 NDA initial only'),
  'RVSM': R(12, '10.3 RVSM 12 months', { fleets: ['C550'] }),
  'CMNPS & RNPC': R(12, '10.3 CMNPS & RNPC 12 months', { fleets: ['C550'] }),
  'BE20 AS&GH ground course certificate': R(12, '10.2 AS&GH 12 months', { fleets: ['BE20'] }),
  'BE20 AS&GH practical training insert': R(12, '10.2 AS&GH 12 months', { fleets: ['BE20'] }),
  'BE20 towing training': I('10.2 Ground Towing initial only', { fleets: ['BE20'] }),
  'C550 AS&GH ground course certificate': R(12, '10.3 AS&GH 12 months', { fleets: ['C550'] }),
  'C550 AS&GH practical training insert': R(12, '10.3 AS&GH 12 months', { fleets: ['C550'] }),
  'C550 towing training': I('10.3 Ground Towing initial only', { fleets: ['C550'] }),
  'C208B AS&GH ground course certificate': R(12, '10.4 AS&GH 12 months', { fleets: ['C208B'] }),
  'C208B AS&GH practical training insert': R(12, '10.4 AS&GH 12 months', { fleets: ['C208B'] }),
  'C208B towing training': I('10.4 Ground Towing initial only', { fleets: ['C208B'] }),
  'Human Performance course certificate': R(36, '10.1 HP Factors for Elementary Work 36 months'),
  'BE20 Elementary ground practical training insert': R(36, '10.2 Elementary Work 36 months', { fleets: ['BE20'] }),
  'C550 Elementary ground practical training insert': R(36, '10.3 Elementary Work 36 months', { fleets: ['C550'] }),
  'C208B Elementary ground practical training insert': R(36, '10.4 Elementary Work 36 months', { fleets: ['C208B'] }),
  'BE20 Technical Ground School': R(12, '10.2 Technical Ground 12 months', { fleets: ['BE20'] }),
  'BE20 Emergency course certificate': R(12, '10.2 Emergency Procedures – Ground 12 months', { fleets: ['BE20'] }),
  'BE20 Emergency Procedures practical training insert': R(36, '10.2 Emergency Procedures – Practical 36 months', { fleets: ['BE20'] }),
  '1300 Differences': R(12, '10.2 Technical Ground 1300 Differences 12 months', { fleets: ['BE20'] }),
  'C550 Technical Ground School': R(12, '10.3 Technical Ground 12 months', { fleets: ['C550'] }),
  'C550 Emergency course certificate': R(12, '10.3 Emergency Procedures – Ground 12 months', { fleets: ['C550'] }),
  'C550 Emergency Procedures practical training insert': R(36, '10.3 Emergency Procedures – Practical 36 months', { fleets: ['C550'] }),
  'Caravan Technical Ground School': R(12, '10.4 Technical Ground 12 months', { fleets: ['C208B'] }),
  'C208B Emergency course certificate': R(12, '10.4 Emergency Procedures – Ground 12 months', { fleets: ['C208B'] }),
  'C208B Emergency Procedures practical training insert': R(36, '10.4 Emergency Procedures – Practical 36 months', { fleets: ['C208B'] }),
  'BE20 Line Indoc & Log Sheets': I('10.2 Line Indoctrination initial only', { fleets: ['BE20'] }),
  'BE20 Initial Flight Training': I('10.2 initial', { fleets: ['BE20'] }),
  'BE20 Recurrent Training and PPC/PCC': R(12, '10.2 flight training 12 months; 4.4.1 / 4.5.2 PPC and PCC', { fleets: ['BE20'] }),
  'C550 Line Indoc & Log Sheets': I('10.3 Line Indoctrination initial only', { fleets: ['C550'] }),
  'C550 Initial Flight Training': I('10.3 initial', { fleets: ['C550'] }),
  'C550 Recurrent Training and PPC': R(12, '10.3 flight training 12 months; 4.4.1 PPC', { fleets: ['C550'] }),
  'C208B Line Indoc & Log Sheets': I('10.4 Line Indoctrination initial only', { fleets: ['C208B'] }),
  'C208B Initial Flight Training': I('10.4 initial', { fleets: ['C208B'] }),
  'C208B Recurrent Training and PPC/PCC': R(12, '10.4 flight training 12 months; 4.4.1 / 4.5.2 PPC and PCC', { fleets: ['C208B'] }),
  'C208B VFR Minimums (PDM)': R(36, '10.4 PDM VFR minimums 1.0 every 3 years; 6.5', { fleets: ['C208B'] }),
  'Electronic Flight Bag course certificate': R(12, '10.1 EFB 12 months'),
  'RNAV / RNP Training course certificate': R(12, '10.1 RNAV/RNPC/RNP Approach – Ground 12 months'),
  'ADS-B (Trainingport.net)': I('10.1 ADS-B initial only'),
  'RNP 1 / RNP 2 Continental Ground': R(12, '10.1 RNP-1 and RNP 2 Continental Ground 12 months'),
  // 6.20: initial training, then 2 right-seat segments within every 12 months; if that lapses, the initial again.
  'BE20 Right Seat Conversion': R(12, '6.20 currency within every 12 months; 10.2 PIC only', { strict: true, fleets: ['BE20'], all: ['Right seat'] }),
  'C550 Right Seat Conversion': R(12, '6.20 currency within every 12 months; 10.3 PIC only', { strict: true, fleets: ['C550'], all: ['Right seat'] }),
  'C208B Right Seat Conversion': R(12, '6.20 currency within every 12 months; 10.4 PIC only', { strict: true, fleets: ['C208B'], all: ['Right seat'] }),
  'CFIT course certificate': R(24, '10.1 CFIT Avoidance – Ground 24 months'),
  // Taiyo, 8 Dec 2026: one CRM item, 12 months. The initial syllabus (10.1, 36 months) comes round every third year
  // inside it: the AeroStudies loop is CRM-Initial, CRM-1st year, CRM-2nd year, 12 months each.
  'CRM certificate': R(12, '10.1 CRM annual syllabus 12 months; initial syllabus every 36 months by the course loop'),
  // Taiyo, 30 Nov 2026: one course for every pilot, 12 months.
  'RNP-C, RNAV, UNS-1K & GTN650': R(12, 'Chief Pilot decision: all pilots, 12 months'),
};

// Positions only: a job such as Flight Ops Staff can need an item too (Taiyo, 18 Dec 2026), and is not a fleet.
const fleetsOf = (any: string[]) => [...new Set(any.filter((t) => / (Captain|F\/O)$/.test(t)).map((t) => t.split(' ')[0]))].sort();

describe('catalog matches the Training Programs Manual', () => {
  const byName = new Map(catalog.map((c) => [c.name, c]));
  for (const [name, [want, ref]] of Object.entries(TPM)) {
    it(`${name} (TPM ${ref})`, () => {
      const c = byName.get(name);
      expect(c, `${name} is missing from the catalog`).toBeTruthy();
      expect(c!.rule).toBe(want.rule);
      if (want.rule === 'recurrent') {
        expect(c!.months).toBe(want.months);
        expect(c!.strict).toBe(!!want.strict);
      }
      expect(fleetsOf(c!.any)).toEqual([...(want.fleets ?? ALL)].sort());
      expect(c!.all).toEqual(want.all ?? []);
    });
  }
  it('right seat conversion is for captains only (TPM 6.20, PIC only)', () => {
    for (const c of catalog.filter((x) => /Right Seat/.test(x.name))) expect(c.any.every((t) => t.endsWith('Captain'))).toBe(true);
  });
  it('the pilot medical is the only item on the CAR 404 medical rule', () => {
    expect(catalog.filter((c) => c.rule === 'medical').map((c) => c.name)).toEqual(['Medical certificate']);
  });
});

describe('TPM 2.8 validity rules', () => {
  const item = { rule: 'recurrent' as const, months: 12 };
  const x = (completedOn: string, previousExpiry?: string, it: any = item) => computeExpiry({ item: it, pilot, completedOn, previousExpiry, settings });
  it('the manual\'s own example (2.8.2): Technical Ground June 2, 2007, expiry July 1, 2008', () => {
    expect(x('2007-06-02').expiresOn).toBe('2008-07-01');
    expect(x('2008-05-15', '2008-07-01').expiresOn).toBe('2009-07-01');
  });
  it('24 and 36 month items run to the 1st of the 25th and 37th month (2.8.1)', () => {
    expect(x('2026-03-15', undefined, { rule: 'recurrent', months: 24 }).expiresOn).toBe('2028-04-01');
    expect(x('2026-03-15', undefined, { rule: 'recurrent', months: 36 }).expiresOn).toBe('2029-04-01');
  });
  it('First Aid follows 2.8.1, to the 1st of the 37th month', () => {
    const fa = catalog.find((c) => c.name === 'CPR / First Aid')!;
    expect(x('2026-03-15', undefined, { rule: fa.rule, months: fa.months, strict: fa.strict }).expiresOn).toBe('2029-04-01');
  });
  it('the anniversary is kept on the last valid day, 1 day before the expiry', () => {
    expect(x('2027-06-30', '2027-07-01').expiresOn).toBe('2028-07-01');
  });
  it('the anniversary is kept 90 days before, not 91', () => {
    expect(x('2027-04-02', '2027-07-01').expiresOn).toBe('2028-07-01');   // 90 days
    expect(x('2027-04-01', '2027-07-01').expiresOn).toBe('2028-05-01');   // 91 days: restarts
  });
  it('training done on the expiry date is late: the cycle restarts', () => {
    const r = x('2027-07-01', '2027-07-01');
    expect(r.expiresOn).toBe('2028-08-01');
    expect(r.steps.join(' ')).toMatch(/on or after the previous expiry/);
  });
  it('a PPC done within 90 days keeps its anniversary too (4.6)', () => {
    expect(x('2027-11-20', '2028-01-01').expiresOn).toBe('2029-01-01');
  });
  it('expired 24 months or more: flagged for the initial course (2.8.4)', () => {
    const r = x('2029-07-01', '2027-07-01');
    expect(r.needsReview).toBe(true);
    expect(r.steps.join(' ')).toMatch(/2\.8\.4/);
    expect(r.expiresOn).toBe('2030-08-01');
    expect(x('2029-06-30', '2027-07-01').needsReview).toBeFalsy();
  });
});

describe('Training Master import', () => {
  // The real workbook (saved by Excel for the web) points at its comments and tables with absolute paths, and keeps
  // comments in xl/comments/: ExcelJS could not open it at all.
  async function excelForWebStyle() {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Role requirements');
    ws.addRow(['PTR section', 'Licence', 'Validity', 'Months', 'Rule', 'Strict', 'BE20 Captain', 'BE20 F/O', 'C550 Garmin Captain', 'C550 Garmin F/O', 'C550 Proline Captain', 'C550 Proline F/O', 'C208B Captain', 'C208B F/O']);
    ws.addRow(['01  Aviation Document Booklet', 'Medical certificate', 'Per document', '', 'Per document', '', '1', '1', '1', '1', '1', '1', '1', '1']);
    ws.addRow(['03  Aeromedical', 'Aeromedical certificate and exam', 'Initial only', '', 'Initial only', '', 'MED', 'MED', '', '', '', '', '', '']);
    ws.addRow(['03  Aeromedical', 'G1 Critical Incident Reporting', 'Check source', '', 'Check source', '', 'MED', 'MED', '', '', '', '', '', '']);
    ws.addRow(['02  AOSH', 'CPR / First Aid', 'Recurrent', 36, 'Recurrent', 'No', '1', '1', '1', '1', '1', '1', '1', '1']);
    ws.getCell('B2').note = 'CAT 1 medical';
    ws.addTable({ name: 'T1', ref: 'P1', columns: [{ name: 'A' }], rows: [['x']] });
    const zip = await JSZip.loadAsync(Buffer.from(await wb.xlsx.writeBuffer()));
    const relsName = Object.keys(zip.files).find((n) => /^xl\/worksheets\/_rels\/.*\.rels$/.test(n))!;
    let rels = await zip.file(relsName)!.async('string');
    const commentsName = Object.keys(zip.files).find((n) => /^xl\/comments\d+\.xml$/.test(n))!;
    zip.file('xl/comments/comment1.xml', await zip.file(commentsName)!.async('string'));
    zip.remove(commentsName);
    rels = rels.replace(/Target="\.\.\/comments\d+\.xml"/, 'Target="/xl/comments/comment1.xml"').replace(/Target="\.\.\//g, 'Target="/xl/');
    zip.file(relsName, rels);
    return zip.generateAsync({ type: 'nodebuffer' });
  }
  it('opens a workbook with absolute part paths and comments in xl/comments/', async () => {
    const p = await parseWorkbook(await excelForWebStyle());
    expect(p.warnings).toEqual([]);
    expect(p.items.map((i) => i.name)).toContain('CPR / First Aid');
  });
  it('reads only the pilot medical as a CAR 404 medical, and medevac modules as training', async () => {
    const p = await parseWorkbook(await excelForWebStyle());
    const get = (n: string) => p.items.find((i) => i.name === n)!;
    expect(get('Medical certificate').rule).toBe('medical');
    expect(get('Aeromedical certificate and exam').rule).toBe('initial');
    expect(get('Aeromedical certificate and exam').personal).toBe(true);
    expect(get('G1 Critical Incident Reporting').personal).toBe(false);
    // MED: every medevac pilot, whatever aircraft (the BE20-only MED columns are not read as a fleet limit).
    expect(get('G1 Critical Incident Reporting')).toMatchObject({ all: ['Medevac'] });
    expect(get('G1 Critical Incident Reporting').any).toHaveLength(6);
    expect(get('CPR / First Aid')).toMatchObject({ rule: 'recurrent', months: 36, strict: false });
  });
});

describe('TPM 2.8.4 in the approval queue', () => {
  it('warns the approver when the training lapsed 24 months or more before this completion', async () => {
    const { testApp } = await import('./helpers/app.js');
    const { syncAllPilots } = await import('../src/lib/assignment.js');
    const { createRecord, decideRecord } = await import('../src/lib/records.js');
    const t = await testApp();
    const admin = t.addUser('admin@x.ca', 'admin'); const chief = t.addUser('chief@x.ca', 'chief_pilot');
    const p = t.addPilot('Ann Able', ['BE20 Captain']);
    const item = t.addItem('BE20 Technical Ground School', { section: '11', months: 12, any: ['BE20'] });
    syncAllPilots(t.db, 'test');
    decideRecord(t.db, createRecord(t.db, t.ctx.key, { pilotId: p.pid, itemId: item, completedOn: '2022-03-10' }, chief).id, admin, true); // valid to Apr 1, 2023
    createRecord(t.db, t.ctx.key, { pilotId: p.pid, itemId: item, completedOn: '2025-05-01' }, chief);
    const q = (await (await t.login('admin@x.ca')).get('/api/approvals')).body as any[];
    expect(q.map((r) => r.initialCourse)).toEqual([true]);
    expect(q[0].explanation).toMatch(/TPM 2\.8\.4/);
    await t.close();
  });
});
