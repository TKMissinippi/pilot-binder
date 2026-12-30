// Rate limits that tell people apart.
//
// A whole crew room, a base's Wi-Fi or an office shares one public address, so limits counted per address
// turned people away at busy times: in the stress test (e2e/stress) only 10 of 61 people on one network could
// sign in within a minute, and the 600-a-minute cap for everything was shared by the whole room.
// So the counts are now:
//   signed in        per signed-in session (a person on one device), not per address
//   sign-in steps    per address AND account (10 a minute: one person retrying), plus a ceiling per address
//                    across every account (300 a minute) so one machine still cannot spray many accounts quickly.
//                    Wrong passwords are also counted per address and account over 15 minutes (security/auth.ts).
// The address is the visitor's real address as reported by the trusted proxy hop(s) only (PB_TRUST_PROXY).
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DB } from '../db/db.js';
import { getSession } from './auth.js';
import { sha256 } from './crypto.js';

export const SIGNIN_PER_ACCOUNT = 10;          // a minute, per address and account
export const AUTH_PER_ADDRESS = 300;           // a minute, per address, all sign-in steps together

/** Key for the general limit: the session when it is real (one person on one device), the address otherwise.
 *  A made-up cookie is not a session, so it gets no allowance of its own. */
export function personKey(db: DB, cookieName: string) {
  return (req: FastifyRequest) => {
    const token = req.cookies?.[cookieName];
    const sess = token ? getSession(db, token, { allowPartial: true, touch: false }) : null;
    return sess ? `session:${sess.id}` : `ip:${req.ip}`;
  };
}

/** Key for a sign-in step: address plus the account (email) or the half-finished sign-in it belongs to. */
export function signInKey(cookieName: string) {
  return (req: FastifyRequest) => {
    const email = (req.body as { email?: unknown } | undefined)?.email;
    if (typeof email === 'string') return `signin:${req.ip}:${email.trim().toLowerCase()}`;
    const token = req.cookies?.[cookieName] ?? (req.body as { token?: unknown } | undefined)?.token;
    return typeof token === 'string' && token ? `step:${req.ip}:${sha256(token).slice(0, 32)}` : `step:${req.ip}`;
  };
}

/** A fixed one-minute window per address for every sign-in step together. */
export function addressCeiling(max = AUTH_PER_ADDRESS, windowMs = 60_000) {
  const hits = new Map<string, { n: number; until: number }>();
  let sweep = Date.now() + windowMs;
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const now = Date.now();
    if (now > sweep) { for (const [k, v] of hits) if (v.until <= now) hits.delete(k); sweep = now + windowMs; }
    let h = hits.get(req.ip);
    if (!h || h.until <= now) hits.set(req.ip, (h = { n: 0, until: now + windowMs }));
    if (++h.n > max) {
      const wait = Math.ceil((h.until - now) / 1000);
      reply.header('retry-after', String(wait));
      return reply.code(429).send({ statusCode: 429, error: 'Too Many Requests', message: `Too many sign-in attempts from this network. Try again in ${wait > 120 ? `${Math.ceil(wait / 60)} minutes` : `${wait} seconds`}.` });
    }
  };
}
