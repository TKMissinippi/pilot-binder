// Many people at once: what the stress test (e2e/stress) found, kept as fast checks.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp, pdfBytes, PW } from './helpers/app.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

const signIn = (email: string, password = PW, ip = '127.0.0.1') =>
  t.app.inject({ method: 'POST', url: '/api/auth/signin', remoteAddress: ip, headers: { 'x-pb-request': '1' }, payload: { email, password } });

describe('a crew on one network', () => {
  it('everyone on the same Wi-Fi can sign in in the same minute', async () => {
    for (let i = 0; i < 40; i++) t.addUser(`p${i}@x.ca`, 'pilot');
    const codes = await Promise.all([...Array(40)].map((_, i) => signIn(`p${i}@x.ca`).then((r) => r.statusCode)));
    expect(codes.filter((c) => c !== 200)).toEqual([]);
  });

  it('one account retrying from one address is still slowed down after 10 tries a minute', async () => {
    t.addUser('p@x.ca', 'pilot');
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await signIn('p@x.ca', 'wrong password!!')).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes).toContain(429);
    // Someone else at the same address is not affected.
    t.addUser('q@x.ca', 'pilot');
    expect((await signIn('q@x.ca')).statusCode).toBe(200);
  });

  it('one address trying many accounts hits the per-address ceiling', async () => {
    const codes = await Promise.all([...Array(320)].map((_, i) => signIn(`nobody${i}@x.ca`, 'x').then((r) => r.statusCode)));
    expect(codes).toContain(429);
    expect(codes.filter((c) => c === 401).length).toBe(300);
  });

  it('the general limit counts per signed-in session, not per shared address', async () => {
    t.addUser('a@x.ca', 'admin'); t.addUser('b@x.ca', 'admin');
    const [a, b] = [await t.login('a@x.ca'), await t.login('b@x.ca')];
    // 400 each from the same address: 800 in a minute, over the old shared cap of 600.
    const codes = await Promise.all([...Array(400)].flatMap(() => [a.get('/api/me'), b.get('/api/me')]).map((p) => p.then((r) => r.status)));
    expect(codes.filter((c) => c !== 200)).toEqual([]);
    // One person alone is still capped.
    const more = await Promise.all([...Array(250)].map(() => a.get('/api/me').then((r) => r.status)));
    expect(more).toContain(429);
  });

  it('a made-up session cookie does not get its own allowance', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 610; i++) {
      const r = await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: `__Host-pb_session=fake${i}` } });
      codes.push(r.statusCode);
    }
    expect(codes).toContain(429);
  });
});

describe('the same thing twice at the same moment', () => {
  let item: number; let pilot: ReturnType<T['addPilot']>;
  beforeEach(() => {
    t.addUser('admin@x.ca', 'admin'); t.addUser('admin2@x.ca', 'admin'); t.addUser('chief@x.ca', 'chief_pilot');
    item = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
    pilot = t.addPilot('Pat One', ['BE20 Captain']);
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(pilot.pid, item);
  });

  it('a double tap on Send files the document once', async () => {
    const p = await t.login(pilot.email);
    const file = pdfBytes(2000);
    const [x, y] = await Promise.all([1, 2].map(() => p.upload('/api/my/submit', file, 'ppc.pdf', { itemId: String(item), completedOn: '2026-11-20' })));
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(x.body.recordId).toBe(y.body.recordId);
    // Sending it again later (the answer was lost) is the same submission too.
    const z = await p.upload('/api/my/submit', file, 'ppc.pdf', { itemId: String(item), completedOn: '2026-11-20' });
    expect(z.body).toMatchObject({ recordId: x.body.recordId, alreadyReceived: true, status: 'pending' });
    expect((t.db.prepare("SELECT COUNT(*) n FROM records WHERE status = 'pending'").get() as { n: number }).n).toBe(1);
    expect((t.db.prepare('SELECT COUNT(*) n FROM documents').get() as { n: number }).n).toBe(1);
    // A different file is a new submission.
    const other = await p.upload('/api/my/submit', pdfBytes(2000), 'ppc2.pdf', { itemId: String(item), completedOn: '2026-11-21' });
    expect(other.body.recordId).not.toBe(x.body.recordId);
  });

  it('three people approving the same item at once: one approval, the others told it is done', async () => {
    const p = await t.login(pilot.email);
    const sub = await p.upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(item), completedOn: '2026-11-20' });
    const people = [await t.login('admin@x.ca'), await t.login('admin2@x.ca'), await t.login('chief@x.ca')];
    const res = await Promise.all([
      ...people.map((c) => c.post(`/api/records/${sub.body.recordId}/decide`, { approve: true })),
      people[0].post('/api/records/approve-batch', { ids: [sub.body.recordId] }),
    ]);
    const wins = res.slice(0, 3).filter((r) => r.status === 200).length + res[3].body.approved;
    expect(wins).toBe(1);
    expect(res.slice(0, 3).filter((r) => r.status !== 200).every((r) => r.status === 400 && /already been decided/.test(r.body.error))).toBe(true);
    expect((t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'record.approved'").get() as { n: number }).n).toBe(1);
  });
});

describe('opening a binder under load', () => {
  // Who may open each document is checked by the document's records, for every record on a binder. Without an index
  // each check read the whole records table: at three times the real crew, binders took seconds (stress, 5 Dec 2026).
  it('a document\'s records are found by index, not by reading the whole table', () => {
    for (const sql of ['SELECT DISTINCT item_id FROM records WHERE document_id = ?',
      "SELECT pilot_id, item_id, entered_by FROM records WHERE document_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1"]) {
      const plan = (t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1) as { detail: string }[]).map((r) => r.detail).join(' | ');
      expect(plan).toMatch(/USING (COVERING )?INDEX records_document/);
      expect(plan).not.toMatch(/SCAN records\b(?! USING)/);
    }
  });
});
