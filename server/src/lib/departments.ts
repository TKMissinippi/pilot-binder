// Departments (Admin tools > Departments): Flight Operations, Medical, Maintenance, Administration...
//
// A department is made of jobs (the tags in the Job category: Pilot, Medic, CSR...), and a job sits in one department
// at most. Nobody is put in a department by hand: a person is in the departments of the jobs they hold, so moving a
// job moves its people. Documents and memos can be for departments (lib/reading.ts), and people filter by them.
// Everything is changed in the app; nothing here needs an update.
import type { DB } from '../db/db.js';
import { loadTagGraph, pilotEffectiveTags, type TagGraph } from './tags.js';
import { FIRST_JOBS, FLIGHT_OPS_ONLY, JOB_COMBOS, STAFF_SEED } from '../db/schema.js';

export interface Department { id: number; name: string; sort: number }

export class DepartmentError extends Error { constructor(public status: number, message: string) { super(message); } }

/** job tag id -> department id. */
export function jobDepartments(db: DB): Map<number, number> {
  return new Map((db.prepare("SELECT j.job_id, j.department_id FROM department_jobs j JOIN tags t ON t.id = j.job_id WHERE t.kind = 'independent' AND t.category = 'Job'").all() as { job_id: number; department_id: number }[]).map((r) => [r.job_id, r.department_id]));
}
export const departmentRows = (db: DB) => db.prepare('SELECT * FROM departments ORDER BY sort, name').all() as Department[];

/** The departments of someone holding these tags (their jobs' departments). */
export function departmentsOf(byJob: Map<number, number>, effective: Iterable<number>): Set<number> {
  const out = new Set<number>();
  for (const t of effective) { const d = byJob.get(t); if (d != null) out.add(d); }
  return out;
}

/** The departments a document's audience names: the ones picked, or the departments of the jobs picked. Empty for
 *  everyone, roles and other tags. Used to label and filter documents. */
export function audienceDepartments(byJob: Map<number, number>, a: { kind: string; tags: number[]; departments?: number[] }): number[] {
  if (a.kind === 'departments') return a.departments ?? [];
  if (a.kind === 'tags') return [...departmentsOf(byJob, a.tags)];
  return [];
}

/** The page: each department with its jobs and how many people hold each, the jobs in no department, and how many
 *  documents are for each department. */
export function departmentsView(db: DB, g: TagGraph = loadTagGraph(db)) {
  const byJob = jobDepartments(db);
  const jobs = [...g.tags.values()].filter((t) => t.kind === 'independent' && t.category === 'Job').sort((a, b) => a.name.localeCompare(b.name));
  const holders = new Map<number, Set<number>>(); // tag -> pilots
  const inDept = new Map<number, Set<number>>(); // department -> pilots
  for (const p of db.prepare("SELECT id FROM pilots WHERE status = 'active'").all() as { id: number }[]) {
    const eff = pilotEffectiveTags(db, p.id, g);
    for (const t of eff) {
      (holders.get(t) ?? holders.set(t, new Set()).get(t)!).add(p.id);
      const d = byJob.get(t);
      if (d != null) (inDept.get(d) ?? inDept.set(d, new Set()).get(d)!).add(p.id);
    }
  }
  const docs = new Map<number, number>();
  for (const r of db.prepare("SELECT audience FROM reading_docs WHERE status <> 'archived'").all() as { audience: string }[]) {
    const a = JSON.parse(r.audience) as { kind?: string; departments?: number[] };
    if (a.kind === 'departments') for (const d of a.departments ?? []) docs.set(d, (docs.get(d) ?? 0) + 1);
  }
  const job = (t: { id: number; name: string }) => ({ id: t.id, name: t.name, people: holders.get(t.id)?.size ?? 0 });
  return {
    departments: departmentRows(db).map((d) => ({
      id: d.id, name: d.name, people: inDept.get(d.id)?.size ?? 0, documents: docs.get(d.id) ?? 0,
      jobs: jobs.filter((t) => byJob.get(t.id) === d.id).map(job),
    })),
    unplaced: jobs.filter((t) => !byJob.has(t.id)).map(job),
  };
}

