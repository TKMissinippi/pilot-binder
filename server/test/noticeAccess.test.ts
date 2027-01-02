// Dashboard, Notifications and Reminders: looked up together instead of one by one, with the same answers, and never
// naming a medical (or anything else) to someone who may not see it, also when their access changed afterwards.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testApp } from './helpers/app.js';
import { applySync } from '../src/lib/assignment.js';
import { planReminders, previewByPerson, retryFailedEmails, retryNotSent, runReminders } from '../src/lib/reminders.js';
import { makeApprovalNotices } from '../src/lib/approvalNotices.js';
import { actorFor, setAccess } from '../src/security/access.js';
import { makePolicy } from '../src/security/permissions.js';
import { addDays } from '../src/lib/rotations.js';
import { today } from '../src/rules/dates.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let down = false;
const sent: { to: string; text: string }[] = [];
const ids: Record<string, number> = {};
let be20: ReturnType<T['addPilot']>, c550: ReturnType<T['addPilot']>, own: number;
let med: number, ppc: number, citation: number;
const ROLES: [string, string, string | null][] = [['admin@x.ca', 'admin', null], ['chief@x.ca', 'chief_pilot', null], ['tc@x.ca', 'training_captain', 'BE20'], ['auditor@x.ca', 'auditor', null]];

beforeEach(async () => {
  down = false; sent.length = 0;
  t = await testApp({}, { mailer: { enabled: true, async send(to, _s, text) { if (down) throw new Error('mail server down'); sent.push({ to, text }); } } });
  const { db } = t;
  for (const [e, role, fleet] of ROLES) ids[e] = t.addUser(e, role, fleet);
  be20 = t.addPilot('Pat One', ['BE20 Captain']); c550 = t.addPilot('Cam Two', ['C550 Captain']);
  // The training captain flies too: their own medical is theirs to see, nobody else's.
  own = Number(db.prepare("INSERT INTO pilots (user_id, name, folder) VALUES (?, 'Tee Cee', 'tc')").run(ids['tc@x.ca']).lastInsertRowid);
  db.prepare('INSERT INTO pilot_tags VALUES (?, ?)').run(own, t.tagId('BE20 Captain'));
  const jobless = Number(db.prepare("INSERT INTO pilots (name, folder) VALUES ('Ray Ramp', 'rr')").run().lastInsertRowid);
  db.prepare('INSERT INTO pilot_tags VALUES (?, ?)').run(jobless, t.tagId('Ramp Attendant'));
  med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain', 'C550 Captain'], personal: true });
  ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  citation = t.addItem('C550 PPC', { any: ['C550 Captain'] });
  db.prepare('UPDATE training_items SET essential = 1 WHERE id IN (?, ?, ?)').run(med, ppc, citation);
  const rec = db.prepare("INSERT INTO records (pilot_id, item_id, completed_on, expires_on, status, entered_by, created_at) VALUES (?, ?, '2020-01-01', ?, 'approved', ?, 'x')");
  for (const p of [be20.pid, c550.pid, own]) { applySync(db, p, 'test'); rec.run(p, med, addDays(today(), 20), ids['admin@x.ca']); }
  rec.run(be20.pid, ppc, addDays(today(), 25), ids['admin@x.ca']); rec.run(own, ppc, addDays(today(), 300), ids['admin@x.ca']); rec.run(c550.pid, citation, addDays(today(), -8), ids['admin@x.ca']);
});
afterEach(async () => { await t.close(); });

const notes = async (e: string) => (await (await t.login(e)).get('/api/my/notifications')).body as { id: number; subject: string; body: string; link: string | null; about: { pilotId: number; itemId: number } | null }[];
const everyone = () => t.db.prepare(`UPDATE reminder_rules SET recipients = '["pilot","chief_pilot","training_captain","admin"]', channels = '["email","app"]'`).run();

/** How many times the database is asked something while fn runs. */
async function asked(fn: () => unknown) {
  const proto = Object.getPrototypeOf(t.db.prepare('SELECT 1 AS one')); const was = { get: proto.get, all: proto.all }; let n = 0;
  for (const k of ['get', 'all'] as const) proto[k] = function (...a: unknown[]) { n++; return was[k].apply(this, a); };
  try { await fn(); } finally { Object.assign(proto, was); }
  return n;
}

