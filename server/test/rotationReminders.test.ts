// Reminders for rotation flights not booked yet (lib/rotationReminders.ts): who hears, when, in the app and by email,
// never twice, and cleared once the flight is booked. Every name here is made up.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testApp } from './helpers/app.js';
import { remindFlights, flightsToRemind } from '../src/lib/rotationReminders.js';
import { makeApprovalNotices } from '../src/lib/approvalNotices.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>;
let chief: Awaited<ReturnType<T['login']>>;
let adminId: number, admin2Id: number, chiefId: number, personId: number;

const appNotices = (uid: number) => t.db.prepare("SELECT subject, body, link, read_at FROM notifications WHERE user_id = ? AND channel = 'app' AND dedupe_key LIKE 'notice|app|rotflight:%' ORDER BY id").all(uid) as { subject: string; body: string; link: string; read_at: string | null }[];
const emails = (uid: number) => t.db.prepare("SELECT subject, body, status FROM notifications WHERE user_id = ? AND channel = 'email' AND dedupe_key LIKE 'notice|email|rotflights:%' ORDER BY id").all(uid) as { subject: string; body: string; status: string }[];
async function settings(change: (s: any) => void) {
  const s = (await admin.get('/api/rotations')).body.settings;
  change(s);
  const r = await admin.put('/api/rotations/settings', s);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

beforeAll(async () => {
  t = await testApp();
  adminId = t.addUser('admin@x.ca', 'admin');
  admin2Id = t.addUser('office@x.ca', 'admin');
  chiefId = t.addUser('chief@x.ca', 'chief_pilot');
  admin = await t.login('admin@x.ca');
  chief = await t.login('chief@x.ca');
  // Here the chief pilot stands for someone who cannot open Rotations (Access levels: Pilots' schedule, No).
  await admin.put('/api/access-levels/chief_pilot', { values: { rotations: 'no' } });
  // January by hand, with one captain on a JR3 rotation from the 10th to the 22nd, flying from Toronto.
  for (const month of ['2027-01', '2027-02']) expect((await admin.post('/api/rotations/months', { month })).status).toBe(200);
  const p = await admin.post('/api/rotations/months/2027-01/people', { name: 'Morgan Lefebvre', group: 'CAPTAINS (B-200 Medevac)' });
  personId = p.body.id;
  await admin.patch(`/api/rotations/people/${personId}`, { homeAirport: 'YYZ', booksFlights: true });
  expect((await admin.put('/api/rotations/days', { personId, day: '2027-01-10', to: '2027-01-22', code: 'JR3' })).status).toBe(200);
});
afterAll(async () => { await t.close(); });

describe('flight reminders', () => {
  it('start on by default: every admin, 14, 7, 3 and 1 days before', async () => {
    const s = (await admin.get('/api/rotations')).body;
    expect(s.settings.reminders).toEqual({ on: true, days: [14, 7, 3, 1], people: null });
    expect(s.reminded.map((u: any) => u.name)).toEqual(['admin', 'office']);
    expect(s.staff.map((u: any) => u.name)).toEqual(['admin', 'chief', 'office']);
  });

  it('nothing while the flight is further off than the first reminder day', () => {
    expect(flightsToRemind(t.db, '2026-12-20')).toEqual([]); // flight in needed Jan 9: 20 days away
    expect(remindFlights(t.db, '2026-12-20', t.cfg.publicUrl)).toEqual({ flights: 0, people: 0, notices: 0, emails: 0 });
  });

  it('tells every admin in the app and by email, once, when the flight in comes within 14 days', async () => {
    const r = remindFlights(t.db, '2026-12-28', t.cfg.publicUrl); // 12 days before Jan 9: falls under "14 days"
    expect(r).toEqual({ flights: 1, people: 2, notices: 2, emails: 2 });
    for (const uid of [adminId, admin2Id]) {
      const [n] = appNotices(uid);
      expect(n).toMatchObject({ subject: "Book Morgan Lefebvre's flight in: needed in 12 days", link: '/rotations?view=flights' });
      expect(n.body).toBe('Morgan Lefebvre starts JR3 on Sun Jan 10 and has no flight in booked yet. Needs a flight to YWG landing by 2:00 PM Sat Jan 9 (in 12 days).');
      expect(emails(uid)).toHaveLength(1);
    }
    expect(appNotices(chiefId)).toHaveLength(0);
    // Again the same day, or the next: nothing new.
    expect(remindFlights(t.db, '2026-12-28', t.cfg.publicUrl).notices).toBe(0);
    expect(remindFlights(t.db, '2026-12-29', t.cfg.publicUrl).notices).toBe(0);
    // The email goes out with the notices' minute flush, with the link to the Rotations page.
    await makeApprovalNotices(t.db, t.ctx.policy, t.cfg.publicUrl).flush(t.mailer);
    const mail = t.mailer.sent.find((m) => m.to === 'admin@x.ca' && /rotation flight/.test(m.subject))!;
    expect(mail.subject).toBe('PTR: 1 rotation flight not booked yet');
    expect(mail.text).toContain('Morgan Lefebvre starts JR3 on Sun Jan 10');
    expect(mail.text).toContain('https://binder.test/rotations');
  });

  it('reminds again at 7 days, with the flight home once it comes within 14 days too', () => {
    expect(remindFlights(t.db, '2027-01-02', t.cfg.publicUrl).notices).toBe(2);
    const r = remindFlights(t.db, '2027-01-09', t.cfg.publicUrl); // in: needed today, home (Jan 23): 14 days
    expect(r).toMatchObject({ flights: 2, notices: 4, emails: 2 });
    const home = appNotices(adminId).at(-1)!;
    expect(home.subject).toBe("Book Morgan Lefebvre's flight home: needed in 14 days");
    expect(home.body).toContain('Needs a flight home on Sat Jan 23 or after');
    expect(emails(adminId).at(-1)!.subject).toBe('PTR: 2 rotation flights not booked yet');
  });

  it('only the people picked, when the office picks them; someone who cannot open Rotations gets nothing to open', async () => {
    await settings((s) => { s.reminders.people = [chiefId]; });
    const r = remindFlights(t.db, '2027-01-20', t.cfg.publicUrl); // home: 3 days
    expect(r).toMatchObject({ flights: 1, people: 1, notices: 1 });
    expect(appNotices(chiefId)).toEqual([expect.objectContaining({ link: null })]);
    expect(emails(chiefId)[0].body).toContain('mark them booked on the Crew schedule page');
    await settings((s) => { s.reminders.people = null; });
  });

  it('booking the flight clears its reminders and stops them', async () => {
    const r = await admin.put('/api/rotations/bookings', { personId, kind: 'home', day: '2027-01-22', status: 'booked', legs: [{ flight: 'AC 260', from: 'YWG', to: 'YYZ', date: '2027-01-23', departs: '09:00', arrives: '12:20' }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(appNotices(adminId).filter((n) => /flight home/.test(n.subject)).every((n) => n.read_at)).toBe(true);
    expect(appNotices(chiefId).every((n) => n.read_at)).toBe(true);
    expect(appNotices(adminId).filter((n) => /flight in/.test(n.subject)).every((n) => !n.read_at)).toBe(true);
    expect(flightsToRemind(t.db, '2027-01-22').map((f) => f.kind)).toEqual([]); // in: Jan 9 has passed
    expect(flightsToRemind(t.db, '2027-01-08').map((f) => f.kind)).toEqual(['in']);
  });

  it('can be turned off, and run by hand from Rotation settings by admins only', async () => {
    const days = await settings((s) => { s.reminders.days = [5, 30, 5]; });
    expect(days.reminders.days).toEqual([30, 5]);
    await settings((s) => { s.reminders.on = false; });
    expect(flightsToRemind(t.db, '2027-01-08')).toEqual([]);
    await settings((s) => { s.reminders.on = true; });
    expect((await chief.post('/api/rotations/reminders/run')).status).toBe(403);
    const r = await admin.post('/api/rotations/reminders/run');
    expect(r.status).toBe(200);
    expect(r.body).toHaveProperty('flights');
  });
});
