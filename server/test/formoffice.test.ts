// Office boxes: the boxes at the foot of a form that the office fills in when it files it ("Record entered into
// training records. Initials ... Dated ..."). Left empty on the tablet, filled in by whoever approves the form in the
// approval queue (the date and their initials are filled in for them), printed into the filed PDF in their own boxes
// and on the signing record, with the copy as sent kept and the audit log saying who filled in what.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { testApp } from './helpers/app.js';
import { officialPdf } from './helpers/official.js';
import { grayPng } from '../src/lib/png.js';
import { today } from '../src/rules/dates.js';
import { formatDate } from '../src/lib/formRules.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

const signature = () => {
  const w = 300, h = 100, g = Buffer.alloc(w * h, 255);
  for (let x = 20; x < 280; x++) { const y = Math.round(50 + 25 * Math.sin(x / 15)); for (let d = -2; d <= 2; d++) g[(y + d) * w + x] = 0; }
  return `data:image/png;base64,${grayPng(g, w, h).toString('base64')}`;
};
async function pages(pdf: Buffer) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 } as any).promise;
  const out: { s: string; x: number; y: number }[][] = [];
  for (let n = 1; n <= doc.numPages; n++) out.push((await (await doc.getPage(n)).getTextContent()).items.map((i: any) => ({ s: String(i.str).trim(), x: i.transform[4], y: i.transform[5] })).filter((i) => i.s));
  await doc.loadingTask.destroy();
  return out;
}
const who = (o: { roles?: string[] }) => ({ roles: o.roles ?? [], tags: [], users: [] });

async function setup(steps = 1) {
  t.addUser('taiyo.kinemura@x.ca', 'admin'); t.db.prepare("UPDATE users SET name = 'Taiyo Kinemura' WHERE email = 'taiyo.kinemura@x.ca'").run();
  t.addUser('tc@x.ca', 'training_captain', 'BE20'); t.addUser('chief@x.ca', 'chief_pilot');
  const ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  const p = t.addPilot('Pat Example', ['BE20 Captain']);
  t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, ppc);
  const admin = await t.login('taiyo.kinemura@x.ca');
  const id = (await admin.upload('/api/forms/templates/upload', await officialPdf(), 'check.pdf', { name: 'DEMO Check' })).body.id;
  const tpl = (await admin.get(`/api/forms/templates/${id}`)).body;
  const workflow = steps === 1 ? undefined : {
    steps: [{ name: 'Examiner', who: who({ roles: ['training_captain'] }) }, { name: 'Chief Pilot', who: who({ roles: ['chief_pilot'] }) }],
    view: who({ roles: ['admin', 'training_captain', 'chief_pilot'] }), rules: { notAboutSelf: true, differentPeople: true },
  };
  const put = await admin.put(`/api/forms/templates/${id}`, { name: tpl.name, itemId: ppc, fields: tpl.fields, ...(workflow ? { workflow } : {}) });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  expect((await admin.post(`/api/forms/templates/${id}/publish`)).status).toBe(200);
  const tc = await t.login('tc@x.ca');
  const data = { name_of_pilot: 'Pat Example', check_date: '2026-12-01', aircraft_type: 'BE20', registration: 'C-GDEM', row1_mark: 'S', passed: true, signature57: true,
    // Sent from the tablet anyway: office boxes are not the examiner's to fill in, and are dropped.
    ptr_initials: 'XX' };
  const sent = await tc.post('/api/forms/submissions', { templateId: id, version: 1, pilotId: p.pid, data, examinerSignature: signature() });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return { ppc, p, id, tpl, admin, tc, sent: sent.body };
}

