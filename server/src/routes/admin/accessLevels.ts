// Access levels (what each kind of access can do) and Who can do what.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, HttpError } from '../util.js';
import { nowIso } from '../../db/db.js';
import { accessOf } from '../../security/access.js';
import { makeActor } from '../../security/permissions.js';
import { AREAS, LEVEL_ROLES, RULES, describeLevels, setLevels, levelReader, personLevels } from '../../security/levels.js';

const Role = z.enum(['admin', 'chief_pilot', 'training_captain', 'pilot', 'auditor']);
type Role = z.infer<typeof Role>;
const ROLE_LABELS: Record<Role, string> = { admin: 'Admin', chief_pilot: 'Chief Pilot', training_captain: 'Training Captain', pilot: 'Staff', auditor: 'Auditor' };

export async function accessLevelRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db } = ctx;
  const g = guard(ctx);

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
}
