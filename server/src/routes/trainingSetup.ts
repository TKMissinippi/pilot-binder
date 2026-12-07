// Admin tools > Training setup: export everything configured about training as one file, and take such a file in
// (lib/setupBundle.ts). Admins only: it needs both "settings" and "training" rights. Every import goes in the audit log.
import type { FastifyInstance } from 'fastify';
import { guard, HttpError } from './util.js';
import { exportBundle, importBundle, bundleSummary } from '../lib/setupBundle.js';
import { ZodError } from 'zod';
import { VERSION } from '../version.js';

const LIMIT = 40 * 1024 * 1024; // form PDFs travel inside the file

export async function trainingSetupRoutes(app: FastifyInstance) {
  const { db, key, cfg } = app.ctx;
  const g = guard(app.ctx);
  const allow = (req: any) => { g.allow(req, 'training.manage'); return g.allow(req, 'settings.manage'); };
  const parse = <T>(f: () => T): T => {
    try { return f(); } catch (e) {
      if (e instanceof ZodError || (e instanceof SyntaxError)) throw new HttpError(400, 'This is not a training setup file from Pilot Binder.');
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
}
