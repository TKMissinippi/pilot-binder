// The signed-in person's own phone features: Web Push sign-up, test push, "mark all read", and what they
// have sent for approval. Used by the pilot phone app (/pilot/); works for any role.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, HttpError } from './util.js';
import { nowIso } from '../db/db.js';
import type { Push } from '../lib/push.js';
import { needsSender, sentBy } from '../lib/sent.js';

// The push services browsers use (Chrome, Edge, Firefox, Safari and iOS). Anything else is refused, so a
// signed-in person cannot make the server send requests to an address of their choosing, such as one inside
// the company network.
export const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
export function isPushService(u: string): boolean {
  let url: URL;
  try { url = new URL(u); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

const Subscription = z.object({
  endpoint: z.string().url().max(1000).refine(isPushService, 'That is not a browser push service address.'),
  keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }),
});

export async function meRoutes(app: FastifyInstance) {
  const { db } = app.ctx;
  const g = guard(app.ctx);
  const push = app.push; // made in buildApp, so tests can reach it as app.push

  // Deliver reminders to phones once a minute (not under tests: they call push.sweep() themselves).
  let timer: NodeJS.Timeout | null = null;
  app.addHook('onReady', async () => {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    timer = setInterval(() => { push.sweep().catch((e) => app.log.error(e, 'push sweep failed')); }, 60_000);
    timer.unref();
  });
  app.addHook('onClose', async () => { if (timer) clearInterval(timer); });

  const me = (req: Parameters<typeof g.allow>[0]) => {
    if (!req.actor) throw new HttpError(401, 'Please sign in.');
    return req.actor;
  };

  app.get('/my/push/key', async (req) => { me(req); return { publicKey: push.publicKey() }; });

  app.post('/my/push', async (req) => {
    const a = me(req);
    const b = Subscription.parse(req.body);
    push.subscribe(a.id, b, req.headers['user-agent']);
    g.log(req, 'push.subscribed', 'user', a.id, { phones: push.count(a.id) });
    return { ok: true };
  });

  app.delete('/my/push', async (req) => {
    const a = me(req);
    const b = z.object({ endpoint: z.string().max(1000) }).parse(req.body);
    const n = push.unsubscribe(a.id, b.endpoint);
    if (n) g.log(req, 'push.unsubscribed', 'user', a.id, { phones: push.count(a.id) });
    return { ok: true };
  });

  app.post('/my/push/test', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req) => {
    const a = me(req);
    const sent = await push.sendTo(a.id, { title: 'Notifications are on', body: 'You will get reminders here before anything in your binder expires.', tag: 'test' });
    g.log(req, 'push.test', 'user', a.id, { phones: sent });
    return { sent };
  });

  app.post('/my/notifications/read-all', async (req) => {
    const a = me(req);
    // With ids, only those (the tab that is open in the office app); without, all of them (the phone app).
    const { ids } = z.object({ ids: z.array(z.number().int()).max(500).optional() }).parse(req.body ?? {});
    const n = db.prepare(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND channel = 'app' AND read_at IS NULL ${ids ? 'AND id IN (SELECT value FROM json_each(?))' : ''}`)
      .run(nowIso(), a.id, ...(ids ? [JSON.stringify(ids)] : [])).changes;
    return { ok: true, marked: n };
  });

  // What the pilot has sent and what happened to it (approved, or rejected with the reason). No documents. Part of
  // how current they are, so it stays when pilots see only that (Admin settings).
  app.get('/my/submissions', async (req) => {
    const pilotId = req.actor?.pilotId ?? -1;
    g.allow(req, 'pilot.view', { pilotId });
    return db.prepare(`SELECT r.id, r.item_id AS itemId, i.name AS item, r.status, r.completed_on AS completedOn, r.expires_on AS expiresOn,
        r.created_at AS sentAt, r.decided_at AS decidedAt, r.decision_note AS decisionNote
      FROM records r JOIN training_items i ON i.id = r.item_id
      WHERE r.pilot_id = ? AND r.entered_by = ? ORDER BY r.id DESC LIMIT 30`).all(pilotId, req.actor!.id);
  });

  // Sent for approval (lib/sent.ts): everything this person sent for someone else to check, on any binder, and
  // what came of it. The pilot app asks for its own binder only (?own=1); the office app lists the lot.
  app.get('/my/sent', async (req) => {
    const a = me(req);
    const q = z.object({ own: z.string().optional() }).parse(req.query);
    const entries = sentBy(db, a.id, a.pilotId ?? null, { ownOnly: q.own === '1' });
    return { entries, needsYou: needsSender(entries), waiting: entries.filter((e) => e.result === 'waiting').length };
  });
}

declare module 'fastify' {
  interface FastifyInstance { push: Push }
}
