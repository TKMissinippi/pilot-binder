import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import type { Action, Ctx, Actor } from '../security/permissions.js';
import { requireActor, HttpError } from '../app.js';
import { audit } from '../security/audit.js';

export function guard(ctx: AppContext) {
  return {
    /** Signed in + allowed, or a 401/403. Returns the actor. */
    allow(req: FastifyRequest, action: Action, c: Ctx = {}): Actor {
      const a = requireActor(req);
      ctx.policy.assert(a, action, c);
      return a;
    },
    log(req: FastifyRequest, action: string, entity?: string, entityId?: string | number, detail?: unknown) {
      const a = req.actor;
      audit(ctx.db, { actorId: a?.id ?? null, actorLabel: a?.name ?? 'anonymous', action, entity, entityId, detail, ip: req.ip });
    },
  };
}

/** What changed, field by field, for an audit entry: an auditor can see the old value as well as the new one
 *  ("months from 12 to 6"). Only the fields given in `after` are compared. */
export function changesBetween(before: Record<string, unknown>, after: Record<string, unknown>): { field: string; from: unknown; to: unknown }[] {
  const norm = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...v].sort() : v ?? null);
  return Object.keys(after).filter((k) => k in before && norm(before[k]) !== norm(after[k])).map((k) => ({ field: k, from: before[k] ?? null, to: after[k] ?? null }));
}

export const idParam = (req: FastifyRequest) => {
  const id = Number((req.params as { id?: string }).id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Bad id');
  return id;
};
export { HttpError };

/** A Content-Disposition header for any file name. Headers carry only plain ASCII, so names with accents or
 *  dashes ("Bélanger", "Medical — 2026") get an ASCII fallback plus the exact name in RFC 6266's filename*. */
export function contentDisposition(kind: 'inline' | 'attachment', name: string) {
  const ascii = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '') || 'document';
  const exact = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${exact}`;
}
