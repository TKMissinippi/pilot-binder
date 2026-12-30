// Skyline reports as PDFs on the Reports page: printed and scanned in (no text in them yet, so PTR reads them by OCR),
// or saved straight to PDF. The two scans in test/fixtures are made-up reports (invented names and dates), drawn the
// way Skyline prints them, a little crooked, with toner speckle, saved as greyscale JPEG pages like a copier's.
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { testApp } from './helpers/app.js';
import { readText, closeOcr, type DocText, type Word } from '../src/lib/doctext.js';
import { rowsFromText, dateOfWord, samePilot, linesOf } from '../src/lib/trainingReportPdf.js';
import { reportFromExport } from '../src/lib/trainingExport.js';

const fixture = (n: string) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', n));
const CREW = fixture('scan-crew-licence-report.pdf');
const TRAINING = fixture('scan-training-report.pdf');
afterAll(async () => { await closeOcr(); });

/** A page of words laid out as rows: each row is [x, text] pairs at one height (page points, from the top). */
function page(rows: [number, string][][], o: { tilt?: number } = {}): DocText['pages'][number] {
  const words: Word[] = [];
  rows.forEach((r, i) => {
    for (const [x0, t] of r) { let x = x0; for (const part of t.split(' ')) { words.push({ t: part, x, y: 750 - i * 15 - x * (o.tilt ?? 0), w: part.length * 5, h: 8 }); x += part.length * 5 + 3; } }
  });
  return { w: 612, h: 792, source: 'ocr', words };
}

