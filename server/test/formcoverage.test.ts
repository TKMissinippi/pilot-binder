// Every page, every box: a long form is read whole, and a form with a page that is not fully set up cannot be
// published. (The form that started this had 778 fillable boxes on six pages; the reader used to stop at 200.)
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { bigFormPdf, BIG } from './helpers/bigform.js';
import { readFormPdf, fillFormPdf, signerOf } from '../src/lib/formPdf.js';
import { PDFDocument, PDFName } from 'pdf-lib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPages } from '../src/lib/formDetect.js';
import { checkPages, coverageProblems, softPages, dismissalOf, type PageSeen } from '../src/lib/formCoverage.js';
import { checkAnswers } from '../src/lib/formRules.js';
import { grayPng } from '../src/lib/png.js';
import { eachPdfPage } from '../src/lib/doctext.js';
import type { FieldDef } from '../src/lib/forms.js';

const perPage = (fields: FieldDef[]) => Array.from({ length: BIG.pages }, (_, i) => fields.filter((f) => f.place?.page === i).length);
const png = () => { const w = 300, h = 100, g = Buffer.alloc(w * h, 255); for (let x = 20; x < 280; x++) { const y = Math.round(50 + 25 * Math.sin(x / 15)); for (let d = -2; d <= 2; d++) g[(y + d) * w + x] = 0; } return grayPng(g, w, h); };

describe('reading a long fillable form', () => {
  it('reads every field on every page: nothing past the 200th is dropped', async () => {
    const big = await bigFormPdf();
    expect(big.fields).toBeGreaterThan(600);
    const r = await readFormPdf(big.pdf);
    expect(r.problems).toEqual([]);
    expect(r.fields).toHaveLength(big.fields);
    // Fields on every page but the instructions page, the last page included.
    expect(perPage(r.fields)).toEqual([144, 140, 138, 140, 0, 103]);
    expect(new Set(r.fields.map((f) => f.key)).size).toBe(r.fields.length);
  });

  it('gives each radio button its own tick box, and a field shown twice a box in each place', async () => {
    const r = await readFormPdf((await bigFormPdf()).pdf);
    const radios = r.fields.filter((f) => f.pdfName === 'position');
    expect(radios.map((f) => [f.type, f.pdfOption, f.group?.pick])).toEqual([['checkbox', 'PIC', 'max1'], ['checkbox', 'SIC', 'max1']]);
    expect(radios[0].place!.x).not.toBe(radios[1].place!.x);
    const names = r.fields.filter((f) => f.pdfName === 'trainee_name');
    expect(names.map((f) => f.place!.page)).toEqual([0, BIG.pages - 1]);
    expect(names[0]).toMatchObject({ bind: 'pilot.name' });
    expect(names[1]).toMatchObject({ copyOf: names[0].key, pdfWidget: 1 });
    // A text field the form names as a signature is a signature box; the drop-downs keep their choices, less the blank one.
    expect(r.fields.filter((f) => f.type === 'signature').map((f) => [f.pdfName, f.signer])).toEqual([['tp_signature', 'examiner'], ['trainee_signature', 'candidate']]);
    expect(r.fields.find((f) => f.pdfName === 'p2_r1_s1')).toMatchObject({ type: 'select', options: ['1', '2', '3', '4', 'B1', 'N/A'] });
  });
});

