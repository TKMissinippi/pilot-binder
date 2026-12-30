// Removing a person: archive, or permanently delete (lib/removal.ts).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError } from '../util.js';
import argon2 from 'argon2';
import { decryptText } from '../../security/crypto.js';
import { verifyTotp } from '../../security/totp.js';
import { removalCheck, deleteNow, eraseNow, removeErasedFiles, type Person } from '../../lib/removal.js';
import { confirmer } from './shared.js';

export async function removalRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);
  const confirmWith = confirmer(ctx);

  // ---------- Remove a person: archive, or permanently delete (lib/removal.ts) ----------
  // Archive is the existing offboarding (pilots) or turning the account off (staff). Permanent delete is for admins
  // only, and they confirm it with their own password, or their authenticator code when they sign in with Microsoft.

  const adminOnly = (req: any) => {
    const a = g.allow(req, 'users.manage');
    if (!a.roles.includes('admin')) throw new HttpError(403, 'Only an admin can permanently delete someone.');
    return a;
  };
  const personOf = (req: any, kind: 'user' | 'pilot'): Person => (kind === 'user' ? { userId: idParam(req), pilotId: null } : { userId: null, pilotId: idParam(req) });
  for (const kind of ['user', 'pilot'] as const) {
    app.get(`/${kind}s/:id/removal`, async (req) => {
      const a = adminOnly(req);
      const c = removalCheck(db, personOf(req, kind), a.id);
      if (!c) throw new HttpError(404, kind === 'user' ? 'No such user' : 'No such pilot');
      return { ...c, confirmWith: confirmWith(a.id) };
    });
    app.post(`/${kind}s/:id/delete`, { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (req) => {
      const a = adminOnly(req);
      const b = z.object({ password: z.string().max(256).optional(), code: z.string().max(12).optional() }).parse(req.body ?? {});
      const person = personOf(req, kind);
      if (!removalCheck(db, person, a.id)) throw new HttpError(404, kind === 'user' ? 'No such user' : 'No such pilot');
      // Confirm it is really the admin at the keyboard, before anything is changed.
      const how = confirmWith(a.id);
      const me = db.prepare('SELECT password_hash, totp_secret_enc FROM users WHERE id = ?').get(a.id) as { password_hash: string | null; totp_secret_enc: string | null };
      let ok = false;
      if (how === 'password') ok = !!b.password && await argon2.verify(me.password_hash!, b.password).catch(() => false);
      else if (how === 'code') ok = !!b.code && verifyTotp(decryptText(key, me.totp_secret_enc!), b.code.replace(/\s/g, ''));
      else throw new HttpError(400, 'Your account has no password or authenticator code to confirm with. Set up two-step sign-in first.');
      if (!ok) {
        g.log(req, 'person.delete_not_confirmed', kind, idParam(req), { via: how });
        throw new HttpError(403, how === 'password' ? 'That password is not right. Nothing was deleted.' : 'That code is not right. Nothing was deleted.');
      }
      // Checked again after the wait: something may have been filed meanwhile.
      const c = removalCheck(db, person, a.id)!;
      if (c.mode === 'refused' || c.mode === 'wait') throw new HttpError(409, c.why);
      const detail = { name: c.name, userId: c.userId, pilotId: c.pilotId, how: c.mode === 'delete' ? 'nothing on file' : 'after the keeping period', onFile: c.onFile, confirmedWith: how };
      const entity = c.pilotId != null ? 'pilot' : 'user';
      const entityId = c.pilotId ?? c.userId!;
      db.transaction(() => {
        if (c.mode === 'delete') deleteNow(db, c); else eraseNow(db, key, c);
        g.log(req, c.mode === 'delete' ? 'person.deleted' : 'person.erased', entity, entityId, detail); // saved with the change
      })();
      let files = { removed: 0, failed: 0 };
      if (c.mode === 'erase' && c.pilotId != null) {
        try { files = await removeErasedFiles(db, ctx.docs, c.pilotId); } catch (e) { req.log.warn(e, 'removing erased files failed; the storage check tries again'); }
      }
      return { ok: true, mode: c.mode, filesRemoved: files.removed, filesLeft: files.failed };
    });
  }
}
