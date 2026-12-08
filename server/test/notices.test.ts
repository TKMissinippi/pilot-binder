// Approval notices (lib/approvalNotices.ts): approvers hear what is new in the queue, the sender and the pilot hear
// the result (with the reason when sent back), check form signers hear when a form waits for them or comes back.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp, pdfBytes } from './helpers/app.js';
import { makeApprovalNotices } from '../src/lib/approvalNotices.js';
import { updateSettings } from '../src/lib/settings.js';
import { fillablePdf } from './helpers/fillable.js';
import { grayPng } from '../src/lib/png.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let notices: ReturnType<typeof makeApprovalNotices>;
let ppc: number, med: number, p1: ReturnType<T['addPilot']>;
let admin: number, chief: number, tc550: number;
beforeEach(async () => {
  t = await testApp();
  notices = makeApprovalNotices(t.db, t.ctx.policy, t.cfg.publicUrl);
  admin = t.addUser('admin@x.ca', 'admin'); chief = t.addUser('chief@x.ca', 'chief_pilot');
  tc550 = t.addUser('tc550@x.ca', 'training_captain', 'C550');
  ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain'], personal: true });
  p1 = t.addPilot('Pat One', ['BE20 Captain']);
  t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x'), (?, ?, 'active', 'x')").run(p1.pid, ppc, p1.pid, med);
  notices.sweepQueue(); // nothing waiting yet
});
afterEach(async () => { await t.close(); });

const appNotices = (uid: number) => t.db.prepare("SELECT subject, body, link, read_at FROM notifications WHERE user_id = ? AND channel = 'app' ORDER BY id").all(uid) as { subject: string; body: string; link: string | null; read_at: string | null }[];
const emails = () => t.db.prepare("SELECT recipient, subject, body, status FROM notifications WHERE channel = 'email' AND dedupe_key LIKE 'notice|%' ORDER BY id").all() as { recipient: string; subject: string; body: string; status: string }[];

