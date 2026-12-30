// Online courses: the office assigns an item's AeroStudies course to several pilots with a deadline and reminders.
import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { fakeAero } from './helpers/fakeAero.js';
import { syncAllPilots } from '../src/lib/assignment.js';
import { createRecord, decideRecord } from '../src/lib/records.js';
import { setAeroAdapter } from '../src/integrations/aerostudies/routes.js';
import { courseReminders, nextReminder } from '../src/integrations/aerostudies/assignments.js';
import { today } from '../src/rules/dates.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T | null = null;
afterEach(async () => { await t?.close(); t = null; });

const plus = (n: number) => new Date(Date.parse(`${today()}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const A = '/api/integrations/aerostudies';

async function ready() {
  t = await testApp();
  const aero = fakeAero();
  setAeroAdapter(t.ctx, aero);
  t.addUser('admin@x.ca', 'admin');
  t.addUser('chief@x.ca', 'chief_pilot');
  const ann = t.addPilot('Ann Able', ['BE20 Captain'], 'ann@x.ca');
  const bob = t.addPilot('Bob Baker', ['BE20 Captain'], 'bob@x.ca');
  const item = t.addItem('Dangerous Goods', { section: '15', months: 24, any: ['BE20'] });
  const other = t.addItem('First Aid', { section: '15', months: 36, any: ['BE20'] });
  syncAllPilots(t.db, 'test');
  const admin = await t.login('admin@x.ca');
  aero.courses = [{ id: '501', name: 'Dangerous Goods Recurrent' }];
  await admin.post(`${A}/register`);
  const { url } = (await admin.post(`${A}/approve`)).body as { url: string };
  await admin.get(`${A}/callback?code=good-code&state=${new URL(url).searchParams.get('state')}`);
  await admin.post(`${A}/sync`);
  await admin.put(`${A}/courses/501`, { itemId: item });
  await admin.put(`${A}/courses/501/items/${item}`, { first: true });
  return { t, aero, ann, bob, item, other, admin };
}
const notices = (email: string) => t!.db.prepare("SELECT n.subject, n.body, n.link, n.channel FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = ? AND n.channel = 'app' ORDER BY n.id").all(email) as { subject: string; body: string; link: string }[];

describe('Online courses: assigning with deadlines', () => {
  it('shows which items have a course, and is for admins only', async () => {
    const { t, item, other, admin } = await ready();
    const chief = await t.login('chief@x.ca');
    for (const p of ['/assignments', '/assignments/late', `/assignments/candidates/${item}`]) expect((await chief.get(`${A}${p}`)).status).toBe(403);
    expect((await chief.post(`${A}/assignments`, { itemId: item, pilotIds: [1], due: { kind: 'expiry' } })).status).toBe(403);
    const page = (await admin.get(`${A}/assignments`)).body;
    expect(page.connected).toBe(true);
    expect(page.items.find((i: any) => i.id === item)).toMatchObject({ name: 'Dangerous Goods', pilots: 2, courses: [{ moduleId: '501', name: 'Dangerous Goods Recurrent' }], then: 'same', open: 0, late: 0 });
    expect(page.items.find((i: any) => i.id === other)).toMatchObject({ courses: [], then: null });
  });

  it('assigns to several pilots at once, each with their own deadline, and tells them', async () => {
    const { t, aero, ann, bob, item, admin } = await ready();
    // Ann holds it and it expires in 40 days; Bob has never done it.
    const by = (t.db.prepare("SELECT id FROM users WHERE email = 'admin@x.ca'").get() as { id: number }).id;
    const rec = createRecord(t.db, t.ctx.key, { pilotId: ann.pid, itemId: item, completedOn: plus(40 - 730), documentId: null, note: 'test' }, by);
    decideRecord(t.db, rec.id, by, true, 'test', { imported: true });
    const exp = (t.db.prepare("SELECT expires_on FROM records WHERE pilot_id = ? AND status = 'approved'").get(ann.pid) as any).expires_on as string;
    const who = (await admin.get(`${A}/assignments/candidates/${item}`)).body.pilots;
    expect(who.find((p: any) => p.id === ann.pid)).toMatchObject({ held: true, expiresOn: exp, course: 'Dangerous Goods Recurrent', blocked: null, dueIfExpiry: exp });
    expect(who.find((p: any) => p.id === bob.pid)).toMatchObject({ held: false, status: 'Never done it', blocked: null, dueIfExpiry: plus(30) });

    const r = await admin.post(`${A}/assignments`, { itemId: item, pilotIds: [ann.pid, bob.pid], due: { kind: 'expiry' } });
    expect(r.status).toBe(200);
    expect(r.body.results).toMatchObject([{ pilotId: ann.pid, ok: true, dueOn: exp, course: 'Dangerous Goods Recurrent' }, { pilotId: bob.pid, ok: true, dueOn: plus(30) }]);
    expect(aero.assignments.size).toBe(2);
    expect(notices('ann@x.ca')).toMatchObject([{ subject: 'New course: Dangerous Goods Recurrent', link: `/pilot/item/${item}` }]);
    expect(notices('ann@x.ca')[0].body).toContain('It renews Dangerous Goods');
    // An email is queued too, and goes with the minute sweep.
    expect((t.db.prepare("SELECT COUNT(*) n FROM notifications WHERE channel = 'email' AND status = 'queued' AND dedupe_key LIKE 'notice|email|course:%'").get() as any).n).toBe(2);

    // Assigning again assigns nothing new and keeps the deadline.
    const again = await admin.post(`${A}/assignments`, { itemId: item, pilotIds: [ann.pid], due: { kind: 'days', days: 5 } });
    expect(again.body.results[0]).toMatchObject({ ok: true, already: true, dueOn: exp });
    expect(aero.assignments.size).toBe(2);
    expect((await admin.get(`${A}/assignments/candidates/${item}`)).body.pilots.find((p: any) => p.id === ann.pid).blocked).toMatch(/^Already has it: due /);

    const page = (await admin.get(`${A}/assignments`)).body;
    expect(page.assigned).toHaveLength(2);
    expect(page.assigned.find((x: any) => x.pilotId === bob.pid)).toMatchObject({ status: 'ontime', dueOn: plus(30), daysLeft: 30, byOffice: true, remindDays: [14, 7, 1], lateEvery: 3, nextReminder: plus(16) });
    expect(page.items.find((i: any) => i.id === item)).toMatchObject({ open: 2, late: 0 });

    // The pilot sees the deadline on the item.
    const mine = (await (await t.login('bob@x.ca')).get('/api/my/binder')).body.items.find((i: any) => i.itemId === item);
    expect(mine.course).toMatchObject({ enrolled: true, dueOn: plus(30), byOffice: true });
    const log = (await admin.get('/api/audit')).body;
    expect(JSON.stringify(log)).toContain('aerostudies.assigned');
  });

  it('says what happened for each pilot when AeroStudies has nobody for one of them', async () => {
    const { aero, ann, bob, item, admin } = await ready();
    aero.unknown.add('bob@x.ca');
    const r = (await admin.post(`${A}/assignments`, { itemId: item, pilotIds: [bob.pid, ann.pid, 9999], due: { kind: 'days', days: 10 } })).body.results;
    expect(r[0]).toMatchObject({ pilotId: bob.pid, ok: false, error: expect.stringMatching(/Nobody in AeroStudies/) });
    expect(r[1]).toMatchObject({ pilotId: ann.pid, ok: true, dueOn: plus(10) });
    expect(r[2]).toMatchObject({ ok: false });
    expect((await admin.post(`${A}/assignments`, { itemId: item, pilotIds: [ann.pid], due: { kind: 'date', date: plus(-1) } })).status).toBe(400);
  });

  it('reminds the pilot before the deadline and when late, each once, and tells the chief pilot once', async () => {
    const { t, ann, item, admin } = await ready();
    await admin.post(`${A}/assignments`, { itemId: item, pilotIds: [ann.pid], due: { kind: 'days', days: 20 }, tellNow: false });
    const url = 'https://binder.test';
    expect(courseReminders(t.db, url, today())).toBe(0);               // 20 days left: nothing yet
    expect(courseReminders(t.db, url, plus(6))).toBe(1);               // 14 days left
    expect(courseReminders(t.db, url, plus(6))).toBe(0);               // never twice
    expect(courseReminders(t.db, url, plus(8))).toBe(0);               // 12 days left: between reminders
    expect(courseReminders(t.db, url, plus(14))).toBe(1);              // 6 days left: the 7-day one, a day late (the server was off)
    expect(courseReminders(t.db, url, plus(20))).toBe(1);              // the day itself: the 1-day one is the latest that has come
    expect(courseReminders(t.db, url, plus(21))).toBe(2);              // 1 day late: the pilot and the chief pilot
    expect(courseReminders(t.db, url, plus(22))).toBe(0);
    expect(courseReminders(t.db, url, plus(24))).toBe(1);              // every 3 days; the chief pilot was told already
    const mine = notices('ann@x.ca').map((n) => n.subject);
    expect(mine[0]).toBe('Dangerous Goods Recurrent is due in 14 days');
    expect(mine[1]).toBe('Dangerous Goods Recurrent is due in 6 days');
    expect(mine[2]).toBe('Dangerous Goods Recurrent is due today');
    expect(mine[3]).toMatch(/^Late: Dangerous Goods Recurrent was due /);
    expect(notices('chief@x.ca')).toMatchObject([{ subject: 'Late course: Ann Able, Dangerous Goods Recurrent', link: '/courses' }]);
    expect((t.db.prepare('SELECT reminders_sent FROM lms_enrolments').get() as any).reminders_sent).toBe(5);
    expect(nextReminder({ due_on: plus(20), remind_days: '[14,7,1]', late_every: 3 }, plus(10))).toBe(plus(13));
    expect(nextReminder({ due_on: plus(20), remind_days: '[14,7,1]', late_every: 3 }, plus(22))).toBe(plus(24));
  });

  it('assigned inside the reminder days, the pilot is not reminded the same day they were told', async () => {
    const { t, ann, item, admin } = await ready();
    await admin.post(`${A}/assignments`, { itemId: item, pilotIds: [ann.pid], due: { kind: 'days', days: 10 } });
    expect(courseReminders(t.db, undefined, today())).toBe(0);
    expect(notices('ann@x.ca')).toHaveLength(1);
    expect(courseReminders(t.db, undefined, plus(3))).toBe(1); // 7 days left
  });

  it('lets an admin move the deadline, remind now and withdraw; a withdrawn course is not reminded', async () => {
    const { t, ann, item, admin } = await ready();
    const id = (await admin.post(`${A}/assignments`, { itemId: item, pilotIds: [ann.pid], due: { kind: 'days', days: 20 }, tellNow: false })).body.results[0].id;
    const chief = await t.login('chief@x.ca');
    expect((await chief.patch(`${A}/enrolments/${id}`, { dueOn: plus(3) })).status).toBe(403);
    expect((await chief.post(`${A}/enrolments/${id}/remind`)).status).toBe(403);
    expect((await admin.patch(`${A}/enrolments/${id}`, { dueOn: plus(-2), remindDays: [3], lateEvery: null })).status).toBe(200);
    let row = (await admin.get(`${A}/assignments`)).body.assigned[0];
    expect(row).toMatchObject({ status: 'late', daysLeft: -2, remindDays: [3], lateEvery: null, nextReminder: null });
    expect((await admin.get(`${A}/assignments/late`)).body).toEqual({ late: 1 });
    expect(courseReminders(t.db)).toBe(0); // late reminders were turned off
    expect((await admin.post(`${A}/enrolments/${id}/remind`)).status).toBe(200);
    expect(notices('ann@x.ca').at(-1)!.body).toMatch(/^The office is reminding you\. Dangerous Goods Recurrent is 2 days late/);
    row = (await admin.get(`${A}/assignments`)).body.assigned[0];
    expect(row).toMatchObject({ remindersSent: 1, remindedOn: today() });
    await admin.patch(`${A}/enrolments/${id}`, { lateEvery: 3 });
    expect((await admin.del(`${A}/enrolments/${id}`)).status).toBe(200);
    expect(courseReminders(t.db)).toBe(0);
    // Still listed, as withdrawn, so nothing disappears from Online courses.
    expect((await admin.get(`${A}/assignments`)).body.assigned).toMatchObject([{ id, status: 'withdrawn', nextReminder: null }]);
    expect((await admin.post(`${A}/enrolments/${id}/remind`)).status).toBe(400);
  });

  it('a certificate an approver refused is not shown as in the binder, here or in what came from AeroStudies', async () => {
    const { t, aero, ann, item, admin } = await ready();
    await admin.post(`${A}/assignments`, { itemId: item, pilotIds: [ann.pid], due: { kind: 'days', days: 20 }, tellNow: false });
    aero.finish([...aero.assignments.keys()][0]);
    await admin.post(`${A}/sync`);
    const row = async () => (await admin.get(`${A}/assignments`)).body.assigned[0];
    expect(await row()).toMatchObject({ status: 'finished', inQueue: true, rejected: false });
    const rec = (t.db.prepare('SELECT record_id FROM lms_enrolments').get() as any).record_id as number;
    expect((await admin.post(`/api/records/${rec}/decide`, { approve: false, note: 'Wrong certificate' })).status).toBe(200);
    expect(await row()).toMatchObject({ status: 'finished', inQueue: false, rejected: true });

    // The same for one AeroStudies listed itself.
    aero.completions = [{ key: 'c1', lmsUserId: '9', email: 'bob@x.ca', name: 'Bob Baker', moduleId: '501', moduleName: 'Dangerous Goods Recurrent', percent: 100, completedAt: new Date().toISOString() }];
    aero.accounts.set('9', { email: 'bob@x.ca', firstName: 'Bob', lastName: 'Baker', suspended: false });
    await admin.post(`${A}/sync`);
    const came = async () => (await admin.get(A)).body.completions[0];
    expect(await came()).toMatchObject({ state: 'filed', record_status: 'pending' });
    await admin.post(`/api/records/${(await came()).record_id}/decide`, { approve: false, note: 'Wrong certificate' });
    expect(await came()).toMatchObject({ state: 'filed', record_status: 'rejected' });
  });
});
