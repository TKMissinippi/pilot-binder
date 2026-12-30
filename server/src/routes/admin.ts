// Admin-only areas: users and access, tags, training descriptors, settings, reminders, audit log, storage health.
import { computeExpiry, RuleError, type RuleKind } from '../rules/engine.js';
import { recalcRule } from '../lib/records.js';
import { columnsFor, getRule, listRules, paramsOf, ruleForColumns, setItemRule, syncItemsOfRule } from '../lib/validityRules.js';
import { listKinds } from '../lib/itemKinds.js';
import { accountReadyEmail, microsoftOnly } from '../lib/invites.js';
import { heldBack, heldWhy } from '../lib/mailer.js';
import type { FastifyInstance } from 'fastify';
import { auditSentence, detailLines, type AuditRow } from '../lib/auditText.js';
import { z } from 'zod';
import { guard, idParam, HttpError, changesBetween, realDate } from './util.js';
import { nowIso } from '../db/db.js';
import { today } from '../rules/dates.js';
import { issueLink, revokeAllSessions, releaseExpiredLocks } from '../security/auth.js';
import { auditIntegrity } from '../lib/auditCheck.js';
import { lostSealRange, signOffLostSeals } from '../security/audit.js';
import { keyFingerprint } from '../security/crypto.js';
import { getSettings, updateSettings, SettingsSchema } from '../lib/settings.js';
import { syncAllPilots, previewSync, itemTagIds } from '../lib/assignment.js';
import { DepartmentError, addDepartment, addJob, departmentsView, placeJob, removeDepartment, renameDepartment } from '../lib/departments.js';
import { loadTagGraph, pilotEffectiveTags, effectiveTags, wouldCycle, fleetOfCombined, singlePilotTags, positionsOf } from '../lib/tags.js';
import { recalcMedicals } from '../lib/records.js';
import { requirementsView, reviewChanges, saveChanges, RequirementsError } from '../lib/requirements.js';
import { ruleLabel, loadCatalog, defaultSuppliedBy } from '../lib/binder.js';
import { reconcile, openStorageIssues } from '../lib/reconcile.js';
import { copyRecords, lastRecordsCopy } from '../lib/recordsCopy.js';
import { SharePointStore } from '../storage/sharepoint.js';
import { previewReminders, previewByPerson, runReminders, emailLog, retryNotSent, buildSummaries } from '../lib/reminders.js';
import { brandForEmail } from '../lib/branding.js';
import { emailPreviewHtml } from '../lib/emailLayout.js';
import { FLEETS, SECTION_ORDER, ITEM_ORDER } from '../lib/sections.js';
import { accessOf, setAccess, fleetChoices, type Access } from '../security/access.js';
import { makeActor, primaryRole, ROLE_RANK } from '../security/permissions.js';
import { AREAS, LEVEL_ROLES, RULES, describeLevels, setLevels, levelReader, personLevels } from '../security/levels.js';
import { snapshotList, openSnapshot, compareWithSnapshot, restoreDeletedTag } from '../lib/recover.js';
import { dismissRestoreReport } from '../lib/afterRestore.js';
import path from 'node:path';
import argon2 from 'argon2';
import { decryptText } from '../security/crypto.js';
import { verifyTotp } from '../security/totp.js';
import { removalCheck, deleteNow, eraseNow, removeErasedFiles, type Person } from '../lib/removal.js';

const Role = z.enum(['admin', 'chief_pilot', 'training_captain', 'pilot', 'auditor']);
type Role = z.infer<typeof Role>;
const ROLE_LABELS: Record<Role, string> = { admin: 'Admin', chief_pilot: 'Chief Pilot', training_captain: 'Training Captain', pilot: 'Staff', auditor: 'Auditor' };
const Fleet = z.enum(FLEETS).nullable().optional();
const isoDate = realDate();

