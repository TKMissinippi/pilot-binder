// Departments (Taiyo, 17 December): a department is made of jobs, people follow their jobs, a memo can be for a
// department, and the office changes all of it in the app. Every name here is made up.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { testApp } from './helpers/app.js';
import { resetBeta } from '../src/demo/beta.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>;
let pilot: Awaited<ReturnType<T['login']>>;  // BE20 pilot: Flight Operations through the Pilot job
let medic: Awaited<ReturnType<T['login']>>;
let clerk: Awaited<ReturnType<T['login']>>;  // Stores: Maintenance

async function pdf() {
  const doc = await PDFDocument.create();
  doc.addPage([300, 400]).drawText('Page 1', { x: 40, y: 300, size: 24, font: await doc.embedFont(StandardFonts.Helvetica) });
  return Buffer.from(await doc.save());
}
const view = async () => (await admin.get('/api/departments')).body as { departments: { id: number; name: string; people: number; documents: number; jobs: { id: number; name: string; people: number }[] }[]; unplaced: { id: number; name: string }[] };
const dept = async (name: string) => (await view()).departments.find((d) => d.name === name)!;
async function memo(title: string, audience: object) {
  const f = await admin.upload('/api/reading/upload', await pdf(), 'memo.pdf');
  const r = await admin.post('/api/reading', { kind: 'reference', dueDays: 14, remindBefore: [7, 2], remindEvery: 3, tellChief: true, notCurrent: false, title, category: 'Memo', audience, revision: { file: f.body.file, rev: 'Rev 1', note: null }, publish: true });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id as number;
}
const memosOf = async (who: typeof pilot) => ((await who.get('/api/my/reading')).body.memos as { title: string; departments: string[] }[]);

beforeAll(async () => {
  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  t.addPilot('Pat Flyer', ['BE20', 'Captain']);
  admin = await t.login('admin@x.ca');
  pilot = await t.login('patflyer@x.ca');
});
afterAll(async () => { await t.close(); });