describe('reading a Skyline report from its words', () => {
  it('reads dates as Skyline prints them, forgiving OCR slips', () => {
    expect(dateOfWord('09/01/2027')).toBe('2027-09-01');
    expect(dateOfWord('O9/0l/2027')).toBe('2027-09-01');
    expect(dateOfWord('12/01/26')).toBe('2026-12-01');
    expect(dateOfWord('02/30/2027')).toBeNull();
    expect(dateOfWord('2.8.2')).toBeNull();
    expect(dateOfWord('202308895')).toBeNull();
  });

  it('knows the same pilot read a little differently on their next page', () => {
    expect(samePilot('Ivan Chen', 'Van Chen')).toBe(true);
    expect(samePilot('Biel Garriga', 'Biel Moline Garriga')).toBe(true);
    expect(samePilot('Ivan Chen', 'Ivan Chan')).toBe(false);
    expect(samePilot('Ann Able', 'Bob Able')).toBe(false);
  });

  it('keeps a row on one line when the page was scanned a little crooked', () => {
    const lines = linesOf(page([[[20, 'Ok'], [90, 'BE20 PPC'], [270, '01/10/2026'], [345, '01/01/2027'], [500, 'BE20']], [[20, 'Ok'], [90, 'MEL'], [270, '01/10/2026']]], { tilt: 0.012 }).words);
    expect(lines.map((l) => l.map((w) => w.t).join(' '))).toEqual(['Ok BE20 PPC 01/10/2026 01/01/2027 BE20', 'Ok MEL 01/10/2026']);
  });

  it('reads the Crew License Report by Pilot: each pilot, each licence, its next date and its status', () => {
    const heads: [number, string][] = [[20, 'Status'], [89, 'Licence Name'], [252, 'Completed On'], [328, 'Next Due'], [400, 'Comments'], [502, 'Category']];
    const rows = rowsFromText({ confidence: 90, pages: [
      page([[[18, 'Crew License Report by Pilot']], [[18, 'Print Date: 12/18/2026 6:28:46 AM']], [[18, 'Pilot: WESTBROOK, ODALYS']], [[18, 'Available licenses']], heads,
        [[20, 'Ok'], [89, 'AIRBORNE ICING'], [273, '08/20/2026'], [345, '09/01/2027'], [502, 'Pilot']],
        [[20, 'Pending'], [89, 'BE20 Towing'], [388, 'Initial only'], [502, 'BE20']],
        [[20, 'Urgent'], [89, 'BE20 PPC'], [273, '01/10/2026'], [345, '01/01/2027'], [400, '2.8.2 last completed'], [502, 'BE20']]]),
      // The next page repeats the pilot but not the headings, and lies a little to the left.
      page([[[12, 'Crew License Report by Pilot']], [[12, 'Print Date: 12/18/2026 6:28:46 AM']], [[12, 'Pilot: Westbrook, Odalys']],
        [[12, 'Ok'], [80, 'Passport'], [265, '08/16/2018'], [338, '08/16/2028'], [495, 'General']]]),
      page([[[18, 'Pilot; PRAIRIE, TOBIN']], heads, [[20, 'Critical'], [89, 'RNP1'], [273, '11/23/2025'], [345, '12/01/2026'], [502, 'Pilot']]]),
    ] });
    expect(rows).toEqual([
      { pilot: 'Odalys Westbrook', item: 'AIRBORNE ICING', next: '2027-09-01', status: 'Ok' },
      { pilot: 'Odalys Westbrook', item: 'BE20 Towing', next: null, status: 'Pending' },
      { pilot: 'Odalys Westbrook', item: 'BE20 PPC', next: '2027-01-01', status: 'Urgent' },
      { pilot: 'Odalys Westbrook', item: 'Passport', next: '2028-08-16', status: 'Ok' },
      { pilot: 'Tobin Prairie', item: 'RNP1', next: '2026-12-01', status: 'Critical' },
    ]);
  });

  it('reads the Pilot Training Report, a row each', () => {
    const rows = rowsFromText({ confidence: 90, pages: [page([[[200, 'Pilot Training Report']], [[40, 'Date Printed: 12/14/2026 11:07:24 AM']],
      [[40, 'Department'], [120, 'Pilot Name'], [270, 'Test Date'], [350, 'Next Test'], [430, 'Licence Description']],
      [[120, 'ABERNATHY, CLARA'], [270, '01/28/2026'], [350, '02/01/2027'], [430, 'AIRBORNE ICING']],
      [[120, 'Dana Whitford'], [270, '11/02/2025'], [350, '01/15/2027'], [430, 'C208B- AS & GH PRACTICAL']]])] });
    expect(rows).toEqual([{ pilot: 'Clara Abernathy', item: 'AIRBORNE ICING', next: '2027-02-01' }, { pilot: 'Dana Whitford', item: 'C208B AS&GH PRACTICAL', next: '2027-01-15' }]);
  });

  it('says plainly when a PDF is not a Skyline report, or has nothing readable', () => {
    expect(() => rowsFromText({ confidence: 90, pages: [page([[[20, 'Dear Taiyo, your trip to Vancouver']]])] })).toThrow(/isn't a supported training report/);
    expect(() => rowsFromText({ confidence: null, pages: [{ w: 612, h: 792, source: 'none', words: [] }] })).toThrow(/No writing could be read/);
  });

  it('always lists what Skyline marks other than Ok, by its date or as not done, and nothing else outside the window', () => {
    const r = reportFromExport([
      { pilot: 'Ann Able', item: 'BE20 PPC', next: '2027-01-01', status: 'Urgent' },       // 14 days
      { pilot: 'Ann Able', item: 'BE20 Towing', next: null, status: 'Pending' },           // no date: not done
      { pilot: 'Ann Able', item: 'Dangerous goods', next: '2027-08-01', status: 'Remind' }, // past the window, but flagged
      { pilot: 'Ann Able', item: 'WHMIS', next: '2027-09-01', status: 'Ok' },              // past the window: left out
      { pilot: 'Bob Baker', item: 'RNP1', next: '2026-12-01', status: 'Critical' },        // expired
      { pilot: 'Bob Baker', item: 'MEL', next: null, status: 'Ok' },                       // no date, Ok: nothing to plan
    ], { on: '2026-12-18', days: 90, expired: false, practical: false });
    expect(r.rows.map((x) => `${x.pilot}|${x.item}|${x.band}|${x.status ?? ''}`)).toEqual(['Bob Baker|RNP1|expired|Critical', 'Ann Able|BE20 PPC|d30|Urgent', 'Ann Able|Dangerous goods|later|Remind']);
    expect(r.missing.map((x) => `${x.pilot}|${x.item}|${x.status}`)).toEqual(['Ann Able|BE20 Towing|Pending']);
    expect(r.pilots.map((p) => p.name)).toEqual(['Ann Able', 'Bob Baker']);
  });
});

describe('scanned Skyline reports, read by OCR', () => {
  it('reads a scanned Crew License Report by Pilot (three pages, two pilots, highlighted Pending rows)', async () => {
    const rows = rowsFromText(await readText(CREW, 'application/pdf'));
    const got = rows.map((r) => `${r.pilot}|${r.item}|${r.next ?? ''}|${r.status ?? ''}`);
    expect(got).toEqual([
      'Odalys Westbrook|AIRBORNE ICING|2027-09-01|Ok',
      'Odalys Westbrook|ANNUAL MEDICAL|2027-04-01|Ok',
      'Odalys Westbrook|BE20 PPC|2027-01-01|Urgent',
      'Odalys Westbrook|BE20 Towing||Pending',
      'Odalys Westbrook|CRM - INITIAL|2027-10-01|Ok',
      'Odalys Westbrook|DANGEROUS GOODS|2027-02-14|Remind',
      'Odalys Westbrook|Fire Extinguisher Training||Pending',
      'Odalys Westbrook|HEAVY LIFTING|2027-09-01|Ok',
      'Odalys Westbrook|Passport|2028-08-16|Ok',
      'Odalys Westbrook|RNP1|2026-12-01|Critical',
      'Odalys Westbrook|WHMIS|2027-09-01|Ok',
      'Tobin Prairie|AIRBORNE ICING|2027-12-01|Ok',
      'Tobin Prairie|C550 PPC||Pending',
      'Tobin Prairie|CRM = 1ST YEAR|2027-02-01|Urgent',
    ]);
  }, 120_000);

  it('reads a scanned Pilot Training Report (two pages)', async () => {
    const rows = rowsFromText(await readText(TRAINING, 'application/pdf'));
    expect(rows).toHaveLength(18);
    expect(rows.map((r) => r.pilot).filter((p, i, a) => a.indexOf(p) === i)).toEqual(['Clara Abernathy', 'Leo Bouchard', 'Dana Whitford', 'Piet Kowalski']);
    expect(rows).toContainEqual({ pilot: 'Dana Whitford', item: 'C208B AS&GH PRACTICAL', next: '2027-01-15' });
    expect(rows).toContainEqual({ pilot: 'Piet Kowalski', item: 'FATIGUE MANAGEMENT', next: '2027-01-01' });
  }, 120_000);
});

describe('the Reports page, with a PDF', () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  beforeEach(async () => { t = await testApp(); });
  afterEach(async () => { await t.close(); });

  /** Asks after a PDF report until it is ready, as the page does. */
  async function waitFor(admin: Awaited<ReturnType<typeof t.login>>, job: string) {
    for (let i = 0; i < 600; i++) {
      const r = await admin.get(`/api/reports/expiry/import/${job}`);
      if (r.status !== 200 || String(r.raw.headers['content-type']).includes('application/pdf')) return r;
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error('the report never came');
  }

  it('reads a scanned report in the background and hands back the PDF report once', async () => {
    t.addUser('a@x.ca', 'admin');
    const admin = await t.login('a@x.ca');
    const start = await admin.upload('/api/reports/expiry/import.pdf?on=2026-12-18&days=90', CREW, 'Crew licence report.pdf');
    expect(start.status, JSON.stringify(start.body)).toBe(202);
    const r = await waitFor(admin, start.body.job);
    expect(r.status, String(r.raw.body).slice(0, 200)).toBe(200);
    expect(String(r.raw.headers['content-disposition'])).toContain('Training to plan 90 days 2026-12-18');
    const pdf = await PDFDocument.load(r.raw.rawPayload);
    expect(pdf.getPageCount()).toBeGreaterThanOrEqual(1);
    // Only once: a second ask finds nothing.
    expect((await admin.get(`/api/reports/expiry/import/${start.body.job}`)).status).toBe(404);
  }, 120_000);

  it("keeps each person's report to them, and says plainly when the PDF is not a Skyline report", async () => {
    t.addUser('a@x.ca', 'admin'); t.addUser('b@x.ca', 'admin');
    const a = await t.login('a@x.ca'), b = await t.login('b@x.ca');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([612, 792]).drawText('Dear Taiyo, here is your trip to Vancouver on Saturday.', { x: 50, y: 700, size: 12, font });
    const start = await a.upload('/api/reports/expiry/import.pdf', Buffer.from(await doc.save()), 'trip.pdf');
    expect(start.status).toBe(202);
    expect((await b.get(`/api/reports/expiry/import/${start.body.job}`)).status).toBe(404);
    const r = await waitFor(a, start.body.job);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/isn't a supported training report/);
    const other = await a.upload('/api/reports/expiry/import.pdf', Buffer.from('hello'), 'notes.txt');
    expect(other.status).toBe(400);
    expect(other.body.error).toMatch(/\.xlsx file or a PDF/);
  }, 60_000);

  it('checks the file for viruses before opening it, and refuses it when the check cannot run', async () => {
    t.addUser('a@x.ca', 'admin');
    const a = await t.login('a@x.ca');
    const real = t.app.ctx.scanner.scan;
    try {
      t.app.ctx.scanner.scan = async () => ({ engine: 'test', clean: false, threat: 'Eicar' });
      for (const [f, n] of [[CREW, 'report.pdf'], [Buffer.from('PK'), 'report.xlsx']] as const) {
        const r = await a.upload('/api/reports/expiry/import.pdf', f, n);
        expect(r.status).toBe(400);
        expect(r.body.error).toMatch(/virus scan flagged/);
      }
      t.app.ctx.scanner.scan = async () => { throw new Error('no scanner'); };
      const down = await a.upload('/api/reports/expiry/import.pdf', CREW, 'report.pdf');
      expect(down.status).toBe(503);
    } finally { t.app.ctx.scanner.scan = real; }
  }, 60_000);
});
