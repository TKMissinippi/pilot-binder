// Finding the answer boxes on a blank form with no fillable fields (form wizard, phase 9): lines to write on, typed
// underscores, tick boxes, a table with Pass / Fail columns, a framed comments box and signature lines, on a form
// made on a computer and on the same form printed and scanned. Every form and name here is made up.
//
// fixtures/scan-check-form.pdf is test/helpers/flatform.ts rendered at 150 dpi in greyscale, turned 0.4 degrees,
// with scanner noise and a slight blur, saved as a JPEG inside a PDF (pdftoppm and ImageMagick, once).
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { detectFields, rasterLines, levelLines, cellsOf, type Suggestion } from '../src/lib/formDetect.js';
import { closeOcr } from '../src/lib/doctext.js';
import { flatFormPdf } from './helpers/flatform.js';
import { fillablePdf } from './helpers/fillable.js';
import { testApp } from './helpers/app.js';

const SCAN = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'scan-check-form.pdf'));
const LETTER = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'scan-medical.pdf'));
afterAll(async () => { await closeOcr(); });

/** What the made-up line check form has, in reading order. */
const EXPECTED: [string, Suggestion['type'], Record<string, unknown>?][] = [
  ['Candidate name', 'text', { bind: 'pilot.name' }],
  ['Licence number', 'text', { bind: 'pilot.licenceNumber' }],
  ['Aircraft registration', 'text'],
  ['Date', 'date', { bind: 'today' }],
  ['Day', 'checkbox'], ['Night', 'checkbox'],
  ['Taxi and take-off – Pass', 'checkbox'], ['Taxi and take-off – Fail', 'checkbox'], ['Taxi and take-off – Remarks', 'textarea'],
  ['Climb and cruise – Pass', 'checkbox'], ['Climb and cruise – Fail', 'checkbox'], ['Climb and cruise – Remarks', 'textarea'],
  ['Approach and landing – Pass', 'checkbox'], ['Approach and landing – Fail', 'checkbox'], ['Approach and landing – Remarks', 'textarea'],
  ['Examiner comments', 'textarea'],
  ['Examiner signature', 'signature', { signer: 'examiner', required: true }],
  ['Candidate signature', 'signature', { signer: 'candidate', required: true }],
];
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

describe('finding the answer boxes', () => {
  it('on a form made on a computer: every blank, named after its words, nothing else', async () => {
    const r = await detectFields(await flatFormPdf());
    expect(r).toMatchObject({ pages: 1, scanned: 0 });
    expect(r.fields.map((f) => [f.label, f.type])).toEqual(EXPECTED.map(([l, ty]) => [l, ty]));
    for (const [label, , extra] of EXPECTED) if (extra) expect(r.fields.find((f) => f.label === label)).toMatchObject(extra);
    const by = (l: string) => r.fields.find((f) => f.label === l)!;
    // Places: on the line (the box sits on it, one line high), in the cell, in the square.
    expect(by('Candidate name').place).toEqual({ page: 0, x: 160, y: 698.5, w: 200, h: 18 });
    expect(by('Day').place).toEqual({ page: 0, x: 60, y: 640, w: 10, h: 10 });
    // A signature line gets room above it for the signature, not one line of text.
    expect(by('Examiner signature').place).toEqual({ page: 0, x: 60, y: 330.5, w: 200, h: 40 });
    expect(by('Climb and cruise – Pass').place).toEqual({ page: 0, x: 260, y: 550, w: 40, h: 20 });
    // The comments box keeps the space under its label.
    expect(by('Examiner comments').place).toMatchObject({ x: 60, y: 400, w: 492 });
    expect(by('Examiner comments').place.h).toBeLessThan(88);
    // Keys are unique and usable; the title rule and the table's heading cells are not fields.
    expect(new Set(r.fields.map((f) => f.key)).size).toBe(r.fields.length);
    expect(r.fields.every((f) => /^[a-z][a-zA-Z0-9_]{0,39}$/.test(f.key))).toBe(true);
    expect(r.fields.some((f) => f.place.y > 720)).toBe(false);
  });

  it('on the same form printed and scanned (slightly crooked, noisy): the same boxes, labels read with OCR', async () => {
    const r = await detectFields(SCAN);
    expect(r).toMatchObject({ pages: 1, scanned: 1 });
    const flat = await detectFields(await flatFormPdf());
    expect(r.fields).toHaveLength(flat.fields.length);
    // OCR may misread a word now and then; at least all but one label must match, and every kind and place.
    const same = r.fields.filter((f, i) => f.label === flat.fields[i].label).length;
    expect(same).toBeGreaterThanOrEqual(flat.fields.length - 1);
    r.fields.forEach((f, i) => {
      const g = flat.fields[i];
      expect(f.type).toBe(g.type);
      // (Within 4 points across: where a row of typed underscores starts on the flat form is itself worked out
      // from the width of its letters, and the scanned line is found to the pixel.)
      expect(near(f.place.x, g.place.x, 4) && near(f.place.y, g.place.y, 3) && near(f.place.w, g.place.w, 6)).toBe(true);
    });
    expect(r.fields.find((f) => f.type === 'signature' && f.signer === 'candidate')).toBeTruthy();
  }, 60_000);

  it('suggests nothing much on a scanned letter that is not a form', async () => {
    const r = await detectFields(LETTER);
    expect(r.scanned).toBe(1);
    expect(r.fields.length).toBeLessThanOrEqual(2);
  }, 60_000);

  it('leaves out boxes already taken by a field, and keys already in use', async () => {
    const all = await detectFields(await flatFormPdf());
    const name = all.fields.find((f) => f.label === 'Candidate name')!;
    const r = await detectFields(await flatFormPdf(), { skip: [[name.place]], used: new Set(['licence_number']) });
    expect(r.fields.some((f) => f.label === 'Candidate name')).toBe(false);
    expect(r.fields.find((f) => f.label === 'Licence number')!.key).toBe('licence_number_2');
  });

  it('follows a slightly slanted scanned line and keeps lines apart from letters', () => {
    // 400 x 200 white picture: a line 300 px long that drops 4 px (about 0.8 degrees), a 20 px square, and a short
    // thick blob (a letter's stroke, not a line).
    const w = 400, h = 200, g = new Uint8Array(w * h).fill(250);
    for (let x = 50; x < 350; x++) { const y = 40 + Math.floor((x - 50) / 75); g[y * w + x] = 10; g[(y + 1) * w + x] = 10; }
    for (let i = 0; i <= 20; i++) { g[100 * w + 50 + i] = 0; g[120 * w + 50 + i] = 0; g[(100 + i) * w + 50] = 0; g[(100 + i) * w + 70] = 0; }
    for (let y = 150; y < 165; y++) for (let x = 200; x < 214; x++) g[y * w + x] = 0;
    const px = rasterLines(g, w, h, 12);
    const long = px.filter((l) => Math.abs(l.x1 - l.x0) > 200);
    expect(long).toHaveLength(1);
    expect(long[0].x0).toBe(50); expect(long[0].x1).toBe(349);
    const { h: hs, v: vs } = levelLines(px, 2);
    const sq = cellsOf(hs, vs, 2.5).filter((c) => c.w < 30);
    expect(sq).toHaveLength(1);
    expect(sq[0]).toMatchObject({ x: 50, w: 20 });
    expect(px.some((l) => l.x0 >= 199 && l.x1 <= 214 && l.y0 >= 150)).toBe(false);
  });
});