describe('approval notices', () => {
  it('approvers hear what lands in the queue, once, in one notice per sweep; people who cannot approve it do not', async () => {
    const pilot = await t.login(p1.email);
    await pilot.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(ppc), completedOn: '2026-11-20' });
    await pilot.upload('/api/my/submit', pdfBytes(), 'med.pdf', { itemId: String(med), documentExpiry: '2027-11-20' });
    const r = notices.sweepQueue();
    expect(r).toEqual({ announced: 2, people: 2 }); // the admin and the chief pilot; the C550 captain covers neither
    const a = appNotices(admin);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ subject: '2 new items waiting for your approval', link: '/approvals' });
    expect(a[0].body).toContain('Pat One: BE20 PPC (sent by Pat One)');
    expect(appNotices(chief)).toHaveLength(1);
    expect(appNotices(tc550)).toHaveLength(0);
    expect(appNotices(p1.uid)).toHaveLength(0);
    expect(notices.sweepQueue()).toEqual({ announced: 0, people: 0 }); // never twice
    // And by email, with the link to the queue.
    const out = await notices.flush(t.mailer);
    expect(out).toEqual({ emails: 2, sent: 2 });
    expect(t.mailer.sent.find((m) => m.to === 'admin@x.ca')!.text).toContain('https://binder.test/approvals');
  });

  it('a record approved or decided before the sweep is not announced; email is off when the setting is off', async () => {
    updateSettings(t.db, { emailApproversQueue: false });
    const pilot = await t.login(p1.email);
    const a = await pilot.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(ppc), completedOn: '2026-11-20' });
    await pilot.upload('/api/my/submit', pdfBytes(), 'med.pdf', { itemId: String(med), documentExpiry: '2027-11-20' });
    const ad = await t.login('admin@x.ca');
    await ad.post(`/api/records/${a.body.recordId}/decide`, { approve: true });
    notices.sweepQueue();
    expect(appNotices(chief)[0].subject).toBe('Waiting for your approval: Pat One: Medical certificate (sent by Pat One)');
    expect(emails().filter((e) => e.subject.includes('Waiting'))).toEqual([]);
  });

  it('the pilot hears approved with the new date, or sent back with the reason, and nothing of the document', async () => {
    const pilot = await t.login(p1.email);
    const ad = await t.login('admin@x.ca');
    const a = await pilot.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(ppc), completedOn: '2026-11-20' });
    await ad.post(`/api/records/${a.body.recordId}/decide`, { approve: true });
    const b = await pilot.upload('/api/my/submit', pdfBytes(), 'med.pdf', { itemId: String(med), documentExpiry: '2027-11-20' });
    await ad.post(`/api/records/${b.body.recordId}/decide`, { approve: false, note: 'The photo is blurry, take it again in good light' });
    const mine = appNotices(p1.uid);
    expect(mine).toHaveLength(2);
    expect(mine[0]).toMatchObject({ subject: 'Approved: BE20 PPC', link: `/sent/r${a.body.recordId}` });
    expect(mine[0].body).toMatch(/^Your BE20 PPC was approved by admin and is valid until Dec 1, 2027\.$/);
    expect(mine[1]).toMatchObject({ subject: 'Sent back: Medical certificate', link: `/sent/r${b.body.recordId}` });
    expect(mine[1].body).toContain('Reason: The photo is blurry, take it again in good light');
    expect(JSON.stringify(mine)).not.toMatch(/\.pdf/);
    // The approver is not told about their own decision.
    expect(appNotices(admin)).toEqual([]);
    // Email too, sent by the minute job.
    await notices.flush(t.mailer);
    expect(t.mailer.sent.map((m) => [m.to, m.subject])).toEqual([[p1.email, 'Approved: BE20 PPC'], [p1.email, 'Sent back: Medical certificate']]);
    expect(t.mailer.sent[1].text).toContain(`https://binder.test/sent/r${b.body.recordId}`);
  });

  it('a record the office entered: the sender and the pilot both hear it; a batch approval tells them too', async () => {
    const ch = await t.login('chief@x.ca');
    const ad = await t.login('admin@x.ca');
    const r = await ch.post('/api/records', { pilotId: p1.pid, itemId: ppc, completedOn: '2026-11-20' });
    expect((await ad.post('/api/records/approve-batch', { ids: [r.body.id] })).body.approved).toBe(1);
    expect(appNotices(chief).map((n) => n.subject)).toEqual(['Approved: BE20 PPC (Pat One)']);
    expect(appNotices(chief)[0].body).toContain("Pat One's BE20 PPC was approved");
    expect(appNotices(p1.uid).map((n) => n.subject)).toEqual(['Approved: BE20 PPC']);
  });

  it('a profile change: the pilot hears the result, naming the field and never the value', async () => {
    const pilot = await t.login(p1.email);
    expect((await pilot.patch('/api/my/profile', { dob: '1990-04-02' })).status).toBe(200);
    notices.sweepQueue();
    expect(appNotices(chief)[0].subject).toBe('Waiting for your approval: Pat One: change to date of birth');
    const id = (t.db.prepare("SELECT id FROM profile_changes WHERE status = 'pending'").get() as { id: number }).id;
    const ad = await t.login('admin@x.ca');
    expect((await ad.post(`/api/profile-changes/${id}/decide`, { approve: false, note: 'Your licence shows a different date' })).status).toBe(200);
    const mine = appNotices(p1.uid);
    expect(mine).toMatchObject([{ subject: 'Not approved: change to date of birth', link: `/sent/c${id}` }]);
    expect(mine[0].body).toContain('Reason: Your licence shows a different date');
    expect(JSON.stringify(mine)).not.toContain('1990');
  });

  it('nobody inactive is told, and emails that fail are retried with the reminders', async () => {
    const pilot = await t.login(p1.email);
    const a = await pilot.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(ppc), completedOn: '2026-11-20' });
    t.db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(chief);
    notices.sweepQueue();
    expect(appNotices(chief)).toEqual([]);
    const ad = await t.login('admin@x.ca');
    await ad.post(`/api/records/${a.body.recordId}/decide`, { approve: true });
    const broken = { enabled: true, async send() { throw new Error('SMTP down'); } };
    await notices.flush(broken);
    expect(emails().find((e) => e.recipient === p1.email)?.status).toBe('failed');
  });
});

