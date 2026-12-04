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

export const idParam = (req: FastifyRequest) => {
  const id = Number((req.params as { id?: string }).id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Bad id');
  return id;
};
export { HttpError };
