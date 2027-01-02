// Sign-off steps: who signs each step (roles, tags, people), one step at a time, sending back with a reason, the
// safety rules, the countersignature approving the record, and who may see a completed form (enforced on the PDF).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { testApp } from './helpers/app.js';
import { fillablePdf } from './helpers/fillable.js';
import { grayPng } from '../src/lib/png.js';
import { sha256 } from '../src/security/crypto.js';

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
  return out;
}
const who = (o: { roles?: string[]; tags?: number[]; users?: number[] }) => ({ roles: o.roles ?? [], tags: o.tags ?? [], users: o.users ?? [] });

async function setup() {
  t.addUser('admin@x.ca', 'admin'); t.addUser('chief@x.ca', 'chief_pilot'); t.addUser('tc@x.ca', 'training_captain', 'BE20');
  const tc2 = t.addUser('tc2@x.ca', 'training_captain', 'BE20');
  const ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  const p = t.addPilot('Pat Example', ['BE20 Captain']);
  t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, ppc);
  const admin = await t.login('admin@x.ca');
  const id = (await admin.upload('/api/forms/templates/upload', await fillablePdf(), 'ppc.pdf', { name: 'DEMO PPC' })).body.id;
  const tpl = (await admin.get(`/api/forms/templates/${id}`)).body;
  return { ppc, p, tc2, id, tpl, admin, chief: await t.login('chief@x.ca'), tc: await t.login('tc@x.ca'), tc2c: await t.login('tc2@x.ca') };
}
type S = Awaited<ReturnType<typeof setup>>;
/** The examiner fills the check on step 1; the Chief Pilot adds comments and countersigns on step 2. */
async function twoSteps(s: S, wf: any = {}) {
  const fields = s.tpl.fields.map((f: any) => (f.key === 'comments' ? { ...f, step: 1 } : f));
  const workflow = {
    steps: [{ name: 'Examiner', who: who({ roles: ['training_captain'] }) }, { name: 'Chief Pilot', who: who({ roles: ['chief_pilot'] }) }],
    view: who({ roles: ['admin', 'training_captain'] }), rules: { notAboutSelf: true, differentPeople: true }, ...wf,
  };
  const r = await s.admin.put(`/api/forms/templates/${s.id}`, { name: s.tpl.name, itemId: s.ppc, fields, workflow });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect((await s.admin.post(`/api/forms/templates/${s.id}/publish`)).status).toBe(200);
}
const step1 = (s: S, extra: Record<string, unknown> = {}) => ({
  templateId: s.id, version: 1, pilotId: s.p.pid,
  data: { cand_name: 'Pat Example', check_date: '2026-11-28', aircraft: 'BE20 C-DEMO', seat: 'Left (PIC)', briefing_ok: true, overall_result_pass: true },
  examinerSignature: signature(), candidateSignature: signature(), ...extra,
});

