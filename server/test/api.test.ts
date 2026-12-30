import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp, pdfBytes, PW } from './helpers/app.js';
import { totpAt } from '../src/security/totp.js';
import { issueLink, networkOf } from '../src/security/auth.js';
import { verifyAuditChain } from '../src/security/audit.js';
import { updateSettings } from '../src/lib/settings.js';
import { today, parse, iso } from '../src/rules/dates.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

describe('sign-in', () => {
  it('requires the authenticator code for staff when two-step is on, and enrols on first use', async () => {
    updateSettings(t.db, { twoStepStaff: true });
    t.addUser('boss@x.ca', 'admin');
    const r1 = await t.app.inject({ method: 'POST', url: '/api/auth/signin', headers: { 'x-pb-request': '1' }, payload: { email: 'boss@x.ca', password: PW } });
    expect(r1.json()).toEqual({ stage: 'password', enrolNeeded: true });
    const c = r1.cookies[0];
    const cookie = `${c.name}=${c.value}`;
    expect(c.name).toBe('__Host-pb_session');
    expect(c.httpOnly).toBe(true);
    expect(c.secure).toBe(true);
    // Half signed in: no data yet.
    expect((await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
    const enrol = (await t.app.inject({ method: 'GET', url: '/api/auth/enrol', headers: { cookie } })).json();
    expect(enrol.qr).toMatch(/^data:image\/png;base64,/);
    const bad = await t.app.inject({ method: 'POST', url: '/api/auth/code', headers: { cookie, 'x-pb-request': '1' }, payload: { code: '000000' } });
    expect(bad.statusCode).toBe(401);
    const ok = await t.app.inject({ method: 'POST', url: '/api/auth/code', headers: { cookie, 'x-pb-request': '1' }, payload: { code: totpAt(enrol.secret, Date.now()) } });
    expect(ok.statusCode).toBe(200);
    const c2 = ok.cookies[0];
    expect(c2.value).not.toBe(c.value); // session id rotated after the second step
    const me = await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: `${c2.name}=${c2.value}` } });
    expect(me.json()).toMatchObject({ role: 'admin', twoStep: true });
  });

  it('stops the guessing address after too many wrong passwords, gives the same message for unknown emails, and keeps the owner in', async () => {
    t.addUser('p@x.ca', 'pilot');
    const tryPw = (email: string, password: string, ip = '203.0.113.7') => t.app.inject({ method: 'POST', url: '/api/auth/signin', remoteAddress: ip, headers: { 'x-pb-request': '1' }, payload: { email, password } });
    const unknown = await tryPw('nobody@x.ca', 'whatever');
    for (let i = 0; i < 5; i++) expect((await tryPw('p@x.ca', 'wrong password')).json().error).toBe(unknown.json().error);
    const blocked = await tryPw('p@x.ca', PW); // that address is stopped now, even with the right password
    expect(blocked.statusCode).toBe(401);
    expect(blocked.json().error).toBe(unknown.json().error);
    // Someone who only knows the email address no longer locks its owner out: the account stays open elsewhere.
    expect((t.db.prepare("SELECT status FROM users WHERE email = 'p@x.ca'").get() as any).status).toBe('active');
    expect((await tryPw('p@x.ca', PW, '198.51.100.20')).statusCode).toBe(200);
  });

  it('locks the whole account when the guessing is spread over many addresses, and opens it again after 15 minutes', async () => {
    t.addUser('boss@x.ca', 'admin');
    const tryPw = (password: string, ip: string) => t.app.inject({ method: 'POST', url: '/api/auth/signin', remoteAddress: ip, headers: { 'x-pb-request': '1' }, payload: { email: 'boss@x.ca', password } });
    // 4 tries from each of 5 addresses: no address reaches its own limit, but 20 in a row locks the account.
    for (let a = 1; a <= 5; a++) for (let i = 0; i < 4; i++) await tryPw('a stranger guessing', `203.0.113.${a}`);
    expect((t.db.prepare("SELECT status FROM users WHERE email = 'boss@x.ca'").get() as any).status).toBe('locked');
    expect((await tryPw(PW, '198.51.100.20')).statusCode).toBe(401);
    // 14 minutes later: still locked. 16 minutes later: open, and the right password works.
    const ageLog = (min: number) => t.db.prepare("UPDATE audit_log SET at = ? WHERE action IN ('auth.locked', 'auth.signin_failed')").run(new Date(Date.now() - min * 60_000).toISOString());
    t.db.exec('DROP TRIGGER IF EXISTS audit_no_update');
    ageLog(14);
    expect((await tryPw(PW, '198.51.100.20')).statusCode).toBe(401);
    ageLog(16);
    expect((await tryPw(PW, '198.51.100.20')).statusCode).toBe(200);
    const u = t.db.prepare("SELECT status, failed_attempts FROM users WHERE email = 'boss@x.ca'").get() as any;
    expect(u).toEqual({ status: 'active', failed_attempts: 0 });
    expect(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'auth.lock_expired'").get()).toBeTruthy();
  });

  it('never lets one address lock the account, however long it keeps guessing, and lets the owner straight back in after a mistyped password', async () => {
    const id = t.addUser('p@x.ca', 'pilot');
    t.addUser('boss@x.ca', 'admin');
    const tryPw = (password: string, ip = '203.0.113.7') => t.app.inject({ method: 'POST', url: '/api/auth/signin', remoteAddress: ip, headers: { 'x-pb-request': '1' }, payload: { email: 'p@x.ca', password } });
    const status = () => (t.db.prepare("SELECT status FROM users WHERE email = 'p@x.ca'").get() as any).status;
    t.db.exec('DROP TRIGGER IF EXISTS audit_no_update');
    const age = () => t.db.prepare('UPDATE audit_log SET at = ?').run(new Date(Date.now() - 16 * 60_000).toISOString());
    // Five guesses every quarter of an hour, for an hour and a half: 30 wrong passwords, and still open.
    for (let round = 0; round < 6; round++) { for (let i = 0; i < 5; i++) await tryPw('guess'); age(); }
    expect(status()).toBe('active');
    // The owner mistypes five times at their own desk. An admin's Unlock lets them in from there at once.
    for (let i = 0; i < 5; i++) await tryPw('oops', '198.51.100.20');
    expect((await tryPw(PW, '198.51.100.20')).statusCode).toBe(401);
    const boss = await t.login('boss@x.ca');
    expect((await boss.post(`/api/users/${id}/unlock`)).status).toBe(200);
    expect((await tryPw(PW, '198.51.100.20')).statusCode).toBe(200);
    // So does a new password from the emailed link.
    for (let i = 0; i < 5; i++) await tryPw('oops', '198.51.100.21');
    const token = issueLink(t.db, id, 'reset');
    expect((await t.app.inject({ method: 'POST', url: '/api/auth/redeem', headers: { 'x-pb-request': '1' }, payload: { token, password: 'Brand new passphrase 100' } })).statusCode).toBe(200);
    expect((await tryPw('Brand new passphrase 100', '198.51.100.21')).statusCode).toBe(200);
  });

  it('counts an IPv6 connection as one place, whatever address it uses', () => {
    expect(networkOf('2001:db8:1:2:aaaa::1')).toBe(networkOf('2001:0db8:1:2:bbbb:1:2:3'));
    expect(networkOf('2001:db8::1')).toBe(networkOf('2001:db8:0:0:9::'));
    expect(networkOf('2001:db8:1:2::1')).not.toBe(networkOf('2001:db8:1:3::1'));
    expect(networkOf('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(networkOf(null)).toBe('');
  });

  it('does not start the count of wrong authenticator codes again when the password is entered again', async () => {
    updateSettings(t.db, { twoStepStaff: true });
    t.addUser('boss@x.ca', 'admin');
    const signin = async () => { const r = await t.app.inject({ method: 'POST', url: '/api/auth/signin', headers: { 'x-pb-request': '1' }, payload: { email: 'boss@x.ca', password: PW } }); return r.cookies[0] && `${r.cookies[0].name}=${r.cookies[0].value}`; };
    const code = (cookie: string, c: string) => t.app.inject({ method: 'POST', url: '/api/auth/code', headers: { cookie, 'x-pb-request': '1' }, payload: { code: c } });
    let cookie = await signin();
    await t.app.inject({ method: 'GET', url: '/api/auth/enrol', headers: { cookie } });
    for (let i = 0; i < 4; i++) await code(cookie, '000000');
    cookie = await signin();
    await code(cookie, '000000');
    expect((t.db.prepare("SELECT status FROM users WHERE email = 'boss@x.ca'").get() as any).status).toBe('locked');
  });

  it('ends a session after the idle timeout and on sign-out', async () => {
    t.addUser('a@x.ca', 'admin');
    const a = await t.login('a@x.ca');
    expect((await a.get('/api/me')).status).toBe(200);
    t.db.prepare('UPDATE sessions SET last_seen_at = ?').run(new Date(Date.now() - 31 * 60_000).toISOString());
    expect((await a.get('/api/me')).status).toBe(401);
    const b = await t.login('a@x.ca');
    await b.post('/api/auth/signout');
    expect((await b.get('/api/me')).status).toBe(401);
  });

  it('blocks state-changing requests without the CSRF header or from another origin', async () => {
    t.addUser('a@x.ca', 'admin');
    const a = await t.login('a@x.ca');
    const noHeader = await t.app.inject({ method: 'POST', url: '/api/tags', headers: { cookie: a.cookie }, payload: { name: 'X' } });
    expect(noHeader.statusCode).toBe(403);
    const otherOrigin = await t.app.inject({ method: 'POST', url: '/api/tags', headers: { cookie: a.cookie, 'x-pb-request': '1', origin: 'https://evil.example' }, payload: { name: 'X' } });
    expect(otherOrigin.statusCode).toBe(403);
    expect((await a.post('/api/tags', { name: 'X' })).status).toBe(200);
  });

  it('sets security headers', async () => {
    const r = await t.app.inject({ method: 'GET', url: '/healthz' });
    expect(r.headers['strict-transport-security']).toContain('max-age=31536000');
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });

  it('turns an invite link into a password once, and rejects weak passwords', async () => {
    t.addUser('admin@x.ca', 'admin');
    const a = await t.login('admin@x.ca');
    const inv = await a.post('/api/users', { email: 'new@x.ca', name: 'New Person', role: 'chief_pilot' });
    expect(inv.status).toBe(200);
    expect(t.mailer.sent[0].to).toBe('new@x.ca');
    const token = t.mailer.sent[0].text.match(/welcome#([\w-]+)/)![1];
    const redeem = (password: string) => t.app.inject({ method: 'POST', url: '/api/auth/redeem', headers: { 'x-pb-request': '1' }, payload: { token, password } });
    expect((await redeem('short')).statusCode).toBe(400);
    expect((await redeem('a much longer pass phrase')).statusCode).toBe(200);
    expect((await redeem('a much longer pass phrase')).statusCode).toBe(401); // used up
  });
});

describe('permissions on the server', () => {
  let ppc: number, med: number, c550: number, p1: ReturnType<T['addPilot']>, p2: ReturnType<T['addPilot']>;
  beforeEach(() => {
    t.addUser('admin@x.ca', 'admin'); t.addUser('admin2@x.ca', 'admin'); t.addUser('chief@x.ca', 'chief_pilot');
    t.addUser('tc@x.ca', 'training_captain', 'BE20'); t.addUser('tc550@x.ca', 'training_captain', 'C550'); t.addUser('aud@x.ca', 'auditor');
    ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain', 'BE20 F/O'] });
    med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain', 'BE20 F/O', 'C550 Captain'], personal: true });
    c550 = t.addItem('C550 PPC', { section: '17', any: ['C550 Captain'] });
    p1 = t.addPilot('Pat One', ['BE20 Captain']);
    p2 = t.addPilot('Lee Two', ['C550 Captain']);
    t.ctx.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) SELECT p.id, i.id, 'active', 'x' FROM pilots p, training_items i WHERE (p.id = ? AND i.id IN (?, ?)) OR (p.id = ? AND i.id IN (?, ?))").run(p1.pid, ppc, med, p2.pid, med, c550);
  });

  it('pilots see only their own dates, never documents, and cannot approve', async () => {
    const pilot = await t.login(p1.email);
    expect((await pilot.get(`/api/pilots/${p2.pid}`)).status).toBe(403);
    expect((await pilot.get('/api/users')).status).toBe(403);
    const sub = await pilot.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(ppc), completedOn: '2026-11-20' });
    expect(sub.status).toBe(200);
    expect(sub.body).toMatchObject({ status: 'pending', expiresOn: '2027-12-01' });
    const docId = (t.db.prepare('SELECT document_id FROM records WHERE id = ?').get(sub.body.recordId) as any).document_id;
    expect((await pilot.get(`/api/documents/${docId}`)).status).toBe(403);
    const mine = await pilot.get('/api/my/binder');
    expect(mine.body.items.every((i: any) => i.documentId === null)).toBe(true);
    expect((await pilot.post(`/api/records/${sub.body.recordId}/decide`, { approve: true })).status).toBe(403);
    // Someone else approves it.
    const admin = await t.login('admin@x.ca');
    expect((await admin.get(`/api/documents/${docId}`)).status).toBe(200);
    expect((await admin.post(`/api/records/${sub.body.recordId}/decide`, { approve: true })).body.status).toBe('approved');
  });

  it('a file over 25 MB gets a plain message, and the approval queue says when a document is a photo', async () => {
    const pilot = await t.login(p1.email);
    const big = await pilot.upload('/api/my/submit', Buffer.concat([pdfBytes(), Buffer.alloc(26 * 1024 * 1024)]), 'big.pdf', { itemId: String(ppc), completedOn: '2026-11-20' });
    expect(big.status).toBe(413);
    expect(big.body.error).toBe('Files must be 25 MB or smaller.');
    const sub = await pilot.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(ppc), completedOn: '2026-11-20' });
    const docId = (t.db.prepare('SELECT document_id FROM records WHERE id = ?').get(sub.body.recordId) as any).document_id;
    const admin = await t.login('admin@x.ca');
    const row = () => (admin.get('/api/approvals')).then((r) => r.body.find((x: any) => x.id === sub.body.recordId));
    expect((await row()).document_mime).toBe('application/pdf');
    t.db.prepare("UPDATE documents SET mime = 'image/jpeg' WHERE id = ?").run(docId);
    expect((await row()).document_mime).toBe('image/jpeg');
  });

  it('with admins set to need someone else, nobody approves a record they entered', async () => {
    t.twoPeopleForAdmins(); // admins set to "needs someone else" on Access levels
    const admin = await t.login('admin@x.ca');
    const r = await admin.post('/api/records', { pilotId: p1.pid, itemId: ppc, completedOn: '2026-10-02' });
    expect((await admin.post(`/api/records/${r.body.id}/decide`, { approve: true })).status).toBe(403);
    const admin2 = await t.login('admin2@x.ca');
    expect((await admin2.post(`/api/records/${r.body.id}/decide`, { approve: true })).status).toBe(200);
  });

  it('training captains see their fleet only and never medical items', async () => {
    const tc = await t.login('tc@x.ca');
    expect((await tc.get(`/api/pilots/${p2.pid}`)).status).toBe(403);
    const b = await tc.get(`/api/pilots/${p1.pid}`);
    const names = b.body.sections.flatMap((s: any) => s.items.map((i: any) => i.name));
    expect(names).toContain('BE20 PPC');
    expect(names).not.toContain('Medical certificate');
    expect((await tc.post('/api/records', { pilotId: p1.pid, itemId: med, documentExpiry: '2027-01-01' })).status).toBe(403);
    expect((await tc.get(`/api/pilots/${p1.pid}/profile`)).status).toBe(403);
    expect((await tc.post('/api/tags', { name: 'Nope' })).status).toBe(403);
    const list = await tc.get('/api/pilots');
    expect(list.body.map((p: any) => p.name)).toEqual(['Pat One']);
  });

  it('auditors can read and export but change nothing, and lose access on their end date', async () => {
    const aud = await t.login('aud@x.ca');
    expect((await aud.get(`/api/pilots/${p1.pid}`)).status).toBe(200);
    expect((await aud.post('/api/records', { pilotId: p1.pid, itemId: ppc, completedOn: '2026-10-02' })).status).toBe(403);
    expect((await aud.get(`/api/pilots/${p1.pid}/profile`)).status).toBe(403);
    const pack = await aud.get(`/api/pilots/${p1.pid}/audit-pack.pdf`);
    expect(pack.status).toBe(200);
    expect(Buffer.from(pack.raw.rawPayload).subarray(0, 4).toString()).toBe('%PDF');
    t.db.prepare("UPDATE users SET access_expires_at = '2020-01-01T00:00:00Z' WHERE email = 'aud@x.ca'").run();
    expect((await aud.get(`/api/pilots/${p1.pid}`)).status).toBe(401);
  });

  it('pilot edits to date of birth wait for approval; other fields save straight away (with currency only off)', async () => {
    updateSettings(t.db, { pilotsCurrencyOnly: false });
    const pilot = await t.login(p1.email);
    const r = await pilot.patch('/api/my/profile', { phone: '204-555-0100', dob: '1970-05-05' });
    expect(r.body).toEqual({ saved: ['phone'], waitingForApproval: ['dob'], recalculated: 0 });
    const admin = await t.login('admin@x.ca');
    const pend = await admin.get('/api/profile-changes');
    expect(pend.body[0]).toMatchObject({ field: 'dob', to: '1970-05-05' });
    expect((await admin.post(`/api/profile-changes/${pend.body[0].id}/decide`, { approve: true })).status).toBe(200);
    expect((await pilot.get('/api/my/profile')).body.dob).toBe('1970-05-05');
    // Personal values never reach the audit log.
    expect(JSON.stringify(t.db.prepare('SELECT detail FROM audit_log').all())).not.toContain('204-555-0100');
  });

  it('changing tags auto-assigns and archives training, and every change is in an intact audit log', async () => {
    const admin = await t.login('admin@x.ca');
    const prev = await admin.post(`/api/pilots/${p1.pid}/tags/preview`, { tagIds: [t.tagId('C550 Captain')] });
    expect(prev.body.map((c: any) => `${c.change}:${c.itemName}`).sort()).toEqual(['archived:BE20 PPC', 'assigned:C550 PPC']);
    const r = await admin.put(`/api/pilots/${p1.pid}/tags`, { tagIds: [t.tagId('C550 Captain')] });
    expect(r.body.changes).toHaveLength(2);
    const binder = await admin.get(`/api/pilots/${p1.pid}`);
    const items = binder.body.sections.flatMap((s: any) => s.items);
    expect(items.find((i: any) => i.name === 'BE20 PPC').assignment).toBe('archived');
    expect(verifyAuditChain(t.db).ok).toBe(true);
    expect((await admin.get('/api/audit/verify')).body.ok).toBe(true);
  });

  it('a training captain signs a check form on the tablet, which becomes a pending record with the form PDF', async () => {
    const tc = await t.login('tc@x.ca');
    const tpl = (await tc.get('/api/forms/templates')).body;
    const ground = tpl.templates.find((x: any) => x.name === 'Ground training sign-off');
    const png = 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5c50000000049454e44ae426082', 'hex').toString('base64');
    const r = await tc.post('/api/forms/submissions', { templateId: ground.id, pilotId: p1.pid, itemId: ppc, completedOn: '2026-11-30', result: 'pass', data: { course: 'BE20 recurrent ground', covered: true }, examinerSignature: png });
    expect(r.status).toBe(200);
    const rec = t.db.prepare('SELECT status, entered_by, document_id FROM records WHERE id = ?').get(r.body.recordId) as any;
    expect(rec.status).toBe('pending');
    const doc = await t.ctx.docs.read(rec.document_id);
    expect(doc!.data.subarray(0, 4).toString()).toBe('%PDF');
    // The same captain cannot approve it.
    expect((await tc.post(`/api/records/${r.body.recordId}/decide`, { approve: true })).status).toBe(403);
  });

  it('offboarding disables sign-in and keeps the binder', async () => {
    const pilot = await t.login(p1.email);
    const admin = await t.login('admin@x.ca');
    expect((await admin.post(`/api/pilots/${p1.pid}/offboard`, { reason: 'Left the company' })).status).toBe(200);
    expect((await pilot.get('/api/my/binder')).status).toBe(401);
    expect((await admin.get(`/api/pilots/${p1.pid}`)).body.status).toBe('offboarded');
  });

  it('the dashboard lists who and what expires on which day', async () => {
    const admin = await t.login('admin@x.ca');
    const admin2 = await t.login('admin2@x.ca');
    // "Today" is the company's day (Winnipeg), not UTC's: between 6 PM and midnight there they differ.
    const soon = iso(new Date(parse(today()).getTime() + 10 * 86_400_000));
    const r = await admin.post('/api/records', { pilotId: p1.pid, itemId: med, documentExpiry: soon });
    await admin2.post(`/api/records/${r.body.id}/decide`, { approve: true });
    const d = await admin.get('/api/dashboard?days=30');
    expect(d.body.upcoming[0]).toMatchObject({ pilot: 'Pat One', item: 'Medical certificate', date: soon, days: 10, status: 'due30' });
    expect(d.body.counts.missing).toBeGreaterThan(0);
  });
});

describe('settings', () => {
  it('changes only the settings that were sent', async () => {
    t.addUser('admin@x.ca', 'admin');
    const a = await t.login('admin@x.ca');
    await a.patch('/api/settings', { renewalWindowDays: 60, pilotsCanSeeDocs: true });
    const r = await a.patch('/api/settings', { idleMinutes: 20 });
    expect(r.body).toMatchObject({ idleMinutes: 20, renewalWindowDays: 60, pilotsCanSeeDocs: true, twoStepStaff: false });
    expect((await a.patch('/api/settings', { notASetting: 1 })).status).toBe(400);
  });
});
