// Training calendar (lib/calendar.ts, routes/calendar.ts): booking training, who may book what, what the trainer
// and trainees are told when it is booked, changed or cancelled, and the reminders the chosen days before.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testApp } from './helpers/app.js';
import { makeCalendarNotices } from '../src/lib/calendar.js';
import { today } from '../src/rules/dates.js';
import { setLevels } from '../src/security/levels.js';
import { syncAllPilots } from '../src/lib/assignment.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>, tc: Awaited<ReturnType<T['login']>>, sam: Awaited<ReturnType<T['login']>>, aud: Awaited<ReturnType<T['login']>>;
let adminId: number, admin2Id: number, tcId: number, tc550Id: number;
let samP: { uid: number; pid: number }, morganP: { uid: number; pid: number };
let ppc: number, med: number, crm: number;

const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const notices = (uid: number) => t.db.prepare("SELECT subject, body, link FROM notifications WHERE user_id = ? AND channel = 'app' ORDER BY id").all(uid) as { subject: string; body: string; link: string }[];
const emails = (uid: number) => t.db.prepare("SELECT subject, status FROM notifications WHERE user_id = ? AND channel = 'email' ORDER BY id").all(uid) as { subject: string; status: string }[];
const clear = () => t.db.prepare('DELETE FROM notifications').run();

beforeAll(async () => {
  t = await testApp();
  adminId = t.addUser('admin@x.ca', 'admin');
  admin2Id = t.addUser('admin2@x.ca', 'admin');
  t.addUser('chief@x.ca', 'chief_pilot');
  tcId = t.addUser('tc@x.ca', 'training_captain', 'BE20');
  tc550Id = t.addUser('tc550@x.ca', 'training_captain', 'C550');
  t.addUser('aud@x.ca', 'auditor');
  ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  crm = t.addItem('CRM recurrent', { any: ['BE20 Captain', 'C208B'] });
  med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain'], personal: true });
  samP = t.addPilot('Sam Okafor', ['BE20 Captain']);
  morganP = t.addPilot('Morgan Lavallee', ['C208B']);
  syncAllPilots(t.db, 'test');
  admin = await t.login('admin@x.ca');
  tc = await t.login('tc@x.ca');
  sam = await t.login('samokafor@x.ca');
  aud = await t.login('aud@x.ca');
});
afterAll(async () => { await t.close(); });