describe('sign-off steps', () => {
  it('a step must name who signs it, and fields belong to steps that exist', async () => {
    const s = await setup();
    const bad = await s.admin.put(`/api/forms/templates/${s.id}`, { name: s.tpl.name, itemId: s.ppc, fields: s.tpl.fields.map((f: any) => (f.key === 'comments' ? { ...f, step: 2 } : f)),
      workflow: { steps: [{ name: 'Examiner', who: who({}) }], view: who({ roles: ['admin'] }) } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Step 1 \(Examiner\): choose who signs it/);
    expect(bad.body.error).toMatch(/Examiner comments: it belongs to step 3/);
    // Pilots are never picked: the candidate signs in person on the examiner's tablet.
    const pilotUser = (t.db.prepare("SELECT id FROM users WHERE role = 'pilot'").get() as { id: number }).id;
    const p2 = await s.admin.put(`/api/forms/templates/${s.id}`, { name: s.tpl.name, itemId: s.ppc, fields: s.tpl.fields, workflow: { steps: [{ name: 'Examiner', who: who({ users: [pilotUser] }) }], view: who({}) } });
    expect(p2.body.error).toMatch(/Pilots cannot be chosen/);
    // New forms start with examiners signing and Admin and Training Captains seeing completed forms.
    expect(s.tpl.workflow).toMatchObject({ steps: [{ name: 'Examiner' }], view: { roles: ['admin', 'training_captain'] } });
  });

  it('examiner signs, Chief Pilot sends it back, examiner fixes and signs, Chief Pilot countersigns: filed and approved', async () => {
    const s = await setup();
    await twoSteps(s);
    // Only people on the first step may start it.
    expect((await s.chief.get('/api/forms/templates')).body.templates.map((x: any) => x.name)).not.toContain('DEMO PPC');
    expect((await s.chief.post('/api/forms/submissions', step1(s))).status).toBe(403);
    const start = await s.tc.post('/api/forms/submissions', step1(s));
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    expect(start.body).toMatchObject({ final: false, waitingFor: 'Chief Pilot', recordId: null });
    const sid = start.body.submissionId;
    expect(t.db.prepare('SELECT COUNT(*) n FROM records WHERE form_submission_id = ?').get(sid)).toEqual({ n: 0 });
    // Inboxes: the Chief Pilot has it to sign; the examiner sees it waiting.
    expect((await s.chief.get('/api/forms/inbox')).body.toSign.map((x: any) => [x.id, x.stepName])).toEqual([[sid, 'Chief Pilot']]);
    expect((await s.tc.get('/api/forms/inbox')).body).toMatchObject({ toSign: [], waiting: [{ id: sid }] });
    // The examiner cannot sign the Chief Pilot's step, and a second captain cannot even open it.
    expect((await s.tc.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: {}, signature: signature() })).status).toBe(403);
    expect((await s.tc2c.get(`/api/forms/submissions/${sid}`)).status).toBe(403);
    const open = (await s.chief.get(`/api/forms/submissions/${sid}`)).body;
    expect(open).toMatchObject({ step: 1, canSign: true, canSendBack: true, steps: [{ name: 'Examiner' }, { name: 'Chief Pilot' }], data: { aircraft: 'BE20 C-DEMO' } });
    expect(open.signatures.map((x: any) => [x.step, x.candidate, x.name])).toEqual([[0, false, 'tc'], [0, true, 'Pat Example']]);

    // Sent back with a reason: the examiner's signatures are withdrawn (kept in the history) and it is theirs again.
    expect((await s.chief.post(`/api/forms/submissions/${sid}/send-back`, { reason: '' })).status).toBe(400);
    expect((await s.chief.post(`/api/forms/submissions/${sid}/send-back`, { reason: 'Registration is C-GDEM, not C-DEMO' })).body).toEqual({ step: 0, waitingFor: 'Examiner' });
    const back = (await s.tc.get(`/api/forms/submissions/${sid}`)).body;
    expect(back).toMatchObject({ step: 0, canSign: true, sentBack: 'chief: Registration is C-GDEM, not C-DEMO', signatures: [] });
    expect(back.history.filter((h: any) => h.withdrawn_at).length).toBe(2);
    expect((await s.tc.get('/api/forms/inbox')).body.toSign[0]).toMatchObject({ id: sid, sentBack: expect.stringContaining('C-GDEM') });
    const again = await s.tc.post(`/api/forms/submissions/${sid}/sign`, { step: 0, data: { ...step1(s).data, aircraft: 'BE20 C-GDEM' }, signature: signature(), candidateSignature: signature() });
    expect(again.body).toMatchObject({ final: false, waitingFor: 'Chief Pilot' });

    // The countersignature: the last step's answers, then the form is final, filed, and the record approved.
    const expected = (await s.admin.post('/api/records/preview', { pilotId: s.p.pid, itemId: s.ppc, completedOn: '2026-11-28' })).body.expiresOn;
    const fin = await s.chief.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: { comments: 'Reviewed, all good.' }, signature: signature() });
    expect(fin.status, JSON.stringify(fin.body)).toBe(200);
    expect(fin.body).toMatchObject({ final: true, approved: true, expiresOn: expected });
    const rec = t.db.prepare('SELECT r.status, r.expires_on, r.completed_on, e.email AS entered, d.email AS decided, r.decision_note FROM records r JOIN users e ON e.id = r.entered_by JOIN users d ON d.id = r.decided_by WHERE r.id = ?').get(fin.body.recordId);
    expect(rec).toMatchObject({ status: 'approved', expires_on: expected, completed_on: '2026-11-28', entered: 'tc@x.ca', decided: 'chief@x.ca', decision_note: expect.stringMatching(/Countersigned on the form/) });
    const pdf = (await t.ctx.docs.read(fin.body.documentId))!.data;
    const [p1, p2] = await textOf(pdf);
    expect(p1).toContain('BE20 C-GDEM');
    expect(p1).toContain('Reviewed, all good.');
    expect(p2).toMatch(/Examiner: tc, signed/);
    expect(p2).toMatch(/Pilot: Pat Example, signed/);
    expect(p2).toMatch(/Chief Pilot: chief, signed/);
    expect((await s.chief.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: {}, signature: signature() })).status).toBe(409);
    const actions = (t.db.prepare("SELECT action FROM audit_log WHERE entity IN ('form_submission','record') ORDER BY id").all() as { action: string }[]).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['form.step_signed', 'form.sent_back', 'form.signed', 'record.approved']));

    // Who sees the completed form: Admin and Training Captains on this form; the Chief Pilot signed it but is not on the list.
    expect((await s.admin.get(`/api/documents/${fin.body.documentId}`)).status).toBe(200);
    expect((await s.tc.get(`/api/documents/${fin.body.documentId}`)).status).toBe(200);
    expect((await s.chief.get(`/api/documents/${fin.body.documentId}`)).status).toBe(403);
    expect((await s.chief.get(`/api/forms/submissions/${sid}`)).status).toBe(403);
    expect((await s.chief.get(`/api/pilots/${s.p.pid}/forms`)).body).toEqual([]);
    expect((await s.tc.get(`/api/pilots/${s.p.pid}/forms`)).body.map((x: any) => x.template)).toEqual(['DEMO PPC']);
    const hist = (await s.chief.get(`/api/pilots/${s.p.pid}/items/${s.ppc}/history`)).body;
    expect(hist[0].document_id).toBeNull();
  });

  it("a training captain signs only forms for their own fleet's items, also on a later step", async () => {
    const s = await setup();
    // The pilot flies both fleets; the form renews a C208B check, which the BE20 captain does not cover.
    const c208 = t.addItem('C208B PPC', { any: ['C208B Captain'] });
    const both = t.addPilot('Sam Both', ['BE20 Captain', 'C208B Captain']);
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(both.pid, c208);
    const fields = s.tpl.fields.map((f: any) => (f.key === 'comments' ? { ...f, step: 1 } : f));
    const workflow = { steps: [{ name: 'Chief Pilot', who: who({ roles: ['chief_pilot'] }) }, { name: 'Captain', who: who({ roles: ['training_captain'] }) }],
      view: who({ roles: ['admin'] }), rules: { notAboutSelf: true, differentPeople: true } };
    expect((await s.admin.put(`/api/forms/templates/${s.id}`, { name: s.tpl.name, itemId: c208, fields, workflow })).status).toBe(200);
    expect((await s.admin.post(`/api/forms/templates/${s.id}/publish`)).status).toBe(200);
    const start = await s.chief.post('/api/forms/submissions', { ...step1(s), pilotId: both.pid });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    const sid = start.body.submissionId;
    expect((await s.tc.get('/api/forms/inbox')).body.toSign).toEqual([]);
    expect((await s.tc.get(`/api/forms/submissions/${sid}`)).status).toBe(403);
    expect((await s.tc.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: {}, signature: signature() })).status).toBe(403);
    // A C208B captain does sign it.
    t.addUser('tc208@x.ca', 'training_captain', 'C208B');
    const tc208 = await t.login('tc208@x.ca');
    expect((await tc208.get('/api/forms/inbox')).body.toSign).toMatchObject([{ id: sid }]);
  });

  it('one person signs one step; tags and named people pick signers; a fail files the form and renews nothing', async () => {
    const s = await setup();
    // Both steps open to captains: the rule still makes it two different captains.
    await twoSteps(s, { steps: [{ name: 'Examiner', who: who({ roles: ['training_captain'] }) }, { name: 'Second captain', who: who({ roles: ['training_captain'] }) }] });
    const sid = (await s.tc.post('/api/forms/submissions', step1(s))).body.submissionId;
    const mine = await s.tc.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: {}, signature: signature() });
    expect(mine.status).toBe(403);
    expect(mine.body.error).toMatch(/You signed step 1 of this form, so someone else signs this one/);
    const ok = await s.tc2c.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: {}, signature: signature() });
    expect(ok.body).toMatchObject({ final: true, approved: true });

    // Version 2: the second step by a named person or anyone holding a tag (a staff member who is also a pilot).
    const checker = t.addUser('checker@x.ca', 'chief_pilot');
    const be20 = t.tagId('BE20');
    const linked = t.addPilot('Casey Checker', ['BE20 Captain']);
    t.db.prepare('UPDATE pilots SET user_id = ? WHERE id = ?').run(checker, linked.pid);
    await s.admin.put(`/api/forms/templates/${s.id}`, { name: s.tpl.name, itemId: s.ppc, fields: s.tpl.fields,
      workflow: { steps: [{ name: 'Examiner', who: who({ roles: ['training_captain'] }) }, { name: 'Check pilot', who: who({ tags: [be20], users: [s.tc2] }) }], view: who({ roles: ['admin'] }) } });
    expect((await s.admin.post(`/api/forms/templates/${s.id}/publish`, { note: 'Check pilot countersigns' })).body).toEqual({ version: 2 });
    const failData = { ...step1(s).data, overall_result_pass: false, overall_result_fail: true };
    const sid2 = (await s.tc.post('/api/forms/submissions', step1(s, { version: 2, data: failData }))).body.submissionId;
    expect((await s.chief.get('/api/forms/inbox')).body.toSign).toEqual([]);              // the chief holds no BE20 tag
    const casey = await t.login('checker@x.ca');
    expect((await casey.get('/api/forms/inbox')).body.toSign.map((x: any) => x.id)).toEqual([sid2]);
    expect((await s.tc2c.get('/api/forms/inbox')).body.toSign.map((x: any) => x.id)).toEqual([sid2]);
    const f = await casey.post(`/api/forms/submissions/${sid2}/sign`, { step: 1, data: {}, signature: signature() });
    expect(f.body).toMatchObject({ final: true, recordId: null, approved: false });
    expect(t.db.prepare('SELECT status FROM form_submissions WHERE id = ?').get(sid2)).toEqual({ status: 'rejected' });
    // This version shows completed forms to Admin only.
    expect((await s.tc.get(`/api/documents/${f.body.documentId}`)).status).toBe(403);
  });

  it('a one-step form waits for an approver, who may open the PDF to approve it even if not on the view list', async () => {
    const s = await setup();
    await s.admin.put(`/api/forms/templates/${s.id}`, { name: s.tpl.name, itemId: s.ppc, fields: s.tpl.fields });
    await s.admin.post(`/api/forms/templates/${s.id}/publish`);
    const r = await s.tc.post('/api/forms/submissions', step1(s));
    expect(r.body).toMatchObject({ final: true, approved: false });
    const q = (await s.chief.get('/api/approvals')).body.find((x: any) => x.id === r.body.recordId);
    expect(q).toMatchObject({ canApprove: true, document_id: r.body.documentId });
    expect((await s.chief.get(`/api/documents/${r.body.documentId}`)).status).toBe(200);
    expect((await s.chief.post(`/api/records/${r.body.recordId}/decide`, { approve: true })).status).toBe(200);
    // Approved: from now on only the people the form allows.
    expect((await s.chief.get(`/api/documents/${r.body.documentId}`)).status).toBe(403);
  });

  it('the candidate signs their own step in the pilot app; nobody else can', async () => {
    const s = await setup();
    await twoSteps(s, { steps: [{ name: 'Examiner', who: who({ roles: ['training_captain'] }) }, { name: 'Candidate', who: { ...who({}), candidate: true } }] });
    const sid = (await s.tc.post('/api/forms/submissions', step1(s))).body.submissionId;
    const other = t.addPilot('Other Pilot', ['BE20 Captain']);
    const otherC = await t.login(other.email);
    expect((await otherC.get('/api/forms/inbox')).body.toSign).toEqual([]);
    expect((await otherC.get(`/api/forms/submissions/${sid}`)).status).toBe(403);
    expect((await s.tc.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: {}, signature: signature() })).body.error).toMatch(/signed by the pilot, in their app/);
    const pat = await t.login(s.p.email);
    // The pilot gets a reminder in their app (and on their phone, by the push sweep).
    expect(t.db.prepare("SELECT subject FROM notifications WHERE channel = 'app' AND user_id = ?").all(s.p.uid)).toEqual([{ subject: 'Please sign: DEMO PPC' }]);
    expect((await pat.get('/api/forms/inbox')).body.toSign.map((x: any) => [x.id, x.stepName])).toEqual([[sid, 'Candidate']]);
    expect((await pat.get(`/api/forms/submissions/${sid}`)).body).toMatchObject({ canSign: true, step: 1, data: { aircraft: 'BE20 C-DEMO' } });
    const fin = await pat.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: { comments: 'Thanks for the check.' }, signature: signature() });
    expect(fin.body).toMatchObject({ final: true, approved: false });
    expect(t.db.prepare("SELECT COUNT(*) n FROM notifications WHERE channel = 'app' AND user_id = ? AND read_at IS NULL").get(s.p.uid)).toEqual({ n: 0 });   // a pilot never approves; it waits for a second person
    expect(t.db.prepare('SELECT status FROM records WHERE id = ?').get(fin.body.recordId)).toEqual({ status: 'pending' });
    const [, p2] = await textOf((await t.ctx.docs.read(fin.body.documentId))!.data);
    expect(p2).toMatch(/Candidate: Pat Example, signed/);
    // Pilots see only how current they are (the default): once signed, the form and its PDF stay with the office.
    expect((await pat.get(`/api/forms/submissions/${sid}`)).status).toBe(403);
    expect((await pat.get(`/api/documents/${fin.body.documentId}`)).status).toBe(403);
    expect((await pat.get(`/api/pilots/${s.p.pid}/forms`)).status).toBe(403);
  });

  it('with no signing address, an outside person signs in person only: no link is sent, and an old one is dead', async () => {
    const s = await setup();
    await twoSteps(s, { steps: [{ name: 'Examiner', who: who({ roles: ['training_captain'] }) }, { name: 'Inspector', who: { ...who({}), outside: true } }] });
    const sid = (await s.tc.post('/api/forms/submissions', step1(s))).body.submissionId;
    // Not offered, and refused when asked for directly.
    expect((await s.admin.get(`/api/forms/templates/${s.id}`)).body.signLinks).toBe(false);
    const inv = await s.tc.post(`/api/forms/submissions/${sid}/invite`, { name: 'Ina Spector', email: 'ina@inspect.example' });
    expect(inv.status).toBe(409);
    expect(inv.body.error).toMatch(/turned off.*in person/);
    expect(t.mailer.sent.filter((m) => m.to === 'ina@inspect.example')).toEqual([]);
    // A link sent while there was an address: confirmed and unexpired, it still opens and signs nothing.
    const token = 'k'.repeat(43), later = new Date(Date.now() + 86_400_000).toISOString();
    t.db.prepare('INSERT INTO form_invites (submission_id, step, token_hash, name, email, expires_at, created_by, created_at, verified_until) VALUES (?,1,?,?,?,?,1,?,?)')
      .run(sid, sha256(token), 'Ina Spector', 'ina@inspect.example', later, new Date().toISOString(), later);
    for (const [u, more] of [['form', {}], ['code', {}], ['verify', { code: '123456' }], ['sign', { signature: signature() }]] as const) {
      const r = await t.app.inject({ method: 'POST', url: `/api/outside/${u}`, headers: { 'x-pb-request': '1' }, payload: { token, ...more } });
      expect([u, r.statusCode]).toEqual([u, 410]);
    }
    expect((await s.tc.get(`/api/forms/submissions/${sid}`)).body).toMatchObject({ step: 1, outside: true, canBringOutsider: true, canEmailLink: false, invite: null });
    // In person still works.
    const r = await s.tc.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: {}, signature: signature(), outsider: { name: 'Ina Spector', email: '' } });
    expect(r.body).toMatchObject({ final: true });
  });

  it('with a signing address, an outside person signs by a one-time link and an emailed code, or in person on the tablet', async () => {
    await t.close();
    t = await testApp({ signDoor: { port: 9444, url: 'https://sign.binder.test' } });
    const s = await setup();
    const bad = await s.admin.put(`/api/forms/templates/${s.id}`, { name: s.tpl.name, itemId: s.ppc, fields: s.tpl.fields,
      workflow: { steps: [{ name: 'Inspector', who: { ...who({}), outside: true } }, { name: 'Mixed', who: { ...who({ roles: ['chief_pilot'] }), outside: true } }], view: who({}) } });
    expect(bad.body.error).toMatch(/an outside person's step is theirs alone/);
    expect(bad.body.error).toMatch(/Step 1 is started by staff/);
    await twoSteps(s, { steps: [{ name: 'Examiner', who: who({ roles: ['training_captain'] }) }, { name: 'Inspector', who: { ...who({}), outside: true } }] });
    const sid = (await s.tc.post('/api/forms/submissions', step1(s))).body.submissionId;
    expect((await s.tc.get('/api/forms/inbox')).body.toSign).toMatchObject([{ id: sid, outside: true }]);
    // Only an admin or someone who signed an earlier step brings the outsider in.
    expect((await s.chief.post(`/api/forms/submissions/${sid}/invite`, { name: 'Ina Spector', email: 'ina@inspect.example' })).status).toBe(403);
    expect((await s.tc.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: {}, signature: signature() })).body.error).toMatch(/Type the name/);
    const inv = await s.tc.post(`/api/forms/submissions/${sid}/invite`, { name: 'Ina Spector', email: 'ina@inspect.example' });
    expect(inv.body).toMatchObject({ emailed: true });
    const mail = t.mailer.sent.find((m) => m.to === 'ina@inspect.example')!;
    expect(mail.subject).toBe('Please sign: DEMO PPC for Pat Example');
    const token = mail.text.match(/outside-sign#([\w-]+)/)![1];
    expect(t.db.prepare('SELECT COUNT(*) n FROM form_invites WHERE token_hash = ?').get(token)).toEqual({ n: 0 });   // only its hash is kept

    // No account: the link, then the emailed code.
    const anon = async (u: string, payload: unknown) => { const r = await t.app.inject({ method: 'POST', url: `/api${u}`, headers: { 'x-pb-request': '1' }, payload: payload as any }); return { status: r.statusCode, body: r.json() }; };
    expect((await anon('/outside/form', { token: 'x'.repeat(43) })).status).toBe(410);
    expect((await anon('/outside/form', { token })).body).toMatchObject({ verified: false, name: 'Ina Spector', email: 'i••@inspect.example', pilot: 'Pat Example', stepName: 'Inspector' });
    expect((await anon('/outside/sign', { token, signature: signature() })).status).toBe(401);
    expect((await anon('/outside/code', { token })).body).toEqual({ sent: true });
    expect((await anon('/outside/code', { token })).status).toBe(429);           // once every 30 seconds
    const code = t.mailer.sent.filter((m) => m.to === 'ina@inspect.example').at(-1)!.text.match(/Your code is (\d{6})/)![1];
    expect((await anon('/outside/verify', { token, code: code === '000000' ? '111111' : '000000' })).status).toBe(400);
    expect((await anon('/outside/verify', { token, code })).body).toEqual({ ok: true });
    const view = (await anon('/outside/form', { token })).body;
    expect(view).toMatchObject({ verified: true, step: 1, data: { aircraft: 'BE20 C-DEMO' } });
    expect(view.fields.map((f: any) => f.key)).toContain('aircraft');
    const fin = await anon('/outside/sign', { token, data: {}, signature: signature() });
    expect(fin.body).toEqual({ final: true, waitingFor: null });
    expect((await anon('/outside/form', { token })).status).toBe(410);         // used once
    const sig = t.db.prepare("SELECT name, email, user_id, invite_id FROM form_signatures WHERE submission_id = ? AND step = 1").get(sid) as any;
    expect(sig).toMatchObject({ name: 'Ina Spector', email: 'ina@inspect.example', user_id: null });
    expect(sig.invite_id).toBeTruthy();
    const rec = t.db.prepare('SELECT status FROM records WHERE form_submission_id = ?').get(sid);
    expect(rec).toEqual({ status: 'pending' });                                 // an outsider never approves records
    const labels = (t.db.prepare("SELECT actor_label FROM audit_log WHERE entity = 'form_submission' AND entity_id = ?").all(String(sid)) as { actor_label: string }[]).map((r) => r.actor_label);
    expect(labels).toContain('outside signer: Ina Spector <ina@inspect.example>');
    const sub = t.db.prepare('SELECT document_id FROM form_submissions WHERE id = ?').get(sid) as any;
    const [, p2] = await textOf((await t.ctx.docs.read(sub.document_id))!.data);
    expect(p2).toMatch(/Inspector: Ina Spector, signed/);
    expect(p2).toMatch(/outside signer, ina@inspect\.example, by emailed link and code/);

    // In person: the examiner hands over the tablet; they are recorded as the witness.
    const sid2 = (await s.tc.post('/api/forms/submissions', step1(s))).body.submissionId;
    const r2 = await s.tc.post(`/api/forms/submissions/${sid2}/sign`, { step: 1, data: {}, signature: signature(), outsider: { name: 'Ina Spector', email: '' } });
    expect(r2.body).toMatchObject({ final: true });
    expect(t.db.prepare('SELECT s.name, u.email AS witness FROM form_signatures s JOIN users u ON u.id = s.witness_id WHERE s.submission_id = ? AND s.step = 1').get(sid2))
      .toEqual({ name: 'Ina Spector', witness: 'tc@x.ca' });
    const doc2 = (t.db.prepare('SELECT document_id FROM form_submissions WHERE id = ?').get(sid2) as any).document_id;
    expect((await textOf((await t.ctx.docs.read(doc2))!.data))[1]).toMatch(/outside signer, in person, witnessed by /);
  });
});