describe('finding the answer boxes in the form wizard', () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  beforeEach(async () => { t = await testApp(); });
  afterEach(async () => { await t.close(); });

  it('suggests fields for a flat form, leaves out boxes already used, and only for admins', async () => {
    t.addUser('admin@x.ca', 'admin'); t.addUser('tc@x.ca', 'training_captain', 'BE20');
    const admin = await t.login('admin@x.ca');
    const up = await admin.upload('/api/forms/templates/upload', await flatFormPdf(), 'DEMO line check.pdf', { name: 'DEMO line check' });
    expect(up.status).toBe(200);
    expect(up.body.fields).toBe(0);
    const id = up.body.id;
    const r = await admin.post(`/api/forms/templates/${id}/detect`, {});
    expect(r.status).toBe(200);
    expect(r.body.fields.map((f: Suggestion) => f.label)).toEqual(EXPECTED.map(([l]) => l));
    // Keep two, as the editor does (without the reason), and look again: those two are not suggested twice.
    const keep = r.body.fields.filter((f: Suggestion) => ['Candidate name', 'Examiner signature'].includes(f.label)).map(({ why: _w, ...f }: Suggestion) => f);
    const put = await admin.put(`/api/forms/templates/${id}`, { name: 'DEMO line check', itemId: null, fields: keep });
    expect(put.status).toBe(200);
    expect(put.body.fields.map((f: Suggestion) => f.place)).toEqual(keep.map((f: Suggestion) => f.place));
    const again = await admin.post(`/api/forms/templates/${id}/detect`, {});
    expect(again.body.fields).toHaveLength(EXPECTED.length - 2);
    expect(again.body.fields.some((f: Suggestion) => f.label === 'Candidate name' || f.key === 'candidate_name')).toBe(false);
    // Nothing was saved by looking.
    expect(JSON.parse((t.db.prepare('SELECT fields FROM form_templates WHERE id = ?').get(id) as { fields: string }).fields)).toHaveLength(2);
    // Training captains cannot set up forms.
    const tc = await t.login('tc@x.ca');
    expect((await tc.post(`/api/forms/templates/${id}/detect`, {})).status).toBe(403);
  });

  it('a form made in the app has no PDF to look at', async () => {
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    const id = (await admin.post('/api/forms/templates', { name: 'Typed form', itemId: null, fields: [] })).body.id;
    const r = await admin.post(`/api/forms/templates/${id}/detect`, {});
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/no PDF/);
  });

  it('a fillable form: its own fields are not suggested again', async () => {
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    const up = await admin.upload('/api/forms/templates/upload', await fillablePdf(), 'DEMO PPC.pdf', { name: 'DEMO PPC' });
    const r = await admin.post(`/api/forms/templates/${up.body.id}/detect`, {});
    expect(r.status).toBe(200);
    const have = (await admin.get(`/api/forms/templates/${up.body.id}`)).body.fields as Suggestion[];
    for (const f of r.body.fields as Suggestion[]) for (const h of have) {
      const o = Math.min(f.place.x + f.place.w, h.place!.x + h.place!.w) - Math.max(f.place.x, h.place!.x);
      const v = Math.min(f.place.y + f.place.h, h.place!.y + h.place!.h) - Math.max(f.place.y, h.place!.y);
      expect(o > 0 && v > 0 && o * v > f.place.w * f.place.h * 0.3).toBe(false);
    }
  });
});
