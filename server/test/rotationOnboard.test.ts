// Adding the people on the pilots' schedule to PTR as pilots (routes/rotations.ts, /rotations/onboard): name and
// position only, no account, email or personal details; someone already in PTR is linked, not added twice.
// Every name here is made up.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testApp } from './helpers/app.js';
import { positionFor } from '../src/routes/rotations.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>;
let chief: Awaited<ReturnType<T['login']>>;
const ids: Record<string, number> = {};

beforeAll(async () => {
  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  t.addUser('chief@x.ca', 'chief_pilot');
  t.addPilot('Jordan Okoye', ['BE20 Captain']);
  admin = await t.login('admin@x.ca');
  chief = await t.login('chief@x.ca');
  expect((await admin.post('/api/rotations/months', { month: '2027-01' })).status).toBe(200);
  for (const [name, group] of [['Avery Tremblay', 'CAPTAINS (B-200 Medevac)'], ['Sam Fieldhouse', 'FIRST OFFICERS (B-200 Medevac)'], ['Riley Moreau', 'CAPTAINS (Sked/Charter)'],
    ['Casey Lind', 'Citation 550'], ['Jordan Okoye', 'CAPTAINS (B-200 Medevac)']]) {
    const r = await admin.post('/api/rotations/months/2027-01/people', { name, group });
    ids[name] = r.body.id;
  }
  // Adding someone to a month by hand may link them to PTR already: unlink, so all five start out of PTR.
  t.db.prepare('UPDATE roster_people SET pilot_id = NULL').run();
});
afterAll(async () => { await t.close(); });

describe('adding the schedule to PTR as pilots', () => {
  it('suggests the position from the group, and what it cannot tell is left to pick', () => {
    expect(positionFor('CAPTAINS (B-200 Medevac)')).toEqual({ position: 'BE20 Captain', medevac: true });
    expect(positionFor('FIRST OFFICERS (B-200 Medevac)')).toEqual({ position: 'BE20 F/O', medevac: true });
    expect(positionFor('CAPTAINS (Sked/Charter)')).toEqual({ position: null, medevac: false });
    expect(positionFor('Citation 550')).toEqual({ position: null, medevac: true });
  });

  it('lists who is not in PTR yet, by group, and offers to link someone already in it', async () => {
    expect((await chief.get('/api/rotations/onboard?month=2027-01')).status).toBe(403);
    const r = await admin.get('/api/rotations/onboard?month=2027-01');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const caps = r.body.groups.find((g: any) => g.group === 'CAPTAINS (B-200 Medevac)');
    expect(caps).toMatchObject({ position: 'BE20 Captain', medevac: true });
    expect(caps.people.map((p: any) => [p.name, p.match?.name ?? null])).toEqual([['Avery Tremblay', null], ['Jordan Okoye', 'Jordan Okoye']]);
    expect(r.body.positions).toContain('C550 Garmin Captain');
  });

  it('adds them with a name and a position only, and links the one already in PTR', async () => {
    const jordanPilot = (t.db.prepare("SELECT id FROM pilots WHERE name = 'Jordan Okoye'").get() as { id: number }).id;
    expect((await admin.post('/api/rotations/onboard', { people: [{ personId: ids['Riley Moreau'], position: null }] })).status).toBe(400);
    const r = await admin.post('/api/rotations/onboard', { people: [
      { personId: ids['Avery Tremblay'], position: 'BE20 Captain', medevac: true },
      { personId: ids['Sam Fieldhouse'], position: 'BE20 F/O', medevac: true },
      { personId: ids['Riley Moreau'], position: 'C208B Captain' },
      { personId: ids['Jordan Okoye'], linkTo: jordanPilot },
    ] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ added: 3, linked: 1 });
    const avery = t.db.prepare("SELECT * FROM pilots WHERE name = 'Avery Tremblay'").get() as any;
    expect(avery).toMatchObject({ user_id: null, profile_enc: null, status: 'active' });
    expect(t.db.prepare("SELECT COUNT(*) n FROM users WHERE name = 'Avery Tremblay'").get()).toEqual({ n: 0 });
    // Their position, as for any pilot, and the binder in the pilots list.
    const b = await admin.get(`/api/pilots/${avery.id}`);
    expect(b.status).toBe(200);
    expect(JSON.stringify(b.body)).toContain('BE20 Captain');
    expect(JSON.stringify(b.body)).toContain('Medevac');
    // The schedule is linked to them; only Casey (not picked) is left to add, and Jordan wasn't added twice.
    const people = (await admin.get('/api/rotations?month=2027-01')).body.people;
    expect(people.find((p: any) => p.name === 'Avery Tremblay').pilotId).toBe(avery.id);
    expect(people.find((p: any) => p.name === 'Jordan Okoye').pilotId).toBe(jordanPilot);
    expect(t.db.prepare("SELECT COUNT(*) n FROM pilots WHERE name = 'Jordan Okoye'").get()).toEqual({ n: 1 });
    const left = (await admin.get('/api/rotations/onboard?month=2027-01')).body.groups;
    expect(left.flatMap((g: any) => g.people.map((p: any) => p.name))).toEqual(['Casey Lind']);
    // Pressing again changes nothing.
    expect((await admin.post('/api/rotations/onboard', { people: [{ personId: ids['Avery Tremblay'], position: 'BE20 Captain' }] })).body).toMatchObject({ added: 0 });
  });
});
