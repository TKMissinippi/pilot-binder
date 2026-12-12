// Admin tools > Training setup: export everything configured about training as one file, and take such a file in
// (lib/setupBundle.ts). Admins only: it needs both "settings" and "training" rights. Every import goes in the audit log.
import type { FastifyInstance } from 'fastify';
import { guard, HttpError } from './util.js';
import { exportBundle, importBundle, bundleSummary } from '../lib/setupBundle.js';
import { movablePeople, exportMove, importMove, moveSummary } from '../lib/moveBundle.js';
import { z } from 'zod';
import { ZodError } from 'zod';
import { VERSION } from '../version.js';

const LIMIT = 40 * 1024 * 1024; // form PDFs travel inside the file
const MOVE_LIMIT = 400 * 1024 * 1024; // and in a move file, the people's documents too

export async function trainingSetupRoutes(app: FastifyInstance) {
  const { db, key, cfg } = app.ctx;
  const g = guard(app.ctx);
  const allow = (req: any) => { g.allow(req, 'training.manage'); return g.allow(req, 'settings.manage'); };
  const parse = <T>(f: () => T): T => {
    try { return f(); } catch (e) {
      if (e instanceof ZodError || (e instanceof SyntaxError)) throw new HttpError(400, 'This is not a file from PTR\'s Training setup.');
      throw e;
    }
  };

  app.get('/training-setup/export', async (req, reply) => {
    allow(req);
    const b = exportBundle(db, key, `${cfg.publicUrl} (version ${VERSION})`);
    g.log(req, 'training_setup.exported', 'settings', 'training-setup', bundleSummary(b));
    const day = b.exportedAt.slice(0, 10);
    reply.header('content-type', 'application/json; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="training-setup-${day}.json"`);
    reply.header('cache-control', 'no-store');
    return JSON.stringify(b, null, 1);
  });

  app.post('/training-setup/preview', { bodyLimit: LIMIT }, async (req) => {
    const a = allow(req);
    const summary = parse(() => bundleSummary(req.body));
    const result = parse(() => importBundle(db, key, req.body, { by: a.id, dryRun: true }));
    return { summary, result };
  });

  app.post('/training-setup/import', { bodyLimit: LIMIT }, async (req) => {
    const a = allow(req);
    const summary = parse(() => bundleSummary(req.body));
    const result = parse(() => importBundle(db, key, req.body, { by: a.id }));
    g.log(req, 'training_setup.imported', 'settings', 'training-setup', { file: summary, ...result });
    return { summary, result };
  });

  // ---------- Move to the real server: the training setup, the people ticked and the AeroStudies choices ----------
  app.get('/training-setup/people', async (req) => {
    allow(req);
    return movablePeople(db);
  });

  app.post('/training-setup/move-export', async (req, reply) => {
    allow(req);
    const b = z.object({ userIds: z.array(z.number().int()).max(1000) }).parse(req.body);
    const m = await exportMove(db, key, app.ctx.docs, b.userIds, `${cfg.publicUrl} (version ${VERSION})`);
    g.log(req, 'move.exported', 'settings', 'move', { people: m.people?.map((p) => p.email), aerostudies: !!m.aerostudies });
    reply.header('content-type', 'application/json; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="move-to-server-${m.exportedAt.slice(0, 10)}.json"`);
    reply.header('cache-control', 'no-store');
    return JSON.stringify(m);
  });

  app.post('/training-setup/move-preview', { bodyLimit: MOVE_LIMIT }, async (req) => {
    const a = allow(req);
    const summary = parse(() => moveSummary(req.body));
    const result = parse(() => importMove(db, key, app.ctx.docs, req.body, { by: a.id, dryRun: true }));
    return { summary, result };
  });

  app.post('/training-setup/move-import', { bodyLimit: MOVE_LIMIT }, async (req) => {
    const a = allow(req);
    const summary = parse(() => moveSummary(req.body));
    const result = parse(() => importMove(db, key, app.ctx.docs, req.body, { by: a.id }));
    g.log(req, 'move.imported', 'settings', 'move', { file: summary, people: result.people, aerostudies: result.aerostudies, skipped: result.skipped });
    void app.ctx.docs.flushPending().catch(() => {}); // the documents go to their store now, not at the next 5-minute run
    return { summary, result };
  });
}
