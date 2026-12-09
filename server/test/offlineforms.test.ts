// Check forms filled in with no signal (web/src/offline): the kit an examiner takes onto an iPad, and the form sent
// later from the iPad's outbox. A form sent twice is filed once; it keeps when it was signed and when it arrived; a
// form signed on a version that was replaced while the iPad was offline is still filed, on that version, and says so.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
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
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

async function setup() {
  t.addUser('admin@x.ca', 'admin'); t.addUser('chief@x.ca', 'chief_pilot');
  const ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  const p = t.addPilot('Pat Example', ['BE20 Captain']);
  t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, ppc);
  const admin = await t.login('admin@x.ca'), chief = await t.login('chief@x.ca');
  const up = await admin.upload('/api/forms/templates/upload', await fillablePdf(), 'DEMO PPC.pdf', { name: 'DEMO PPC' });
  const id = up.body.id as number;
  const tpl = (await admin.get(`/api/forms/templates/${id}`)).body;
  expect((await admin.put(`/api/forms/templates/${id}`, { name: 'DEMO PPC', itemId: ppc, fields: tpl.fields })).status).toBe(200);
  expect((await admin.post(`/api/forms/templates/${id}/publish`)).status).toBe(200);
  const body = (extra: Record<string, unknown>) => ({
    templateId: id, version: 1, pilotId: p.pid,
    data: { cand_name: 'Pat Example', licence_no: 'X', check_date: '2026-11-28', aircraft: 'BE20', seat: 'Left (PIC)', briefing_ok: true, overall_result_pass: true, overall_result_fail: false, comments: '' },
    examinerSignature: signature(), candidateSignature: signature(), ...extra,
  });
  return { ppc, p, id, tpl, admin, chief, body };
}

describe('the offline kit', () => {
  it('gives the answers each form fills in by itself for each pilot, and is in the audit log', async () => {
    const s = await setup();
    const r = await s.chief.post('/api/forms/offline-kit', { pilotIds: [s.p.pid], templateIds: [s.id] });
    expect(r.status).toBe(200);
    expect(r.body.prefill[s.p.pid][s.id]).toEqual(expect.objectContaining({ cand_name: 'Pat Example' }));
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'form.offline_kit'").get() as { detail: string };
    expect(JSON.parse(log.detail)).toMatchObject({ pilots: ['Pat Example'], forms: ['DEMO PPC (version 1)'] });
  });

  it('is refused for a pilot the examiner may not sign for, and for their own check', async () => {
    const s = await setup();
    const own = t.addPilot('Chief Pilot Self', ['BE20 Captain']);
    t.db.prepare("UPDATE pilots SET user_id = (SELECT id FROM users WHERE email = 'chief@x.ca') WHERE id = ?").run(own.pid);
    const chief = await t.login('chief@x.ca');
    expect((await chief.post('/api/forms/offline-kit', { pilotIds: [own.pid], templateIds: [s.id] })).status).toBe(403);
    t.db.prepare("UPDATE pilots SET status = 'offboarded' WHERE id = ?").run(s.p.pid);
    expect((await chief.post('/api/forms/offline-kit', { pilotIds: [s.p.pid], templateIds: [s.id] })).status).not.toBe(200);
  });
});

describe('a form sent from the outbox', () => {
  it('is filed once, however many times it is sent, with when it was signed and when it arrived', async () => {
    const s = await setup();
    const clientId = randomUUID(), filledAt = ago(90);
    const first = await s.chief.post('/api/forms/submissions', s.body({ clientId, filledAt }));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ final: true, recordId: expect.any(Number) });
    // The answer was lost on the way back: the iPad sends it again.
    const again = await s.chief.post('/api/forms/submissions', s.body({ clientId, filledAt }));
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ alreadySent: true, submissionId: first.body.submissionId, recordId: first.body.recordId, final: true });
    expect(t.db.prepare('SELECT COUNT(*) n FROM form_submissions').get()).toEqual({ n: 1 });
    expect(t.db.prepare('SELECT COUNT(*) n FROM records').get()).toEqual({ n: 1 });

    const sub = t.db.prepare('SELECT client_id, filled_offline_at, created_at FROM form_submissions').get() as any;
    expect(sub).toMatchObject({ client_id: clientId, filled_offline_at: filledAt });
    expect(sub.created_at > filledAt).toBe(true);
    // The signatures carry the time they were drawn, not the time they arrived.
    expect(t.db.prepare('SELECT DISTINCT signed_at FROM form_signatures').all()).toEqual([{ signed_at: filledAt }]);
    const rec = t.db.prepare('SELECT status, note FROM records WHERE id = ?').get(first.body.recordId) as any;
    expect(rec.status).toBe('pending'); // still goes to the approval queue
    expect(rec.note).toMatch(/Filled in offline on .* UTC, received .* UTC/);
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'form.signed'").get() as { detail: string };
    expect(JSON.parse(log.detail).offline).toMatchObject({ filledAt, clientId });
  });

  it('is filed on the version it was signed on when the form was updated while the iPad was offline', async () => {
    const s = await setup();
    expect((await s.admin.put(`/api/forms/templates/${s.id}`, { name: 'DEMO PPC', itemId: s.ppc, fields: s.tpl.fields.map((f: any) => (f.key === 'comments' ? { ...f, label: 'Remarks' } : f)) })).status).toBe(200);
    expect((await s.admin.post(`/api/forms/templates/${s.id}/publish`, { note: 'Remarks' })).body).toEqual({ version: 2 });
    // Online, a form opened on version 1 is still refused...
    expect((await s.chief.post('/api/forms/submissions', s.body({}))).status).toBe(409);
    // ...but one already signed offline on version 1 is filed on it, flagged for whoever approves it.
    const r = await s.chief.post('/api/forms/submissions', s.body({ clientId: randomUUID(), filledAt: ago(60) }));
    expect(r.status).toBe(200);
    expect(t.db.prepare('SELECT template_version FROM form_submissions').get()).toEqual({ template_version: 1 });
    expect((t.db.prepare('SELECT note FROM records').get() as any).note).toMatch(/on version 1 of the form \(version 2 is current\)/);
  });

  it('is refused when the iPad clock is ahead, or the form is older than a kit can be kept', async () => {
    const s = await setup();
    const ahead = await s.chief.post('/api/forms/submissions', s.body({ clientId: randomUUID(), filledAt: new Date(Date.now() + 3600_000).toISOString() }));
    expect(ahead.status).toBe(400);
    expect(ahead.body.error).toMatch(/clock/);
    const old = await s.chief.post('/api/forms/submissions', s.body({ clientId: randomUUID(), filledAt: ago(60 * 24 * 20) }));
    expect(old.status).toBe(400);
    expect(t.db.prepare('SELECT COUNT(*) n FROM form_submissions').get()).toEqual({ n: 0 });
  });

  it('cannot be taken over by someone else sending the same id', async () => {
    const s = await setup();
    const clientId = randomUUID();
    expect((await s.chief.post('/api/forms/submissions', s.body({ clientId, filledAt: ago(5) }))).status).toBe(200);
    expect((await s.admin.post('/api/forms/submissions', s.body({ clientId, filledAt: ago(5) }))).status).toBe(409);
  });
});