describe('the page-by-page check', () => {
  it('looks at every page on its own and finds boxes the PDF has no field for', async () => {
    const big = await bigFormPdf();
    const seen = await detectPages(big.pdf);
    expect(seen).toHaveLength(BIG.pages);
    expect(seen.map((p) => p.boxes.length)).toEqual([144, 140, 140, 140, 0, 103]);
    // Drawn on a computer: read from its lines, not taken for a picture of the page.
    expect(seen.every((p) => !p.scanned && p.dpi == null && !p.error)).toBe(true);
    const { fields } = await readFormPdf(big.pdf);
    const checks = checkPages(BIG.pages, seen, fields, null);
    expect(checks.map((c) => c.state)).toEqual(['ok', 'ok', 'open', 'ok', 'empty', 'ok']);
    expect(checks[BIG.forgottenPage].open.map((b) => b.label)).toEqual(['Exercise 3.5 – Session 4', 'Exercise 3.5 – Session 5']);
    expect(coverageProblems(checks)).toEqual(['Page 3: 2 boxes seen on the page are not set up.', 'Page 5 has no boxes set up.']);
    // Settled: the two boxes become fields (or are set aside), and the instructions page is confirmed.
    const added = [...fields, ...checks[2].open.map((b) => ({ ...b, required: false }) as unknown as FieldDef)];
    expect(checkPages(BIG.pages, seen, added, { pages: { 4: { ok: true } } }).every((c) => c.state === 'ok')).toBe(true);
    const aside = { pages: { 2: { dismissed: checks[2].open.map((b) => dismissalOf(b.place)) }, 4: { ok: true } } };
    expect(checkPages(BIG.pages, seen, fields, aside).every((c) => c.state === 'ok')).toBe(true);
    // Taking a field away afterwards opens its page again: a decision covers only what was decided.
    expect(checkPages(BIG.pages, seen, fields.filter((f) => f.pdfName !== 'p1_r1_s1'), aside)[0]).toMatchObject({ state: 'open', open: [{ label: 'Exercise 1.1 – Session 1' }] });
  });

  it('a flat form of six pages gives up every box, far past 200', async () => {
    const flat = await bigFormPdf({ fillable: false });
    const seen = await detectPages(flat.pdf);
    expect(seen.reduce((n, p) => n + p.boxes.length, 0)).toBe(667);
    expect(seen[BIG.pages - 1].boxes.filter((b) => b.type === 'signature').map((b) => b.label)).toEqual(['Training pilot signature', 'Trainee signature']);
    expect(seen[0].boxes.filter((b) => b.type === 'checkbox').map((b) => b.label)).toEqual(['PIC', 'SIC', 'Night']);
  });

  it('a page that could not be read never passes by itself, and soft pictures are reported', () => {
    const page = (o: Partial<PageSeen> = {}): PageSeen => ({ boxes: [], scanned: false, dpi: null, words: 50, lines: 10, ...o });
    const f = [{ place: { page: 0, x: 10, y: 10, w: 50, h: 12 } }, { place: { page: 1, x: 10, y: 10, w: 50, h: 12 } }];
    const seen = [page(), page({ error: 'the picture on this page could not be decoded' })];
    expect(checkPages(3, seen, f, null).map((c) => c.state)).toEqual(['ok', 'unread', 'unread']); // page 3 has no reading at all
    expect(checkPages(2, seen, f, { pages: { 1: { ok: true } } }).map((c) => c.state)).toEqual(['ok', 'ok']);
    expect(checkPages(2, null, f, null).map((c) => c.state)).toEqual(['unread', 'unread']);
    expect(softPages([page({ scanned: true, dpi: 150 }), page({ scanned: true, dpi: 300 }), page({ scanned: true, dpi: 172 })])).toEqual({ pages: [0, 2], dpi: 150 });
    expect(softPages([page()])).toBeNull();
  });

  it('gives a scanned page the resolution its file holds, and reports a scan that cannot be decoded', async () => {
    // A 100 dpi scan is drawn at 150 dpi to be read; the page's resolution is still the scan's own.
    const low = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scanners', 'low-dpi-100-jpeg.pdf'));
    const seen = await detectPages(low, { ocr: false });
    expect(seen[0]).toMatchObject({ scanned: true, dpi: 100 });
    expect(seen[0].error).toBeUndefined();
    // A scan the reader cannot decode leaves the page not read (checked by eye), never read as blank.
    const pdf = await PDFDocument.create();
    const bad = pdf.context.register(pdf.context.stream(Buffer.from('garbage-not-a-jbig2-stream'.repeat(50)), { Type: 'XObject', Subtype: 'Image', Width: 2480, Height: 3508, ColorSpace: 'DeviceGray', BitsPerComponent: 1, Filter: 'JBIG2Decode' }));
    const pg = pdf.addPage([612, 792]);
    pg.node.setXObject(PDFName.of('Im0'), bad);
    pg.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.stream('q 612 0 0 792 0 0 cm /Im0 Do Q')));
    const [bp] = await detectPages(Buffer.from(await pdf.save()), { ocr: false });
    expect(bp).toMatchObject({ scanned: true, error: 'a picture on this page could not be decoded' });
    expect(checkPages(1, [bp], [], null)[0].state).toBe('unread');
  }, 60_000);
});