describe('training calendar', () => {
  let id: number;
  const day = () => addDays(today(), 20);

  it('books training with a trainer, a trainee and the items it covers, and tells both', async () => {
    const r = await admin.post('/api/calendar', { title: 'BE20 PPC ride', startsOn: day(), startTime: '09:00', endTime: '12:00', place: 'YQD sim', trainerId: tcId, traineeIds: [samP.pid], itemIds: [ppc], remindDays: [7, 1] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    id = r.body.event.id;
    expect(r.body.told).toBe(3); // the trainer, the trainee and the other admin
    expect(r.body.event).toMatchObject({ title: 'BE20 PPC ride', trainer: { id: tcId }, trainees: [{ pilotId: samP.pid, name: 'Sam Okafor' }], items: [{ id: ppc, name: 'BE20 PPC' }], remindDays: [7, 1], status: 'booked' });
    const [s] = notices(samP.uid);
    expect(s.subject).toMatch(/^Training booked: BE20 PPC ride, /);
    expect(s.body).toContain('You are booked as a trainee.');
    expect(s.body).toContain('Where: YQD sim');
    expect(s.body).toContain('9:00 am to 12:00 pm');
    expect(s.link).toBe('/pilot/'); // a pilot opens it in the PTR app
    const [c] = notices(tcId);
    expect(c.body).toContain('You are the trainer.');
    expect(c.link).toBe(`/calendar/${id}`);
    // Emailed too, by the notices' flush.
    expect(emails(samP.uid)).toEqual([{ subject: s.subject, status: 'queued' }]);
    // The person who booked it is not told about their own booking; every other admin is, with who booked it.
    expect(notices(adminId)).toEqual([]);
    expect(notices(admin2Id)).toEqual([expect.objectContaining({ subject: s.subject, body: expect.stringContaining('admin booked BE20 PPC ride.'), link: `/calendar/${id}` })]);
  });

  it('shows on the calendar and in the trainee\'s own list, with where they stand on each item', async () => {
    const from = today(), to = addDays(today(), 40);
    const cal = await admin.get(`/api/calendar?from=${from}&to=${to}`);
    expect(cal.body.events.map((e: any) => e.id)).toEqual([id]);
    expect(cal.body.canBook).toBe(true);
    const one = await admin.get(`/api/calendar/${id}`);
    expect(one.body.standing).toEqual([{ pilotId: samP.pid, name: 'Sam Okafor', items: [{ itemId: ppc, status: 'missing', expiresOn: null }] }]);
    const mine = await sam.get('/api/my/calendar');
    expect(mine.body.events).toHaveLength(1);
    expect(mine.body.events[0]).toMatchObject({ id, mine: 'trainee', trainer: { name: 'tc' } });
    // An auditor reads it; a pilot cannot open the office calendar.
    expect((await aud.get(`/api/calendar?from=${from}&to=${to}`)).body.events).toHaveLength(1);
    expect((await aud.post('/api/calendar', { title: 'x', startsOn: day() })).status).toBe(403);
    expect((await sam.get(`/api/calendar?from=${from}&to=${to}`)).status).toBe(403);
  });

  it('tells the trainer and trainee what changed, and anyone taken off that they are off', async () => {
    clear();
    const moved = addDays(today(), 25);
    const r = await admin.put(`/api/calendar/${id}`, { title: 'BE20 PPC ride', startsOn: moved, startTime: '13:00', endTime: '16:00', place: 'YQD sim', trainerId: tc550Id, traineeIds: [samP.pid], itemIds: [ppc, crm], remindDays: [7, 1] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const [s] = notices(samP.uid);
    expect(s.subject).toMatch(/^Training changed: BE20 PPC ride/);
    expect(s.body).toMatch(/When: .*1:00 pm to 4:00 pm \(was .*9:00 am to 12:00 pm\)/);
    expect(s.body).toContain('Trainer: tc550 (was tc)');
    expect(s.body).toContain('Now covers: CRM recurrent');
    expect(notices(tcId)[0].subject).toMatch(/^No longer on: BE20 PPC ride/);
    expect(notices(tc550Id)[0]).toMatchObject({ subject: expect.stringMatching(/^Training booked: /), body: expect.stringContaining('You are the trainer.') });
    expect(notices(admin2Id)[0]).toMatchObject({ subject: expect.stringMatching(/^Training changed: /), body: expect.stringContaining('admin changed BE20 PPC ride.') });
    expect(notices(admin2Id)[0].body).toContain('Trainer: tc550 (was tc)');
    // Saving with nothing changed tells nobody.
    clear();
    const same = await admin.put(`/api/calendar/${id}`, { title: 'BE20 PPC ride', startsOn: moved, startTime: '13:00', endTime: '16:00', place: 'YQD sim', trainerId: tc550Id, traineeIds: [samP.pid], itemIds: [ppc, crm], remindDays: [7, 1] });
    expect(same.body.told).toBe(0);
    // In the audit log, field by field.
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'calendar.changed' ORDER BY id").get() as { detail: string };
    expect(JSON.parse(log.detail).changes.map((c: { field: string }) => c.field).sort()).toEqual(['endTime', 'items', 'startTime', 'startsOn', 'trainer']);
  });

  it('reminds the trainer and trainees the chosen days before, once each', async () => {
    clear();
    const e = t.db.prepare('SELECT starts_on FROM calendar_events WHERE id = ?').get(id) as { starts_on: string };
    const n = makeCalendarNotices(t.db);
    expect(n.remind(addDays(e.starts_on, -10))).toBe(0); // not yet
    expect(n.remind(addDays(e.starts_on, -7))).toBe(2); // the trainer and trainee: admins are not sent the reminders
    expect(n.remind(addDays(e.starts_on, -6))).toBe(0); // the 7-day reminder went out already
    expect(notices(samP.uid).map((x) => x.subject)).toEqual(['Reminder: BE20 PPC ride in 7 days']);
    // A day the server was off doesn't skip the next one.
    expect(n.remind(addDays(e.starts_on, 0))).toBe(2);
    expect(notices(samP.uid).map((x) => x.subject)).toEqual(['Reminder: BE20 PPC ride in 7 days', 'Reminder: BE20 PPC ride today']);
  });

  it('does not send a reminder that had already passed when it was booked', async () => {
    clear();
    const soon = addDays(today(), 3);
    const r = await admin.post('/api/calendar', { title: 'CRM', startsOn: soon, trainerId: tcId, traineeIds: [samP.pid], itemIds: [crm], remindDays: [7, 1] });
    clear();
    const n = makeCalendarNotices(t.db);
    expect(n.remind(today())).toBe(0); // inside the 7-day window when booked: the booking notice said so
    expect(n.remind(addDays(soon, -1))).toBe(2);
    await admin.post(`/api/calendar/${r.body.event.id}/cancel`, { reason: 'Aircraft in maintenance' });
  });

  it('tells both when it is cancelled, with the reason, and sends no more reminders', async () => {
    clear();
    const r = await admin.post(`/api/calendar/${id}/cancel`, { reason: 'Sim unserviceable' });
    expect(r.body.event.status).toBe('cancelled');
    expect(notices(samP.uid)[0]).toMatchObject({ subject: expect.stringMatching(/^Training cancelled: /), body: expect.stringContaining('Reason: Sim unserviceable') });
    expect(notices(admin2Id)[0].subject).toMatch(/^Training cancelled: /);
    expect((await sam.get('/api/my/calendar')).body.events).toEqual([]);
    clear();
    const e = t.db.prepare('SELECT starts_on FROM calendar_events WHERE id = ?').get(id) as { starts_on: string };
    expect(makeCalendarNotices(t.db).remind(addDays(e.starts_on, -1))).toBe(0);
    // Changing a cancelled booking is refused until it is booked again.
    expect((await admin.put(`/api/calendar/${id}`, { title: 'x', startsOn: e.starts_on })).status).toBe(400);
    const back = await admin.post(`/api/calendar/${id}/restore`);
    expect(back.body.event.status).toBe('booked');
    expect(notices(samP.uid)[0].subject).toMatch(/^Training back on: /);
  });

  it('lets a training captain book only pilots on their aircraft and items they may see', async () => {
    const opts = await tc.get('/api/calendar/options');
    expect(opts.status).toBe(200);
    expect(opts.body.pilots.map((p: any) => p.name)).toEqual(['Sam Okafor']);
    const names = opts.body.items.map((i: any) => i.name);
    expect(names).toContain('BE20 PPC');
    expect(names).not.toContain('Medical certificate');
    expect((await tc.post('/api/calendar', { title: 'Line check', startsOn: day(), traineeIds: [samP.pid], itemIds: [ppc] })).status).toBe(200);
    expect((await tc.post('/api/calendar', { title: 'Line check', startsOn: day(), traineeIds: [morganP.pid] })).status).toBe(403);
    expect((await tc.post('/api/calendar', { title: 'Medical', startsOn: day(), traineeIds: [samP.pid], itemIds: [med] })).status).toBe(403);
    // A booking with a pilot they don't cover is out of their sight.
    const other = await admin.post('/api/calendar', { title: 'C208B ground school', startsOn: day(), traineeIds: [morganP.pid] });
    expect((await tc.get(`/api/calendar/${other.body.event.id}`)).status).toBe(404);
    // They see only bookings they are on or booked themselves, not every booking of a pilot on their aircraft.
    const notMine = await admin.post('/api/calendar', { title: 'BE20 ground school', startsOn: day(), traineeIds: [samP.pid], trainerId: tc550Id });
    expect((await tc.get(`/api/calendar/${notMine.body.event.id}`)).status).toBe(404);
    const theirs = (await tc.get(`/api/calendar?from=${today()}&to=${addDays(today(), 40)}`)).body.events.map((e: any) => e.title);
    expect(theirs).toContain('Line check');
    expect(theirs).not.toContain('BE20 ground school');
    // A chief pilot sees everything.
    const chief = await t.login('chief@x.ca');
    expect((await chief.get(`/api/calendar/${notMine.body.event.id}`)).status).toBe(200);
    // Access levels: "See only" takes booking away.
    setLevels(t.db, 'training_captain', { calendar: 'none' });
    expect((await tc.post('/api/calendar', { title: 'Line check', startsOn: day(), traineeIds: [samP.pid] })).status).toBe(403);
    expect((await tc.get('/api/me')).body.can.bookTraining).toBe(false);
    setLevels(t.db, 'training_captain', { calendar: 'fleet' });
  });

  it('refuses dates and times that do not make sense', async () => {
    const bad = async (b: object) => (await admin.post('/api/calendar', { title: 'x', startsOn: day(), ...b })).status;
    expect(await bad({ endsOn: addDays(day(), -1) })).toBe(400);
    expect(await bad({ startTime: '10:00', endTime: '09:00' })).toBe(400);
    expect(await bad({ title: '' })).toBe(400);
    expect(await bad({ traineeIds: [99999] })).toBe(400);
  });
});