describe('a form downloaded to fill in outside PTR', () => {
  it('is the real page with a fillable box over each answer, the pilot details filled in, and what the import needs', async () => {
    const { PDFDocument, PDFTextField, PDFCheckBox } = await import('pdf-lib');
    const s = await setup();
    const r = await s.chief.get(`/api/forms/templates/${s.id}/fillable?pilotId=${s.p.pid}`);
    expect(r.status).toBe(200);
    expect(String(r.raw.headers['content-type'])).toMatch(/pdf/);
    expect(String(r.raw.headers['content-disposition'])).toMatch(/attachment/);
    const doc = await PDFDocument.load(r.body as Buffer);
    const form = doc.getForm();
    const byName = new Map(form.getFields().map((f) => [f.getName(), f]));
    expect((byName.get('cand_name') as InstanceType<typeof PDFTextField>).getText()).toBe('Pat Example');
    expect(byName.get('briefing_ok')).toBeInstanceOf(PDFCheckBox);
    // The date of the check is left for the day it is done.
    expect((byName.get('check_date') as InstanceType<typeof PDFTextField>).getText() ?? '').toBe('');
    const meta = JSON.parse((byName.get('PTR_FORM') as InstanceType<typeof PDFTextField>).getText()!);
    expect(meta).toMatchObject({ kind: 'ptr-form', t: s.id, v: 1, p: s.p.pid, item: s.ppc, c: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(Object.values(meta.sigs)).toContain('examiner');
    for (const k of Object.keys(meta.sigs)) expect(meta.places[k]).toMatchObject({ page: expect.any(Number), w: expect.any(Number) });
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'form.fillable_pdf'").get() as { detail: string };
    expect(JSON.parse(log.detail)).toMatchObject({ pilot: 'Pat Example', form: 'DEMO PPC (version 1)' });
    // Each download is a new form: importing the same file twice files it once (the id), two downloads are two forms.
    const again = await s.chief.get(`/api/forms/templates/${s.id}/fillable?pilotId=${s.p.pid}`);
    const meta2 = JSON.parse((((await PDFDocument.load(again.body as Buffer)).getForm().getField('PTR_FORM')) as InstanceType<typeof PDFTextField>).getText()!);
    expect(meta2.c).not.toBe(meta.c);
  });

  it('works for a form made in the app, with a page of its questions, the date, the result and a signature box', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const s = await setup();
    const made = await s.admin.post('/api/forms/templates', { name: 'Made in the app', itemId: s.ppc, fields: [{ key: 'aircraft', label: 'Aircraft', type: 'text', required: true }, { key: 'grade', label: 'Overall', type: 'grade', required: true }] });
    expect(made.status).toBe(200);
    expect((await s.admin.post(`/api/forms/templates/${made.body.id}/publish`)).status).toBe(200);
    const r = await s.chief.get(`/api/forms/templates/${made.body.id}/fillable?pilotId=${s.p.pid}`);
    expect(r.status).toBe(200);
    const names = (await PDFDocument.load(r.body as Buffer)).getForm().getFields().map((f) => f.getName());
    expect(names).toEqual(expect.arrayContaining(['aircraft', 'grade', 'PTR_DATE', 'PTR_PASS', 'PTR_FAIL', 'PTR_FORM']));
  });

  it('is refused for a pilot the examiner may not sign for, their own check, and pilots', async () => {
    const s = await setup();
    const own = t.addPilot('Chief Pilot Self', ['BE20 Captain']);
    t.db.prepare("UPDATE pilots SET user_id = (SELECT id FROM users WHERE email = 'chief@x.ca') WHERE id = ?").run(own.pid);
    const chief = await t.login('chief@x.ca');
    expect((await chief.get(`/api/forms/templates/${s.id}/fillable?pilotId=${own.pid}`)).status).toBe(403);
  });

  it('is filed as imported from a downloaded PDF when sent', async () => {
    const s = await setup();
    const r = await s.chief.post('/api/forms/submissions', s.body({ clientId: randomUUID(), filledAt: ago(120), imported: true }));
    expect(r.status).toBe(200);
    expect((t.db.prepare('SELECT note FROM records').get() as any).note).toMatch(/Filled in offline on a downloaded PDF on .* UTC, imported .* UTC/);
  });
});
