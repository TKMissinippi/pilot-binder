import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { datesIn, linesOf, suggest, bestItem, bestPilot } from '../src/lib/suggest.js';
import { readText, startTextWorker, closeOcr, type DocText } from '../src/lib/doctext.js';
import { testApp } from './helpers/app.js';

const SCAN = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'scan-medical.pdf'));
afterAll(async () => { await closeOcr(); });

/** A one-page document from lines of text, top to bottom. */
const doc = (...lines: string[]): DocText => ({
  confidence: 90,
  pages: [{ w: 612, h: 792, source: 'ocr', words: lines.flatMap((l, i) => l.split(' ').map((t, j) => ({ t, x: 50 + j * 60, y: 700 - i * 20, w: 50, h: 10 }))) }],
});

describe('dates on documents', () => {
  it('reads the formats certificates use, and skips ones that could be read two ways', () => {
    expect(datesIn('Expires 2027-03-31')).toEqual(['2027-03-31']);
    expect(datesIn('Valid until 31 Mar 2027')).toEqual(['2027-03-31']);
    expect(datesIn('Valid until 31-MAR-2027')).toEqual(['2027-03-31']);
    expect(datesIn('Date of issue: March 14, 2026')).toEqual(['2026-03-14']);
    expect(datesIn("Date d'expiration 31 mars 2027")).toEqual(['2027-03-31']);
    expect(datesIn('Expiry 31/03/2027')).toEqual(['2027-03-31']);
    expect(datesIn('Expiry 03/31/2027')).toEqual(['2027-03-31']);
    expect(datesIn('Expiry 03/04/2027')).toEqual([]);           // March 4 or April 3: not guessed
    expect(datesIn('Expiry 2027-02-30')).toEqual([]);           // not a real day
    expect(datesIn('Issued 2026-03-14 Expires 2027-03-31')).toEqual(['2026-03-14', '2027-03-31']);
  });

  it('reads Canadian passport dates (month in both languages) and dates written with 14th or 1er', () => {
    expect(datesIn('14 MAR /MARS 2034')).toEqual(['2034-03-14']);
    expect(datesIn('21 JAN/JANV 2031')).toEqual(['2031-01-21']);
    expect(datesIn('03 AUG /AOÛT 2030')).toEqual(['2030-08-03']);
    expect(datesIn('10 DEC /DÉC 2029')).toEqual(['2029-12-10']);
    expect(datesIn('Completed March 14th, 2026')).toEqual(['2026-03-14']);
    expect(datesIn('Completed 14th March 2026')).toEqual(['2026-03-14']);
    expect(datesIn('on the 2nd day of May, 2026')).toEqual(['2026-05-02']);
    expect(datesIn('le 1er mars 2026')).toEqual(['2026-03-01']);
    expect(datesIn('12 Street 2026')).toEqual([]);              // not a month
    const s = suggest(doc('PASSPORT / PASSEPORT', 'Date of birth / Date de naissance', '02 FEB /FÉVR 1985', 'Date of issue / Date de délivrance', '14 MAR /MARS 2024',
      "Date of expiry / Date d'expiration", '14 MAR /MARS 2034'), [], '2026-12-05');
    expect([s.issued?.date, s.expiry?.date]).toEqual(['2024-03-14', '2034-03-14']);
  });

  it('labels dates by the words beside them or on the line above', () => {
    const s = suggest(doc('Medical Certificate', 'Date of examination 2026-03-14', 'Date of expiry', '2027-03-31'), [], '2026-12-05');
    expect(s.issued).toEqual({ date: '2026-03-14', line: 'Date of examination 2026-03-14' });
    expect(s.expiry).toEqual({ date: '2027-03-31', line: 'Date of expiry / 2027-03-31' });
    const both = suggest(doc('Issued 2026-03-14 Expires 2027-03-31'), [], '2026-12-05');
    expect([both.issued?.date, both.expiry?.date]).toEqual(['2026-03-14', '2027-03-31']);
    // A future "issue" date is not suggested; unlabelled dates are not guessed.
    expect(suggest(doc('Completed 2027-01-01', 'Printed 2026-11-30'), [], '2026-12-05')).toMatchObject({ issued: null, expiry: null });
  });

  it('suggests the item whose name the document matches, and nothing when it is unclear', () => {
    const items = [{ id: 1, name: 'Medical certificate' }, { id: 2, name: 'BE20 PPC' }, { id: 3, name: 'Dangerous Goods' }, { id: 4, name: 'C550 PPC' }];
    expect(bestItem(doc('MEDICAL CERTIFICATE', 'Category 1'), items)?.name).toBe('Medical certificate');
    expect(bestItem(doc('Pilot Proficiency Check BE20 PPC'), items)?.name).toBe('BE20 PPC');
    expect(bestItem(doc('PPC record'), items)).toBeNull();     // which PPC? not guessed
    expect(bestItem(doc('Weather report'), items)).toBeNull();
    // The name printed as a heading beats the same words scattered over the page.
    const more = [...items, { id: 5, name: 'Pilot licence' }];
    expect(bestItem(doc('MEDICAL CERTIFICATE', 'Licence number DEMO-1', 'for testing the pilot binder'), more)?.name).toBe('Medical certificate');
    expect(bestItem(doc('Pilot licence', 'Medical category 1', 'see certificate'), more)?.name).toBe('Pilot licence');
  });

  it('is sure only when the name reads as the document\'s title, so a one-word name found anywhere is just a hint', () => {
    const items = [{ id: 1, name: 'Medical certificate' }, { id: 2, name: 'Signature' }, { id: 3, name: 'Passport' }];
    expect(bestItem(doc('MEDICAL CERTIFICATE', 'Category 1'), items)).toMatchObject({ name: 'Medical certificate', sure: true });
    // A check form with a signature line at the bottom is not a "Signature" record.
    const form = doc('PILOT PROFICIENCY CHECK', ...Array.from({ length: 12 }, (_, i) => `Exercise ${i + 1} steep turns stalls satisfactory`), 'Examiner signature');
    expect(bestItem(form, items)).toMatchObject({ name: 'Signature', sure: false });
    expect(bestItem(doc('CANADA PASSPORT', 'Surname EXAMPLE'), items)).toMatchObject({ name: 'Passport', sure: true });
  });
});