const clean = (name: string) => name.trim().replace(/\s+/g, ' ');

export function addDepartment(db: DB, name: string): number {
  name = clean(name);
  if (db.prepare('SELECT 1 FROM departments WHERE name = ?').get(name)) throw new DepartmentError(409, `There is already a department called ${name}.`);
  const sort = (db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 n FROM departments').get() as { n: number }).n;
  return Number(db.prepare('INSERT INTO departments (name, sort) VALUES (?, ?)').run(name, sort).lastInsertRowid);
}

export function renameDepartment(db: DB, id: number, name: string) {
  name = clean(name);
  if (db.prepare('SELECT 1 FROM departments WHERE name = ? AND id <> ?').get(name, id)) throw new DepartmentError(409, `There is already a department called ${name}.`);
  if (!db.prepare('UPDATE departments SET name = ? WHERE id = ?').run(name, id).changes) throw new DepartmentError(404, 'No such department.');
}

/** Removes a department. Its jobs stay, in no department. Refused while documents are for it, so nothing published
 *  quietly stops reaching people. */
export function removeDepartment(db: DB, id: number) {
  const d = db.prepare('SELECT * FROM departments WHERE id = ?').get(id) as Department | undefined;
  if (!d) throw new DepartmentError(404, 'No such department.');
  const titles = (db.prepare('SELECT title, audience FROM reading_docs').all() as { title: string; audience: string }[])
    .filter((r) => { const a = JSON.parse(r.audience) as { kind?: string; departments?: number[] }; return a.kind === 'departments' && (a.departments ?? []).includes(id); }).map((r) => r.title);
  if (titles.length) throw new DepartmentError(400, `${titles.length === 1 ? `"${titles[0]}" is` : `${titles.length} documents are`} for ${d.name}. In the Document library, change who ${titles.length === 1 ? 'it is' : 'they are'} for first.`);
  db.prepare('DELETE FROM departments WHERE id = ?').run(id);
  return d;
}

/** Puts a job in a department, or in none (null). */
export function placeJob(db: DB, jobId: number, departmentId: number | null) {
  const t = db.prepare("SELECT name FROM tags WHERE id = ? AND kind = 'independent' AND category = 'Job'").get(jobId) as { name: string } | undefined;
  if (!t) throw new DepartmentError(404, 'No such job.');
  if (departmentId == null) { db.prepare('DELETE FROM department_jobs WHERE job_id = ?').run(jobId); return { job: t.name, department: null }; }
  const d = db.prepare('SELECT name FROM departments WHERE id = ?').get(departmentId) as { name: string } | undefined;
  if (!d) throw new DepartmentError(404, 'No such department.');
  db.prepare('INSERT INTO department_jobs (job_id, department_id) VALUES (?, ?) ON CONFLICT(job_id) DO UPDATE SET department_id = excluded.department_id').run(jobId, departmentId);
  return { job: t.name, department: d.name };
}

/** A new job (a tag in the Job category), placed in a department. It carries no training until that is set under
 *  What each tag requires. */
export function addJob(db: DB, name: string, departmentId: number | null): number {
  name = clean(name);
  if (db.prepare('SELECT 1 FROM tags WHERE name = ?').get(name)) throw new DepartmentError(409, `"${name}" is already used, as a job or a tag. Pick it from the list, or use another name.`);
  const id = Number(db.prepare("INSERT INTO tags (name, kind, category, color) VALUES (?, 'independent', 'Job', '#0e7490')").run(name).lastInsertRowid);
  if (departmentId != null) placeJob(db, id, departmentId);
  return id;
}

/** Puts the starting jobs and departments back (a beta reset wipes them). */
export const seedStaff = (db: DB) => { db.exec(FIRST_JOBS); db.exec(STAFF_SEED); db.exec(JOB_COMBOS); db.exec(FLIGHT_OPS_ONLY); };