describe('office boxes, filled in at approval', () => {
  it('a form read from a PDF marks the office boxes, which fill in the date and the approver\'s initials', async () => {
    const s = await setup();
    const office = s.tpl.fields.filter((f: any) => f.step === 5).map((f: any) => [f.pdfName, f.type, f.bind, f.required]);
    expect(office).toEqual([['ptr_initials', 'text', 'approver.initials', true], ['ptr_dated', 'date', 'today', true]]);
    // The date of the check is still the form's own date (the office's date is the date of approval).
    expect(s.tpl.fields.find((f: any) => f.bind === 'today' && f.step !== 5).pdfName).toBe('check_date');
    // An office box cannot be a signature, and only office boxes fill in the approver's details.
    const bad = await s.admin.put(`/api/forms/templates/${s.id}`, { name: s.tpl.name, itemId: s.ppc, fields: s.tpl.fields.map((f: any) => (f.pdfName === 'aircraft_type' ? { ...f, bind: 'approver.name' } : f.pdfName === 'Signature57' ? { ...f, step: 5 } : f)) });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/only an office box can fill itself in with the approver/);
    expect(bad.body.error).toMatch(/a signature box cannot be left for the office/);
  });

  it('the approver fills them in: printed in their boxes, on the signing record, and in the audit log', async () => {
    const s = await setup();
    const rec = t.db.prepare('SELECT id, status, document_id FROM records WHERE id = ?').get(s.sent.recordId) as { id: number; status: string; document_id: number };
    expect(rec.status).toBe('pending');
    // Left empty on the copy that was sent, even though the tablet sent something for them.
    const sent = await pages((await t.ctx.docs.read(rec.document_id))!.data);
    expect(sent[0].map((i) => i.s)).not.toContain('XX');
    expect(sent[1].map((i) => i.s).join(' ')).not.toMatch(/Office use/);

    // The queue shows the boxes, with the date and the approver's initials filled in.
    const q = (await s.admin.get('/api/approvals')).body.find((r: any) => r.id === rec.id);
    expect(q.office.prefill).toEqual({ ptr_initials: 'TK', ptr_dated: today() });
    expect(q.office.onPage).toBe(true);
    expect(q.office.fields.map((f: any) => f.key)).toEqual(['ptr_initials', 'ptr_dated']);
    // Not in a batch: the boxes need filling in.
    expect((await s.admin.post('/api/records/approve-batch', { ids: [rec.id] })).body).toEqual({ approved: 0, skipped: [{ id: rec.id, why: 'it has office boxes to fill in' }] });
    // Not without them, and not with a date in the future or initials that are not initials.
    expect((await s.admin.post(`/api/records/${rec.id}/decide`, { approve: true })).body.error).toMatch(/Office use: .*Ptr initials/);
    const bad = await s.admin.post(`/api/records/${rec.id}/decide`, { approve: true, office: { ptr_initials: 'T K 1', ptr_dated: '2999-01-01' } });
    expect(bad.status).toBe(400);
    expect(t.db.prepare('SELECT status, document_id FROM records WHERE id = ?').get(rec.id)).toEqual({ status: 'pending', document_id: rec.document_id });

    const ok = await s.admin.post(`/api/records/${rec.id}/decide`, { approve: true, office: { ptr_initials: 'TK', ptr_dated: '2026-12-08' } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const now = t.db.prepare('SELECT status, document_id FROM records WHERE id = ?').get(rec.id) as { status: string; document_id: number };
    expect(now.status).toBe('approved');
    expect(now.document_id).not.toBe(rec.document_id);
    const [p1, p2] = await pages((await t.ctx.docs.read(now.document_id))!.data);
    // In their own boxes at the foot of the form (ptr_initials at x 260, ptr_dated at x 340, y 396).
    const initials = p1.find((i) => i.s === 'TK');
    expect(initials && initials.x >= 260 && initials.x < 300 && initials.y >= 395 && initials.y < 411).toBe(true);
    expect(p1.some((i) => i.s.includes(formatDate('2026-12-08')) && i.x >= 340 && i.y >= 395 && i.y < 411)).toBe(true);
    // The rest of the form is as it was signed.
    expect(p1.map((i) => i.s)).toContain('C-GDEM');
    const record = p2.map((i) => i.s).join(' ');
    expect(record).toMatch(/Examiner: tc, signed/);
    expect(record).toMatch(/Office use: filled in at approval by Taiyo Kinemura/);
    expect(record).toMatch(/Ptr initials TK/);
    expect(record).toMatch(/Fingerprint of the form above/);

    // The copy as sent is kept, out of the binder's lists, and the audit log says what was filled in.
    const sub = t.db.prepare('SELECT document_id, sent_document_id, office, status FROM form_submissions WHERE id = ?').get(s.sent.submissionId) as any;
    expect(sub).toMatchObject({ document_id: now.document_id, sent_document_id: rec.document_id, status: 'approved' });
    expect(JSON.parse(sub.office)).toMatchObject({ values: { ptr_initials: 'TK', ptr_dated: '2026-12-08' } });
    expect((await t.ctx.docs.read(rec.document_id))!.data.length).toBeGreaterThan(0);
    const binder = (await s.admin.get(`/api/pilots/${s.p.pid}`)).body;
    expect(JSON.stringify(binder.other ?? [])).not.toContain(`"id":${rec.document_id},`);
    const log = t.db.prepare("SELECT actor_label, detail FROM audit_log WHERE action = 'form.office_filled'").get() as { actor_label: string; detail: string };
    expect(JSON.parse(log.detail)).toMatchObject({ recordId: rec.id, values: { 'Ptr initials': 'TK', 'Ptr dated': '2026-12-08' }, sentDocumentId: rec.document_id, documentId: now.document_id });
    // The copy as sent is opened under the form's rules, as the filed one is.
    expect((await s.tc.get(`/api/documents/${rec.document_id}`)).status).toBe(200);
  });

  it('sending back needs no office boxes', async () => {
    const s = await setup();
    const r = await s.admin.post(`/api/records/${s.sent.recordId}/decide`, { approve: false, note: 'Registration is wrong.' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((t.db.prepare('SELECT sent_document_id FROM form_submissions WHERE id = ?').get(s.sent.submissionId) as any).sent_document_id).toBeNull();
  });

  it('a countersigned form with office boxes waits in the queue for them instead of approving itself', async () => {
    const s = await setup(2);
    expect(s.sent).toMatchObject({ final: false, waitingFor: 'Chief Pilot' });
    const chief = await t.login('chief@x.ca');
    const fin = await chief.post(`/api/forms/submissions/${s.sent.submissionId}/sign`, { step: 1, data: {}, signature: signature() });
    expect(fin.status, JSON.stringify(fin.body)).toBe(200);
    expect(fin.body).toMatchObject({ final: true, approved: false });
    expect((t.db.prepare('SELECT status FROM records WHERE id = ?').get(fin.body.recordId) as any).status).toBe('pending');
    const q = (await chief.get('/api/approvals')).body.find((r: any) => r.id === fin.body.recordId);
    expect(q.office.prefill.ptr_initials).toBe('C'); // the Chief Pilot's own initials (their name is "chief" here)
  });
});
