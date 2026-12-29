// The pilot phone app's own endpoints (routes/me.ts, lib/push.ts): phone notifications, mark-all-read and
// "what I sent". The browser side is covered by pilot/e2e (npm run e2e -w pilot).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp, pdfBytes } from './helpers/app.js';
import { nowIso } from '../src/db/db.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let sent: { endpoint: string; payload: any }[];
beforeEach(async () => {
  t = await testApp();
  sent = [];
  t.app.push.setSender(async (sub, payload) => {
    if (sub.endpoint.includes('gone')) throw Object.assign(new Error('Gone'), { statusCode: 410 });
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    return { statusCode: 201 };
  });
});
afterEach(async () => { await t.close(); });

const SUB = (name: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });
const notify = (userId: number, subject: string, key = subject) =>
  t.db.prepare("INSERT INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?, 'x', 'app', ?, 'Body text', ?, ?, 'delivered')").run(userId, subject, key, nowIso());

describe('phone notifications', () => {
  it('gives a stable public key and keeps the private key encrypted in settings', async () => {
    const p = t.addPilot('Ann Air', ['BE20']);
    const c = await t.login(p.email);
    const k1 = (await c.get('/api/my/push/key')).body.publicKey;
    const k2 = (await c.get('/api/my/push/key')).body.publicKey;
    expect(k1).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    expect(k2).toBe(k1);
    const row = JSON.parse((t.db.prepare("SELECT value FROM settings WHERE key = 'push.vapid'").get() as { value: string }).value);
    expect(row.publicKey).toBe(k1);
    expect(typeof row.enc).toBe('string'); // the rekey script re-encrypts any setting with an "enc" field
    expect(JSON.stringify(row)).not.toContain('privateKey');
  });

  it('pushes each in-app reminder once to every phone of that user, and forgets phones that are gone', async () => {
    const p = t.addPilot('Ann Air', ['BE20']);
    const other = t.addPilot('Bob Base', ['BE20']);
    const c = await t.login(p.email);
    expect((await c.post('/api/my/push', SUB('phone1'))).status).toBe(200);
    expect((await c.post('/api/my/push', SUB('gone'))).status).toBe(200);
    notify(p.uid, 'Medical expires in 30 days');
    notify(other.uid, 'Not for Ann');
    const r1 = await t.app.push.sweep();
    expect(r1).toEqual({ notifications: 1, phones: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/phone1', payload: { title: 'Medical expires in 30 days', body: 'Body text', url: '/pilot/alerts' } });
    expect(await t.app.push.sweep()).toEqual({ notifications: 0, phones: 0 }); // never twice
    expect(t.app.push.count(p.uid)).toBe(1); // the 410 phone was removed
    // Audit records counts only, never the text.
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'push.sent'").all() as { detail: string }[];
    expect(log).toHaveLength(1);
    expect(log[0].detail).not.toContain('Medical');
  });

  it('does not push to someone who was offboarded', async () => {
    const p = t.addPilot('Ann Air', ['BE20']);
    const c = await t.login(p.email);
    await c.post('/api/my/push', SUB('phone1'));
    t.db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(p.uid);
    notify(p.uid, 'Reminder');
    expect((await t.app.push.sweep()).notifications).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('accepts the push services of Chrome, Firefox, Safari and Edge', async () => {
    const c = await t.login(t.addPilot('Bo Bee', ['BE20']).email);
    for (const endpoint of ['https://fcm.googleapis.com/fcm/send/a', 'https://updates.push.services.mozilla.com/wpush/v2/b', 'https://web.push.apple.com/c',
      'https://wns2-par02p.notify.windows.com/w/?token=d'])
      expect((await c.post('/api/my/push', { ...SUB('x'), endpoint })).status, endpoint).toBe(200);
  });

  it('unsubscribes, refuses non-https endpoints, needs sign-in and rate-limits test pushes', async () => {
    const p = t.addPilot('Ann Air', ['BE20']);
    const c = await t.login(p.email);
    expect((await c.post('/api/my/push', { ...SUB('x'), endpoint: 'http://evil.example/x' })).status).toBe(400);
    // Only the browsers' own push services: never an address inside the network, or any other site.
    for (const endpoint of ['https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://intranet.local/x', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x',
      'https://fcm.googleapis.com:8443/x', 'https://user:pw@fcm.googleapis.com/x'])
      expect((await c.post('/api/my/push', { ...SUB('x'), endpoint })).status, endpoint).toBe(400);
    await c.post('/api/my/push', SUB('phone1'));
    expect((await c.post('/api/my/push/test')).body).toEqual({ sent: 1 });
    for (let i = 0; i < 9; i++) expect((await c.post('/api/my/push/test')).status).toBe(200);
    const limited = await c.post('/api/my/push/test');
    expect(limited.status).toBe(429);
    // Plain words, not the rate-limit plugin's "Rate limit exceeded, retry in 9 minutes".
    expect(limited.body.error).toMatch(/^That was tried too many times in a row\. Please wait \d+ minutes? and try again\.$/);
    const del = await t.app.inject({ method: 'DELETE', url: '/api/my/push', headers: { cookie: c.cookie, 'x-pb-request': '1' }, payload: { endpoint: SUB('phone1').endpoint } });
    expect(del.statusCode).toBe(200);
    expect(t.app.push.count(p.uid)).toBe(0);
    expect((await t.app.inject({ method: 'GET', url: '/api/my/push/key' })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: '/api/my/push', headers: { 'x-pb-request': '1' }, payload: SUB('y') })).statusCode).toBe(401);
  });

  it('moves a phone to whoever signs in on it last', async () => {
    const a = t.addPilot('Ann Air', ['BE20']);
    const b = t.addPilot('Bob Base', ['BE20']);
    await (await t.login(a.email)).post('/api/my/push', SUB('shared'));
    await (await t.login(b.email)).post('/api/my/push', SUB('shared'));
    expect(t.app.push.count(a.uid)).toBe(0);
    expect(t.app.push.count(b.uid)).toBe(1);
  });
});

describe('reminders list and my submissions', () => {
  it('marks all my reminders read, and only mine', async () => {
    const a = t.addPilot('Ann Air', ['BE20']);
    const b = t.addPilot('Bob Base', ['BE20']);
    notify(a.uid, 'One'); notify(a.uid, 'Two'); notify(b.uid, 'Bobs');
    const c = await t.login(a.email);
    expect((await c.get('/api/me')).body.unread).toBe(2);
    expect((await c.post('/api/my/notifications/read-all')).body).toEqual({ ok: true, marked: 2 });
    expect((await c.get('/api/me')).body.unread).toBe(0);
    expect((await (await t.login(b.email)).get('/api/me')).body.unread).toBe(1);
  });

  it('marks only the ones named, and never another person\'s', async () => {
    const a = t.addPilot('Ann Air', ['BE20']);
    const b = t.addPilot('Bob Base', ['BE20']);
    notify(a.uid, 'One'); notify(a.uid, 'Two'); notify(b.uid, 'Bobs');
    const id = (s: string) => (t.db.prepare('SELECT id FROM notifications WHERE subject = ?').get(s) as { id: number }).id;
    const c = await t.login(a.email);
    expect((await c.post('/api/my/notifications/read-all', { ids: [id('One'), id('Bobs')] })).body).toEqual({ ok: true, marked: 1 });
    expect((await c.get('/api/my/notifications')).body.map((n: any) => [n.subject, !!n.read_at, n.about])).toEqual([['Two', false, null], ['One', true, null]]);
    expect((await (await t.login(b.email)).get('/api/me')).body.unread).toBe(1);
  });

  it('keeps what was sent back in the list however many expiry reminders come after it, with the words of a reminder the office wrote', async () => {
    const boss = t.addUser('chief@x.ca', 'chief_pilot');
    const a = t.addPilot('Ann Air', ['BE20']);
    const item = t.addItem('PPC test', { any: ['BE20'] });
    notify(boss, 'Sent back: PPC test (Ann Air)');
    const rule = (name: string, message: string) => Number(t.db.prepare(`INSERT INTO reminder_rules (name, scope_type, days_before, recipients, channels, message) VALUES (?, 'all', '[30]', '["chief_pilot"]', '["app"]', ?)`).run(name, message).lastInsertRowid);
    const own = rule('Own words', 'Call dispatch about {item}'), stock = rule('Stock', '{item} for {pilot} expires on {date} ({days}). {todo}');
    const ins = t.db.prepare(`INSERT INTO notifications (rule_id, user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?, ?, 'chief@x.ca', 'app', 'PPC test expires', ?, ?, ?, 'delivered')`);
    for (let i = 0; i < 120; i++) ins.run(i ? stock : own, boss, i ? 'The usual line' : 'Call dispatch about PPC test', `${i ? stock : own}|${a.pid}|${item}|2030-01-01:d${i}|${boss}|app`, new Date().toISOString());
    const list = (await (await t.login('chief@x.ca')).get('/api/my/notifications')).body;
    expect(list.length).toBe(121);
    expect(list.at(-1)).toMatchObject({ subject: 'Sent back: PPC test (Ann Air)', about: null });
    expect(list.filter((n: any) => n.about?.message).map((n: any) => n.about.message)).toEqual(['Call dispatch about PPC test']);
  });

  it('shows what I sent and the decision, without documents, and only to me', async () => {
    t.addUser('admin@x.ca', 'admin');
    const a = t.addPilot('Ann Air', ['BE20 Captain']);
    const b = t.addPilot('Bob Base', ['BE20 Captain']);
    const item = t.addItem('PPC test', { any: ['BE20'] });
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(a.pid, item);
    const c = await t.login(a.email);
    const sub = await c.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(item), completedOn: '2026-11-20' });
    expect(sub.status).toBe(200);
    const admin = await t.login('admin@x.ca');
    expect((await admin.post(`/api/records/${sub.body.recordId}/decide`, { approve: false, note: 'Page 2 is missing' })).status).toBe(200);
    const mine = (await c.get('/api/my/submissions')).body;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ item: 'PPC test', status: 'rejected', decisionNote: 'Page 2 is missing', completedOn: '2026-11-20' });
    expect(JSON.stringify(mine)).not.toMatch(/document/i);
    expect((await (await t.login(b.email)).get('/api/my/submissions')).body).toEqual([]);
    expect((await admin.get('/api/my/submissions')).body).toEqual([]); // staff have no binder of their own
  });

  it('lists everything I sent for approval with its result, who decided and why, on any binder', async () => {
    t.addUser('admin@x.ca', 'admin');
    const tc = t.addUser('tc@x.ca', 'training_captain', 'BE20');
    const a = t.addPilot('Ann Air', ['BE20 Captain']);
    const b = t.addPilot('Bob Base', ['BE20 Captain']);
    const ppc = t.addItem('PPC test', { any: ['BE20'] });
    const dg = t.addItem('DG test', { any: ['BE20'] });
    for (const p of [a, b]) for (const i of [ppc, dg]) t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, i);
    const admin = await t.login('admin@x.ca');
    const pilot = await t.login(a.email);
    const staff = await t.login('tc@x.ca');
    // The pilot sends one from the phone; a training captain enters one for Ann and one for Bob.
    const up = await pilot.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(ppc), completedOn: '2026-11-20' });
    const forAnn = await staff.post('/api/records', { pilotId: a.pid, itemId: dg, completedOn: '2026-11-01' });
    const forBob = await staff.post('/api/records', { pilotId: b.pid, itemId: dg, completedOn: '2026-11-02' });
    expect([up.status, forAnn.status, forBob.status]).toEqual([200, 200, 200]);
    expect((await pilot.get('/api/my/sent')).body).toMatchObject({ needsYou: 0, waiting: 1, entries: [{ key: `r${up.body.recordId}`, result: 'waiting', how: 'upload', own: true, item: 'PPC test', decidedBy: null }] });

    await admin.post(`/api/records/${up.body.recordId}/decide`, { approve: false, note: 'Page 2 is missing' });
    await admin.post(`/api/records/${forAnn.body.id}/decide`, { approve: true });
    await admin.post(`/api/records/${forBob.body.id}/decide`, { approve: false, note: 'Wrong year' });

    const mine = (await pilot.get('/api/my/sent')).body;
    expect(mine.needsYou).toBe(1);
    expect(mine.entries).toHaveLength(1); // not what the training captain entered on her binder
    expect(mine.entries[0]).toMatchObject({ result: 'sent_back', reason: 'Page 2 is missing', decidedBy: 'admin', sentAgain: false });
    expect(JSON.stringify(mine)).not.toMatch(/document/i);

    const theirs = (await staff.get('/api/my/sent')).body;
    expect(theirs.entries.map((e: any) => [e.pilot, e.result, e.how, e.reason])).toEqual(expect.arrayContaining([
      ['Ann Air', 'approved', 'entry', null], ['Bob Base', 'sent_back', 'entry', 'Wrong year']]));
    expect(theirs.entries).toHaveLength(2);
    expect(theirs.needsYou).toBe(1);
    // The approver sent nothing, and an auditor or another pilot sees none of it.
    expect((await admin.get('/api/my/sent')).body.entries).toEqual([]);
    expect((await (await t.login(b.email)).get('/api/my/sent')).body.entries).toEqual([]);

    // Sending it again settles the one that was sent back; approving shows who approved and the new expiry.
    const again = await pilot.upload('/api/my/submit', pdfBytes(), 'ppc-2.pdf', { itemId: String(ppc), completedOn: '2026-11-20' });
    let now = (await pilot.get('/api/my/sent')).body;
    expect(now.needsYou).toBe(0);
    expect(now.entries.find((e: any) => e.result === 'sent_back')).toMatchObject({ sentAgain: true });
    await admin.post(`/api/records/${again.body.recordId}/decide`, { approve: true });
    now = (await pilot.get('/api/my/sent')).body;
    expect(now.entries.find((e: any) => e.key === `r${again.body.recordId}`)).toMatchObject({ result: 'approved', decidedBy: 'admin', replaced: false });
    expect(now.entries.find((e: any) => e.key === `r${again.body.recordId}`).expiresOn).toBeTruthy();
    // In the pilot app a staff member with a binder sees only their own binder's.
    expect((await staff.get('/api/my/sent?own=1')).body.entries).toEqual([]);
  });

  it('a declined change to a personal detail needs a reason, and the pilot can read it (never the value)', async () => {
    t.addUser('admin@x.ca', 'admin');
    const a = t.addPilot('Ann Air', ['BE20 Captain']);
    t.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('pilotsCanEditProfile', 'true')").run();
    const pilot = await t.login(a.email);
    const admin = await t.login('admin@x.ca');
    const ch = await pilot.patch('/api/my/profile', { dob: '1980-02-03' });
    expect(ch.body.waitingForApproval).toEqual(['dob']);
    const id = (await admin.get('/api/profile-changes')).body[0].id;
    expect((await pilot.get('/api/my/sent')).body.entries[0]).toMatchObject({ key: `c${id}`, kind: 'detail', item: 'Date of birth', result: 'waiting' });
    const bare = await admin.post(`/api/profile-changes/${id}/decide`, { approve: false });
    expect(bare.status).toBe(400);
    expect(bare.body.error).toMatch(/why/i);
    expect((await admin.post(`/api/profile-changes/${id}/decide`, { approve: false, note: 'Does not match your licence' })).status).toBe(200);
    const mine = (await pilot.get('/api/my/sent')).body;
    expect(mine.entries[0]).toMatchObject({ result: 'sent_back', reason: 'Does not match your licence', decidedBy: 'admin' });
    expect(JSON.stringify(mine)).not.toContain('1980');
  });
});
