import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { testApp, pdfBytes } from './helpers/app.js';
import { fillablePdf } from './helpers/fillable.js';
import { readFormPdf, sanitizeFormPdf } from '../src/lib/formPdf.js';
import { pdfActiveContent } from '../src/lib/scan.js';
import { grayPng } from '../src/lib/png.js';
import { setProfile } from '../src/lib/pilots.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

/** A drawn signature: a dark scribble on white, as the signature pad sends it. */
const signature = () => {
  const w = 300, h = 100, g = Buffer.alloc(w * h, 255);
  for (let x = 20; x < 280; x++) { const y = Math.round(50 + 25 * Math.sin(x / 15)); for (let d = -2; d <= 2; d++) g[(y + d) * w + x] = 0; }
  return `data:image/png;base64,${grayPng(g, w, h).toString('base64')}`;
};
async function textOf(pdf: Buffer) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 } as any).promise;
  const out: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) out.push((await (await doc.getPage(n)).getTextContent()).items.map((i: any) => i.str).join(' '));
  await doc.loadingTask.destroy();
  return out;
}
const upload = (c: Awaited<ReturnType<T['login']>>, pdf: Buffer, name?: string) => c.upload('/api/forms/templates/upload', pdf, 'DEMO PPC form.pdf', name ? { name } : {});

describe('reading a blank fillable PDF form', () => {
  it('takes out scripts and reads each field: kind, place, tooltip, choices, signature boxes, what fills itself', async () => {
    const raw = await fillablePdf();
    expect(pdfActiveContent(raw)).toEqual(['JavaScript']);
    const clean = await sanitizeFormPdf(raw);
    expect(clean.removed).toEqual(['JavaScript']);
    expect(pdfActiveContent(clean.pdf)).toEqual([]);
    const r = await readFormPdf(clean.pdf);
    expect(r.pages).toEqual([{ w: 612, h: 792 }]);
    const by = Object.fromEntries(r.fields.map((f) => [f.key, f]));
    expect(r.problems).toEqual([]);
    // A set of radio buttons comes out as one tick box per button, each on its own button.
    expect(r.fields.map((f) => f.key)).toEqual(['cand_name', 'licence_no', 'check_date', 'aircraft', 'seat', 'briefing_ok', 'overall_result_pass', 'overall_result_fail', 'comments', 'sig_examiner', 'sig_candidate']);
    expect(by.cand_name).toMatchObject({ label: 'Candidate name', type: 'text', bind: 'pilot.name', place: { page: 0 } });
    expect(by.licence_no).toMatchObject({ type: 'text', bind: 'pilot.licenceNumber' });
    expect(by.check_date).toMatchObject({ type: 'date', bind: 'today' });
    expect(by.seat).toMatchObject({ type: 'select', options: ['Left (PIC)', 'Right (SIC)'] });
    expect(by.overall_result_pass).toMatchObject({ type: 'checkbox', pdfName: 'overall_result', pdfOption: 'Pass', label: 'Overall result: Pass', group: { pick: 'max1' } });
    expect(by.overall_result_fail).toMatchObject({ type: 'checkbox', pdfName: 'overall_result', pdfOption: 'Fail', pdfWidget: 1, group: by.overall_result_pass.group });
    expect(by.overall_result_fail.place!.x).toBeGreaterThan(by.overall_result_pass.place!.x);
    expect(by.briefing_ok.type).toBe('checkbox');
    expect(by.comments.type).toBe('textarea');
    expect(by.sig_examiner).toMatchObject({ type: 'signature', signer: 'examiner', required: true });
    expect(by.sig_candidate).toMatchObject({ type: 'signature', signer: 'candidate' });
    expect(by.sig_examiner.place).toEqual({ page: 0, x: 60, y: 220, w: 220, h: 70 });
  });
});