describe('a long form in the app', () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  beforeEach(async () => { t = await testApp(); });
  afterEach(async () => { await t.close(); });

  it('is set up whole, and cannot be published until every page is settled', async () => {
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    const big = await bigFormPdf();
    const up = await admin.upload('/api/forms/templates/upload', big.pdf, 'DEMO training form.pdf', { name: 'DEMO training form' });
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ fields: big.fields, pages: BIG.pages, toCheck: 2, problems: [] });
    const id = up.body.id;
    const tpl = (await admin.get(`/api/forms/templates/${id}`)).body;
    expect(tpl.fields).toHaveLength(big.fields);
    expect(tpl.seen).toHaveLength(BIG.pages);
    // Publishing is refused, and says which pages.
    const no = await admin.post(`/api/forms/templates/${id}/publish`);
    expect(no.status).toBe(400);
    expect(no.body.error).toMatch(/not ready to publish. Page 3: 2 boxes seen on the page are not set up. Page 5 has no boxes set up./);
    // The admin adds the two boxes found and confirms the instructions page; all of it saves in one go.
    const { again } = { again: (await admin.post(`/api/forms/templates/${id}/detect`, {})).body };
    expect(again.fields.map((f: any) => f.label)).toEqual(['Exercise 3.5 – Session 4', 'Exercise 3.5 – Session 5']);
    const fields = [...tpl.fields, ...again.fields.map(({ why: _w, ...f }: any) => f)];
    const half = await admin.put(`/api/forms/templates/${id}`, { name: tpl.name, itemId: null, fields });
    expect(half.status).toBe(200);
    expect((await admin.post(`/api/forms/templates/${id}/publish`)).body.error).toMatch(/Page 5 has no boxes set up/);
    const put = await admin.put(`/api/forms/templates/${id}`, { name: tpl.name, itemId: null, fields, review: { pages: { 4: { ok: true } } } });
    expect(put.status).toBe(200);
    expect(put.body.fields).toHaveLength(big.fields + 2);
    expect((await admin.post(`/api/forms/templates/${id}/publish`)).body).toEqual({ version: 1 });
    const log = (t.db.prepare("SELECT action, detail FROM audit_log WHERE entity = 'form_template' ORDER BY id").all() as { action: string; detail: string }[]);
    expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(['form_template.uploaded', 'form_template.publish_refused', 'form_template.pages_reviewed', 'form_template.published']));
    expect(JSON.parse(log.find((l) => l.action === 'form_template.uploaded')!.detail).perPage).toEqual([144, 140, 138, 140, 0, 103]);
    // A new edition of the PDF is checked afresh: the old decisions do not carry over to different pages.
    const flat = await bigFormPdf({ fillable: false });
    const re = await admin.upload(`/api/forms/templates/${id}/pdf`, flat.pdf, 'edition 2.pdf', {}, 'PUT');
    expect(re.status).toBe(200);
    expect(re.body.review).toEqual({});
  }, 60_000);
});

