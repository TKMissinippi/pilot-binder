// The staff side of PTR as the company's portal (Taiyo, 16 December): the memo board (current and past memos for
// the people they were for) and the published schedule shown by tag. Every name here is made up.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { testApp } from './helpers/app.js';
import { nowIso } from '../src/db/db.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>;
let ana: Awaited<ReturnType<T['login']>>;   // BE20 pilot
let ben: Awaited<ReturnType<T['login']>>;   // C208B pilot
let ana_: { uid: number; pid: number };
let ben_: { uid: number; pid: number };

async function pdf(pages: number) {
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) doc.addPage([300, 400]).drawText(`Page ${i}`, { x: 40, y: 300, size: 24, font: f });
  return Buffer.from(await doc.save());
}
const BASE = { kind: 'sign', dueDays: 14, remindBefore: [7, 2], remindEvery: 3, tellChief: true, notCurrent: false };
async function publish(title: string, category: string, tags: string[], kind: 'sign' | 'reference' = 'sign') {
  const f = await admin.upload('/api/reading/upload', await pdf(1), 'doc.pdf');
  expect(f.status, JSON.stringify(f.body)).toBe(200);
  const r = await admin.post('/api/reading', { ...BASE, kind, title, category, audience: { kind: 'tags', tags: tags.map(t.tagId), roles: [] }, revision: { file: f.body.file, rev: 'Rev 1', note: null }, publish: true });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id as number;
}

beforeAll(async () => {
  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  ana_ = t.addPilot('Ana Board', ['BE20']);
  ben_ = t.addPilot('Ben Board', ['C208B']);
  admin = await t.login('admin@x.ca');
  ana = await t.login('anaboard@x.ca');
  ben = await t.login('benboard@x.ca');
});
afterAll(async () => { await t.close(); });

describe('memo board', () => {
  let memoId: number;
  let oldMemoId: number;
  let manualId: number;

  it('lists current memos for the people they are for, with whether each still needs signing', async () => {
    memoId = await publish('Winter ops reminders', 'Memo', ['BE20']);
    oldMemoId = await publish('Fuel order change', 'Memo', ['BE20'], 'reference');
    manualId = await publish('BE20 SOP', 'SOP', ['BE20'], 'reference');
    const mine = (await ana.get('/api/my/reading')).body;
    expect(mine.memos.map((m: any) => [m.title, m.current, m.state])).toEqual(expect.arrayContaining([
      ['Winter ops reminders', true, 'sign'], ['Fuel order change', true, 'read'],
    ]));
    expect(mine.memos.find((m: any) => m.title === 'BE20 SOP')).toBeUndefined(); // manuals are not memos
    expect((await ben.get('/api/my/reading')).body.memos).toEqual([]);
  });

  it('keeps an archived memo on the board as past, readable by the people it was for only', async () => {
    expect((await admin.post(`/api/reading/${oldMemoId}/archive`, { archived: true })).status).toBe(200);
    const memo = (await ana.get('/api/my/reading')).body.memos.find((m: any) => m.title === 'Fuel order change');
    expect(memo).toMatchObject({ current: false, state: 'read' });
    const open = await ana.get(`/api/reading/rev/${memo.revisionId}`);
    expect(open.status).toBe(200);
    expect(open.body.mode).toBe('read');
    expect((await ana.get(`/api/reading/rev/${memo.revisionId}/page/1`)).status).toBe(200);
    expect((await ben.get(`/api/reading/rev/${memo.revisionId}`)).status).toBe(404);
  }, 30_000);

  it('does not reopen an archived manual: a replaced manual is not history to read', async () => {
    const rev = (await ana.get('/api/my/reading')).body.library.find((d: any) => d.title === 'BE20 SOP').revisionId;
    expect((await admin.post(`/api/reading/${manualId}/archive`, { archived: true })).status).toBe(200);
    expect((await ana.get(`/api/reading/rev/${rev}`)).status).toBe(404);
  });

  it('a memo needing a signature that gets archived is past and read only', async () => {
    expect((await admin.post(`/api/reading/${memoId}/archive`, { archived: true })).status).toBe(200);
    const memo = (await ana.get('/api/my/reading')).body.memos.find((m: any) => m.title === 'Winter ops reminders');
    expect(memo).toMatchObject({ current: false, state: 'read' });
    expect((await ana.get(`/api/reading/rev/${memo.revisionId}`)).body.mode).toBe('read');
  });
});

