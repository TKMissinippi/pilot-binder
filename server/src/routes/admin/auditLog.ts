// The audit log and its tamper check.
import type { FastifyInstance } from 'fastify';
import { auditSentence, detailLines, type AuditRow } from '../../lib/auditText.js';
import { z } from 'zod';
import { guard, HttpError } from '../util.js';
import { auditIntegrity } from '../../lib/auditCheck.js';
import { lostSealRange, signOffLostSeals } from '../../security/audit.js';
import argon2 from 'argon2';
import { decryptText } from '../../security/crypto.js';
import { verifyTotp } from '../../security/totp.js';
import { confirmer } from './shared.js';

export async function auditLogRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);
  const confirmWith = confirmer(ctx);

  // ---------- Audit log ----------
  app.get('/audit', async (req) => {
    g.allow(req, 'audit.view');
    const q = z.object({ before: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).default(100), action: z.string().max(200).optional(), entity: z.string().max(40).optional(), entityId: z.string().max(40).optional(), pilotId: z.coerce.number().int().positive().optional() }).parse(req.query);
    const where: string[] = []; const args: unknown[] = [];
    if (q.before) { where.push('id < ?'); args.push(q.before); }
    // One start of an action name ("record."), or several with commas: the log's filters take in more than one kind.
    const starts = (q.action ?? '').split(',').filter(Boolean);
    if (starts.length) { where.push(`(${starts.map(() => 'action LIKE ?').join(' OR ')})`); args.push(...starts.map((s) => `${s}%`)); }
    if (q.entity) { where.push('entity = ?'); args.push(q.entity); }
    if (q.entityId) { where.push('entity_id = ?'); args.push(q.entityId); }
    // One pilot's history (their binder page): changes to the pilot, and anything that names them (records, forms).
    if (q.pilotId) { where.push("((entity = 'pilot' AND entity_id = ?) OR (json_valid(detail) AND json_extract(detail, '$.pilotId') = ?))"); args.push(String(q.pilotId), q.pilotId); }
    const rows = db.prepare(`SELECT id, at, actor_label, action, entity, entity_id, detail, ip FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...args, q.limit) as AuditRow[];
    return rows.map((r) => ({ ...r, text: auditSentence(db, r), details: detailLines(r.detail) }));
  });
  app.get('/audit/verify', async (req) => {
    const a = g.allow(req, 'audit.view');
    const r = auditIntegrity(db, { backupDir: ctx.cfg.backupDir, dataDir: ctx.cfg.dataDir, key: ctx.key });
    // When the only problem is a lost audit key, an admin can sign it off (below): say so, and for which entries.
    if (r.ok || !a.roles.includes('admin')) return r;
    const lost = lostSealRange(db);
    return 'why' in lost ? r : { ...r, lostKey: { ...lost, confirmWith: confirmWith(a.id) } };
  });
  // The audit key that sealed entries up to N is lost (the log's hashes all check, and the newer entries are sealed
  // with the current key). An admin records that as a sealed entry of its own, with a reason; the tamper check then
  // still checks every hash and every later seal, and reports the earlier seals as lost, citing the sign-off.
  // Nothing earlier is changed. Confirmed with the admin's password or code, like a permanent delete.
  app.post('/audit/seals-lost', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (req) => {
    const a = g.allow(req, 'audit.view');
    if (!a.roles.includes('admin')) throw new HttpError(403, 'Only an admin can sign off a lost audit key.');
    const b = z.object({ why: z.string().trim().min(10, 'Say in a sentence what happened to the key.').max(1000), password: z.string().max(256).optional(), code: z.string().max(12).optional() }).parse(req.body ?? {});
    const how = confirmWith(a.id);
    const me = db.prepare('SELECT password_hash, totp_secret_enc FROM users WHERE id = ?').get(a.id) as { password_hash: string | null; totp_secret_enc: string | null };
    let ok = false;
    if (how === 'password') ok = !!b.password && await argon2.verify(me.password_hash!, b.password).catch(() => false);
    else if (how === 'code') ok = !!b.code && verifyTotp(decryptText(key, me.totp_secret_enc!), b.code.replace(/\s/g, ''));
    else throw new HttpError(400, 'Your account has no password or authenticator code to confirm with. Set up two-step sign-in first.');
    if (!ok) {
      g.log(req, 'audit.seals_lost_not_confirmed', 'audit_log', undefined, { via: how });
      throw new HttpError(403, how === 'password' ? 'That password is not right. Nothing was signed off.' : 'That code is not right. Nothing was signed off.');
    }
    const r = signOffLostSeals(db, { actorId: a.id, actorLabel: a.name, ip: req.ip }, b.why);
    if ('why' in r) throw new HttpError(409, r.why);
    return { ok: true, ...r };
  });
}
