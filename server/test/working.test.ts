// Features that must really work from the app, not only from the server: manual sync with auto-sync off,
// correcting an approved record, the email log and "send reminders now", and honest invite emails.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { testApp } from './helpers/app.js';
import { updateSettings } from '../src/lib/settings.js';
import { demoOutbox } from '../src/lib/mailer.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { vi.useRealTimers(); await t.close(); });

describe('sync with auto-sync off', () => {
  it('shows what is waiting in the binder, and Sync applies it', async () => {
    t.addUser('a@x.ca', 'admin');
    const item = t.addItem('Wing inspection', { any: ['BE20'] });
    const { pid } = t.addPilot('Pat Pilot', []);
    updateSettings(t.db, { autoSync: false });
    const a = await t.login('a@x.ca');
    expect((await a.put(`/api/pilots/${pid}/tags`, { tagIds: [t.tagId('BE20')] })).body.changes).toEqual([]);
    const before = (await a.get(`/api/pilots/${pid}`)).body;
    expect(before.syncPending).toEqual([expect.objectContaining({ itemId: item, change: 'assigned' })]);
    const s = await a.post(`/api/pilots/${pid}/sync`);
    expect(s.status).toBe(200);
    expect(s.body.changes).toHaveLength(1);
    const after = (await a.get(`/api/pilots/${pid}`)).body;
    expect(after.syncPending).toEqual([]);
    expect(after.sections.flatMap((x: any) => x.items).some((i: any) => i.itemId === item && i.assignment === 'active')).toBe(true);
  });

  it('is not offered to people who cannot sync', async () => {
    t.addUser('aud@x.ca', 'auditor');
    t.addItem('Wing inspection', { any: ['BE20'] });
    const { pid } = t.addPilot('Pat Pilot', ['BE20']);
    const aud = await t.login('aud@x.ca');
    expect((await aud.get(`/api/pilots/${pid}`)).body.syncPending).toEqual([]);
    expect((await aud.post(`/api/pilots/${pid}/sync`)).status).toBe(403);
  });
});

describe('correcting an approved record', () => {
  it('queues a correction that replaces the approved version once someone else approves it', async () => {
    t.twoPeopleForAdmins();
    t.addUser('a@x.ca', 'admin'); t.addUser('c@x.ca', 'chief_pilot');
    const item = t.addItem('Wing inspection', { any: ['BE20'] });
    const { pid } = t.addPilot('Pat Pilot', ['BE20']);
    const a = await t.login('a@x.ca'); const c = await t.login('c@x.ca');
    await a.post(`/api/pilots/${pid}/sync`);
    const r = (await a.post('/api/records', { pilotId: pid, itemId: item, completedOn: '2026-01-10' })).body;
    // Pending records cannot be corrected, only sent back.
    expect((await a.post(`/api/records/${r.id}/correct`, { completedOn: '2026-01-12' })).status).toBe(400);
    await c.post(`/api/records/${r.id}/decide`, { approve: true });
    const fix = await a.post(`/api/records/${r.id}/correct`, { completedOn: '2026-01-12', note: 'Wrong day typed' });
    expect(fix.status).toBe(200);
    expect((await a.post(`/api/records/${r.id}/correct`, { completedOn: '2026-01-13' })).status).toBe(409); // one at a time
    expect((await a.post(`/api/records/${fix.body.id}/decide`, { approve: true })).status).toBe(403); // not their own
    await c.post(`/api/records/${fix.body.id}/decide`, { approve: true });
    const h = (await a.get(`/api/pilots/${pid}/items/${item}/history`)).body;
    expect(h.map((x: any) => [x.completed_on, x.status])).toEqual([['2026-01-10', 'superseded'], ['2026-01-12', 'approved']]);
  });
});

