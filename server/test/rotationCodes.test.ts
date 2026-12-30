// The crew schedule's codes (Settings, Codes): a code given a new name keeps its days, one still in use can't just go,
// and a draft whose only person leaves the month is no longer a draft. Every name here is made up.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testApp } from './helpers/app.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>;
let chief: Awaited<ReturnType<T['login']>>;
let id: number;
const month = `${new Date().getUTCFullYear() + 2}-03`;
const view = async () => (await admin.get(`/api/rotations?month=${month}`)).body;
const save = async (codes: (c: any[]) => any[], renames?: { from: string; to: string }[]) => { const { settings } = await view(); return admin.put('/api/rotations/settings', { ...settings, codes: codes(settings.codes), ...(renames ? { renames } : {}) }); };
const called = (from: string, to: string) => (l: any[]) => l.map((c) => (c.code === from ? { ...c, code: to } : c));

beforeAll(async () => {
  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  t.addUser('chief@x.ca', 'chief_pilot');
  admin = await t.login('admin@x.ca');
  chief = await t.login('chief@x.ca');
  expect((await admin.post('/api/rotations/months', { month })).status).toBe(200);
  id = (await admin.post(`/api/rotations/months/${month}/people`, { name: 'Avery Sample', group: 'CAPTAINS (B-200 Medevac)' })).body.id;
  await admin.put('/api/rotations/days', { personId: id, day: `${month}-06`, to: `${month}-12`, code: 'JR3' });
  await admin.put('/api/rotations/draft', { month, changes: [{ personId: id, day: `${month}-20`, code: 'JR3' }] });
});
afterAll(async () => { await t.close(); });

describe('codes on the crew schedule', () => {
  it('a new name reaches the days on the schedule and in the draft: the rotation and its flights stay', async () => {
    expect((await save(called('JR3', 'YQD'), [{ from: 'JR3', to: 'YQD' }])).status).toBe(200);
    const d = await view();
    expect(d.days.map((x: any) => x.code)).toEqual(Array(7).fill('YQD'));
    expect(d.rotations).toHaveLength(1);
    expect(d.rotations[0]).toMatchObject({ start: `${month}-06`, end: `${month}-12`, codes: ['YQD'], flyIn: { state: 'missing' } });
    expect(d.draft.changes).toEqual([{ personId: id, day: `${month}-20`, code: 'YQD' }]);
  });
  it('two codes can trade names', async () => {
    const swap = (l: any[]) => l.map((c) => ({ ...c, code: c.code === 'YQD' ? 'YTH' : c.code === 'YTH' ? 'YQD' : c.code }));
    expect((await save(swap, [{ from: 'YQD', to: 'YTH' }, { from: 'YTH', to: 'YQD' }])).status).toBe(200);
    expect(new Set((await view()).days.map((x: any) => x.code))).toEqual(new Set(['YTH']));
    expect((await save(swap, [{ from: 'YQD', to: 'YTH' }, { from: 'YTH', to: 'YQD' }])).status).toBe(200);
  });
  it('a code still on the schedule is not removed, an unused one is; no blanks and no doubles', async () => {
    const used = await save((l) => l.filter((c) => c.code !== 'YQD'));
    expect(used.status).toBe(400);
    expect(used.body.error).toBe('YQD is still on the schedule. Change those days first, then remove it.');
    expect((await save((l) => l.filter((c) => c.code !== 'CRW'))).status).toBe(200);
    expect((await save((l) => [...l, { code: 'yqd', label: '', kind: 'other', color: null, rules: null }])).status).toBe(400);
    expect((await save((l) => [...l, { code: '', label: '', kind: 'other', color: null, rules: null }])).status).toBe(400);
  });
  it('every reminder day offered can be picked', async () => {
    const { settings } = await view();
    expect((await admin.put('/api/rotations/settings', { ...settings, reminders: { ...settings.reminders, days: [30, 21, 14, 10, 7, 5, 3, 2, 1, 0] } })).status).toBe(200);
  });
  it('says who can create binders', async () => {
    expect((await view()).canOnboard).toBe(true);
    expect((await chief.get(`/api/rotations?month=${month}`)).body.canOnboard).toBe(false);
  });
  it('the draft goes with the only person in it', async () => {
    expect((await view()).draft.changes).toHaveLength(1);
    expect((await admin.del(`/api/rotations/months/${month}/people/${id}`)).status).toBe(200);
    expect((await view()).draft).toBeNull();
  });
});