describe('the pilot named on a document', () => {
  const pilots = [{ id: 1, name: 'Casey Nakamura' }, { id: 2, name: 'Jordan Nakamura' }, { id: 3, name: 'Casey Bell' }, { id: 4, name: 'Ana María López' }];
  it('finds the one pilot whose full name is printed, in any order and case', () => {
    expect(bestPilot(doc('AVIATION DOCUMENT', 'Name / Nom: NAKAMURA, Casey'), pilots)).toEqual({ id: 1, name: 'Casey Nakamura' });
    expect(bestPilot(doc('Surname LOPEZ', 'Given names ANA MARIA'), pilots)).toEqual({ id: 4, name: 'Ana María López' });
  });
  it('does not guess from a first or last name alone, or when two pilots fit', () => {
    expect(bestPilot(doc('Examiner: Casey'), pilots)).toBeNull();
    expect(bestPilot(doc('NAKAMURA'), pilots)).toBeNull();
    expect(bestPilot(doc('Casey Nakamura and Jordan Nakamura'), pilots)).toBeNull();
  });
});

describe('suggestions from a real scan', () => {
  it('finds the item, issue date and expiry on the scanned certificate', async () => {
    const t = await readText(SCAN, 'application/pdf');
    expect(linesOf(t)).toContain('Date of expiry 2027-03-31');
    const s = suggest(t, [{ id: 7, name: 'Medical certificate' }, { id: 8, name: 'BE20 PPC' }, { id: 9, name: 'Pilot licence' }], '2026-12-05');
    expect(s.item?.id).toBe(7);
    expect(s.expiry).toEqual({ date: '2027-03-31', line: 'Date of expiry 2027-03-31' });
    expect(s.issued).toEqual({ date: '2026-03-14', line: 'Date of examination 2026-03-14' });
  }, 60_000);

  it('shows the approver what the document says beside what the pilot entered', async () => {
    const t = await testApp();
    try {
      t.addUser('admin@x.ca', 'admin'); t.addUser('tc550@x.ca', 'training_captain', 'C550');
      const med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain'], personal: true });
      const p = t.addPilot('Pat Example', ['BE20 Captain']);
      t.ctx.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, med);
      const pilot = await t.login(p.email);
      // The pilot types the wrong year.
      const sent = await pilot.upload('/api/my/submit', SCAN, 'medical.pdf', { itemId: String(med), documentExpiry: '2026-03-31' });
      expect(sent.status).toBe(200);
      const admin = await t.login('admin@x.ca');
      expect((await admin.get('/api/approvals')).body[0].read).toBeNull(); // not read yet
      await startTextWorker({ db: t.ctx.db, key: t.ctx.key, read: (id) => t.ctx.docs.read(id), autostart: false }).runOnce();
      const q = (await admin.get('/api/approvals')).body[0];
      expect(q.read.item).toEqual({ name: 'Medical certificate', matches: true });
      expect(q.read.expiry).toMatchObject({ date: '2027-03-31', differs: true });
      expect(q.read.issued).toMatchObject({ date: '2026-03-14' });
      // Someone who may not see the document doesn't get what it says either.
      const tc = (await (await t.login('tc550@x.ca')).get('/api/approvals')).body;
      expect(tc.every((r: any) => r.read === null)).toBe(true);
    } finally { await t.close(); }
  }, 90_000);
});
