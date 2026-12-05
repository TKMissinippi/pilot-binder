// Admin > Server health: the checks in health.ts, a test email, and the company logo the setup wizard saved.
import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard } from '../routes/util.js';
import { runHealthChecks } from './health.js';
import { sendTestEmail } from './mailtest.js';
import { getCompany, customLogo } from './routes.js';

export async function healthRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const g = guard(ctx);
  app.get('/admin/health', async (req) => {
    g.allow(req, 'settings.manage');
    const deep = (req.query as { deep?: string }).deep === '1';
    const checks = await runHealthChecks(ctx, { deep });
    if (deep) g.log(req, 'health.checked', undefined, undefined, { failed: checks.filter((c) => c.status === 'fail').map((c) => c.id) });
    return { at: new Date().toISOString(), deep, beta: !!ctx.cfg.beta, company: getCompany(ctx.db), checks };
  });
  app.post('/admin/health/mail-test', async (req) => {
    const a = g.allow(req, 'settings.manage');
    const { to } = z.object({ to: z.string().trim().email().optional() }).parse(req.body ?? {});
    const email = to ?? (ctx.db.prepare('SELECT email FROM users WHERE id = ?').get(a.id) as { email: string }).email;
    const t = await sendTestEmail(ctx.db, ctx.mailer, email, getCompany(ctx.db) ?? 'Pilot Binder');
    g.log(req, 'mail.test', undefined, undefined, { to: email, ok: t.ok });
    return t;
  });
}

/** The company logo from the setup wizard replaces the built-in one wherever the app shows it. */
export function serveCustomLogo(app: FastifyInstance, dataDir: string) {
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET' || req.url.split('?')[0] !== '/missinippi-logo.png') return;
    const f = customLogo(dataDir);
    if (!f) return;
    reply.header('cache-control', 'no-cache');
    return reply.type(f.endsWith('.png') ? 'image/png' : 'image/jpeg').send(fs.readFileSync(f));
  });
}
