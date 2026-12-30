// Admin tools > Updates (lib/updates.ts): see the newest version and what changed, and install it now or tonight.
// The app only asks; the updater on the server (deploy/windows/update.ps1) does the work.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, HttpError } from './util.js';
import { VERSION } from '../version.js';
import { audit } from '../security/audit.js';
import { getJson } from '../lib/backupRun.js';
import { cancelRequest, isNewer, readUpdates, requestCheck, requestInstall, VERSION_RE } from '../lib/updates.js';

const BUSY = new Set(['downloading', 'installing']);

export async function updateRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db } = ctx;
  const g = guard(ctx);
  const dataDir = ctx.cfg.dataDir;

  /** Put the updater's result in the audit log once (it cannot write there itself: it is not the app). */
  function logFinished(s: ReturnType<typeof readUpdates>['status']) {
    if (!s?.finishedAt || !s.version || !['done', 'rolledback', 'failed'].includes(s.state)) return;
    if (getJson<string>(db, 'update.logged') === s.finishedAt) return;
    const action = s.state === 'done' ? 'update.installed' : s.state === 'rolledback' ? 'update.rolledback' : 'update.failed';
    audit(db, { actorId: null, actorLabel: 'The updater', action, entity: 'version', entityId: s.version, detail: { from: s.from, message: s.message, requestedBy: s.requestedBy, finishedAt: s.finishedAt } });
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('update.logged', JSON.stringify(s.finishedAt));
  }

  app.get('/updates', async (req) => {
    g.allow(req, 'settings.manage');
    const u = readUpdates(dataDir);
    logFinished(u.status);
    const latest = u.available?.latest ?? null;
    return {
      installed: VERSION,
      hosted: !!ctx.cfg.beta,
      present: u.present,
      available: u.available,
      newer: !!latest && isNewer(latest.version, VERSION),
      status: u.status,
      request: u.request,
      checkAsked: u.checkAsked,
    };
  });

  app.post('/updates/install', async (req) => {
    const a = g.allow(req, 'settings.manage');
    const b = z.object({ version: z.string().regex(VERSION_RE), when: z.enum(['now', 'tonight']) }).strict().parse(req.body ?? {});
    const u = readUpdates(dataDir);
    if (!u.present) throw new HttpError(409, 'This server has no updater. IT installs new versions here.');
    if (u.available?.installBlocked) throw new HttpError(409, u.available.installBlocked);
    if (u.status && BUSY.has(u.status.state)) throw new HttpError(409, `An update to ${u.status.version} is already under way.`);
    if (u.available?.latest?.version !== b.version) throw new HttpError(409, `Version ${b.version} is not the newest published version. Check again.`);
    if (!isNewer(b.version, VERSION)) throw new HttpError(409, `Version ${VERSION} is installed, which is not older than ${b.version}.`);
    requestInstall(dataDir, { version: b.version, when: b.when, requestedBy: a.name, requestedAt: new Date().toISOString() });
    g.log(req, 'update.requested', 'version', b.version, { when: b.when, from: VERSION });
    return { ok: true };
  });

  app.delete('/updates/request', async (req) => {
    g.allow(req, 'settings.manage');
    const u = readUpdates(dataDir);
    if (!u.request) return { ok: true };
    if (u.status && BUSY.has(u.status.state)) throw new HttpError(409, 'The update has already started and cannot be stopped now.');
    cancelRequest(dataDir);
    g.log(req, 'update.cancelled', 'version', u.request.version);
    return { ok: true };
  });

  app.post('/updates/check', async (req) => {
    const a = g.allow(req, 'settings.manage');
    if (!readUpdates(dataDir).present) throw new HttpError(409, 'This server has no updater.');
    requestCheck(dataDir, a.name);
    return { ok: true };
  });
}