describe('departments', () => {
  it('start with Flight Operations only, made of the flight ops jobs, and people counted through their jobs', async () => {
    let v = await view();
    expect(v.departments.map((d) => d.name)).toEqual(['Flight Operations']);
    expect(v.departments[0].jobs.map((j) => j.name)).toEqual(['Flight Follower', 'Flight Ops Staff', 'Pilot', 'Ramp Attendant']);
    expect(v.unplaced).toEqual([]);
    // A BE20 Captain was never given the Pilot job, and still counts in Flight Operations.
    expect(v.departments.map((d) => d.people)).toEqual([1]);

    // The office adds the other departments and jobs it needs, in the app.
    const add = async (name: string, jobs: string[]) => {
      const id = (await admin.post('/api/departments', { name })).body.id as number;
      for (const job of jobs) expect((await admin.post('/api/departments/jobs', { name: job, departmentId: id })).status).toBe(200);
    };
    await add('Medical', ['Medic']);
    await add('Maintenance', ['Mechanic', 'Stores']);
    t.addPilot('Mo Medic', ['Medic']);
    t.addPilot('Sal Stores', ['Stores']);
    medic = await t.login('momedic@x.ca');
    clerk = await t.login('salstores@x.ca');
    v = await view();
    expect(v.departments.map((d) => d.name)).toEqual(['Flight Operations', 'Medical', 'Maintenance']);
    expect(v.departments[2].jobs.map((j) => j.name)).toEqual(['Mechanic', 'Stores']);
    expect(v.departments.map((d) => d.people)).toEqual([1, 1, 1]);
  });

  it('a memo for a department reaches its people only, labelled with the department', async () => {
    const maint = await dept('Maintenance');
    await memo('Hangar door', { kind: 'departments', departments: [maint.id], roles: [], tags: [] });
    await memo('Holiday hours', { kind: 'everyone', roles: [], tags: [] });
    await memo('Medic uniforms', { kind: 'tags', tags: [t.tagId('Medic')], roles: [] });
    expect(await memosOf(clerk)).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'Hangar door', departments: ['Maintenance'] }), expect.objectContaining({ title: 'Holiday hours', departments: [] })]));
    expect((await memosOf(pilot)).map((m) => m.title)).toEqual(['Holiday hours']);
    // A memo for a job is labelled with the job's department.
    expect((await memosOf(medic)).find((m) => m.title === 'Medic uniforms')!.departments).toEqual(['Medical']);
    expect((await dept('Maintenance')).documents).toBe(1);
    expect((await admin.post('/api/reading/audience', { kind: 'departments', departments: [maint.id] })).body.names).toEqual(['salstores']);
    expect((await admin.post('/api/reading/audience', { kind: 'departments', departments: [] })).status).toBe(400);
  });

  it('moving a job moves its people, with no update', async () => {
    const maint = await dept('Maintenance'); const med = await dept('Medical');
    expect((await admin.put(`/api/departments/jobs/${t.tagId('Stores')}`, { departmentId: med.id })).status).toBe(200);
    expect((await memosOf(clerk)).map((m) => m.title)).not.toContain('Hangar door');
    expect((await dept('Medical')).people).toBe(2);
    await admin.put(`/api/departments/jobs/${t.tagId('Stores')}`, { departmentId: null });
    expect((await view()).unplaced.map((j) => j.name)).toEqual(['Stores']);
    await admin.put(`/api/departments/jobs/${t.tagId('Stores')}`, { departmentId: maint.id });
    expect((await memosOf(clerk)).map((m) => m.title)).toContain('Hangar door');
  });

  it('add, rename and remove departments and add jobs; a department with documents is kept', async () => {
    const id = (await admin.post('/api/departments', { name: 'Charter Sales' })).body.id as number;
    expect((await admin.post('/api/departments', { name: 'charter sales' })).status).toBe(409);
    expect((await admin.patch(`/api/departments/${id}`, { name: 'Sales' })).status).toBe(200);
    const job = (await admin.post('/api/departments/jobs', { name: 'Sales Agent', departmentId: id })).body.id as number;
    expect((await admin.post('/api/departments/jobs', { name: 'Medic', departmentId: id })).status).toBe(409);
    expect((await dept('Sales')).jobs.map((j) => j.name)).toEqual(['Sales Agent']);
    expect((await admin.del(`/api/departments/${id}`)).status).toBe(200);
    expect((await view()).unplaced.map((j) => j.id)).toEqual([job]); // the job stays
    const maint = await dept('Maintenance');
    const no = await admin.del(`/api/departments/${maint.id}`);
    expect(no.status).toBe(400);
    expect(no.body.error ?? no.body.message).toContain('"Hangar door" is for Maintenance');
    const log = t.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'department.%' ORDER BY id").all().map((r: any) => r.action);
    expect(log).toEqual(expect.arrayContaining(['department.created', 'department.renamed', 'department.job_added', 'department.deleted', 'department.job_moved']));
  });

  it('only admins change departments', async () => {
    for (const r of [await pilot.post('/api/departments', { name: 'X' }), await pilot.put(`/api/departments/jobs/${t.tagId('Medic')}`, { departmentId: null }), await pilot.del('/api/departments/1'), await pilot.get('/api/departments')]) expect(r.status).toBe(403);
    expect((await dept('Medical')).jobs.map((j) => j.name)).toEqual(['Medic']);
  });

  it('a beta reset puts the jobs and departments back', async () => {
    await resetBeta(t.ctx, 'test');
    const n = (sql: string) => (t.db.prepare(sql).get() as { n: number }).n;
    expect(n('SELECT COUNT(*) n FROM departments')).toBe(1);
    expect(n("SELECT COUNT(*) n FROM tags WHERE category = 'Job'")).toBe(6); // 4 flight ops jobs and the two combined jobs
    expect(n('SELECT COUNT(*) n FROM department_jobs')).toBe(4);
  });
});
