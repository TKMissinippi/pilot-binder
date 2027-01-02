// What more than one of the admin route files needs.
import type { AppContext } from '../../context.js';
import { getSettings } from '../../lib/settings.js';
import { syncAllPilots } from '../../lib/assignment.js';

/** Brings everyone's training in step after a change to tags or items, when auto-sync is on (Admin settings). */
export const resyncer = ({ db }: AppContext) => (reason: string) => (getSettings(db).autoSync ? syncAllPilots(db, reason) : new Map());

/** How an admin confirms something that cannot be undone: their own password, or their authenticator code when they
 *  sign in with Microsoft. */
export const confirmer = ({ db }: AppContext) => (userId: number): 'password' | 'code' | null => {
  const me = db.prepare('SELECT password_hash, totp_enabled, totp_secret_enc FROM users WHERE id = ?').get(userId) as { password_hash: string | null; totp_enabled: number; totp_secret_enc: string | null } | undefined;
  return me?.password_hash ? 'password' : me?.totp_enabled && me.totp_secret_enc ? 'code' : null;
};
