// Users: who has an account, what access each holds, invites, password resets and sign-out.
import { accountReadyEmail, microsoftOnly } from '../../lib/invites.js';
import { heldBack, heldWhy } from '../../lib/mailer.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, changesBetween, realDate } from '../util.js';
import { today } from '../../rules/dates.js';
import { issueLink, revokeAllSessions, releaseExpiredLocks } from '../../security/auth.js';
import { loadTagGraph, pilotEffectiveTags, positionsOf } from '../../lib/tags.js';
import { FLEETS } from '../../lib/sections.js';
import { accessOf, setAccess, fleetChoices, type Access } from '../../security/access.js';
import { makeActor, primaryRole, ROLE_RANK } from '../../security/permissions.js';

const Role = z.enum(['admin', 'chief_pilot', 'training_captain', 'pilot', 'auditor']);
type Role = z.infer<typeof Role>;
const Fleet = z.enum(FLEETS).nullable().optional();
const isoDate = realDate();

export async function userRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, cfg } = ctx;
  const g = guard(ctx);

  // ---------- Users and access ----------
  app.get('/users', async (req) => {
    g.allow(req, 'users.manage');
    releaseExpiredLocks(db); // a lock lasts 15 minutes, so the list never shows one that has already run out
    const rows = db.prepare(`SELECT u.id, u.email, u.name, u.status, u.totp_enabled, u.access_expires_at, u.last_login_at, u.invite_expires_at, u.password_hash IS NOT NULL AS has_password, u.entra_oid IS NOT NULL AS microsoft, p.id AS pilot_id, p.status AS pilot_status
      FROM users u LEFT JOIN pilots p ON p.user_id = u.id WHERE u.erased_at IS NULL ORDER BY u.name`).all() as any[];
    const graph = loadTagGraph(db);
    return rows.map(({ pilot_status, ...u }) => {
      const acc = accessOf(db, u.id);
      const actor = makeActor({ id: u.id, name: u.name, ...acc, pilotId: u.pilot_id });
      return {
        ...u, role: actor.role, roles: actor.roles, fleets: actor.fleets, fleet: actor.fleets[0] ?? null, pilot_offboarded: pilot_status === 'offboarded' ? 1 : 0,
        // What a pilot flies, from their tags: changed in their binder, where it also changes what training they need.
        positions: u.pilot_id != null && pilot_status === 'active' ? positionsOf(graph, pilotEffectiveTags(db, u.pilot_id, graph)).map((t) => t.name).sort() : [],
      };
    });
  });
  /** The aircraft a training captain can be given. */
  app.get('/users/access-options', async (req) => {
    g.allow(req, 'users.manage');
    return { fleets: fleetChoices(db) };
  });

  /** What an account will hold after a change, or why that combination is refused. `roles` is every role wanted
   *  (the older single `role` and `fleet` still work and mean exactly that one). */
  function resolveAccess(want: { roles?: Role[]; role?: Role; fleets?: string[]; fleet?: string | null }, now: Access, hasBinder: boolean): Access {
    const asked = want.roles ?? (want.role ? [want.role] : null);
    if (asked?.includes('pilot') && !hasBinder) throw new HttpError(400, 'Pilots are added from Binders with Onboard staff, so their binder is made at the same time.');
    let roles: Role[] = asked ? [...new Set(asked.filter((r) => r !== 'pilot'))] : now.roles.filter((r) => r !== 'pilot');
    if (roles.includes('auditor') && (roles.length > 1 || hasBinder)) throw new HttpError(400, 'An auditor only reads, for a set time, so auditor access cannot be combined with anything else. Invite them as a separate auditor account.');
    if (!roles.length) {
      if (!hasBinder) throw new HttpError(400, 'Everyone needs at least one kind of access. To take it all away, turn the account off.');
      roles = ['pilot'];
    }
    let fleets: string[] = [];
    if (roles.includes('training_captain')) {
      fleets = [...new Set(want.fleets ?? (want.fleet !== undefined ? (want.fleet ? [want.fleet] : []) : now.fleets))];
      if (!fleets.length) throw new HttpError(400, 'A training captain needs a fleet: choose at least one aircraft.');
      const known = new Set<string>([...FLEETS, ...fleetChoices(db)]);
      const odd = fleets.find((f) => !known.has(f));
      if (odd) throw new HttpError(400, `${odd} is not one of your aircraft.`);
    }
    return { roles: ROLE_RANK.filter((r) => roles.includes(r)), fleets };
  }
  const sameAccess = (x: Access, y: Access) => x.roles.join() === y.roles.join() && [...x.fleets].sort().join() === [...y.fleets].sort().join();

  const inviteLink = (token: string) => `${cfg.publicUrl.replace(/\/$/, '')}/welcome#${token}`;
  /** Emails a sign-in link. Says honestly whether it was delivered: if not, the admin is shown the link to pass on. */
  async function sendLink(email: string, name: string, link: string, kind: 'invite' | 'reset'): Promise<{ emailed: boolean; why?: string; link: string }> {
    const ready = kind === 'invite' ? accountReadyEmail(cfg, { name, email, link, pilot: false }) : null;
    if (ready) link = ready.link;
    if (!ctx.mailer.enabled) return { emailed: false, why: 'Email is not set up', link };
    const subject = kind === 'invite' ? 'Your Missinippi Airways Portal account' : 'Reset your portal password';
    const body = ready ? ready.text
      : `Hello ${name},\n\nUse this link within 24 hours to set a new password:\n${link}\n\nIf you did not ask for this, tell your administrator.`;
    try { await ctx.mailer.send(email, subject, body); } catch (e) { return { emailed: false, why: `The email could not be sent (${(e as Error).message})`, link }; }
    if (heldBack(ctx.mailer, email)) return { emailed: false, why: heldWhy(ctx.mailer), link };
    return { emailed: true, link };
  }

  const AccessBody = { role: Role.optional(), roles: z.array(Role).max(5).optional(), fleet: Fleet, fleets: z.array(z.string().max(20)).max(20).optional() };
  app.post('/users', async (req) => {
    g.allow(req, 'users.manage');
    const b = z.object({ email: z.string().email().max(200), name: z.string().trim().min(1, 'Write their name.').max(120), ...AccessBody, accessExpiresAt: isoDate.nullable().optional() }).parse(req.body);
    if (!b.role && !b.roles?.length) throw new HttpError(400, 'Choose what access they get.');
    const acc = resolveAccess(b, { roles: [], fleets: [] }, false);
    const auditor = acc.roles.includes('auditor');
    if (auditor && !b.accessExpiresAt) throw new HttpError(400, 'Auditor access needs an end date.');
    if (auditor && b.accessExpiresAt! < today()) throw new HttpError(400, 'That end date has already passed.');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(b.email)) throw new HttpError(409, 'Someone already uses that email.');
    const id = db.transaction(() => {
      const id = Number(db.prepare('INSERT INTO users (email, name, role, access_expires_at) VALUES (?,?,?,?)')
        .run(b.email, b.name, primaryRole(acc.roles), b.accessExpiresAt ? `${b.accessExpiresAt}T23:59:59.000Z` : null).lastInsertRowid);
      setAccess(db, id, acc.roles, acc.fleets);
      return id;
    })();
    const link = inviteLink(issueLink(db, id, 'invite'));
    // `role: 'admin'` is what the security alert looks for (lib/securityAlerts.ts).
    g.log(req, 'user.invited', 'user', id, { role: acc.roles.includes('admin') ? 'admin' : acc.roles[0], roles: acc.roles, fleets: acc.fleets, fleet: acc.fleets[0] });
    const s = await sendLink(b.email, b.name, link, 'invite');
    return { id, link: s.emailed ? undefined : s.link, emailed: s.emailed, why: s.why };
  });

  app.patch('/users/:id', async (req) => {
    const a = g.allow(req, 'users.manage');
    const id = idParam(req);
    const b = z.object({ name: z.string().trim().min(1, 'Write their name.').max(120).optional(), ...AccessBody, status: z.enum(['active', 'disabled']).optional(), accessExpiresAt: isoDate.nullable().optional() }).parse(req.body);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as any;
    if (!u) throw new HttpError(404, 'No such user');
    const before = accessOf(db, id);
    const hasBinder = !!db.prepare('SELECT 1 FROM pilots WHERE user_id = ?').get(id);
    const after = resolveAccess(b, before, hasBinder);
    const wasAdmin = before.roles.includes('admin'); const staysAdmin = after.roles.includes('admin');
    if (id === a.id && (!staysAdmin || b.status === 'disabled')) throw new HttpError(400, 'You cannot remove your own admin access.');
    if (wasAdmin && (!staysAdmin || b.status === 'disabled')) {
      const admins = (db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND status = 'active'").get() as { n: number }).n;
      if (admins <= 1) throw new HttpError(400, 'There must always be at least one active admin.');
    }
    const changed = !sameAccess(before, after);
    const auditor = after.roles.includes('auditor');
    // An end date belongs to auditor access only: it must not cut off someone who has since been given a staff role.
    const ends = !auditor ? null : b.accessExpiresAt === undefined ? u.access_expires_at : b.accessExpiresAt ? `${b.accessExpiresAt}T23:59:59.000Z` : null;
    db.transaction(() => {
      db.prepare('UPDATE users SET name = ?, status = CASE WHEN ? IS NULL THEN status WHEN status = \'invited\' AND ? = \'active\' THEN status ELSE ? END, access_expires_at = ? WHERE id = ?')
        .run(b.name ?? u.name, b.status ?? null, b.status ?? null, b.status ?? null, ends, id);
      if (changed) setAccess(db, id, after.roles, after.fleets);
    })();
    // Takes effect immediately. (An admin adding to their own access stays signed in: they cannot lower it.)
    const signedOut = b.status === 'disabled' || (changed && id !== a.id);
    if (signedOut) revokeAllSessions(db, id);
    // `role: 'admin'` only when admin access was newly given: the security alert looks for it (lib/securityAlerts.ts).
    const { role: _r, fleet: _f, roles: _rs, fleets: _fs, ...rest } = b;
    const v = db.prepare('SELECT name, status, access_expires_at FROM users WHERE id = ?').get(id) as any;
    const fieldChanges = changesBetween({ name: u.name, status: u.status, accessExpiresAt: u.access_expires_at }, { name: v.name, status: v.status, accessExpiresAt: v.access_expires_at });
    g.log(req, 'user.updated', 'user', id, { ...(changed ? { ...rest, ...(staysAdmin && !wasAdmin ? { role: 'admin' } : {}), access: { before, after } } : rest), changes: fieldChanges });
    return { ok: true, signedOut };
  });

  app.post('/users/:id/reset-password', async (req) => {
    g.allow(req, 'users.manage');
    const id = idParam(req);
    const u = db.prepare('SELECT email, name FROM users WHERE id = ?').get(id) as any;
    if (!u) throw new HttpError(404, 'No such user');
    if (microsoftOnly(cfg)) throw new HttpError(400, 'Everyone signs in with their company Microsoft account, so there is no binder password to reset. Their Microsoft password is reset by IT (or at aka.ms/sspr).');
    const link = `${cfg.publicUrl.replace(/\/$/, '')}/welcome#${issueLink(db, id, 'reset')}`;
    revokeAllSessions(db, id);
    g.log(req, 'user.password_reset_issued', 'user', id);
    const s = await sendLink(u.email, u.name, link, 'reset');
    return { link: s.emailed ? undefined : link, emailed: s.emailed, why: s.why };
  });

  app.post('/users/:id/reset-two-step', async (req) => {
    g.allow(req, 'users.manage');
    const id = idParam(req);
    db.prepare('UPDATE users SET totp_secret_enc = NULL, totp_enabled = 0 WHERE id = ?').run(id);
    revokeAllSessions(db, id);
    g.log(req, 'user.two_step_reset', 'user', id);
    return { ok: true };
  });

  app.post('/users/:id/unlock', async (req) => {
    g.allow(req, 'users.manage');
    const id = idParam(req);
    db.prepare("UPDATE users SET status = 'active', failed_attempts = 0 WHERE id = ? AND status = 'locked'").run(id);
    g.log(req, 'user.unlocked', 'user', id);
    return { ok: true };
  });

  // A new sign-in email. The person keeps their password, two-step, binder and history (everything hangs on their
  // account, not the address). Their other sessions end, a Microsoft link is dropped so the next Microsoft sign-in
  // links the account at the new address, and the old address is told, in case it was not them.
  app.post('/users/:id/email', async (req) => {
    const a = g.allow(req, 'users.manage');
    const id = idParam(req);
    const email = z.string().trim().toLowerCase().email().max(200).parse((req.body as any)?.email);
    const u = db.prepare('SELECT id, email, name, erased_at FROM users WHERE id = ?').get(id) as { id: number; email: string; name: string; erased_at: string | null } | undefined;
    if (!u || u.erased_at) throw new HttpError(404, 'No such user');
    if (u.email.toLowerCase() === email) return { ok: true, changed: false };
    if (db.prepare('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(email, id)) throw new HttpError(409, 'Someone else already signs in with that email.');
    db.prepare('UPDATE users SET email = ?, entra_oid = NULL WHERE id = ?').run(email, id);
    if (id !== a.id) revokeAllSessions(db, id);
    g.log(req, 'user.email_changed', 'user', id, { changes: changesBetween({ email: u.email }, { email }) });
    if (ctx.mailer.enabled) {
      const body = `Hello ${u.name},\n\nThe email you sign in to the portal with was changed from ${u.email} to ${email}. Sign in with the new address from now on; your password stays the same.\n\nIf you did not expect this, tell your administrator.`;
      for (const to of [u.email, email]) await ctx.mailer.send(to, 'Your portal sign-in email changed', body).catch(() => {});
    }
    return { ok: true, changed: true, signedOut: id !== a.id };
  });

  app.post('/users/:id/sign-out-everywhere', async (req) => {
    g.allow(req, 'users.manage');
    const id = idParam(req);
    revokeAllSessions(db, id);
    g.log(req, 'user.sessions_revoked', 'user', id);
    return { ok: true };
  });
}
