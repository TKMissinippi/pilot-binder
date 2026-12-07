// Admin tools > Binder layout: one company-wide order of the binder's sections and of the items in each, shown the
// same way to everyone (list view, flip view, the phone app, separator sheets, the audit pack). Admins only. Every
// save and every reset goes in the audit log, with the order before and after.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, HttpError } from './util.js';
import { readLayout, saveLayout, resetLayout, LayoutError } from '../lib/binderLayout.js';

const Ids = z.array(z.number().int().positive()).max(2000);
const Body = z.object({ sections: Ids, items: z.record(z.string().regex(/^\d+$/), Ids) });

export async function layoutRoutes(app: FastifyInstance) {
  const { db } = app.ctx;
  const g = guard(app.ctx);

  app.get('/binder-layout', async (req) => { g.allow(req, 'training.manage'); return readLayout(db); });

  app.put('/binder-layout', async (req) => {
    g.allow(req, 'training.manage');
    const b = Body.parse(req.body);
    try {
      const diff = saveLayout(db, b);
      if (diff.sectionOrder || diff.itemOrder.length) g.log(req, 'binder.layout_changed', 'layout', 'binder', diff);
      return { ok: true, changed: !!diff.sectionOrder || diff.itemOrder.length > 0, layout: readLayout(db) };
    } catch (e) {
      if (e instanceof LayoutError) throw new HttpError(e.status, e.message);
      throw e;
    }
  });

  app.post('/binder-layout/reset', async (req) => {
    g.allow(req, 'training.manage');
    const before = readLayout(db);
    resetLayout(db);
    if (before.custom) g.log(req, 'binder.layout_reset', 'layout', 'binder');
    return { ok: true, layout: readLayout(db) };
  });
}