describe('filling a long form', () => {
  it('prints the ticked radio button, and signs only the boxes that were signed', async () => {
    const big = await bigFormPdf();
    const { fields } = await readFormPdf(big.pdf);
    const base = { original: big.pdf, template: 'DEMO', version: 1, pilot: 'Pat Example', completedOn: '2026-12-01', result: 'pass' as const, fields,
      signers: [{ step: 0, stepName: 'Examiner', candidate: false, name: 'Ex Aminer', at: '2026-12-01T10:00:00Z', png: png() }, { step: 0, stepName: 'Examiner', candidate: true, name: 'Pat Example', at: '2026-12-01T10:00:00Z', png: png() }] };
    const data = { trainee_name: 'Pat Example', position_sic: true, position_pic: false, p6_r20_s5: 'B1' };
    const images = (pdf: Buffer) => pdf.toString('latin1').split('/Subtype /Image').length - 1;
    const both = await fillFormPdf({ ...base, data: { ...data, tp_signature: true, trainee_signature: true } });
    const one = await fillFormPdf({ ...base, data: { ...data, tp_signature: true, trainee_signature: false } });
    const legacy = await fillFormPdf({ ...base, data });   // a form signed before boxes were signed one by one
    expect(images(both) - images(one)).toBe(1);
    expect(images(legacy)).toBe(images(both));
  }, 60_000);

  it('prints an answer longer than the limit the form set in its own box, not on the signing record page', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    const sheet = pdf.getForm().createTextField('logbook_sheet'); sheet.setMaxLength(4); sheet.addToPage(page, { x: 50, y: 700, width: 120, height: 16 });
    const comb = pdf.getForm().createTextField('code'); comb.setMaxLength(3); comb.enableCombing(); comb.addToPage(page, { x: 50, y: 600, width: 60, height: 16 });
    const original = Buffer.from(await pdf.save());
    const { fields } = await readFormPdf(original);
    const out = await fillFormPdf({ original, template: 'DEMO', version: 1, pilot: 'Pat Example', completedOn: '2026-12-01', result: 'pass', fields, signers: [], data: { logbook_sheet: 'BE20 C-GDEM', code: 'ABCD' } });
    expect((await PDFDocument.load(out)).getPageCount()).toBe(2);
    const pages: string[] = [];
    await eachPdfPage(out, async (p) => { pages.push(p.textWords.map((w) => w.t).join(' ')); });
    expect(pages[0]).toContain('C-GDEM');
    // Only the comb field (one square per letter) is too short, so only it is listed on the signing record page.
    expect(pages[1]).toMatch(/Code\s+ABCD/);
    expect(pages[1]).not.toMatch(/Logbook/i);
  }, 30_000);

  it('the training pilot signs as the examiner; the pilot being trained as the candidate', () => {
    expect(signerOf('Right seat conversion: training pilot signature')).toBe('examiner');
    expect(signerOf('Training captain signature')).toBe('examiner');
    expect(signerOf('Check pilot signature')).toBe('examiner');
    expect(signerOf('Pilot signature')).toBe('candidate');
    expect(signerOf('Trainee signature')).toBe('candidate');
  });

  it('a signature box can be needed only when another box is ticked', () => {
    const fields = [
      { key: 'applicable', label: 'Applicable', type: 'checkbox' as const },
      { key: 'sig', label: 'Right seat signature', type: 'signature' as const, requiredIf: { key: 'applicable' } },
      { key: 'always', label: 'Recommendation signature', type: 'signature' as const, required: true },
    ];
    expect(checkAnswers(fields, { applicable: false, sig: false, always: true })).toEqual([]);
    expect(checkAnswers(fields, { applicable: true, sig: false, always: false }).map((p) => p.key)).toEqual(['sig', 'always']);
    expect(checkAnswers(fields, { applicable: true, sig: true, always: true })).toEqual([]);
    // Signatures taken on a pad beside the form say nothing per box, and are left to the caller as before.
    expect(checkAnswers(fields, { applicable: true })).toEqual([]);
  });
});