describe('schedule by tag', () => {
  let ops: number; let anaRow: number; let benRow: number; let cleo: number;

  beforeAll(() => {
    const at = nowIso();
    const person = (name: string, pilotId: number | null) => Number(t.db.prepare('INSERT INTO roster_people (name, pilot_id, created_at) VALUES (?,?,?)').run(name, pilotId, at).lastInsertRowid);
    anaRow = person('Ana Board', ana_.pid);
    benRow = person('Ben Board', ben_.pid);
    cleo = person('Cleo Caravan', null);
    ops = person('Odin Ops', null);
    t.db.prepare('INSERT INTO roster_months (month, groups, imported_at) VALUES (?,?,?)').run('2027-03', JSON.stringify([
      { name: 'CAPTAINS (B-200 Medevac)', people: [anaRow] },
      { name: 'Caravan', people: [benRow, cleo] },
      { name: 'Flight followers', people: [ops] },
    ]), at);
    const day = t.db.prepare('INSERT INTO roster_days (person_id, day, code) VALUES (?,?,?)');
    day.run(anaRow, '2027-03-02', 'JR3'); day.run(benRow, '2027-03-02', 'Sched'); day.run(cleo, '2027-03-03', 'Sched'); day.run(ops, '2027-03-04', 'GND');
  });

  const groupsOf = async (who: typeof ana) => (await who.get('/api/my/schedule?month=2027-03')).body.groups.map((g: any) => g.name);

  it('shows every group to everyone until the office aims a group at tags', async () => {
    expect(await groupsOf(ana)).toEqual(['CAPTAINS (B-200 Medevac)', 'Caravan', 'Flight followers']);
  });

  it('shows a group aimed at tags only to people with one of them, and always to the people on it', async () => {
    const r = await admin.put('/api/rotations/group-audience', { groups: [{ name: 'Caravan', tags: [t.tagId('C208B')] }, { name: 'Flight followers', tags: [t.tagId('Flight Follower')] }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await groupsOf(ana)).toEqual(['CAPTAINS (B-200 Medevac)']);
    const anaDays = (await ana.get('/api/my/schedule?month=2027-03')).body.days;
    expect(anaDays.map((d: any) => d.personId)).toEqual([anaRow]); // nobody else's days are sent
    expect(await groupsOf(ben)).toEqual(['CAPTAINS (B-200 Medevac)', 'Caravan']);
    // The office still sees everything.
    expect((await admin.get('/api/my/schedule?month=2027-03')).body.groups).toHaveLength(3);
    expect(t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'rotations.group_audience_changed'").get()).toEqual({ n: 1 });
  });

  it('keeps who sees each group when the rest of the settings are saved', async () => {
    const s = (await admin.get('/api/rotations?month=2027-03')).body.settings;
    const { groupTags: _drop, ...rest } = s;
    expect((await admin.put('/api/rotations/settings', rest)).status).toBe(200);
    expect(await groupsOf(ana)).toEqual(['CAPTAINS (B-200 Medevac)']);
    // Clearing a group's tags shows it to everyone again; only the office may change it.
    expect((await ana.put('/api/rotations/group-audience', { groups: [{ name: 'Caravan', tags: [] }] })).status).toBe(403);
    await admin.put('/api/rotations/group-audience', { groups: [{ name: 'caravan', tags: [] }] });
    expect(await groupsOf(ana)).toEqual(['CAPTAINS (B-200 Medevac)', 'Caravan']);
  });
});
