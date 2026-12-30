// Links between features (lib/crossLinks.ts): a calendar booking's results entered as records, training booked shown
// on the dashboard and in the binder, and the pilots' schedule checked against a booking and against what runs out.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testApp } from './helpers/app.js';
import { today } from '../src/rules/dates.js';
import { syncAllPilots } from '../src/lib/assignment.js';
import { lapsesOnDuty, scheduleDuring } from '../src/lib/crossLinks.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>, tc: Awaited<ReturnType<T['login']>>, sam: Awaited<ReturnType<T['login']>>;
let tcId: number;
let samP: { uid: number; pid: number }, leeP: { uid: number; pid: number }, morganP: { uid: number; pid: number };
let crm: number, sms: number, med: number, wx: number;

const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const onSchedule = (pid: number, name: string, days: Record<string, string>) => {
  const id = Number(t.db.prepare('INSERT INTO roster_people (name, pilot_id, created_at) VALUES (?, ?, ?)').run(name, pid, new Date().toISOString()).lastInsertRowid);
  for (const [day, code] of Object.entries(days)) t.db.prepare('INSERT INTO roster_days (person_id, day, code) VALUES (?, ?, ?)').run(id, day, code);
};

beforeAll(async () => {
  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  t.addUser('admin2@x.ca', 'admin');
  tcId = t.addUser('tc@x.ca', 'training_captain', 'BE20');
  crm = t.addItem('CRM recurrent', { any: ['BE20 Captain'] });
  sms = t.addItem('SMS recurrent', { any: ['BE20 Captain'] });
  wx = t.addItem('Winter operations', { any: ['C208B'] });
  med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain'], personal: true });
  samP = t.addPilot('Sam Okafor', ['BE20 Captain']);
  leeP = t.addPilot('Lee Sinclair', ['BE20 Captain']);
  morganP = t.addPilot('Morgan Lavallee', ['C208B']);
  syncAllPilots(t.db, 'test');
  admin = await t.login('admin@x.ca');
  tc = await t.login('tc@x.ca');
  sam = await t.login('samokafor@x.ca');
});
afterAll(async () => { await t.close(); });