describe('form templates from PDFs: draft, publish, versions, filling', () => {
  async function setup() {
    t.addUser('admin@x.ca', 'admin'); t.addUser('chief@x.ca', 'chief_pilot'); t.addUser('tc@x.ca', 'training_captain', 'BE20');
    const ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
    const p = t.addPilot('Pat Example', ['BE20 Captain']);
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, ppc);
    setProfile(t.db, t.ctx.key, p.pid, { licenceNumber: 'DEMO-998877', base: 'Demo Base' });
    return { ppc, p, admin: await t.login('admin@x.ca'), chief: await t.login('chief@x.ca'), tc: await t.login('tc@x.ca') };
  }

  it('upload, fix the fields, publish; fill for a pilot onto the original form, flattened, with a signing record', async () => {
    const s = await setup();
    const up = await upload(s.admin, await fillablePdf(), 'DEMO PPC');
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ fields: 11, pages: 1, removed: ['JavaScript'] });
    const id = up.body.id;
    // A draft is not offered for filling.
    expect((await s.chief.get('/api/forms/templates')).body.templates.map((x: any) => x.name)).not.toContain('DEMO PPC');
    const tpl = (await s.admin.get(`/api/forms/templates/${id}`)).body;
    expect(tpl).toMatchObject({ status: 'draft', version: null, pdf: { filename: 'DEMO PPC form.pdf', pages: [{ w: 612, h: 792 }] } });
    // The admin names a field, makes the aircraft required and sets the item it renews.
    const fields = tpl.fields.map((f: any) => (f.key === 'briefing_ok' ? { ...f, label: 'Briefing complete' } : f.key === 'aircraft' ? { ...f, required: true } : f));
    expect((await s.admin.put(`/api/forms/templates/${id}`, { name: 'DEMO PPC', itemId: s.ppc, fields })).status).toBe(200);
    // The blank form can be previewed.
    const blank = await s.admin.get(`/api/forms/templates/${id}/pdf`);
    expect(blank.status).toBe(200);
    expect(pdfActiveContent(blank.body as Buffer)).toEqual([]);
    expect((await s.admin.post(`/api/forms/templates/${id}/publish`)).body).toEqual({ version: 1 });
    expect((await s.admin.post(`/api/forms/templates/${id}/publish`)).status).toBe(409); // nothing changed

    const list = (await s.chief.get('/api/forms/templates')).body.templates;
    const mine = list.find((x: any) => x.id === id);
    expect(mine).toMatchObject({ version: 1, fromPdf: true, item_id: s.ppc });
    // What fills itself in: the pilot, the licence number (in full for admins only), today.
    const pre = (await s.admin.get(`/api/forms/templates/${id}/prefill?pilotId=${s.p.pid}`)).body.values;
    expect(pre).toMatchObject({ cand_name: 'Pat Example', licence_no: 'DEMO-998877' });
    expect(pre.check_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((await s.chief.get(`/api/forms/templates/${id}/prefill?pilotId=${s.p.pid}`)).body.values.licence_no).toBeUndefined();

    const body = (extra: Record<string, unknown> = {}) => ({
      templateId: id, version: 1, pilotId: s.p.pid,
      data: { cand_name: 'Pat Example', licence_no: 'DEMO-998877', check_date: '2026-11-28', aircraft: 'BE20 C-DEMO', seat: 'Left (PIC)', briefing_ok: true, overall_result_pass: true, comments: 'Smooth single-engine approach.' },
      examinerSignature: signature(), candidateSignature: signature(), ...extra,
    });
    // Required: the aircraft, and the pilot's signature in the candidate box.
    expect((await s.chief.post('/api/forms/submissions', body({ data: { ...body().data, aircraft: '' } }))).body.error).toMatch(/Aircraft type and registration is required/);
    expect((await s.chief.post('/api/forms/submissions', body({ candidateSignature: null }))).body.error).toMatch(/Candidate signature: the pilot must sign/);
    // Auto-filing reads the date and the result from the form itself; nothing else to fill in.
    const noDate = body(); (noDate.data as any).check_date = '';
    expect((await s.chief.post('/api/forms/submissions', noDate)).body.error).toMatch(/Date of check is required/);
    const odd = body(); (odd.data as any).overall_result_fail = true; // both ticked
    expect((await s.chief.post('/api/forms/submissions', odd)).status).toBe(400);
    const expected = (await s.chief.post('/api/records/preview', { pilotId: s.p.pid, itemId: s.ppc, completedOn: '2026-11-28' })).body.expiresOn;
    expect(expected).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // A date sent beside the form does not win over the form's own date.
    const r = await s.chief.post('/api/forms/submissions', body({ completedOn: '2026-01-01', result: 'fail' }));
    expect(r.status).toBe(200);
    expect(r.body.expiresOn).toBe(expected);
    const rec = t.db.prepare('SELECT status, document_id, note, item_id, completed_on, expires_on, pilot_id FROM records WHERE id = ?').get(r.body.recordId) as any;
    expect(rec).toMatchObject({ status: 'pending', note: 'DEMO PPC (version 1) signed by chief', item_id: s.ppc, pilot_id: s.p.pid, completed_on: '2026-11-28', expires_on: expected });
    // A fail on the form files the PDF but leaves the expiry alone.
    const failed = body(); (failed.data as any).overall_result_pass = false; (failed.data as any).overall_result_fail = true;
    const f = await s.chief.post('/api/forms/submissions', failed);
    expect(f.body).toMatchObject({ recordId: null, expiresOn: null });
    expect(t.db.prepare('SELECT status FROM form_submissions WHERE id = ?').get(f.body.submissionId)).toEqual({ status: 'rejected' });
    expect(t.db.prepare('SELECT template_version FROM form_submissions WHERE id = ?').get(r.body.submissionId)).toEqual({ template_version: 1 });
    const filled = (await t.ctx.docs.read(rec.document_id))!.data;
    const out = await PDFDocument.load(filled);
    expect(out.getPageCount()).toBe(2);                 // the form, then the signing record
    expect(out.getForm().getFields()).toHaveLength(0);  // flattened: nothing can be edited
    const [p1, p2] = await textOf(filled);
    expect(p1).toContain('DEMO AVIATION AUTHORITY');     // the original form's own look
    for (const v of ['Pat Example', 'DEMO-998877', 'BE20 C-DEMO', 'Left (PIC)', 'Smooth single-engine approach.']) expect(p1).toContain(v);
    expect(p2).toContain('Signing record');
    expect(p2).toContain('DEMO PPC (version 1)');
    // Local time (the install's time zone), not UTC, and the company name at the top.
    expect(p2).toMatch(/Examiner: chief, signed [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M [A-Z]{2,5}/);
    expect(p2).toContain('Missinippi Airways');
    expect(p2).toMatch(/SHA-256\): [0-9a-f]{64}/);
    expect(pdfActiveContent(filled)).toEqual([]);
  });

  it('a new version never changes the old one; a form opened on the old version is refused', async () => {
    const s = await setup();
    const id = (await upload(s.admin, await fillablePdf())).body.id;
    const tpl = (await s.admin.get(`/api/forms/templates/${id}`)).body;
    await s.admin.put(`/api/forms/templates/${id}`, { name: tpl.name, itemId: s.ppc, fields: tpl.fields });
    await s.admin.post(`/api/forms/templates/${id}/publish`);
    // Version 2: a field renamed, and a new edition of the PDF with one more field. Admin edits are kept.
    await s.admin.put(`/api/forms/templates/${id}`, { name: tpl.name, itemId: s.ppc, fields: tpl.fields.map((f: any) => (f.key === 'aircraft' ? { ...f, label: 'Aircraft and registration', required: true } : f)) });
    const re = await s.admin.put(`/api/forms/templates/${id}/pdf`, {});
    expect(re.status).toBeGreaterThanOrEqual(400); // no file
    const v2 = await (async () => {
      const r = await t.app.inject({ method: 'PUT', url: `/api/forms/templates/${id}/pdf`, headers: { cookie: s.admin.cookie, 'x-pb-request': '1', 'content-type': 'multipart/form-data; boundary=XX' },
        payload: Buffer.concat([Buffer.from('--XX\r\nContent-Disposition: form-data; name="file"; filename="DEMO PPC form rev 2.pdf"\r\nContent-Type: application/pdf\r\n\r\n'), await fillablePdf({ extraField: true }), Buffer.from('\r\n--XX--\r\n')]) });
      return r.json();
    })();
    expect(v2.fields.find((f: any) => f.key === 'aircraft')).toMatchObject({ label: 'Aircraft and registration', required: true });
    expect(v2.fields.find((f: any) => f.pdfName === 'route')).toMatchObject({ label: 'Route flown' });
    expect(v2).toMatchObject({ changed: true, version: 1, pdf: { filename: 'DEMO PPC form rev 2.pdf' } });
    // A new version of a form in use must say what changed.
    expect((await s.admin.post(`/api/forms/templates/${id}/publish`)).body.error).toMatch(/Say what changed/);
    expect((await s.admin.post(`/api/forms/templates/${id}/publish`, { note: 'New edition: route flown added' })).body).toEqual({ version: 2 });
    expect(t.db.prepare('SELECT note FROM form_template_versions WHERE template_id = ? AND version = 2').get(id)).toEqual({ note: 'New edition: route flown added' });
    const v1 = t.db.prepare('SELECT fields FROM form_template_versions WHERE template_id = ? AND version = 1').get(id) as any;
    expect(JSON.parse(v1.fields).find((f: any) => f.key === 'aircraft').label).toBe('Aircraft type and registration');
    const old = await s.chief.post('/api/forms/submissions', { templateId: id, version: 1, pilotId: s.p.pid, completedOn: '2026-11-28', result: 'fail', data: { aircraft: 'BE20' }, examinerSignature: signature(), candidateSignature: signature() });
    expect(old.status).toBe(409);
    expect(old.body.error).toMatch(/updated to version 2/);
    const view = (await s.admin.get(`/api/forms/templates/${id}`)).body;
    expect(view.versions.map((v: any) => [v.version, v.published_by])).toEqual([[2, 'admin'], [1, 'admin']]);
    // Both blank editions stay available.
    expect((await s.admin.get(`/api/forms/templates/${id}/pdf?version=1`)).status).toBe(200);
  });

  it('only admins manage forms; retire, restore, and delete only unpublished drafts', async () => {
    const s = await setup();
    for (const c of [s.chief, s.tc]) {
      expect((await upload(c, await fillablePdf())).status).toBe(403);
      expect((await c.get('/api/forms/templates/manage')).status).toBe(403);
    }
    const pilot = await t.login(s.p.email);
    expect((await pilot.get('/api/forms/templates/manage')).status).toBe(403);
    // Not a PDF, and a PDF with no fillable fields (a draft to add fields to by hand; it cannot be published empty).
    expect((await s.admin.upload('/api/forms/templates/upload', Buffer.from('hello'), 'x.pdf')).status).toBe(400);
    const flat = await s.admin.upload('/api/forms/templates/upload', pdfBytes(10), 'flat.pdf', { name: 'Flat form' });
    if (flat.status === 200) {
      expect(flat.body.fields).toBe(0);
      expect((await s.admin.post(`/api/forms/templates/${flat.body.id}/publish`)).body.error).toMatch(/Add at least one field/);
      expect((await s.admin.del(`/api/forms/templates/${flat.body.id}`)).status).toBe(200);
    } else expect(flat.body.error).toMatch(/could not be read as a PDF/);
    const id = (await upload(s.admin, await fillablePdf(), 'To retire')).body.id;
    expect((await upload(s.admin, await fillablePdf(), 'To retire')).status).toBe(409);
    await s.admin.post(`/api/forms/templates/${id}/publish`);
    expect((await s.admin.del(`/api/forms/templates/${id}`)).status).toBe(409);
    expect((await s.admin.post(`/api/forms/templates/${id}/retire`)).status).toBe(200);
    expect((await s.chief.get('/api/forms/templates')).body.templates.map((x: any) => x.id)).not.toContain(id);
    await s.admin.post(`/api/forms/templates/${id}/restore`);
    expect((await s.chief.get('/api/forms/templates')).body.templates.map((x: any) => x.id)).toContain(id);
    const log = t.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'form_template.%' ORDER BY id").all().map((r: any) => r.action);
    expect(log).toEqual(expect.arrayContaining(['form_template.uploaded', 'form_template.published', 'form_template.retired', 'form_template.restored']));
  });

  it('forms made in the app still work, and the existing ones were carried over as version 1', async () => {
    const s = await setup();
    const list = (await s.chief.get('/api/forms/templates')).body.templates;
    const ground = list.find((x: any) => x.name === 'Ground training sign-off');
    expect(ground).toMatchObject({ version: 1, fromPdf: false });
    const r = await s.chief.post('/api/forms/submissions', { templateId: ground.id, pilotId: s.p.pid, itemId: s.ppc, completedOn: '2026-11-30', result: 'pass', data: { course: 'BE20 ground', covered: true }, examinerSignature: signature() });
    expect(r.status).toBe(200);
    const id = (await s.admin.post('/api/forms/templates', { name: 'Hand-made', itemId: null, fields: [{ key: 'notes', label: 'Notes', type: 'text', required: true }] })).body.id;
    expect((await s.admin.post('/api/forms/templates', { name: 'Hand-made', itemId: null, fields: [] })).status).toBe(409);
    expect((await s.admin.post(`/api/forms/templates/${id}/publish`)).body).toEqual({ version: 1 });
    expect((await s.chief.get('/api/forms/templates')).body.templates.find((x: any) => x.id === id)).toMatchObject({ name: 'Hand-made', fromPdf: false });
  });
});