describe('the dashboard', () => {
  it.each(ROLES.map(([e]) => e))('%s: each line says what the permission check says, and Ready agrees with Crew currency', async (e) => {
    const c = await t.login(e); const a = actorFor(t.db, ids[e]); const p = makePolicy(t.db);
    const d = (await c.get('/api/dashboard')).body;
    expect(d.upcoming.length).toBeGreaterThan(0);
    for (const l of [...d.upcoming, ...d.missing]) {
      const may = p.can(a, 'calendar.edit') && l.itemId !== med && p.can(a, 'calendar.edit', { pilotId: l.pilotId }) && p.can(a, 'calendar.edit', { itemId: l.itemId });
      expect([l.pilot, l.item, l.canBook]).toEqual([l.pilot, l.item, may]);
      expect(l.pilotId === a.pilotId || p.can(a, 'record.view', { pilotId: l.pilotId, itemId: l.itemId })).toBe(true);
    }
    const crew = (await c.get('/api/currency')).body as { blockers: unknown[] }[];
    expect(d.ready).toEqual({ of: crew.length, ready: crew.filter((x) => !x.blockers.length).length });
    expect(crew.length).toBe(e === 'tc@x.ca' ? 2 : 3); // never the ramp attendant
  });

  it('required reading that is overdue counts against Ready, as it does in Crew currency', async () => {
    const c = await t.login('admin@x.ca');
    const before = (await c.get('/api/dashboard')).body.ready.ready;
    const { db } = t; const at = new Date().toISOString();
    const doc = Number(db.prepare(`INSERT INTO reading_docs (title, kind, audience, due_days, remind_before, tell_chief, not_current, status, created_at, updated_at) VALUES ('Memo', 'sign', '{"kind":"everyone"}', 14, '[]', 0, 1, 'published', ?, ?)`).run(at, at).lastInsertRowid);
    db.prepare("INSERT INTO reading_files (sha256, data_enc, size, pages, filename, created_at) VALUES ('x', '', 0, 1, 'm.pdf', ?)").run(at);
    const rev = db.prepare("INSERT INTO reading_revisions (doc_id, rev, file_sha256, pages, resign, created_at, published_at) VALUES (?, '1', 'x', 1, 1, ?, ?)").run(doc, at, at).lastInsertRowid;
    db.prepare('INSERT INTO reading_assignments (doc_id, user_id, revision_id, assigned_at, due_on) VALUES (?, ?, ?, ?, ?)').run(doc, be20.uid, rev, at, addDays(today(), -1));
    expect((await c.get('/api/dashboard')).body.ready.ready).toBe(before - 1);
    expect(((await c.get('/api/currency')).body as { blockers: unknown[] }[]).filter((x) => !x.blockers.length).length).toBe(before - 1);
  });
});

describe('reminders', () => {
  it('whoever a rule is sent to, nobody is told about something they may not see', () => {
    everyone();
    const p = makePolicy(t.db); const plan = planReminders(t.db);
    expect(plan.some((n) => n.userId === ids['tc@x.ca'] && n.itemId === ppc)).toBe(true);
    expect(plan.some((n) => n.userId === ids['tc@x.ca'] && n.pilotId === own && n.itemId === med)).toBe(true);
    for (const n of plan) {
      const a = actorFor(t.db, n.userId);
      expect([n.recipientName, n.pilot, n.item, a.pilotId === n.pilotId || p.can(a, 'record.view', { pilotId: n.pilotId, itemId: n.itemId })]).toEqual([n.recipientName, n.pilot, n.item, true]);
    }
  });

  it('planning and the Today tab ask the database the same number of times for 3 pilots or 23', async () => {
    everyone();
    await runReminders(t.db, t.ctx.mailer);
    const [plan, people] = [await asked(() => planReminders(t.db)), await asked(() => previewByPerson(t.db))];
    for (let i = 0; i < 20; i++) applySync(t.db, t.addPilot(`More ${i}`, ['BE20 Captain']).pid, 'test');
    expect(planReminders(t.db).length).toBeGreaterThan(20);
    expect(await asked(() => planReminders(t.db))).toBe(plan);
    expect(await asked(() => previewByPerson(t.db))).toBe(people);
  });

  it('the Today tab says what happened to each person\'s own email', async () => {
    await runReminders(t.db, t.ctx.mailer);
    const row = (id: number) => previewByPerson(t.db).find((p) => p.userId === id)!;
    expect(row(be20.uid)).toMatchObject({ emailStatus: 'sent', email: null });
    t.db.prepare("UPDATE notifications SET status = 'failed' WHERE channel = 'email' AND user_id = ?").run(be20.uid);
    expect(row(be20.uid).emailStatus).toBe('failed');
    expect(row(c550.uid).emailStatus).toBe('sent');
  });
});