export async function adminRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, cfg, key } = ctx;
  const g = guard(ctx);
  const resync = (reason: string) => (getSettings(db).autoSync ? syncAllPilots(db, reason) : new Map());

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

  // ---------- Access levels: what each kind of access can do ----------
  app.get('/access-levels', async (req) => {
    g.allow(req, 'users.manage');
    const people = (role: Role) => (db.prepare("SELECT id FROM users WHERE status != 'disabled'").all() as { id: number }[])
      .filter((u) => (role === 'pilot' ? !!db.prepare("SELECT 1 FROM pilots WHERE user_id = ? AND status = 'active'").get(u.id) : accessOf(db, u.id).roles.includes(role))).length;
    const rules = describeLevels(db);
    return {
      areas: AREAS,
      roles: LEVEL_ROLES.map((role) => ({ role, people: people(role), choices: rules.filter((r) => r.byRole[role].choices.length > 0).length })),
      rules,
    };
  });
  app.put('/access-levels/:role', async (req) => {
    g.allow(req, 'users.manage');
    const role = Role.parse((req.params as { role: string }).role);
    const b = z.object({ values: z.record(z.string().max(40), z.string().max(40)) }).parse(req.body);
    let changes;
    try { changes = setLevels(db, role, b.values); } catch (e) { throw new HttpError(400, (e as Error).message); }
    if (changes.length) g.log(req, 'access.levels_changed', 'settings', 'access.levels', { role, roleLabel: ROLE_LABELS[role], changes });
    return { ok: true, changes };
  });

  /** Who can do what: every account, a row each, with what they can do under each access rule. For audits, and
   *  to check the access levels came out as meant. Read only: changes are made on Users and access. */
  app.get('/who-can-do-what', async (req) => {
    g.allow(req, 'users.manage');
    const level = levelReader(db);
    const rows = db.prepare(`SELECT u.id, u.name, u.email, u.status, u.access_expires_at, u.last_login_at, p.id AS pilot_id, p.status AS pilot_status
      FROM users u LEFT JOIN pilots p ON p.user_id = u.id WHERE u.erased_at IS NULL ORDER BY u.name`).all() as { id: number; name: string; email: string; status: string; access_expires_at: string | null; last_login_at: string | null; pilot_id: number | null; pilot_status: string | null }[];
    return {
      areas: AREAS,
      rules: RULES.map((r) => ({ key: r.key, area: r.area, label: r.label })),
      people: rows.map((u) => {
        // An offboarded pilot keeps their account row but no longer holds pilot access.
        const actor = makeActor({ id: u.id, name: u.name, ...accessOf(db, u.id), pilotId: u.pilot_status === 'active' ? u.pilot_id : null });
        const off = u.status === 'disabled' || (u.access_expires_at != null && u.access_expires_at < nowIso());
        return {
          id: u.id, name: u.name, email: u.email, status: u.status, accessEndsAt: u.access_expires_at, lastSignIn: u.last_login_at,
          roles: actor.roles, fleets: actor.fleets, active: !off && actor.roles.length > 0,
          can: Object.fromEntries(personLevels(level, actor.roles).map(({ key, ...c }) => [key, c])),
        };
      }),
    };
  });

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

  // ---------- Remove a person: archive, or permanently delete (lib/removal.ts) ----------
  // Archive is the existing offboarding (pilots) or turning the account off (staff). Permanent delete is for admins
  // only, and they confirm it with their own password, or their authenticator code when they sign in with Microsoft.
  const confirmWith = (userId: number): 'password' | 'code' | null => {
    const me = db.prepare('SELECT password_hash, totp_enabled, totp_secret_enc FROM users WHERE id = ?').get(userId) as { password_hash: string | null; totp_enabled: number; totp_secret_enc: string | null } | undefined;
    return me?.password_hash ? 'password' : me?.totp_enabled && me.totp_secret_enc ? 'code' : null;
  };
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

  // ---------- Sections, tags, training descriptors ----------
  app.get('/sections', async (req) => { g.allow(req, 'pilots.list'); return db.prepare(`SELECT * FROM sections s ORDER BY ${SECTION_ORDER()}`).all(); });

  app.get('/tags', async (req) => {
    g.allow(req, 'pilots.list');
    const graph = loadTagGraph(db);
    const pilots = db.prepare("SELECT id FROM pilots WHERE status = 'active'").all() as { id: number }[];
    const counts = new Map<number, number>();
    for (const p of pilots) for (const t of pilotEffectiveTags(db, p.id, graph)) counts.set(t, (counts.get(t) ?? 0) + 1);
    const items = db.prepare('SELECT tag_id, COUNT(*) n FROM (SELECT tag_id FROM item_any_tags UNION ALL SELECT tag_id FROM item_all_tags) GROUP BY tag_id').all() as { tag_id: number; n: number }[];
    const itemCount = new Map(items.map((r) => [r.tag_id, r.n]));
    return [...graph.tags.values()].sort((x, y) => (x.category ?? 'z').localeCompare(y.category ?? 'z') || x.name.localeCompare(y.name)).map((t) => ({
      ...t, components: graph.comps.get(t.id) ?? [], pilots: counts.get(t.id) ?? 0, items: itemCount.get(t.id) ?? 0,
      directly: (db.prepare("SELECT COUNT(*) n FROM pilot_tags pt JOIN pilots p ON p.id = pt.pilot_id WHERE pt.tag_id = ? AND p.status = 'active'").get(t.id) as { n: number }).n,
    }));
  });
  const TagBody = z.object({
    name: z.string().trim().min(1, 'Give the tag a name.').max(60), kind: z.enum(['independent', 'combined']).default('independent'),
    category: z.string().max(40).nullable().optional(), color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(), fleet: Fleet, singlePilotPax: z.boolean().optional(),
    components: z.array(z.number().int()).max(10).default([]),
  });
  function saveComponents(id: number, kind: string, components: number[]) {
    db.prepare('DELETE FROM tag_components WHERE tag_id = ?').run(id);
    if (kind !== 'combined') return;
    if (components.length < 2) throw new HttpError(400, 'A combined tag needs at least two tags to combine.');
    const graph = loadTagGraph(db);
    if (components.some((c) => !graph.tags.has(c))) throw new HttpError(400, 'Unknown tag in the combination.');
    if (wouldCycle(graph, id, components)) throw new HttpError(400, 'That combination would loop back on itself.');
    for (const c of new Set(components)) db.prepare('INSERT INTO tag_components (tag_id, component_id) VALUES (?, ?)').run(id, c);
    // A combined tag takes its fleet from its parts (e.g. BE20 + Captain -> BE20) unless one was set.
    const fleets = new Set(components.map((c) => fleetOfCombined(loadTagGraph(db), c)).filter(Boolean));
    if (fleets.size === 1) db.prepare('UPDATE tags SET fleet = COALESCE(fleet, ?) WHERE id = ?').run([...fleets][0], id);
  }
  // Tag changes ask for confirmation first (?confirm=1) and say which pilots' training would change.
  function tagImpact(apply: () => void) {
    const before = new Map((db.prepare("SELECT id FROM pilots WHERE status = 'active'").all() as { id: number }[]).map((p) => [p.id, null]));
    let changes = new Map<number, unknown[]>();
    const sp = 'tag_preview';
    db.exec(`SAVEPOINT ${sp}`);
    try { apply(); changes = new Map([...before.keys()].map((id) => [id, previewSync(db, id)]).filter(([, c]) => (c as unknown[]).length) as [number, unknown[]][]); }
    finally { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); }
    const names = db.prepare('SELECT name FROM pilots WHERE id = ?');
    return [...changes].map(([id, c]) => ({ pilot: (names.get(id) as { name: string }).name, changes: c }));
  }
  app.post('/tags', async (req) => {
    g.allow(req, 'tags.manage');
    const b = TagBody.parse(req.body);
    if (db.prepare('SELECT 1 FROM tags WHERE name = ?').get(b.name)) throw new HttpError(409, 'That tag already exists.');
    const r = db.transaction(() => {
      const id = Number(db.prepare('INSERT INTO tags (name, kind, category, color, fleet, single_pilot_pax) VALUES (?,?,?,?,?,?)').run(b.name, b.kind, b.category ?? null, b.color ?? null, b.fleet ?? null, b.singlePilotPax ? 1 : 0).lastInsertRowid);
      saveComponents(id, b.kind, b.components);
      return { id, pilotsChanged: resync(`Tag "${b.name}" created`).size };
    })();
    g.log(req, 'tag.created', 'tag', r.id, b);
    return r;
  });
  app.patch('/tags/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    // Its own schema: no defaults, so a field left out stays as it is.
    const b = z.object({
      name: z.string().trim().min(1, 'Give the tag a name.').max(60).optional(), kind: z.enum(['independent', 'combined']).optional(), category: z.string().max(40).nullable().optional(),
      color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(), fleet: Fleet, components: z.array(z.number().int()).max(10).optional(),
      singlePilotPax: z.boolean().optional(),
    }).strict().parse(req.body);
    const t = db.prepare('SELECT * FROM tags WHERE id = ?').get(id) as any;
    if (!t) throw new HttpError(404, 'No such tag');
    if (b.name !== undefined && db.prepare('SELECT 1 FROM tags WHERE name = ? AND id <> ?').get(b.name, id)) throw new HttpError(409, 'That tag already exists.');
    const compsBefore = [...(loadTagGraph(db).comps.get(id) ?? [])];
    const kind = b.kind ?? t.kind;
    if (kind === 'independent' && t.kind === 'combined' && db.prepare('SELECT 1 FROM tag_components WHERE tag_id = ?').get(id) && b.components === undefined) b.components = [];
    const apply = () => {
      db.prepare('UPDATE tags SET name = ?, kind = ?, category = ?, color = ?, fleet = ? WHERE id = ?').run(b.name ?? t.name, kind, b.category === undefined ? t.category : b.category, b.color === undefined ? t.color : b.color, b.fleet === undefined ? t.fleet : b.fleet, id);
      if (b.components !== undefined || b.kind !== undefined) saveComponents(id, kind, b.components ?? (loadTagGraph(db).comps.get(id) ?? []));
      if (b.singlePilotPax !== undefined) db.prepare('UPDATE tags SET single_pilot_pax = ? WHERE id = ?').run(b.singlePilotPax ? 1 : 0, id);
    };
    if ((req.query as any).preview === '1') return { impact: tagImpact(apply) };
    const holders = (db.prepare("SELECT id FROM pilots WHERE status = 'active'").all() as { id: number }[]).map((p) => p.id);
    const spp = (pid: number) => singlePilotTags(db, pid).length > 0;
    let recalculated = 0;
    const r = db.transaction(() => {
      const before = new Map(holders.map((pid) => [pid, spp(pid)]));
      apply();
      const n = resync(`Tag "${t.name}" changed`).size;
      // Medicals follow when the single-pilot flag (or which pilots hold the tag) changes.
      for (const pid of holders) if (spp(pid) !== before.get(pid)) recalculated += recalcMedicals(db, key, pid, `single-pilot flying (tag "${t.name}")`, req.actor!.id);
      return n;
    })();
    const now = db.prepare('SELECT * FROM tags WHERE id = ?').get(id) as any;
    const asSaved = (x: any, comps: number[]) => ({ name: x.name, kind: x.kind, category: x.category, color: x.color, fleet: x.fleet, singlePilotPax: !!x.single_pilot_pax, components: comps });
    g.log(req, 'tag.updated', 'tag', id, { ...b, recalculatedMedicals: recalculated, changes: changesBetween(asSaved(t, compsBefore), asSaved(now, loadTagGraph(db).comps.get(id) ?? [])) });
    return { ok: true, pilotsChanged: r, recalculated };
  });
  // Deleting shows its impact first (?confirm=1 to go ahead). Assignments it drove are archived, not lost.
  app.delete('/tags/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    const t = db.prepare('SELECT name FROM tags WHERE id = ?').get(id) as { name: string } | undefined;
    if (!t) throw new HttpError(404, 'No such tag');
    const usedIn = (db.prepare('SELECT t.name FROM tag_components c JOIN tags t ON t.id = c.tag_id WHERE c.component_id = ?').all(id) as { name: string }[]).map((r) => r.name);
    if (usedIn.length) throw new HttpError(400, `"${t.name}" is part of ${usedIn.join(', ')}. Change or delete ${usedIn.length > 1 ? 'those' : 'that'} first.`);
    const pilots = (db.prepare('SELECT COUNT(*) n FROM pilot_tags WHERE tag_id = ?').get(id) as { n: number }).n;
    const items = (db.prepare('SELECT COUNT(*) n FROM item_any_tags WHERE tag_id = ?').get(id) as { n: number }).n + (db.prepare('SELECT COUNT(*) n FROM item_all_tags WHERE tag_id = ?').get(id) as { n: number }).n;
    if ((req.query as any).confirm !== '1') return { needsConfirm: true, pilots, items, impact: tagImpact(() => db.prepare('DELETE FROM tags WHERE id = ?').run(id)) };
    const changes = db.transaction(() => {
      db.prepare('DELETE FROM tags WHERE id = ?').run(id);
      return resync(`Tag "${t.name}" deleted`);
    })();
    g.log(req, 'tag.deleted', 'tag', id, { name: t.name, pilots, items, pilotsChanged: changes.size });
    return { ok: true, pilotsChanged: changes.size };
  });

  // ---------- Departments (lib/departments.ts) ----------
  // Departments are made of jobs; people follow their jobs. Read by anyone who picks who a document is for.
  const deptErr = <T>(f: () => T): T => { try { return f(); } catch (e) { if (e instanceof DepartmentError) throw new HttpError(e.status, e.message); throw e; } };
  const DeptName = z.object({ name: z.string().trim().min(1).max(60) });
  app.get('/departments', async (req) => { g.allow(req, 'pilots.list'); return departmentsView(db); });
  app.post('/departments', async (req) => {
    g.allow(req, 'tags.manage');
    const b = DeptName.parse(req.body);
    const id = deptErr(() => addDepartment(db, b.name));
    g.log(req, 'department.created', 'department', id, { name: b.name });
    return { id };
  });
  app.patch('/departments/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    const b = DeptName.parse(req.body);
    const was = (db.prepare('SELECT name FROM departments WHERE id = ?').get(id) as { name: string } | undefined)?.name;
    deptErr(() => renameDepartment(db, id, b.name));
    g.log(req, 'department.renamed', 'department', id, { from: was, name: b.name });
    return { ok: true };
  });
  app.delete('/departments/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    const d = deptErr(() => removeDepartment(db, id));
    g.log(req, 'department.deleted', 'department', id, { name: d.name });
    return { ok: true };
  });
  /** Moves a job to a department, or to none. */
  app.put('/departments/jobs/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    const b = z.object({ departmentId: z.number().int().positive().nullable() }).parse(req.body);
    const r = deptErr(() => placeJob(db, id, b.departmentId));
    g.log(req, 'department.job_moved', 'tag', id, r);
    return { ok: true };
  });
  /** A new job, placed in a department. */
  app.post('/departments/jobs', async (req) => {
    g.allow(req, 'tags.manage');
    const b = DeptName.extend({ departmentId: z.number().int().positive().nullable() }).parse(req.body);
    const id = deptErr(() => db.transaction(() => addJob(db, b.name, b.departmentId))());
    g.log(req, 'department.job_added', 'tag', id, { name: b.name, department: (db.prepare('SELECT name FROM departments WHERE id = ?').get(b.departmentId) as { name: string } | undefined)?.name ?? null });
    return { id };
  });

  // ---------- What each tag requires (lib/requirements.ts) ----------
  const Changes = z.array(z.object({ itemId: z.number().int(), any: z.array(z.number().int()).max(50), all: z.array(z.number().int()).max(10) })).min(1).max(500);
  const reqErr = <T>(f: () => T): T => { try { return f(); } catch (e) { if (e instanceof RequirementsError) throw new HttpError(e.status, e.message); throw e; } };
  // Read by chief pilots too; saving is admin only.
  app.get('/tags/requirements', async (req) => { g.allow(req, 'pilots.list'); return requirementsView(db); });
  app.post('/tags/requirements/review', async (req) => {
    g.allow(req, 'training.manage');
    const b = z.object({ changes: Changes }).parse(req.body);
    return reqErr(() => reviewChanges(db, b.changes));
  });
  app.put('/tags/requirements', async (req) => {
    g.allow(req, 'training.manage');
    const b = z.object({ changes: Changes, expect: z.string().min(8).max(64), scope: z.string().max(80).nullable().optional(), undoOf: z.number().int().optional() }).parse(req.body);
    const r = reqErr(() => saveChanges(db, b.changes, b.expect, b.scope ?? null));
    g.log(req, 'tag.requirements_changed', undefined, undefined, {
      scope: b.scope ?? null, undoOf: b.undoOf ?? null, reason: r.reason, pilotsChanged: r.pilotsChanged, archived: r.archived, autoSync: r.review.autoSync,
      items: r.review.items.map((i) => ({ itemId: i.itemId, name: i.name, before: { any: i.before.any, all: i.before.all }, after: { any: i.after.any, all: i.after.all } })),
    });
    return { ok: true, pilotsChanged: r.pilotsChanged, archived: r.archived, autoSync: r.review.autoSync, reason: r.reason };
  });
  // The last ten requirement changes, each with what Undo would send (the reverse, reviewed like any change).
  app.get('/tags/requirements/history', async (req) => {
    g.allow(req, 'pilots.list');
    const rows = db.prepare("SELECT * FROM audit_log WHERE action = 'tag.requirements_changed' ORDER BY id DESC LIMIT 10").all() as AuditRow[];
    return rows.map((r) => {
      const d = JSON.parse(r.detail ?? '{}');
      return { id: r.id, at: r.at, text: auditSentence(db, r), undo: (d.items ?? []).map((i: any) => ({ itemId: i.itemId, any: i.before.any, all: i.before.all })), undoOf: d.undoOf ?? null };
    });
  });

  app.get('/training', async (req) => {
    g.allow(req, 'pilots.list');
    const items = db.prepare(`SELECT i.*, s.num AS section_num, s.name AS section_name, k.name AS kind_name, v.name AS validity_rule_name,
      (SELECT COUNT(*) FROM assignments a WHERE a.item_id = i.id AND a.status = 'active') AS assigned
      FROM training_items i JOIN sections s ON s.id = i.section_id LEFT JOIN item_kinds k ON k.id = i.kind_id LEFT JOIN validity_rules v ON v.id = i.validity_rule_id ORDER BY ${SECTION_ORDER()}, ${ITEM_ORDER()}`).all() as any[];
    const tags = itemTagIds(db);
    const cat = loadCatalog(db);
    return items.map((i) => ({
      ...i, strict: !!i.strict, essential: !!i.essential, personal: !!i.personal, active: !!i.active, ruleLabel: i.validity_rule_name ?? ruleLabel(i.rule, i.months, !!i.strict),
      suppliedBy: i.supplied_by ?? null, suppliedByAuto: cat.office.has(i.id) ? 'office' : defaultSuppliedBy({ personal: i.personal, rule: i.rule, sectionNum: i.section_num }),
      anyTags: tags.any(i.id), allTags: tags.all(i.id),
      alternates: (cat.alts.get(i.id) ?? []).map((r) => r.alt_item_id),
    }));
  });

  /** A training item as its form shows it, to record what an edit changed. */
  const itemAsSaved = (id: number): Record<string, unknown> => {
    const i = db.prepare('SELECT * FROM training_items WHERE id = ?').get(id) as any;
    const ids = (sql: string) => (db.prepare(sql).all(id) as { t: number }[]).map((r) => r.t);
    return {
      name: i.name, sectionId: i.section_id, rule: i.rule, months: i.months, strict: !!i.strict, essential: !!i.essential, personal: !!i.personal,
      manualRef: i.manual_ref, notes: i.notes, active: !!i.active, kindId: i.kind_id, description: i.description, validityRuleId: i.validity_rule_id,
      requiredFrom: i.required_from, suppliedBy: i.supplied_by,
      anyTags: ids('SELECT tag_id t FROM item_any_tags WHERE item_id = ?'), allTags: ids('SELECT tag_id t FROM item_all_tags WHERE item_id = ?'),
      alternates: ids('SELECT alt_item_id t FROM item_alternates WHERE item_id = ?'),
    };
  };
  const ItemBody = z.object({
    name: z.string().trim().min(1, 'Give the item a name.').max(160), sectionId: z.number().int(), rule: z.enum(['recurrent', 'medical', 'document', 'initial', 'evidence', 'confirm']),
    months: z.number().int().min(1).max(240).nullable().optional(), strict: z.boolean().default(false), essential: z.boolean().default(true), personal: z.boolean().default(false),
    manualRef: z.string().max(200).nullable().optional(), notes: z.string().max(2000).nullable().optional(), active: z.boolean().default(true),
    // What kind of thing it is (Licence or permit, Medical...), and what it is and what to send, shown to pilots and approvers.
    kindId: z.number().int().nullable().optional(), description: z.string().max(600).nullable().optional(),
    // How long it lasts (Validity rules). Without it, the rule matching rule, months and strict is used.
    validityRuleId: z.number().int().optional(),
    // "New from": pilots who have not done it are not made Not ready by it before this date.
    requiredFrom: realDate().nullable().optional(),
    // Who files it: null works it out from the item (lib/binder.ts defaultSuppliedBy).
    suppliedBy: z.enum(['pilot', 'office']).nullable().optional(),
    anyTags: z.array(z.number().int()).default([]), allTags: z.array(z.number().int()).default([]), alternates: z.array(z.number().int()).default([]),
  }).refine((b) => b.rule !== 'recurrent' || !!b.months, { message: 'A recurrent item needs a number of months', path: ['months'] });

  function saveItem(id: number | null, b: z.infer<typeof ItemBody>) {
    if (db.prepare('SELECT 1 FROM training_items WHERE name = ? AND id IS NOT ?').get(b.name, id)) throw new HttpError(409, 'An item with that name exists.');
    if (!db.prepare('SELECT 1 FROM sections WHERE id = ?').get(b.sectionId)) throw new HttpError(400, 'No such section');
    if (b.kindId != null && !db.prepare('SELECT 1 FROM item_kinds WHERE id = ?').get(b.kindId)) throw new HttpError(400, 'No such kind');
    if (b.validityRuleId != null && !getRule(db, b.validityRuleId)) throw new HttpError(400, 'No such validity rule');
    const linked = id == null ? null : (db.prepare('SELECT v.* FROM training_items i JOIN validity_rules v ON v.id = i.validity_rule_id WHERE i.id = ?').get(id) as any);
    return db.transaction(() => {
      if (id == null) {
        id = Number(db.prepare('INSERT INTO training_items (name, section_id, rule, months, strict, essential, personal, manual_ref, notes, active, supplied_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .run(b.name, b.sectionId, b.rule, b.months ?? null, +b.strict, +b.essential, +b.personal, b.manualRef ?? null, b.notes ?? null, +b.active, b.suppliedBy ?? null).lastInsertRowid);
      } else {
        // Moved to another section: it has no place there yet, so it goes after the placed items (Binder layout).
        db.prepare('UPDATE training_items SET sort = NULL WHERE id = ? AND section_id <> ?').run(id, b.sectionId);
        db.prepare('UPDATE training_items SET name=?, section_id=?, rule=?, months=?, strict=?, essential=?, personal=?, manual_ref=?, notes=?, active=? WHERE id=?')
          .run(b.name, b.sectionId, b.rule, b.months ?? null, +b.strict, +b.essential, +b.personal, b.manualRef ?? null, b.notes ?? null, +b.active, id);
        // Who files it is only changed when sent: the recover screen (lib/recover.ts) does not send it.
        if (b.suppliedBy !== undefined) db.prepare('UPDATE training_items SET supplied_by = ? WHERE id = ?').run(b.suppliedBy, id);
        for (const t of ['item_any_tags', 'item_all_tags', 'item_alternates']) db.prepare(`DELETE FROM ${t} WHERE item_id = ?`).run(id);
      }
      // Kind and description are only changed when sent, so older callers (the essential-certificates picker) keep them.
      if (b.kindId !== undefined) db.prepare('UPDATE training_items SET kind_id = ? WHERE id = ?').run(b.kindId, id);
      if (b.description !== undefined) db.prepare('UPDATE training_items SET description = ? WHERE id = ?').run(b.description?.trim() || null, id);
      // The validity rule: the one chosen; else the item keeps its rule while rule, months and strict still say the
      // same (the essential-certificates picker and the recover screen send those); else the rule that matches them.
      if (b.requiredFrom !== undefined) db.prepare('UPDATE training_items SET required_from = ? WHERE id = ?').run(b.requiredFrom, id);
      if (b.validityRuleId != null) setItemRule(db, id!, b.validityRuleId);
      else {
        const c = linked ? columnsFor({ fixed: linked.fixed, n: linked.n, unit: linked.unit, ends: linked.ends }) : null;
        if (c && c.rule === b.rule && (c.rule !== 'recurrent' || (c.months === (b.months ?? null) && c.strict === b.strict))) setItemRule(db, id!, linked.id);
        else { const r = ruleForColumns(db, { rule: b.rule, months: b.months ?? null, strict: b.strict }); if (r) setItemRule(db, id!, r); else db.prepare('UPDATE training_items SET validity_rule_id = NULL WHERE id = ?').run(id); }
      }
      // An item can't be its own alternate. Only alternates are item ids: a tag whose id happens to equal the item's
      // is kept (it was dropped, so saving an item could take its tag away without a word).
      const ins = (t: string, col: string, vals: number[]) => { const s = db.prepare(`INSERT OR IGNORE INTO ${t} (item_id, ${col}) VALUES (?, ?)`); for (const v of vals) if (t !== 'item_alternates' || v !== id) s.run(id, v); };
      ins('item_any_tags', 'tag_id', b.anyTags); ins('item_all_tags', 'tag_id', b.allTags); ins('item_alternates', 'alt_item_id', b.alternates);
      const changes = resync(`Training item "${b.name}" ${id == null ? 'created' : 'changed'}`);
      return { id: id!, pilotsChanged: changes.size };
    })();
  }
  app.post('/training', async (req) => {
    g.allow(req, 'training.manage');
    const b = ItemBody.parse(req.body);
    const r = saveItem(null, b);
    g.log(req, 'training.created', 'training_item', r.id, b);
    return r;
  });
  app.put('/training/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    if (!db.prepare('SELECT 1 FROM training_items WHERE id = ?').get(id)) throw new HttpError(404, 'No such item');
    const b = ItemBody.parse(req.body);
    const before = itemAsSaved(id);
    const r = saveItem(id, b);
    g.log(req, 'training.updated', 'training_item', id, { ...b, changes: changesBetween(before, itemAsSaved(id)) });
    return r;
  });
  // Kinds of item (Licence or permit, Medical...): admins can add their own and change the defaults a kind fills in.
  app.get('/item-kinds', async (req) => { g.allow(req, 'pilots.list'); return listKinds(db); });
  const KindBody = z.object({
    name: z.string().trim().min(1).max(80), personal: z.boolean().nullable().default(null), suppliedBy: z.enum(['pilot', 'office']).nullable().optional(),
    rule: z.enum(['recurrent', 'medical', 'document', 'initial', 'evidence', 'confirm']).nullable().default(null), months: z.number().int().min(1).max(240).nullable().default(null),
  });
  app.post('/item-kinds', async (req) => {
    g.allow(req, 'training.manage');
    const b = KindBody.parse(req.body);
    if (db.prepare('SELECT 1 FROM item_kinds WHERE lower(name) = lower(?)').get(b.name)) throw new HttpError(409, 'A kind with that name exists.');
    const id = Number(db.prepare('INSERT INTO item_kinds (name, sort, personal, supplied_by, rule, months) VALUES (?, 80, ?, ?, ?, ?)')
      .run(b.name, b.personal == null ? null : +b.personal, b.suppliedBy, b.rule, b.rule === 'recurrent' ? b.months : null).lastInsertRowid);
    g.log(req, 'item_kind.created', 'item_kind', id, b);
    return listKinds(db).find((k) => k.id === id);
  });
  app.put('/item-kinds/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const before = listKinds(db).find((k) => k.id === id);
    if (!before) throw new HttpError(404, 'No such kind');
    const b = KindBody.parse(req.body);
    if (db.prepare('SELECT 1 FROM item_kinds WHERE lower(name) = lower(?) AND id != ?').get(b.name, id)) throw new HttpError(409, 'A kind with that name exists.');
    db.prepare('UPDATE item_kinds SET name = ?, personal = ?, supplied_by = ?, rule = ?, months = ? WHERE id = ?')
      .run(b.name, b.personal == null ? null : +b.personal, b.suppliedBy, b.rule, b.rule === 'recurrent' ? b.months : null, id);
    g.log(req, 'item_kind.updated', 'item_kind', id, { before, after: b });
    return listKinds(db).find((k) => k.id === id);
  });
  // A kind with items is never deleted: rename it, or move its items to another kind first.
  app.delete('/item-kinds/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const k = listKinds(db).find((x) => x.id === id);
    if (!k) throw new HttpError(404, 'No such kind');
    if (k.key) throw new HttpError(409, `"${k.name}" is built in. Rename it instead.`);
    if (k.items) throw new HttpError(409, `${k.items} ${k.items === 1 ? 'item is' : 'items are'} this kind. Move them to another kind first.`);
    db.prepare('DELETE FROM item_kinds WHERE id = ?').run(id);
    g.log(req, 'item_kind.deleted', 'item_kind', id, k);
    return { ok: true };
  });

  // ---------- Validity rules: how long each item lasts ----------
  const window = () => getSettings(db).renewalWindowDays;
  app.get('/validity-rules', async (req) => { g.allow(req, 'pilots.list'); return listRules(db, window()); });
  const RuleBody = z.object({
    name: z.string().trim().min(1).max(80), countsFrom: z.enum(['completion', 'issue']).default('completion'),
    n: z.number().int().min(1).max(3650), unit: z.enum(['months', 'years', 'days']), ends: z.enum(['end_of_month', 'same_day']),
    windowDays: z.number().int().min(0).max(365).nullable().default(null), lapseMonths: z.number().int().min(0).max(240).default(24),
  }).refine((b) => (b.unit === 'months' ? b.n <= 240 : b.unit === 'years' ? b.n <= 20 : true), { message: 'That cycle is too long', path: ['n'] });
  const ruleRow = (id: number) => listRules(db, window()).find((r) => r.id === id)!;
  const nameTaken = (name: string, id = 0) => !!db.prepare('SELECT 1 FROM validity_rules WHERE lower(name) = lower(?) AND id != ?').get(name, id);
  app.post('/validity-rules', async (req) => {
    g.allow(req, 'training.manage');
    const b = RuleBody.parse(req.body);
    if (nameTaken(b.name)) throw new HttpError(409, 'A rule with that name exists.');
    const id = Number(db.prepare('INSERT INTO validity_rules (name, counts_from, n, unit, ends, window_days, lapse_months, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(b.name, b.countsFrom, b.n, b.unit, b.ends, b.windowDays, b.lapseMonths, new Date().toISOString()).lastInsertRowid);
    g.log(req, 'validity_rule.created', 'validity_rule', id, b);
    return ruleRow(id);
  });
  app.post('/validity-rules/:id/duplicate', async (req) => {
    g.allow(req, 'training.manage');
    const r = getRule(db, idParam(req));
    if (!r || r.fixed) throw new HttpError(r ? 409 : 404, r ? 'Fixed rules are not copied. Make a company rule instead.' : 'No such rule');
    let name = `${r.name} (copy)`;
    for (let k = 2; nameTaken(name); k++) name = `${r.name} (copy ${k})`;
    const id = Number(db.prepare('INSERT INTO validity_rules (name, counts_from, n, unit, ends, window_days, lapse_months, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(name, r.countsFrom, r.n, r.unit, r.ends, r.windowDays, r.lapseMonths, new Date().toISOString()).lastInsertRowid);
    g.log(req, 'validity_rule.created', 'validity_rule', id, { copyOf: r.id, name });
    return ruleRow(id);
  });
  // Changing a rule in use: approved records keep their dates; new records use the new rule. With recalc ticked,
  // each current record that would now get a different date is queued as a correction for someone to approve.
  app.put('/validity-rules/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const before = listRules(db, window()).find((r) => r.id === id);
    if (!before) throw new HttpError(404, 'No such rule');
    if (before.fixed) throw new HttpError(409, `"${before.name}" is fixed and can't be changed.`);
    const b = RuleBody.parse(req.body);
    const recalc = z.object({ recalc: z.boolean().default(false) }).parse(req.body ?? {}).recalc;
    if (nameTaken(b.name, id)) throw new HttpError(409, 'A rule with that name exists.');
    const out = db.transaction(() => {
      db.prepare('UPDATE validity_rules SET name=?, counts_from=?, n=?, unit=?, ends=?, window_days=?, lapse_months=?, updated_at=? WHERE id=?')
        .run(b.name, b.countsFrom, b.n, b.unit, b.ends, b.windowDays, b.lapseMonths, new Date().toISOString(), id);
      syncItemsOfRule(db, id);
      return { queued: recalc ? recalcRule(db, key, id, `the validity rule "${b.name}" changed`, req.actor!.id) : 0 };
    })();
    g.log(req, 'validity_rule.updated', 'validity_rule', id, { before, after: b, items: before.items, records: before.records, queued: out.queued });
    return { ...ruleRow(id), queued: out.queued };
  });
  app.delete('/validity-rules/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const r = listRules(db, window()).find((x) => x.id === id);
    if (!r) throw new HttpError(404, 'No such rule');
    if (r.fixed) throw new HttpError(409, `"${r.name}" is fixed and can't be deleted.`);
    if (r.items) throw new HttpError(409, `${r.items} ${r.items === 1 ? 'item uses' : 'items use'} this rule. Duplicate it, point the items at the copy, then delete.`);
    db.prepare('DELETE FROM validity_rules WHERE id = ?').run(id);
    g.log(req, 'validity_rule.deleted', 'validity_rule', id, r);
    return { ok: true };
  });
  // Test a date: the real engine, with the rule as saved or as being edited.
  app.post('/validity-rules/test', async (req) => {
    g.allow(req, 'pilots.list');
    const b = z.object({
      ruleId: z.number().int().optional(), rule: RuleBody.optional(),
      completedOn: realDate().nullable().optional(), previousExpiry: realDate().nullable().optional(),
      documentExpiry: realDate().nullable().optional(),
      dob: realDate().nullable().optional(), licenceType: z.enum(['ATPL', 'CPL', 'MPL', 'PPL']).default('CPL'), singlePilotPax: z.boolean().default(false),
    }).parse(req.body);
    const saved = b.ruleId != null ? getRule(db, b.ruleId) : null;
    if (b.ruleId != null && !saved) throw new HttpError(404, 'No such rule');
    const r = b.rule ? { fixed: null, ...b.rule } : saved;
    if (!r) throw new HttpError(400, 'Give a rule');
    const item = r.fixed ? { rule: r.fixed as RuleKind } : { rule: 'recurrent' as RuleKind, params: paramsOf(r as any) };
    try {
      return computeExpiry({ item, pilot: { dob: b.dob ?? null, licenceType: b.licenceType, singlePilotPax: b.singlePilotPax }, completedOn: b.completedOn ?? null,
        previousExpiry: b.previousExpiry ?? null, documentExpiry: b.documentExpiry ?? null, settings: { renewalWindowDays: window() } });
    } catch (e) {
      if (e instanceof RuleError) throw new HttpError(400, e.message);
      throw e;
    }
  });

  // Who would get / lose an item with these tags, before saving.
  app.post('/training/preview', async (req) => {
    g.allow(req, 'training.manage');
    const b = z.object({ itemId: z.number().int().nullable(), anyTags: z.array(z.number().int()), allTags: z.array(z.number().int()) }).parse(req.body);
    const pilots = db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all() as { id: number; name: string }[];
    const graph = loadTagGraph(db);
    const has = db.prepare("SELECT 1 FROM assignments WHERE pilot_id = ? AND item_id = ? AND status = 'active'");
    const gain: string[] = [], lose: string[] = [], keep: string[] = [];
    for (const p of pilots) {
      const t = pilotEffectiveTags(db, p.id, graph);
      const need = b.anyTags.length + b.allTags.length > 0 && (b.anyTags.length === 0 || b.anyTags.some((x) => t.has(x))) && b.allTags.every((x) => t.has(x));
      const now = b.itemId != null && !!has.get(p.id, b.itemId);
      (need && !now ? gain : !need && now ? lose : need ? keep : []).push(p.name);
    }
    return { gain, lose, keep: keep.length };
  });

  // ---------- Settings ----------
  app.get('/settings', async (req) => { g.allow(req, 'settings.manage'); return getSettings(db); });
  app.patch('/settings', async (req) => {
    g.allow(req, 'settings.manage');
    // zod fills defaults even under .partial(), so keep only the fields that were actually sent.
    const parsed = SettingsSchema.partial().strict().parse(req.body);
    const sent = new Set(Object.keys((req.body ?? {}) as object));
    const patch = Object.fromEntries(Object.entries(parsed).filter(([k]) => sent.has(k))) as typeof parsed;
    const before = getSettings(db);
    const next = updateSettings(db, patch);
    const changed = Object.fromEntries(Object.keys(patch).filter((k) => JSON.stringify((before as any)[k]) !== JSON.stringify((next as any)[k])).map((k) => [k, { from: (before as any)[k], to: (next as any)[k] }]));
    g.log(req, 'settings.updated', 'settings', 'app', changed);
    if (patch.autoSync === true && !before.autoSync) syncAllPilots(db, 'Auto-sync turned on');
    return next;
  });

  // ---------- Bring something back from a backup (lib/recover.ts) ----------
  const snapOf = (req: any) => {
    const stamp = String(req.params.stamp ?? '');
    if (!/^\d{8}-\d{6}$/.test(stamp)) throw new HttpError(400, 'Not a backup');
    return { stamp, snap: openSnapshot({ backupDir: cfg.backupDir, scratchDir: path.join(cfg.dataDir, 'tmp'), key, stamp }) };
  };
  app.get('/recover', async (req) => { g.allow(req, 'settings.manage'); return snapshotList(cfg.backupDir); });
  app.get('/recover/:stamp', async (req) => {
    g.allow(req, 'settings.manage');
    const { stamp, snap } = snapOf(req);
    const differences = compareWithSnapshot(db, snap, stamp);
    g.log(req, 'recover.compared', 'backup', stamp, { differences: differences.length });
    return { stamp, differences };
  });
  app.post('/recover/:stamp/tags/:id', async (req) => {
    g.allow(req, 'settings.manage');
    g.allow(req, 'tags.manage');
    const { stamp, snap } = snapOf(req);
    const id = idParam(req);
    const active = (db.prepare("SELECT id FROM pilots WHERE status = 'active'").all() as { id: number }[]).map((p) => p.id);
    const spp = (pid: number) => singlePilotTags(db, pid).length > 0;
    let recalculated = 0;
    const r = db.transaction(() => {
      const before = new Map(active.map((pid) => [pid, spp(pid)]));
      const t = restoreDeletedTag(db, snap, id);
      const n = resync(`Tag "${t.name}" brought back from backup ${stamp}`).size;
      for (const pid of active) if (spp(pid) !== before.get(pid)) recalculated += recalcMedicals(db, key, pid, `single-pilot flying (tag "${t.name}" restored)`, req.actor!.id);
      return { ...t, pilotsChanged: n };
    })();
    g.log(req, 'recover.tag_restored', 'tag', id, { backup: stamp, ...r, recalculatedMedicals: recalculated });
    return { ok: true, ...r, recalculated };
  });

  // After a full restore, the dashboard lists what was undone until an admin marks it done (lib/afterRestore.ts).
  app.post('/restore-report/dismiss', async (req) => {
    g.allow(req, 'settings.manage');
    const r = dismissRestoreReport(db, req.actor!.name);
    if (!r) throw new HttpError(404, 'There is nothing to mark done.');
    g.log(req, 'restore.report_done', 'backup', r.stamp, { stamp: r.stamp });
    return { ok: true };
  });

  // ---------- Master key copies (DISASTER-RECOVERY.md: two copies, two places, two people) ----------
  app.get('/key-copies', async (req) => {
    g.allow(req, 'settings.manage');
    const r = db.prepare("SELECT value FROM settings WHERE key = 'key.copies'").get() as { value: string } | undefined;
    return { fingerprint: keyFingerprint(key), confirmed: r ? JSON.parse(r.value) : null };
  });
  app.post('/key-copies', async (req) => {
    g.allow(req, 'settings.manage');
    const b = z.object({ where: z.string().trim().min(3, 'Fill in where the two copies are kept.').max(500), people: z.string().trim().min(3, 'Fill in who can get to the copies.').max(200) }).strict().parse(req.body);
    const rec = { ...b, fingerprint: keyFingerprint(key), at: nowIso(), by: req.actor!.name, byId: req.actor!.id }; // a new confirmation needs a new second check (routes/golive.ts)
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('key.copies', ?)").run(JSON.stringify(rec));
    g.log(req, 'settings.key_copies_confirmed', 'settings', 'key.copies', rec);
    return rec;
  });

  // ---------- Reminders ----------
  const ReminderBody = z.object({
    name: z.string().min(1).max(120),
    scopeType: z.enum(['all', 'tag', 'item', 'rule', 'assigned']), scopeValue: z.string().max(60).nullable().optional(),
    daysBefore: z.array(z.number().int().min(0).max(365)).max(10),
    overdueEveryDays: z.number().int().min(1).max(90).nullable().optional(),
    recipients: z.array(z.enum(['pilot', 'chief_pilot', 'training_captain', 'admin'])).min(1),
    channels: z.array(z.enum(['email', 'app'])).min(1),
    message: z.string().min(1).max(2000), active: z.boolean().default(true),
  });
  const reminderRow = (r: any) => ({ ...r, days_before: JSON.parse(r.days_before), recipients: JSON.parse(r.recipients), channels: JSON.parse(r.channels), active: !!r.active });
  app.get('/reminders', async (req) => { g.allow(req, 'reminders.manage'); return (db.prepare('SELECT * FROM reminder_rules ORDER BY name').all() as any[]).map(reminderRow); });
  const saveReminder = (id: number | null, b: z.infer<typeof ReminderBody>) => {
    const vals = [b.name, b.scopeType, b.scopeValue ?? null, JSON.stringify([...new Set(b.daysBefore)].sort((x, y) => y - x)), b.overdueEveryDays ?? null, JSON.stringify(b.recipients), JSON.stringify(b.channels), b.message, +b.active];
    if (id == null) return Number(db.prepare('INSERT INTO reminder_rules (name, scope_type, scope_value, days_before, overdue_every_days, recipients, channels, message, active) VALUES (?,?,?,?,?,?,?,?,?)').run(...vals).lastInsertRowid);
    db.prepare('UPDATE reminder_rules SET name=?, scope_type=?, scope_value=?, days_before=?, overdue_every_days=?, recipients=?, channels=?, message=?, active=? WHERE id=?').run(...vals, id);
    return id;
  };
  app.post('/reminders', async (req) => { g.allow(req, 'reminders.manage'); const b = ReminderBody.parse(req.body); const id = saveReminder(null, b); g.log(req, 'reminder.created', 'reminder', id, b); return { id }; });
  const reminderAsSaved = (id: number): Record<string, unknown> => {
    const r = db.prepare('SELECT * FROM reminder_rules WHERE id = ?').get(id) as any;
    return r ? { name: r.name, scopeType: r.scope_type, scopeValue: r.scope_value, daysBefore: JSON.parse(r.days_before), overdueEveryDays: r.overdue_every_days, recipients: JSON.parse(r.recipients), channels: JSON.parse(r.channels), message: r.message, active: !!r.active } : {};
  };
  app.put('/reminders/:id', async (req) => {
    g.allow(req, 'reminders.manage'); const id = idParam(req); const b = ReminderBody.parse(req.body);
    const before = reminderAsSaved(id);
    saveReminder(id, b);
    g.log(req, 'reminder.updated', 'reminder', id, { ...b, changes: changesBetween(before, reminderAsSaved(id)) });
    return { ok: true };
  });
  app.delete('/reminders/:id', async (req) => { g.allow(req, 'reminders.manage'); const id = idParam(req); db.prepare('UPDATE reminder_rules SET active = 0 WHERE id = ?').run(id); g.log(req, 'reminder.disabled', 'reminder', id); return { ok: true }; });
  app.get('/reminders/emails', async (req) => {
    g.allow(req, 'reminders.manage');
    return { demo: !!ctx.mailer.demo, configured: ctx.mailer.enabled, emails: emailLog(db) };
  });
  // One email from the log as people see it in Outlook: the logo, the photo and the layout (pictures inlined here).
  app.get('/reminders/emails/:id/view', async (req, reply) => {
    g.allow(req, 'reminders.manage');
    const n = db.prepare("SELECT subject, body FROM notifications WHERE id = ? AND channel = 'email'").get(idParam(req)) as { subject: string; body: string } | undefined;
    if (!n) throw new HttpError(404, 'No such email.');
    reply.header('content-security-policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox allow-popups allow-popups-to-escape-sandbox");
    reply.header('cache-control', 'no-store');
    return reply.type('text/html; charset=utf-8').send(emailPreviewHtml(n.subject, n.body, brandForEmail(db, cfg.dataDir)));
  });
  // Try again: once email is fixed, every email of the last week that was not sent goes out (each person still gets each once).
  app.post('/reminders/emails/retry', async (req) => {
    g.allow(req, 'reminders.manage');
    if (!ctx.mailer.enabled) throw new HttpError(400, "Email isn't set up. Ask IT.");
    const r = await retryNotSent(db, ctx.mailer);
    g.log(req, 'reminders.retry_now', 'reminder', undefined, r);
    return r;
  });
  // An example of the morning email for the Change a reminder screen, made from the example shown beside it.
  app.get('/reminders/example-email', async (req, reply) => {
    g.allow(req, 'reminders.manage');
    const q = z.object({ pilot: z.string().max(120), item: z.string().max(200), on: isoDate.optional(), days: z.coerce.number().int().min(-3650).max(3650).optional(),
      kind: z.enum(['due', 'overdue', 'new']), staff: z.coerce.number().int().min(0).max(1).default(0) }).parse(req.query);
    const n = { ruleId: 0, ruleName: '', pilotId: 0, pilot: q.pilot, itemId: 0, item: q.item, userId: 0, to: '', recipientName: q.staff ? 'Chief Pilot' : q.pilot, recipientRole: q.staff ? 'chief_pilot' : 'pilot',
      channel: 'email' as const, subject: '', body: '', dedupeKey: '', kind: q.kind, by: 'pilot' as const, expiresOn: q.on ?? null, daysLeft: q.days ?? null };
    const [sum] = buildSummaries([n], undefined, cfg.publicUrl);
    reply.header('content-security-policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox");
    reply.header('cache-control', 'no-store');
    return reply.type('text/html; charset=utf-8').send(emailPreviewHtml(sum.subject, sum.body, brandForEmail(db, cfg.dataDir)));
  });
  // The same job the server runs each morning at the reminder hour. Safe to press again: nobody gets a notice twice.
  app.post('/reminders/run', async (req) => {
    g.allow(req, 'reminders.manage');
    const r = await runReminders(db, ctx.mailer, undefined, cfg.publicUrl);
    g.log(req, 'reminders.run_now', 'reminder', undefined, r);
    return r;
  });
  app.get('/reminders/preview', async (req) => {
    g.allow(req, 'reminders.manage');
    const q = z.object({ date: isoDate.optional() }).parse(req.query);
    return previewReminders(db, q.date);
  });
  // The same, one row per person, with the summary email each would get.
  app.get('/reminders/people', async (req) => {
    g.allow(req, 'reminders.manage');
    const q = z.object({ date: isoDate.optional() }).parse(req.query);
    return previewByPerson(db, q.date, cfg.publicUrl);
  });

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

  // ---------- Storage health (SharePoint + server copy) ----------
  app.get('/storage', async (req) => {
    g.allow(req, 'settings.manage');
    const counts = db.prepare("SELECT state, COUNT(*) n FROM documents GROUP BY state").all();
    const last = db.prepare("SELECT value FROM settings WHERE key = 'reconcile.last'").get() as { value: string } | undefined;
    const text = db.prepare('SELECT state, COUNT(*) n FROM document_text GROUP BY state').all() as { state: string; n: number }[];
    const textFailed = db.prepare("SELECT t.document_id AS id, d.filename, t.last_error, t.updated_at FROM document_text t JOIN documents d ON d.id = t.document_id WHERE t.state = 'failed' ORDER BY t.document_id DESC LIMIT 20").all();
    const store = ctx.docs.store as { sharing?: () => Promise<{ who: string[]; wide: string[] } | null> };
    const sharing = cfg.storage.kind === 'sharepoint' && store.sharing ? await store.sharing().catch(() => null) : null;
    return { kind: cfg.storage.kind, check: await ctx.docs.store.check(), counts, sharing, recordsCopy: cfg.recordsFolder ? { folder: cfg.recordsFolder, last: lastRecordsCopy(db) } : null, stuck: ctx.docs.stuck(), lastReconcile: last ? JSON.parse(last.value) : null, issues: openStorageIssues(db),
      text: { on: !!ctx.text, counts: Object.fromEntries(text.map((r) => [r.state, r.n])), failed: textFailed } };
  });
  app.post('/storage/reconcile', { config: { rateLimit: { max: 3, timeWindow: '10 minutes' } } }, async (req) => {
    g.allow(req, 'settings.manage');
    await ctx.docs.flushPending();
    const r = await reconcile(db, ctx.docs, ctx.key);
    g.log(req, 'storage.reconcile_run', 'storage', undefined, r);
    return r;
  });
  // The readable records copy in SharePoint, now rather than tonight.
  app.post('/storage/records-copy', { config: { rateLimit: { max: 3, timeWindow: '10 minutes' } } }, async (req, reply) => {
    g.allow(req, 'settings.manage');
    if (!cfg.recordsFolder || cfg.storage.kind !== 'sharepoint') return reply.code(400).send({ error: 'The records copy needs SharePoint storage (PB_STORAGE=sharepoint).' });
    const r = await copyRecords(db, new SharePointStore({ ...cfg.storage, rootFolder: cfg.recordsFolder, encryptFiles: false }), { tz: cfg.timezone });
    g.log(req, 'storage.records_copied', 'storage', undefined, { ok: r.ok, files: r.files.length, error: r.error });
    return r;
  });
  // Read failed documents again (for example after an update to the reader).
  app.post('/storage/text/retry', async (req) => {
    g.allow(req, 'settings.manage');
    const n = db.prepare("UPDATE document_text SET state = 'pending', attempts = 0, last_error = NULL WHERE state = 'failed'").run().changes;
    ctx.text?.kick();
    g.log(req, 'document.text_retry', 'storage', undefined, { documents: n });
    return { documents: n };
  });
  app.post('/storage/issues/:id/resolve', async (req) => {
    const a = g.allow(req, 'settings.manage');
    const id = idParam(req);
    const b = z.object({ note: z.string().min(1).max(500) }).parse(req.body);
    db.prepare('UPDATE storage_issues SET resolved_at = ?, resolved_by = ?, action = COALESCE(action || \'; \', \'\') || ? WHERE id = ? AND resolved_at IS NULL').run(nowIso(), a.id, b.note, id);
    g.log(req, 'storage.issue_resolved', 'storage_issue', id, b);
    return { ok: true };
  });
}
