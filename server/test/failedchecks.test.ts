// A check form signed as not passed: filed, never a record. It must still be findable on the pilot's record:
// under its item in the binder (list and flip-through), on the Check forms tab with its PDF, and in the audit pack.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { testApp } from './helpers/app.js';
import { fillablePdf } from './helpers/fillable.js';
import { grayPng } from '../src/lib/png.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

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
  return out.join('\n');
}

async function setup() {
  t.addUser('admin@x.ca', 'admin'); t.addUser('chief@x.ca', 'chief_pilot');
  const ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  const p = t.addPilot('Pat Example', ['BE20 Captain']);
  t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, ppc);
  const admin = await t.login('admin@x.ca'), chief = await t.login('chief@x.ca');
  /** Publishes the sample fillable form, renewing an item or (itemId null) tied to none. */
  const publish = async (name: string, itemId: number | null) => {
    const up = await admin.upload('/api/forms/templates/upload', await fillablePdf(), `${name}.pdf`, { name });
    const tpl = (await admin.get(`/api/forms/templates/${up.body.id}`)).body;
    expect((await admin.put(`/api/forms/templates/${up.body.id}`, { name, itemId, fields: tpl.fields })).status).toBe(200);
    expect((await admin.post(`/api/forms/templates/${up.body.id}/publish`)).status).toBe(200);
    return up.body.id as number;
  };
  const sign = (templateId: number, result: 'pass' | 'fail', date: string) => chief.post('/api/forms/submissions', {
    templateId, version: 1, pilotId: p.pid,
    data: { cand_name: 'Pat Example', licence_no: 'X', check_date: date, aircraft: 'BE20', seat: 'Left (PIC)', briefing_ok: true, overall_result_pass: result === 'pass', overall_result_fail: result === 'fail', comments: '' },
    examinerSignature: signature(), candidateSignature: signature(),
  });
  return { ppc, p, admin, chief, publish, sign };
}

describe('a check that was not passed', () => {
  it('shows under its item, on the Check forms tab with its PDF, in the flip-through view and in the audit pack', async () => {
    const s = await setup();
    const id = await s.publish('DEMO PPC', s.ppc);
    const f = await s.sign(id, 'fail', '2026-11-28');
    expect(f.status).toBe(200);
    expect(f.body).toMatchObject({ recordId: null, expiresOn: null });

    // The binder: under the item, with the form; the item is still not on file (a fail never counts).
    const b = (await s.admin.get(`/api/pilots/${s.p.pid}`)).body;
    const item = b.sections.flatMap((x: any) => x.items).find((i: any) => i.itemId === s.ppc);
    expect(item.record).toBeNull();
    expect(item.status).toBe('missing');
    expect(item.failedChecks).toEqual([expect.objectContaining({ template: 'DEMO PPC', completedOn: '2026-11-28', documentId: f.body.documentId, signedBy: 'chief' })]);
    expect(b.other).toEqual([]); // not repeated under Other documents
    expect((await s.admin.get(`/api/documents/${f.body.documentId}`)).status).toBe(200);

    // The Check forms tab: where it is filed, and the PDF.
    const forms = (await s.admin.get(`/api/pilots/${s.p.pid}/forms`)).body;
    expect(forms[0]).toMatchObject({ template: 'DEMO PPC', result: 'fail', document_id: f.body.documentId, item: 'BE20 PPC' });

    // The flip-through view: behind the item, marked as not passed.
    const book = (await s.admin.get(`/api/pilots/${s.p.pid}/book`)).body;
    const bi = book.sections.flatMap((x: any) => x.items).find((i: any) => i.itemId === s.ppc);
    expect(bi.documents).toEqual([expect.objectContaining({ id: f.body.documentId, failed: true, template: 'DEMO PPC' })]);
    expect(book.other).toEqual([]);

    // The audit pack: listed under the item, the form itself appended there.
    const pack = await s.admin.get(`/api/pilots/${s.p.pid}/audit-pack.pdf?history=1`);
    expect(pack.status).toBe(200);
    const text = await textOf(pack.body as Buffer);
    expect(text).toContain('Checks not passed (1)');
    expect(text).toMatch(/BE20 PPC · Check not passed/);
    expect(text).not.toContain('Other documents filed to this section');
    // The standard pack shows only what is current: the check not passed is in the history pack only.
    const current = await textOf((await s.admin.get(`/api/pilots/${s.p.pid}/audit-pack.pdf`)).body as Buffer);
    expect(current).not.toContain('Checks not passed');
  });

  it('a later pass hides the line on the item row but keeps the failed check in its history', async () => {
    const s = await setup();
    const id = await s.publish('DEMO PPC', s.ppc);
    expect((await s.sign(id, 'fail', '2026-11-20')).status).toBe(200);
    expect((await s.sign(id, 'pass', '2026-11-28')).status).toBe(200);
    const b = (await s.admin.get(`/api/pilots/${s.p.pid}`)).body;
    const item = b.sections.flatMap((x: any) => x.items).find((i: any) => i.itemId === s.ppc);
    expect(item.failedChecks.map((c: any) => c.completedOn)).toEqual(['2026-11-20']);
  });

  it('a passed check whose record is sent back is not shown as a failed check', async () => {
    const s = await setup();
    const id = await s.publish('DEMO PPC', s.ppc);
    const r = await s.sign(id, 'pass', '2026-11-28');
    expect((await s.admin.post(`/api/records/${r.body.recordId}/decide`, { approve: false, note: 'Wrong aircraft' })).status).toBe(200);
    expect(t.db.prepare('SELECT status FROM form_submissions WHERE id = ?').get(r.body.submissionId)).toEqual({ status: 'rejected' });
    const b = (await s.admin.get(`/api/pilots/${s.p.pid}`)).body;
    const item = b.sections.flatMap((x: any) => x.items).find((i: any) => i.itemId === s.ppc);
    expect(item.failedChecks).toEqual([]);
  });

  it('a failed check tied to no item is under Other documents, in the binder and the audit pack', async () => {
    const s = await setup();
    const id = await s.publish('DEMO Line check', null);
    const f = await s.sign(id, 'fail', '2026-11-28');
    expect(f.status).toBe(200);
    const b = (await s.admin.get(`/api/pilots/${s.p.pid}`)).body;
    expect(b.other).toEqual([expect.objectContaining({ id: f.body.documentId, check: { template: 'DEMO Line check', completedOn: '2026-11-28', signedBy: 'chief', voided: false } })]);
    const forms = (await s.admin.get(`/api/pilots/${s.p.pid}/forms`)).body;
    expect(forms[0]).toMatchObject({ item: null, document_id: f.body.documentId });
    const text = await textOf((await s.admin.get(`/api/pilots/${s.p.pid}/audit-pack.pdf?history=1`)).body as Buffer);
    expect(text).toContain('DEMO Line check');
  });
});