describe('a notice kept after its reader\'s access changed', () => {
  const demote = () => setAccess(t.db, ids['chief@x.ca'], ['training_captain'], ['BE20']);

  it('Notifications stops naming what they may no longer see, at once, and shows it again if access comes back', async () => {
    await runReminders(t.db, t.ctx.mailer);
    const queue = makeApprovalNotices(t.db, t.ctx.policy); queue.sweepQueue();
    const pend = t.db.prepare("INSERT INTO records (pilot_id, item_id, status, entered_by, created_at) VALUES (?, ?, 'pending', ?, 'x')");
    pend.run(be20.pid, med, be20.uid); queue.sweepQueue();
    pend.run(be20.pid, ppc, be20.uid); queue.sweepQueue();
    t.db.prepare("INSERT INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?, 'x', 'app', 'Portal security alert', 'Failed sign-ins for admin@x.ca', 'alert|a|1', 'x', 'delivered')").run(ids['chief@x.ca']);
    const before = await notes('chief@x.ca');
    expect(before.some((n) => n.about?.itemId === med)).toBe(true);
    expect(JSON.stringify(before)).toContain('Pat One: Medical certificate');
    expect(JSON.stringify(before)).not.toContain('Failed sign-ins'); // never an admin
    demote();
    const after = await notes('chief@x.ca');
    expect(JSON.stringify(after)).not.toMatch(/Medical|Cam Two|C550/);
    expect(after.filter((n) => n.about).map((n) => [n.about!.pilotId, n.about!.itemId])).toEqual([[be20.pid, ppc]]);
    expect(after.some((n) => n.subject === 'Waiting for your approval: Pat One: BE20 PPC')).toBe(true);
    expect(after.filter((n) => n.subject === 'No longer available')).toEqual(Array(2).fill(expect.objectContaining({ link: null, body: expect.not.stringContaining('Pat') })));
    // The menu's count still matches the page.
    expect((await (await t.login('chief@x.ca')).get('/api/menu-counts')).body.unread).toBe(after.filter((n) => !n.about).length);
    setAccess(t.db, ids['chief@x.ca'], ['chief_pilot'], []);
    expect(await notes('chief@x.ca')).toEqual(before);
  });

  it('pilots keep every reminder about their own binder', async () => {
    await runReminders(t.db, t.ctx.mailer);
    expect((await notes(be20.email)).map((n) => n.about!.itemId).sort()).toEqual([med, ppc].sort());
  });

  it('phones get only what the person may see now', async () => {
    await runReminders(t.db, t.ctx.mailer);
    const pushed: string[] = [];
    t.app.push.setSender(async (_s, payload) => { pushed.push(payload); return { statusCode: 201 }; });
    demote();
    t.app.push.subscribe(ids['chief@x.ca'], { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });
    await t.app.push.sweep();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toContain('BE20 PPC');
    expect((await t.app.push.sweep()).notifications).toBe(0);
  });

  it('an email that failed is not tried again for someone who left or may no longer see it, and goes to a corrected address', async () => {
    down = true; await runReminders(t.db, t.ctx.mailer); down = false;
    demote();
    t.db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(c550.uid);
    t.db.prepare("UPDATE users SET email = 'right@x.ca' WHERE id = ?").run(be20.uid);
    const waiting = (t.db.prepare("SELECT COUNT(*) n FROM notifications WHERE channel = 'email' AND status = 'failed'").get() as { n: number }).n;
    const r = await retryFailedEmails(t.db, t.ctx.mailer);
    expect(r.sent).toBe(waiting - 2);
    const to = sent.map((m) => m.to);
    expect(to).toContain('right@x.ca'); expect(to).toContain('admin@x.ca');
    for (const no of ['chief@x.ca', c550.email, be20.email]) expect(to).not.toContain(no);
    expect(await retryNotSent(t.db, t.ctx.mailer)).toEqual({ tried: 0, sent: 0 }); // set aside for good
  });
});

describe('finding a few notices among years of them', () => {
  const plan = (sql: string, ...a: unknown[]) => (t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...a) as { detail: string }[]).map((r) => r.detail).join(' | ');
  it('uses the index for one person\'s list and for emails waiting', () => {
    expect(plan("SELECT read_at FROM notifications WHERE user_id = ? AND channel = 'app' AND rule_id IS NULL ORDER BY id DESC LIMIT 100", 1)).toMatch(/USING INDEX notifications_user/);
    expect(plan("SELECT id, recipient, subject, body FROM notifications WHERE channel = 'email' AND status = 'queued' AND dedupe_key LIKE 'notice|%' ORDER BY id LIMIT 200")).toMatch(/USING INDEX notifications_email/);
  });
});