describe('a booking on the calendar feeds the binder', () => {
  let id: number;
  const start = () => addDays(today(), -1);

  it('offers nothing to enter before the training has started', async () => {
    const r = await admin.post('/api/calendar', { title: 'Later', startsOn: addDays(today(), 5), trainerId: tcId, traineeIds: [samP.pid], itemIds: [crm] });
    const one = await admin.get(`/api/calendar/${r.body.event.id}`);
    expect(one.body.results).toEqual([]);
    const no = await admin.post(`/api/calendar/${r.body.event.id}/results`, { completedOn: today(), entries: [{ pilotId: samP.pid, itemId: crm }] });
    expect(no.status).toBe(400);
    await admin.post(`/api/calendar/${r.body.event.id}/cancel`, {});
  });

  it('lists each trainee and item once it has started, and how each is filed', async () => {
    const r = await admin.post('/api/calendar', { title: 'Ground school', startsOn: start(), endsOn: today(), trainerId: tcId, traineeIds: [samP.pid, leeP.pid, morganP.pid], itemIds: [crm, sms, med] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    id = r.body.event.id;
    const one = await admin.get(`/api/calendar/${id}`);
    const state = (p: number, i: number) => one.body.results.find((x: any) => x.pilotId === p && x.itemId === i)?.state;
    expect(state(samP.pid, crm)).toBe('can');
    expect(state(leeP.pid, sms)).toBe('can');
    expect(state(samP.pid, med)).toBe('certificate'); // its date is printed on it: entered in the binder
    expect(state(morganP.pid, crm)).toBe('no');       // not required of a C208B pilot
  });

  it('enters a record for each one ticked, pending, with the date and where it came from', async () => {
    const r = await admin.post(`/api/calendar/${id}/results`, { completedOn: today(), entries: [{ pilotId: samP.pid, itemId: crm }, { pilotId: leeP.pid, itemId: crm }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.entered).toBe(2);
    const recs = t.db.prepare("SELECT pilot_id, item_id, completed_on, status, note, expires_on FROM records WHERE item_id = ? ORDER BY pilot_id").all(crm) as any[];
    expect(recs).toHaveLength(2);
    for (const x of recs) {
      expect(x).toMatchObject({ completed_on: today(), status: 'pending' });
      expect(x.note).toMatch(/^From the calendar: Ground school, /);
      expect(x.expires_on).toBeTruthy();
    }
    const log = t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'record.created' AND detail LIKE '%calendarEventId%'").get() as { n: number };
    expect(log.n).toBe(2);
    const one = await admin.get(`/api/calendar/${id}`);
    expect(one.body.results.find((x: any) => x.pilotId === samP.pid && x.itemId === crm)).toMatchObject({ state: 'entered', recordStatus: 'pending' });
  });

  it('never enters the same one twice, or something that is not on the booking', async () => {
    const again = await admin.post(`/api/calendar/${id}/results`, { completedOn: today(), entries: [{ pilotId: samP.pid, itemId: crm }] });
    expect(again.status).toBe(409);
    const other = await admin.post(`/api/calendar/${id}/results`, { completedOn: today(), entries: [{ pilotId: samP.pid, itemId: wx }] });
    expect(other.status).toBe(400);
    const cert = await admin.post(`/api/calendar/${id}/results`, { completedOn: today(), entries: [{ pilotId: samP.pid, itemId: med }] });
    expect(cert.status).toBe(403);
    const notRequired = await admin.post(`/api/calendar/${id}/results`, { completedOn: today(), entries: [{ pilotId: morganP.pid, itemId: crm }] });
    expect(notRequired.status).toBe(403);
    const early = await admin.post(`/api/calendar/${id}/results`, { completedOn: addDays(today(), -9), entries: [{ pilotId: samP.pid, itemId: sms }] });
    expect(early.status).toBe(400);
    const late = await admin.post(`/api/calendar/${id}/results`, { completedOn: addDays(today(), 1), entries: [{ pilotId: samP.pid, itemId: sms }] });
    expect(late.status).toBe(400);
    expect((t.db.prepare('SELECT COUNT(*) n FROM records').get() as { n: number }).n).toBe(2);
  });

  it('a trainee cannot enter their own result, and the trainer can enter the trainees', async () => {
    const own = await sam.post(`/api/calendar/${id}/results`, { completedOn: today(), entries: [{ pilotId: samP.pid, itemId: sms }] });
    expect([403, 404]).toContain(own.status);
    const r = await tc.post(`/api/calendar/${id}/results`, { completedOn: today(), entries: [{ pilotId: samP.pid, itemId: sms }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // Entered by the trainer, so the trainer is not the one who approves it.
    const rec = t.db.prepare('SELECT id, entered_by FROM records WHERE pilot_id = ? AND item_id = ?').get(samP.pid, sms) as { id: number; entered_by: number };
    expect(rec.entered_by).toBe(tcId);
    const self = await tc.post(`/api/records/${rec.id}/decide`, { approve: true });
    expect(self.status).toBe(403);
    const ok = await admin.post(`/api/records/${rec.id}/decide`, { approve: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const one = await admin.get(`/api/calendar/${id}`);
    expect(one.body.results.find((x: any) => x.pilotId === samP.pid && x.itemId === sms)).toMatchObject({ state: 'entered', recordStatus: 'approved' });
  });
});

describe('training booked shows where the item is listed', () => {
  let id: number;
  it('on the dashboard line and in the binder, with a link to the booking', async () => {
    // The ground school above is over once it is cancelled here; its records stay.
    for (const e of t.db.prepare("SELECT id FROM calendar_events WHERE status = 'booked'").all() as { id: number }[]) await admin.post(`/api/calendar/${e.id}/cancel`, {});
    // Lee's SMS recurrent is not done; make it a dated line: completed long enough ago to be due soon.
    const r = await admin.post('/api/records', { pilotId: leeP.pid, itemId: sms, completedOn: addDays(today(), -350) });
    const ok = await admin.post(`/api/records/${r.body.id}/decide`, { approve: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    let d = await admin.get('/api/dashboard?days=400');
    let line = d.body.upcoming.find((u: any) => u.pilotId === leeP.pid && u.itemId === sms);
    expect(line).toMatchObject({ booked: null, canBook: true });
    // A medical, a passport or a licence is renewed, not booked as training.
    t.db.prepare("UPDATE training_items SET rule = 'document' WHERE id = ?").run(sms);
    expect((await admin.get('/api/dashboard?days=400')).body.upcoming.find((u: any) => u.pilotId === leeP.pid && u.itemId === sms)?.canBook).toBe(false);
    t.db.prepare("UPDATE training_items SET rule = 'recurrent' WHERE id = ?").run(sms);
    const b = await admin.post('/api/calendar', { title: 'SMS recurrent', startsOn: addDays(today(), 6), trainerId: tcId, traineeIds: [leeP.pid], itemIds: [sms] });
    id = b.body.event.id;
    d = await admin.get('/api/dashboard?days=400');
    line = d.body.upcoming.find((u: any) => u.pilotId === leeP.pid && u.itemId === sms);
    expect(line.booked).toEqual({ id, on: addDays(today(), 6) });
    const binder = await admin.get(`/api/pilots/${leeP.pid}`);
    const item = binder.body.sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === sms);
    expect(item.booked).toEqual({ id, on: addDays(today(), 6) });
  });

  it('goes away when the booking is cancelled', async () => {
    await admin.post(`/api/calendar/${id}/cancel`, {});
    const d = await admin.get('/api/dashboard?days=400');
    expect(d.body.upcoming.find((u: any) => u.pilotId === leeP.pid && u.itemId === sms).booked).toBeNull();
  });

  it('a training captain is offered only what they may book, and sees only their own bookings', async () => {
    const r = await admin.post('/api/records', { pilotId: samP.pid, itemId: med, documentExpiry: addDays(today(), 20) });
    await admin.post(`/api/records/${r.body.id}/decide`, { approve: true });
    const other = await admin.post('/api/calendar', { title: 'SMS with the office', startsOn: addDays(today(), 8), traineeIds: [leeP.pid], itemIds: [sms] });
    const d = await tc.get('/api/dashboard?days=400');
    expect(d.body.upcoming.find((u: any) => u.itemId === med)).toBeUndefined(); // a medical is not theirs to see
    expect(d.body.upcoming.find((u: any) => u.pilotId === leeP.pid && u.itemId === sms)).toMatchObject({ booked: null, canBook: true });
    await admin.post(`/api/calendar/${other.body.event.id}/cancel`, {});
  });
});

describe('the pilots’ schedule', () => {
  it('says what a trainee is down for on the days of a booking, to the office only', async () => {
    onSchedule(samP.pid, 'Sam O', { [addDays(today(), 10)]: 'JR3', [addDays(today(), 11)]: 'JR3', [addDays(today(), 12)]: 'TRN', [addDays(today(), 13)]: 'VAC', [addDays(today(), 30)]: 'YTH' });
    const runs = scheduleDuring(t.db, [samP.pid, leeP.pid], addDays(today(), 10), addDays(today(), 13));
    expect(runs.map((r) => [r.code, r.from, r.to, r.training])).toEqual([
      ['JR3', addDays(today(), 10), addDays(today(), 11), false], ['TRN', addDays(today(), 12), addDays(today(), 12), true], ['VAC', addDays(today(), 13), addDays(today(), 13), false]]);
    expect(runs[0].label).toBe('The Pas medevacs');
    const q = `from=${addDays(today(), 10)}&to=${addDays(today(), 13)}&pilots=${samP.pid}`;
    const office = await admin.get(`/api/calendar/schedule?${q}`);
    expect(office.body.runs).toHaveLength(3);
    const captain = await tc.get(`/api/calendar/schedule?${q}`);
    expect(captain.status).toBe(200);
    expect(captain.body.runs).toEqual([]); // Rotations is the office's
    const b = await admin.post('/api/calendar', { title: 'Sim', startsOn: addDays(today(), 11), trainerId: tcId, traineeIds: [samP.pid], itemIds: [] });
    expect((await admin.get(`/api/calendar/${b.body.event.id}`)).body.schedule.map((r: any) => r.code)).toEqual(['JR3']);
    expect((await tc.get(`/api/calendar/${b.body.event.id}`)).body.schedule).toEqual([]);
  });

  it('flags someone down to fly on or after the day something essential runs out', async () => {
    // Sam's medical runs out in 20 days (above) and Sam is on YTH in 30: flagged. The JR3 days before it are fine.
    const found = lapsesOnDuty(t.db);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ pilotId: samP.pid, itemId: med, expiresOn: addDays(today(), 20), day: addDays(today(), 30), code: 'YTH', pending: false });
    const d = await admin.get('/api/dashboard');
    expect(d.body.dutyLapses).toHaveLength(1);
    expect((await tc.get('/api/dashboard')).body.dutyLapses).toBeUndefined();
    // A renewal sent in is marked; once approved the line goes.
    const r = await admin.post('/api/records', { pilotId: samP.pid, itemId: med, documentExpiry: addDays(today(), 400) });
    expect(lapsesOnDuty(t.db)[0].pending).toBe(true);
    await admin.post(`/api/records/${r.body.id}/decide`, { approve: true });
    expect(lapsesOnDuty(t.db)).toEqual([]);
  });

  it('leaves out vacation, training days and people not linked to a binder', async () => {
    t.db.prepare('INSERT INTO roster_people (name, created_at) VALUES (?, ?)').run('Somebody Else', new Date().toISOString());
    const r = await admin.post('/api/records', { pilotId: leeP.pid, itemId: crm, completedOn: addDays(today(), -700) }); // long expired
    void r;
    onSchedule(leeP.pid, 'Lee S', { [addDays(today(), 2)]: 'VAC', [addDays(today(), 3)]: 'TRN' });
    expect(lapsesOnDuty(t.db)).toEqual([]);
  });
});