describe('void and re-sign', () => {
  it('an admin voids a form filed wrong: kept on file and audited, no longer counted, answers handed back', async () => {
    const s = await setup();
    const id = await s.publish('DEMO PPC', s.ppc);
    const f = await s.sign(id, 'fail', '2026-11-28');
    // Not the chief pilot, and not without a reason.
    expect((await s.chief.post(`/api/forms/submissions/${f.body.submissionId}/void`, { reason: 'Passed was ticked' })).status).toBe(403);
    expect((await s.admin.post(`/api/forms/submissions/${f.body.submissionId}/void`, { reason: 'x' })).status).toBe(400);
    const v = await s.admin.post(`/api/forms/submissions/${f.body.submissionId}/void`, { reason: 'Passed was ticked' });
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ templateId: id, sameVersion: true, itemId: s.ppc, completedOn: '2026-11-28', result: 'fail' });
    expect(v.body.answers).toMatchObject({ aircraft: 'BE20', overall_result_fail: true });
    expect(Object.keys(v.body.answers)).not.toContain('sig_examiner');
    expect((await s.admin.post(`/api/forms/submissions/${f.body.submissionId}/void`, { reason: 'Passed was ticked' })).status).toBe(409);
    expect(t.db.prepare("SELECT detail FROM audit_log WHERE action = 'form.voided'").get()).toMatchObject({ detail: expect.stringContaining('Passed was ticked') });

    // Still on file, marked voided; the item row no longer shows it as the latest check.
    const forms = (await s.admin.get(`/api/pilots/${s.p.pid}`)).body;
    const item = forms.sections.flatMap((x: any) => x.items).find((i: any) => i.itemId === s.ppc);
    expect(item.failedChecks[0].voided).toMatchObject({ by: 'admin', reason: 'Passed was ticked' });
    const tab = (await s.admin.get(`/api/pilots/${s.p.pid}/forms`)).body;
    expect(tab[0]).toMatchObject({ voided_by: 'admin', void_reason: 'Passed was ticked' });
    const pack = await s.admin.get(`/api/pilots/${s.p.pid}/audit-pack.pdf?history=1`);
    expect(await textOf(pack.body as Buffer)).toContain('VOIDED by admin');

    // Re-signed as a pass: a record waiting for approval, as any pass.
    const again = await s.sign(id, 'pass', '2026-11-28');
    expect(again.status).toBe(200);
    expect(again.body.recordId).toBeTruthy();
  });

  it('a pass waiting for approval is sent back by the void; an approved one must be corrected instead', async () => {
    const s = await setup();
    const id = await s.publish('DEMO PPC', s.ppc);
    const a = await s.sign(id, 'pass', '2026-11-20');
    expect((await s.admin.post(`/api/forms/submissions/${a.body.submissionId}/void`, { reason: 'Wrong date on the form' })).status).toBe(200);
    expect(t.db.prepare('SELECT status, decision_note FROM records WHERE id = ?').get(a.body.recordId)).toEqual({ status: 'rejected', decision_note: 'Form voided: Wrong date on the form' });
    const b = await s.sign(id, 'pass', '2026-11-28');
    expect((await s.admin.post(`/api/records/${b.body.recordId}/decide`, { approve: true })).status).toBe(200);
    const r = await s.admin.post(`/api/forms/submissions/${b.body.submissionId}/void`, { reason: 'Wrong date on the form' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/Correct it from the item's History/);
  });
});

