// The first admin, made by scripts/create-admin.ts. The hosted start script runs it on every start until someone has
// set a password, so it must not replace a set-password link that still works: each restart (an update, a settings
// change) would otherwise kill the link the admin was about to open.
import type { DB } from '../db/db.js';
import { issueLink } from './auth.js';
import { audit } from './audit.js';

export type FirstAdmin =
  | { kind: 'exists' }
  | { kind: 'link'; token: string }
  | { kind: 'pending'; expiresAt: string };

export function makeFirstAdmin(db: DB, email: string, name: string, onlyIfNone: boolean, now = new Date()): FirstAdmin {
  if (onlyIfNone && db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND status = 'active'").get()) return { kind: 'exists' };
  const u = db.prepare('SELECT id, invite_expires_at AS exp FROM users WHERE email = ?').get(email) as { id: number; exp: string | null } | undefined;
  // On a restart, the link printed earlier still works: keep it rather than print a new one.
  if (onlyIfNone && u?.exp && u.exp > now.toISOString()) return { kind: 'pending', expiresAt: u.exp };
  let id = u?.id;
  if (id) db.prepare("UPDATE users SET role = 'admin', fleet = NULL WHERE id = ?").run(id);
  else id = Number(db.prepare("INSERT INTO users (email, name, role) VALUES (?, ?, 'admin')").run(email, name).lastInsertRowid);
  const token = issueLink(db, id, 'invite');
  audit(db, { actorLabel: 'console:create-admin', action: 'user.admin_created', entity: 'user', entityId: id });
  return { kind: 'link', token };
}