describe('email', () => {
  it('runs the reminders now, once, and lists each email and its outcome', async () => {
    // A fixed day, 53 days before the expiry (1 February). Run on, say, 1 January it is 31 days away, and the 30-day
    // reminder is rightly due "tomorrow".
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T18:00:00Z') });
    t.addUser('a@x.ca', 'admin');
    const item = t.addItem('Wing inspection', { any: ['BE20'], months: 12 });
    const { pid } = t.addPilot('Pat Pilot', ['BE20']);
    t.addUser('c@x.ca', 'chief_pilot');
    const a = await t.login('a@x.ca'); const c = await t.login('c@x.ca');
    await a.post(`/api/pilots/${pid}/sync`);
    // Completed a year less 30 days ago, good to the 1st of the month after: the default "Coming due" reminder emails the pilot and the chief pilot today.
    const done = new Date(Date.now() + 30 * 86_400_000); done.setUTCFullYear(done.getUTCFullYear() - 1);
    const r = (await a.post('/api/records', { pilotId: pid, itemId: item, completedOn: done.toISOString().slice(0, 10) })).body;
    await c.post(`/api/records/${r.id}/decide`, { approve: true });
    const run = (await a.post('/api/reminders/run')).body;
    expect(run.emailed).toBeGreaterThan(0);
    expect((await a.post('/api/reminders/run')).body.new).toBe(0);
    const log = (await a.get('/api/reminders/emails')).body;
    expect(log).toMatchObject({ demo: false, configured: true });
    expect(log.emails.length).toBe(run.emailed);
    expect(log.emails.every((e: any) => e.status === 'sent' && e.body.includes('Wing inspection'))).toBe(true);
    // The pilot and the chief pilot each get one summary; the office files this item, so the pilot is not asked to send it.
    expect(log.emails.map((e: any) => e.recipient).sort()).toEqual(['c@x.ca', t.mailer.sent.find((m: any) => m.to !== 'c@x.ca')!.to].sort());
    const pilotMail = log.emails.find((e: any) => e.recipient !== 'c@x.ca');
    expect(pilotMail.body).toContain('The office books and files these (1):');
    expect(pilotMail.body).not.toMatch(/upload/i);
    const people = (await a.get('/api/reminders/people')).body;
    expect(people.every((p: any) => p.alreadySent > 0 && p.email === null)).toBe(true);
    // Today's counts are what each person was sent, by email and in the app apart; tomorrow they are no longer listed.
    expect(people.map((p: any) => [p.emailItems, p.appItems])).toEqual(people.map(() => [1, 1]));
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect((await a.get(`/api/reminders/people?date=${tomorrow}`)).body).toEqual([]);
    expect(t.mailer.sent.length).toBe(run.emailed);
    expect((await c.get('/api/reminders/emails')).status).toBe(403);
    // "See it as the email": the logo, the photo and the layout, with the pictures in the page.
    const view = await a.get(`/api/reminders/emails/${pilotMail.id}/view`);
    expect(view.status).toBe(200);
    expect(view.raw.headers['content-type']).toContain('text/html');
    const page = view.raw.body;
    expect(page).toContain('Wing inspection');
    expect(page).toContain('data:image/png;base64,');
    expect(page).not.toContain('cid:');
    expect((await c.get(`/api/reminders/emails/${pilotMail.id}/view`)).status).toBe(403);
    expect((await a.get('/api/reminders/emails/999999/view')).status).toBe(404);
  });

  it('never says an invite was emailed when it was not', async () => {
    t.addUser('a@x.ca', 'admin');
    const a = await t.login('a@x.ca');
    const ok = (await a.post('/api/users', { name: 'Chris', email: 'chris@x.ca', role: 'chief_pilot' })).body;
    expect(ok).toMatchObject({ emailed: true }); expect(ok.link).toBeUndefined();

    t.ctx.mailer = { enabled: true, async send() { throw new Error('535 Authentication unsuccessful'); } };
    const failed = (await a.post('/api/users', { name: 'Dana', email: 'dana@x.ca', role: 'chief_pilot' })).body;
    expect(failed.emailed).toBe(false);
    expect(failed.why).toContain('535');
    expect(failed.link).toMatch(/\/welcome#/);

    t.ctx.mailer = demoOutbox();
    const demo = (await a.post('/api/pilots', { name: 'Eli Pilot', email: 'eli@x.ca', licenceType: 'CPL', singlePilotPax: false, tagIds: [] })).body;
    expect(demo).toMatchObject({ emailed: false, why: 'The beta sends no real email' });
    expect(demo.link).toMatch(/\/welcome#/);
    const eli = (t.db.prepare("SELECT id FROM users WHERE email = 'eli@x.ca'").get() as { id: number }).id;
    const reset = (await a.post(`/api/users/${eli}/reset-password`)).body;
    expect(reset.emailed).toBe(false);
  });
});
