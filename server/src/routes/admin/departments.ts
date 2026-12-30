// Departments and the jobs in them (lib/departments.ts).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError } from '../util.js';
import { DepartmentError, addDepartment, addJob, departmentsView, placeJob, removeDepartment, renameDepartment } from '../../lib/departments.js';

export async function departmentRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db } = ctx;
  const g = guard(ctx);

  // ---------- Departments (lib/departments.ts) ----------
  // Departments are made of jobs; people follow their jobs. Read by anyone who picks who a document is for.
  const deptErr = <T>(f: () => T): T => { try { return f(); } catch (e) { if (e instanceof DepartmentError) throw new HttpError(e.status, e.message); throw e; } };
  const DeptName = z.object({ name: z.string().trim().min(1).max(60) });
  app.get('/departments', async (req) => { g.allow(req, 'pilots.list'); return departmentsView(db); });
  app.post('/departments', async (req) => {
    g.allow(req, 'tags.manage');
    const b = DeptName.parse(req.body);
    const id = deptErr(() => addDepartment(db, b.name));
    g.log(req, 'department.created', 'department', id, { name: b.name });
    return { id };
  });
  app.patch('/departments/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    const b = DeptName.parse(req.body);
    const was = (db.prepare('SELECT name FROM departments WHERE id = ?').get(id) as { name: string } | undefined)?.name;
    deptErr(() => renameDepartment(db, id, b.name));
    g.log(req, 'department.renamed', 'department', id, { from: was, name: b.name });
    return { ok: true };
  });
  app.delete('/departments/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    const d = deptErr(() => removeDepartment(db, id));
    g.log(req, 'department.deleted', 'department', id, { name: d.name });
    return { ok: true };
  });
  /** Moves a job to a department, or to none. */
  app.put('/departments/jobs/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    const b = z.object({ departmentId: z.number().int().positive().nullable() }).parse(req.body);
    const r = deptErr(() => placeJob(db, id, b.departmentId));
    g.log(req, 'department.job_moved', 'tag', id, r);
    return { ok: true };
  });
  /** A new job, placed in a department. */
  app.post('/departments/jobs', async (req) => {
    g.allow(req, 'tags.manage');
    const b = DeptName.extend({ departmentId: z.number().int().positive().nullable() }).parse(req.body);
    const id = deptErr(() => db.transaction(() => addJob(db, b.name, b.departmentId))());
    g.log(req, 'department.job_added', 'tag', id, { name: b.name, department: (db.prepare('SELECT name FROM departments WHERE id = ?').get(b.departmentId) as { name: string } | undefined)?.name ?? null });
    return { id };
  });
}
