// What access a person holds. users.role is their highest role and users.fleet their first aircraft; user_roles
// and user_fleets hold the rest (db/schema.ts, migration 16). Everything that reads or changes access goes
// through here, so the two places never disagree.
import type { DB } from '../db/db.js';
import { makeActor, primaryRole, ROLE_RANK, type Actor, type Role } from './permissions.js';
import { FLEETS } from '../lib/sections.js';

export interface Access { roles: Role[]; fleets: string[] }

/** The roles given to this account (without 'pilot' for a binder they hold, which makeActor adds) and, for a
 *  training captain, their aircraft. */
export function accessOf(db: DB, userId: number): Access {
  const u = db.prepare('SELECT role, fleet FROM users WHERE id = ?').get(userId) as { role: Role; fleet: string | null } | undefined;
  if (!u) return { roles: [], fleets: [] };
  const held = new Set<Role>([u.role, ...(db.prepare('SELECT role FROM user_roles WHERE user_id = ?').all(userId) as { role: Role }[]).map((r) => r.role)]);
  const roles = ROLE_RANK.filter((r) => held.has(r));
  const fleets = new Set<string>(u.fleet ? [u.fleet] : []);
  for (const r of db.prepare('SELECT fleet FROM user_fleets WHERE user_id = ?').all(userId) as { fleet: string }[]) fleets.add(r.fleet);
  return { roles, fleets: roles.includes('training_captain') ? sortFleets([...fleets]) : [] };
}

/** Replaces what this account holds. The caller has checked the combination is allowed (routes/admin/users.ts). */
export function setAccess(db: DB, userId: number, roles: Role[], fleets: string[]) {
  const main = primaryRole(roles);
  const f = roles.includes('training_captain') ? sortFleets([...new Set(fleets)]) : [];
  db.prepare('UPDATE users SET role = ?, fleet = ? WHERE id = ?').run(main, f[0] ?? null, userId);
  db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(userId);
  for (const r of new Set(roles)) if (r !== main && r !== 'pilot') db.prepare('INSERT INTO user_roles (user_id, role) VALUES (?, ?)').run(userId, r);
  db.prepare('DELETE FROM user_fleets WHERE user_id = ?').run(userId);
  for (const x of f) db.prepare('INSERT INTO user_fleets (user_id, fleet) VALUES (?, ?)').run(userId, x);
}

export function actorFor(db: DB, userId: number): Actor {
  const u = db.prepare('SELECT u.id, u.name, p.id AS pilot_id FROM users u LEFT JOIN pilots p ON p.user_id = u.id WHERE u.id = ?').get(userId) as { id: number; name: string; pilot_id: number | null };
  return makeActor({ id: u.id, name: u.name, ...accessOf(db, userId), pilotId: u.pilot_id });
}

/** The aircraft a training captain can be given: the fleets set on the tags (Admin tools, Tags). */
export function fleetChoices(db: DB): string[] {
  return sortFleets((db.prepare('SELECT DISTINCT fleet FROM tags WHERE fleet IS NOT NULL').all() as { fleet: string }[]).map((r) => r.fleet));
}
const sortFleets = (f: string[]) => f.sort((a, b) => (FLEETS as readonly string[]).indexOf(a) - (FLEETS as readonly string[]).indexOf(b) || a.localeCompare(b));
