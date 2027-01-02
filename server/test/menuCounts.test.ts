// The menu's numbers come from one address (routes/menuCounts.ts). Each must be exactly what its own page says, for
// every kind of access, or someone would see (or miss) work that is not theirs.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers/app.js';
import { updateSettings } from '../src/lib/settings.js';

type T = Awaited<ReturnType<typeof testApp>>;
type Client = Awaited<ReturnType<T['login']>>;
let t: T;
const at = '2026-01-05T12:00:00.000Z';
const EMPTY = { approvals: 0, toSign: 0, sentBack: [], reading: 0, readingLate: 0, coursesLate: 0 };

/** The same numbers worked out from the pages' own requests, the way the menu did before. */
async function fromPages(c: Client) {
  const me = (await c.get('/api/me')).body;
  const notes = (await c.get('/api/my/notifications')).body as { read_at: string | null; about: unknown }[];
  const unread = notes.filter((n) => !n.read_at && !n.about).length;
  if (me.role === 'auditor') return { unread, ...EMPTY };
  const reading = (await c.get('/api/my/reading')).body; // first: it hands out new reading, as the menu's requests did
  const list = await c.get('/api/reading');
  const late = await c.get('/api/integrations/aerostudies/assignments/late');
  return {
    unread,
    approvals: ((await c.get('/api/approvals')).body as { canApprove: boolean }[]).filter((r) => r.canApprove).length,
    toSign: (await c.get('/api/forms/inbox')).body.toSign.length,
    sentBack: ((await c.get('/api/my/sent')).body.entries as { key: string; result: string; sentAgain: boolean }[]).filter((e) => e.result === 'sent_back' && !e.sentAgain).map((e) => e.key),
    reading: reading.toSign.length,
    readingLate: list.status === 200 ? list.body.totals.overdue : 0,
    coursesLate: late.status === 200 ? late.body.late : 0,
  };
}

const who: [string, string, string | null][] = [
  ['admin@x.ca', 'admin', null], ['chief@x.ca', 'chief_pilot', null], ['tc.be20@x.ca', 'training_captain', 'BE20'], ['tc.c550@x.ca', 'training_captain', 'C550'], ['auditor@x.ca', 'auditor', null],
];
const ids: Record<string, number> = {};