describe('check form notices', () => {
  const signature = () => {
    const w = 300, h = 100, g = Buffer.alloc(w * h, 255);
    for (let x = 20; x < 280; x++) { const y = Math.round(50 + 25 * Math.sin(x / 15)); for (let d = -2; d <= 2; d++) g[(y + d) * w + x] = 0; }
    return `data:image/png;base64,${grayPng(g, w, h).toString('base64')}`;
  };
  const who = (o: { roles?: string[] }) => ({ roles: o.roles ?? [], tags: [], users: [] });
  async function form(steps: { name: string; roles: string[] }[]) {
    t.addUser('tc@x.ca', 'training_captain', 'BE20');
    const ad = await t.login('admin@x.ca');
    const id = (await ad.upload('/api/forms/templates/upload', await fillablePdf(), 'ppc.pdf', { name: 'DEMO PPC' })).body.id;
    const tpl = (await ad.get(`/api/forms/templates/${id}`)).body;
    const fields = tpl.fields.map((f: any) => (f.key === 'comments' && steps.length > 1 ? { ...f, step: 1 } : f));
    const r = await ad.put(`/api/forms/templates/${id}`, { name: tpl.name, itemId: ppc, fields,
      workflow: { steps: steps.map((s) => ({ name: s.name, who: who({ roles: s.roles }) })), view: who({ roles: ['admin'] }), rules: { notAboutSelf: true, differentPeople: true } } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await ad.post(`/api/forms/templates/${id}/publish`)).status).toBe(200);
    return { id, tc: await t.login('tc@x.ca'), ch: await t.login('chief@x.ca'), tcId: (t.db.prepare("SELECT id FROM users WHERE email = 'tc@x.ca'").get() as { id: number }).id };
  }
  const start = (id: number) => ({ templateId: id, version: 1, pilotId: p1.pid,
    data: { cand_name: 'Pat One', check_date: '2026-11-28', aircraft: 'BE20 C-DEMO', seat: 'Left (PIC)', briefing_ok: true, overall_result_pass: true },
    examinerSignature: signature(), candidateSignature: signature() });

  it('the countersigner hears a form waits for them; the examiner hears it was sent back, with the reason', async () => {
    const f = await form([{ name: 'Examiner', roles: ['training_captain'] }, { name: 'Chief Pilot', roles: ['chief_pilot'] }]);
    const sid = (await f.tc.post('/api/forms/submissions', start(f.id))).body.submissionId;
    expect(appNotices(chief)).toMatchObject([{ subject: 'To sign: DEMO PPC (Pat One)', link: '/signing', read_at: null }]);
    expect(appNotices(chief)[0].body).toContain('step 2, Chief Pilot');
    expect(appNotices(admin)).toEqual([]); // the step is the chief pilot's
    expect((await f.ch.post(`/api/forms/submissions/${sid}/send-back`, { reason: 'Registration is C-GDEM' })).status).toBe(200);
    expect(appNotices(chief)[0].read_at).not.toBeNull(); // done with
    expect(appNotices(f.tcId)).toMatchObject([{ subject: 'Sent back: DEMO PPC (Pat One)', link: '/signing' }]);
    expect(appNotices(f.tcId)[0].body).toContain('Reason: Registration is C-GDEM');
    // The pending email for the step that was sent back is not sent.
    expect(emails().find((e) => e.subject.startsWith('To sign'))?.status).toBe('not_needed');
  });

  it('the countersignature that approves the record tells the examiner and the pilot', async () => {
    const f = await form([{ name: 'Examiner', roles: ['training_captain'] }, { name: 'Chief Pilot', roles: ['chief_pilot'] }]);
    const sid = (await f.tc.post('/api/forms/submissions', start(f.id))).body.submissionId;
    const done = await f.ch.post(`/api/forms/submissions/${sid}/sign`, { step: 1, data: {}, signature: signature() });
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ final: true, approved: true });
    expect(appNotices(f.tcId).map((n) => n.subject)).toEqual(['Approved: BE20 PPC check form (Pat One)']);
    expect(appNotices(p1.uid).map((n) => n.subject)).toContain('Approved: BE20 PPC check form');
    expect(appNotices(chief).filter((n) => !n.read_at)).toEqual([]);
  });

  it('a one-step form filed for approval is announced to approvers as a signed check form', async () => {
    const f = await form([{ name: 'Examiner', roles: ['training_captain'] }]);
    const r = await f.tc.post('/api/forms/submissions', { ...start(f.id), itemId: ppc });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    notices.sweepQueue();
    expect(appNotices(admin)[0].subject).toBe('Waiting for your approval: Pat One: BE20 PPC (signed check form)');
  });
});