beforeAll(async () => {
  t = await testApp();
  const { db } = t;
  for (const [email, role, fleet] of who) ids[email] = t.addUser(email, role, fleet);
  const be20 = t.addPilot('Sam Okafor', ['BE20 Captain']); const c550 = t.addPilot('Morgan Lavallee', ['C550 Captain']);
  // A chief pilot with a binder of their own: their own record waits, and is not theirs to approve.
  const own = Number(db.prepare("INSERT INTO pilots (user_id, name, folder) VALUES (?, 'chief', 'chief')").run(ids['chief@x.ca']).lastInsertRowid);
  const drill = t.addItem('Menu drill', { any: ['BE20', 'C550'] });
  const medical = t.addItem('Menu medical', { rule: 'medical', personal: true });
  const rec = db.prepare('INSERT INTO records (pilot_id, item_id, completed_on, expires_on, status, entered_by, created_at, decided_by, decided_at, decision_note) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const now = new Date().toISOString();
  for (const pid of [be20.pid, c550.pid, own]) for (const item of [drill, medical]) rec.run(pid, item, '2026-01-01', '2027-01-01', 'pending', ids['chief@x.ca'], now, null, null, null);
  rec.run(be20.pid, drill, '2026-01-01', '2027-01-01', 'pending', ids['tc.be20@x.ca'], now, null, null, null);
  rec.run(be20.pid, drill, '2026-01-01', '2027-01-01', 'pending', be20.uid, now, null, null, null);
  // Sent back to whoever entered it: one still open, one sent again since.
  for (const e of ['admin@x.ca', 'tc.be20@x.ca']) rec.run(c550.pid, medical, '2025-01-01', '2026-01-01', 'rejected', ids[e], now, ids['chief@x.ca'], now, 'Wrong page');
  const another = t.addItem('Menu other');
  rec.run(c550.pid, another, '2025-01-01', '2026-01-01', 'rejected', ids['tc.c550@x.ca'], now, ids['chief@x.ca'], now, 'Blurry');
  // Notices: read and unread messages, an expiry reminder about someone, and one whose item is gone.
  const note = db.prepare("INSERT INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, rule_id, status, created_at, read_at) VALUES (?, 'x', 'app', 's', 'b', ?, ?, 'sent', ?, ?)");
  const rule = (db.prepare('SELECT id FROM reminder_rules LIMIT 1').get() as { id: number }).id;
  let k = 0;
  for (const [email] of who) {
    for (let i = 0; i < 3; i++) note.run(ids[email], `m|${k++}`, null, at, null);
    note.run(ids[email], `m|${k++}`, null, at, at);
    note.run(ids[email], `r|${be20.pid}|${drill}|2027-01-01:30|${k++}`, rule, at, null);
    note.run(ids[email], `r|${be20.pid}|999999|2027-01-01:30|${k++}`, rule, at, null);
  }
  // More unread messages than the page lists (it shows the newest 100).
  for (let i = 0; i < 120; i++) note.run(ids['chief@x.ca'], `m|${k++}`, null, at, null);
  // Something to read and sign, for everyone, past its date for two of them.
  const doc = Number(db.prepare(`INSERT INTO reading_docs (title, kind, audience, due_days, remind_before, tell_chief, not_current, status, created_by, created_at, updated_at) VALUES ('Winter memo', 'sign', '{"kind":"everyone"}', 14, '[]', 0, 0, 'published', ?, ?, ?)`).run(ids['admin@x.ca'], at, at).lastInsertRowid);
  db.prepare("INSERT INTO reading_files (sha256, data_enc, size, pages, filename, created_at) VALUES ('x', '', 0, 1, 'memo.pdf', ?)").run(at);
  db.prepare("INSERT INTO reading_revisions (doc_id, rev, file_sha256, pages, resign, created_at, published_at) VALUES (?, '1', 'x', 1, 1, ?, ?)").run(doc, at, at);
  await (await t.login('admin@x.ca')).get('/api/my/reading');
  db.prepare('UPDATE reading_assignments SET due_on = ? WHERE user_id IN (?, ?)').run('2026-01-20', be20.uid, ids['tc.be20@x.ca']);
  // Check forms waiting at a step: one for a chief pilot, one for the BE20 captain, one for an outside person.
  const tmpl = (name: string, step: object) => {
    const wf = { steps: [{ name: 'First', who: { roles: ['admin'] } }, step], view: { roles: ['admin'] }, rules: { notAboutSelf: true, differentPeople: true } };
    const id = Number(db.prepare("INSERT INTO form_templates (name, fields, current_version) VALUES (?, '[]', 1)").run(name).lastInsertRowid);
    db.prepare("INSERT INTO form_template_versions (template_id, version, name, fields, workflow, published_at) VALUES (?, 1, ?, '[]', ?, ?)").run(id, name, JSON.stringify(wf), at);
    for (const p of [be20.pid, c550.pid, own]) db.prepare("INSERT INTO form_submissions (template_id, template_version, pilot_id, data, status, step, created_by, created_at) VALUES (?, 1, ?, '{}', 'draft', 1, ?, ?)").run(id, p, ids['admin@x.ca'], at);
  };
  tmpl('Chief signs', { name: 'Chief', who: { roles: ['chief_pilot'] } });
  tmpl('Captain signs', { name: 'Captain', who: { roles: ['training_captain'] } });
  tmpl('Outsider signs', { name: 'Outside', who: { outside: true } });
});
afterAll(async () => { await t.close(); });

describe('the menu\'s numbers', () => {
  it.each(who)('%s sees exactly what the pages say', async (email) => {
    const c = await t.login(email);
    const pages = await fromPages(c);
    const r = await c.get('/api/menu-counts');
    expect(r.status).toBe(200);
    expect(r.body).toEqual(pages);
  });

  it('are not all zero in this test, and differ by access', async () => {
    const get = async (e: string) => (await (await t.login(e)).get('/api/menu-counts')).body;
    const [admin, chief, be20, c550, auditor] = [await get('admin@x.ca'), await get('chief@x.ca'), await get('tc.be20@x.ca'), await get('tc.c550@x.ca'), await get('auditor@x.ca')];
    expect(admin.approvals).toBeGreaterThan(be20.approvals);
    expect(chief.unread).toBe(101); // the newest 100 messages, and the reminder whose item is gone
    expect(chief.toSign).toBeGreaterThan(0); expect(be20.toSign).toBeGreaterThan(0);
    expect(admin.sentBack).toHaveLength(1); expect(c550.sentBack).toHaveLength(1);
    expect(be20.reading).toBe(1); expect(admin.readingLate).toBe(2); expect(be20.readingLate).toBe(0);
    expect(auditor).toEqual({ unread: 4, ...EMPTY });
  });

  it('follow a change of access at once', async () => {
    const c = await t.login('chief@x.ca');
    expect((await c.get('/api/menu-counts')).body.approvals).toBeGreaterThan(0);
    t.db.prepare("UPDATE users SET role = 'training_captain', fleet = 'C550' WHERE id = ?").run(ids['chief@x.ca']);
    t.db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(ids['chief@x.ca']);
    try {
      const now = (await c.get('/api/menu-counts')).body;
      expect(now).toEqual(await fromPages(c));
      expect(now.readingLate).toBe(0);
    } finally { t.db.prepare("UPDATE users SET role = 'chief_pilot', fleet = NULL WHERE id = ?").run(ids['chief@x.ca']); }
  });

  it('refuse a pilot and a stranger, and change nothing', async () => {
    expect((await (await t.login('samokafor@x.ca')).get('/api/menu-counts')).status).toBe(403);
    expect((await t.app.inject({ method: 'GET', url: '/api/menu-counts' })).statusCode).toBe(401);
    const c = await t.login('admin@x.ca');
    const before = t.db.prepare('SELECT COUNT(*) n FROM audit_log').get(), rows = t.db.prepare('SELECT total_changes() n').get() as { n: number };
    await c.get('/api/menu-counts');
    expect(t.db.prepare('SELECT COUNT(*) n FROM audit_log').get()).toEqual(before);
    expect((t.db.prepare('SELECT total_changes() n').get() as { n: number }).n - rows.n).toBe(1); // only "last seen"
  });
});

describe('the idle limit counts only what a person does', () => {
  const age = (minutes: number) => t.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE revoked_at IS NULL').run(new Date(Date.now() - minutes * 60_000).toISOString());
  const auto = { 'x-pb-auto': '1' };
  const call = (cookie: string, headers: Record<string, string> = {}) => t.app.inject({ method: 'GET', url: '/api/menu-counts', headers: { cookie, ...headers } });

  it('a page left open signs out on the server although it keeps asking for the menu\'s numbers', async () => {
    updateSettings(t.db, { idleMinutes: 30 });
    const { cookie } = await t.login('admin@x.ca');
    age(29);
    for (let i = 0; i < 3; i++) expect((await call(cookie, auto)).statusCode).toBe(200); // still within the limit
    age(31);
    expect((await call(cookie, auto)).statusCode).toBe(401);
    expect((await call(cookie)).statusCode).toBe(401); // and stays ended
  });

  it('the page\'s own checks leave "last seen" alone; the same request after a key press moves it', async () => {
    const { cookie } = await t.login('admin@x.ca');
    age(20);
    const seen = () => (t.db.prepare('SELECT last_seen_at s FROM sessions WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 1').get() as { s: string }).s;
    const before = seen();
    await call(cookie, auto);
    expect(seen()).toBe(before);
    await call(cookie);
    expect(seen() > before).toBe(true);
  });
});
