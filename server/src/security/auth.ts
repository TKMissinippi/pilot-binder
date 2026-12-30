import argon2 from 'argon2';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { randomToken, sha256, encryptText, decryptText } from './crypto.js';
import { matchTotp, newTotpSecret } from './totp.js';
import { getSettings } from '../lib/settings.js';
import { audit } from './audit.js';
import { COMMON_PASSWORDS } from './commonPasswords.js';
import type { Actor, Role } from './permissions.js';

// argon2id with OWASP-recommended parameters (19 MiB, 2 passes) or stronger.
const ARGON = { type: argon2.argon2id, memoryCost: 19456, timeCost: 3, parallelism: 1 } as const;
export const hashPassword = (pw: string) => argon2.hash(pw, ARGON);

// A fixed dummy hash so an unknown email takes as long as a wrong password (no account probing by timing).
let dummyHash: string | null = null;

export class AuthError extends Error { statusCode = 401; }

export function passwordProblems(pw: string, minLen: number): string | null {
  if (pw.length < minLen) return `Use at least ${minLen} characters.`;
  if (pw.length > 256) return 'That password is too long.';
  if (/^(.)\1+$/.test(pw)) return 'Use something less predictable.';
  const lower = pw.toLowerCase();
  if (COMPANY_WORDS.some((w) => lower.includes(w) || unLeet(lower).includes(w))) return 'Avoid common words and the company or app name.';
  if (isCommonPassword(lower)) return 'That password is on a list of common passwords. Pick something less predictable.';
  return null;
}

// Names anyone would guess at this company, refused anywhere in a password.
const COMPANY_WORDS = ['password', 'pilotbinder', 'missinippi', 'ptr2026', '123456789', 'qwertyuiop', 'abcdefghij'];

let common: Set<string> | null = null;
/** A password from the common list, as it is or with digits and symbols added before or after a common word
 *  ("Sunshine2026!", "!!Welcome1"), or with its letters in the common list once the year is taken off. */
export function isCommonPassword(lower: string): boolean {
  common ??= new Set(COMMON_PASSWORDS.split('\n').filter(Boolean));
  if (common.has(lower)) return true;
  const core = lower.replace(/^[^a-z@$]+/, '').replace(/[^a-z]+$/, '');
  return core.length >= 5 && (common.has(core) || common.has(unLeet(core)));
}

/** "p@ssw0rd" read as "password". */
const unLeet = (s: string) => s.replace(/@/g, 'a').replace(/0/g, 'o').replace(/\$/g, 's').replace(/3/g, 'e').replace(/1/g, 'i');

export interface UserRow {
  id: number; email: string; name: string; role: Role; fleet: string | null; status: string;
  password_hash: string | null; totp_secret_enc: string | null; totp_enabled: number; totp_last_step: number | null; failed_attempts: number;
  access_expires_at: string | null;
}

export { actorFor } from './access.js';

export const needsTwoStep = (db: DB, role: Role) => {
  const s = getSettings(db);
  return role === 'pilot' ? s.twoStepPilots : s.twoStepStaff;
};

/** How long an account stays locked after too many wrong passwords or codes. Then it opens again by itself, so
 *  someone who only knows an email address cannot keep a person (an admin included) out until an admin unlocks
 *  them. An admin can still unlock it at once, and every lock is still a security alert. */
export const LOCK_MINUTES = 15;

/** Wrong passwords are counted per address first (IT security review, Dec 2026): after maxFailedAttempts wrong
 *  passwords from one address in LOCK_MINUTES, that address gets no further tries at that account for a while, but
 *  the person signing in from anywhere else is not affected. So someone who only knows an email address cannot lock
 *  its owner out from one place, however long they keep going. The whole account is only locked after this many
 *  times maxFailedAttempts wrong passwords in LOCK_MINUTES from a mix of addresses (guessing spread over machines). */
export const ACCOUNT_LOCK_FACTOR = 4;

/** Where a visitor is, for counting: the address, or for IPv6 its /64, because one connection owns a whole /64 and
 *  can take a new address from it for every try. */
export function networkOf(ip: string | null | undefined): string {
  if (!ip || !ip.includes(':') || ip.includes('.')) return (ip ?? '').replace(/^::ffff:/i, '');
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const all = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${all.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

type AuthEvent = { id: number; at: string; actor_id: number | null; action: string; entity: string | null; entity_id: string | null; detail: string | null; ip: string | null };

/** Wrong passwords for this account in the last LOCK_MINUTES: from this address, and from anywhere. Counting starts
 *  again once the owner shows it is them: a new password from an emailed link, an admin's Unlock, or the right
 *  password (which clears only the address it came from, so it gives a guesser elsewhere no new tries). */
function recentWrongPasswords(db: DB, userId: number, ip: string | undefined): { here: number; anywhere: number } {
  const cutoff = new Date(Date.now() - LOCK_MINUTES * 60_000).toISOString();
  const at = networkOf(ip);
  const cleared = new Set<string>();
  let here = 0, anywhere = 0;
  // Newest first, a page at a time, stopping at the cutoff: a long audit log costs nothing.
  const page = db.prepare('SELECT id, at, actor_id, action, entity, entity_id, detail, ip FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT 500');
  for (let before = Number.MAX_SAFE_INTEGER; ;) {
    const rows = page.all(before) as AuthEvent[];
    for (const r of rows) {
      if (r.at <= cutoff) return { here, anywhere };
      if (r.action === 'user.unlocked' && r.entity === 'user' && r.entity_id === String(userId)) return { here, anywhere };
      if (r.actor_id !== userId) continue;
      if (r.action === 'auth.password_set') return { here, anywhere };
      const from = networkOf(r.ip);
      if (r.action === 'auth.signin' || r.action === 'auth.password_ok') cleared.add(from);
      if (r.action !== 'auth.signin_failed' || !r.detail?.includes('"why":"wrong password"') || cleared.has(from)) continue;
      anywhere++;
      if (from === at) here++;
    }
    if (rows.length < 500) return { here, anywhere };
    before = rows[rows.length - 1].id;
  }
}

/** Opens accounts whose lock has run its time (counted from their last auth.locked entry in the audit log, which
 *  is append-only). Returns how many were opened. */
export function releaseExpiredLocks(db: DB, userId?: number): number {
  const cutoff = new Date(Date.now() - LOCK_MINUTES * 60_000).toISOString();
  const rows = db.prepare(`SELECT u.id, u.email FROM users u WHERE u.status = 'locked' ${userId != null ? 'AND u.id = ?' : ''}
    AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'auth.locked' AND a.actor_id = u.id AND a.at > ?)`)
    .all(...(userId != null ? [userId, cutoff] : [cutoff])) as { id: number; email: string }[];
  for (const r of rows) db.transaction(() => { // the unlock and its audit entry are saved together
    db.prepare("UPDATE users SET status = 'active', failed_attempts = 0 WHERE id = ? AND status = 'locked'").run(r.id);
    audit(db, { actorId: r.id, actorLabel: r.email, action: 'auth.lock_expired', detail: { minutes: LOCK_MINUTES } });
  })();
  return rows.length;
}

/** Step 1: email + password. Returns a session at stage 'password' (two-step pending) or 'full'. */
/** opts.breakGlass: Microsoft accounts only, and Microsoft is down (routes/auth.ts). Admins only, always with
 *  their authenticator code, and every use is an alert (lib/securityAlerts.ts). Anyone else gets the usual answer. */
export async function signInPassword(db: DB, key: Buffer, email: string, password: string, meta: { ip?: string; ua?: string }, opts: { breakGlass?: boolean } = {}) {
  const s = getSettings(db);
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim()) as UserRow | undefined;
  dummyHash ??= await hashPassword(randomToken());
  const ok = await argon2.verify(u?.password_hash ?? dummyHash, password).catch(() => false);
  const fail = (why: string) => {
    audit(db, { actorId: u?.id ?? null, actorLabel: email, action: 'auth.signin_failed', detail: { why }, ip: meta.ip });
    return new AuthError('Email or password is not right.');
  };
  if (u?.status === 'locked' && releaseExpiredLocks(db, u.id)) { u.status = 'active'; u.failed_attempts = 0; }
  if (!u || !u.password_hash) throw fail('unknown or no password');
  if (opts.breakGlass && u.role !== 'admin') throw fail('microsoft accounts only');
  if (u.status === 'locked') throw fail('locked');
  if (u.status === 'disabled') throw fail('disabled');
  if (u.access_expires_at && u.access_expires_at < nowIso()) throw fail('access expired');
  // Too many wrong passwords from this address lately: refused without looking at the password, so the guessing
  // stops here, and the account itself stays open for its owner elsewhere.
  const wrong = recentWrongPasswords(db, u.id, meta.ip);
  if (wrong.here >= s.maxFailedAttempts) throw fail('too many from this address');
  if (!ok) {
    const attempts = wrong.anywhere + 1;
    const lock = attempts >= s.maxFailedAttempts * ACCOUNT_LOCK_FACTOR;
    // The lock and the audit entries are saved together (the password check above waited).
    throw db.transaction(() => {
      if (lock) {
        db.prepare("UPDATE users SET status = 'locked' WHERE id = ?").run(u.id);
        audit(db, { actorId: u.id, actorLabel: u.email, action: 'auth.locked', detail: { attempts }, ip: meta.ip });
      }
      return fail('wrong password');
    })();
  }
  return db.transaction(() => { // the session and its audit entry are saved together
    const twoStepRequired = opts.breakGlass || needsTwoStep(db, u.role);
    const stage = twoStepRequired || u.totp_enabled ? 'password' : 'full';
    // failed_attempts counts wrong authenticator codes. The password alone does not clear it: otherwise someone who
    // has the password could try a few codes, enter the password again, and go on for as long as they like.
    if (stage === 'full') db.prepare('UPDATE users SET failed_attempts = 0 WHERE id = ?').run(u.id);
    const token = createSession(db, u.id, stage, meta);
    audit(db, { actorId: u.id, actorLabel: u.email, action: stage === 'full' ? 'auth.signin' : 'auth.password_ok', ...(opts.breakGlass ? { detail: { breakGlass: true } } : {}), ip: meta.ip });
    if (stage === 'full') db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), u.id);
    return { token, stage: stage as 'password' | 'full', enrolNeeded: stage === 'password' && !u.totp_enabled };
  })();
}

/** Step 2: the six-digit code. Upgrades the same session to 'full' (the token is rotated). */
export function signInCode(db: DB, key: Buffer, oldToken: string, code: string, meta: { ip?: string; ua?: string }) {
  const sess = getSession(db, oldToken, { allowPartial: true });
  if (!sess || sess.stage !== 'password') throw new AuthError('Start again from your email and password.');
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id) as UserRow;
  if (!u.totp_secret_enc) throw new AuthError('Set up your authenticator first.');
  const secret = decryptText(key, u.totp_secret_enc);
  // A code works once: a code seen over someone's shoulder or captured in transit cannot be replayed (ASVS 2.8.4).
  const step = matchTotp(secret, code);
  if (step === null || (u.totp_last_step != null && step <= u.totp_last_step)) {
    const attempts = u.failed_attempts + 1;
    const lock = attempts >= getSettings(db).maxFailedAttempts;
    db.prepare('UPDATE users SET failed_attempts = ?, status = CASE WHEN ? THEN \'locked\' ELSE status END WHERE id = ?').run(attempts, lock ? 1 : 0, u.id);
    audit(db, { actorId: u.id, actorLabel: u.email, action: 'auth.code_failed', ip: meta.ip });
    if (lock) { audit(db, { actorId: u.id, actorLabel: u.email, action: 'auth.locked', detail: { attempts, via: 'code' }, ip: meta.ip }); revokeAllSessions(db, u.id); throw new AuthError(`Too many wrong codes. Your account is locked for ${LOCK_MINUTES} minutes; an admin can unlock it sooner.`); }
    throw new AuthError('That code is not right.');
  }
  revokeSession(db, oldToken);
  const token = createSession(db, u.id, 'full', meta);
  db.prepare('UPDATE users SET failed_attempts = 0, totp_enabled = 1, totp_last_step = ?, last_login_at = ? WHERE id = ?').run(step, nowIso(), u.id);
  audit(db, { actorId: u.id, actorLabel: u.email, action: 'auth.signin', detail: { twoStep: true }, ip: meta.ip });
  return { token };
}

/** Creates (or replaces) the pending authenticator secret for a user mid sign-in. */
export function startTotpEnrolment(db: DB, key: Buffer, userId: number): string {
  const u = db.prepare('SELECT totp_enabled FROM users WHERE id = ?').get(userId) as { totp_enabled: number };
  if (u.totp_enabled) throw new AuthError('An authenticator is already set up. An admin can reset it.');
  const secret = newTotpSecret();
  db.prepare('UPDATE users SET totp_secret_enc = ? WHERE id = ?').run(encryptText(key, secret), userId);
  return secret;
}

export function createSession(db: DB, userId: number, stage: 'password' | 'full', meta: { ip?: string; ua?: string }): string {
  const s = getSettings(db);
  const token = randomToken(32);
  const now = new Date();
  const expires = new Date(now.getTime() + (stage === 'full' ? s.absoluteHours * 3600_000 : 10 * 60_000));
  db.prepare('INSERT INTO sessions (id, user_id, stage, created_at, last_seen_at, expires_at, ip, user_agent) VALUES (?,?,?,?,?,?,?,?)')
    .run(sha256(token), userId, stage, now.toISOString(), now.toISOString(), expires.toISOString(), meta.ip ?? null, meta.ua?.slice(0, 200) ?? null);
  return token;
}

export interface SessionRow { id: string; user_id: number; stage: 'password' | 'full'; last_seen_at: string; expires_at: string; revoked_at: string | null; }

/** Looks up a session and enforces idle timeout, absolute expiry, revocation and the user's status. */
export function getSession(db: DB, token: string | undefined, opts: { allowPartial?: boolean; touch?: boolean } = {}): SessionRow | null {
  if (!token) return null;
  const sess = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sha256(token)) as SessionRow | undefined;
  if (!sess || sess.revoked_at) return null;
  const now = Date.now();
  const idleMs = getSettings(db).idleMinutes * 60_000;
  if (Date.parse(sess.expires_at) < now || now - Date.parse(sess.last_seen_at) > idleMs) { revokeSession(db, token); return null; }
  if (sess.stage !== 'full' && !opts.allowPartial) return null;
  const u = db.prepare('SELECT status, access_expires_at FROM users WHERE id = ?').get(sess.user_id) as { status: string; access_expires_at: string | null };
  if (u.status !== 'active' || (u.access_expires_at && u.access_expires_at < nowIso())) { revokeSession(db, token); return null; }
  if (opts.touch !== false) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(new Date(now).toISOString(), sess.id);
  return sess;
}

export const revokeSession = (db: DB, token: string) => db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowIso(), sha256(token));
export const revokeAllSessions = (db: DB, userId: number, exceptUserId?: number) =>
  exceptUserId == null
    ? db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowIso(), userId)
    : db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id != ? AND revoked_at IS NULL').run(nowIso(), exceptUserId);

/** One-time links for invites and password resets: only the hash is stored. An invite lasts 7 days; a reset 24 h when
 *  an admin sends it, or 30 minutes when the person asks for it themselves (security/forgot.ts). A new reset link
 *  replaces any earlier one, so only the latest works. */
export function issueLink(db: DB, userId: number, kind: 'invite' | 'reset', ttlMinutes = kind === 'invite' ? 7 * 24 * 60 : 24 * 60): string {
  const token = randomToken(32);
  const exp = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
  if (kind === 'invite') db.prepare('UPDATE users SET invite_token_hash = ?, invite_expires_at = ? WHERE id = ?').run(sha256(token), exp, userId);
  else db.prepare('UPDATE users SET reset_token_hash = ?, reset_expires_at = ? WHERE id = ?').run(sha256(token), exp, userId);
  return token;
}

export const LINK_GONE = 'This link has expired or was already used. Ask for a new one.';

export interface Redeemed { userId: number; kind: 'invite' | 'reset'; unlocked: boolean; email: string; name: string }

/** Sets the password from an invite or reset link. The link works once; every session of the account is ended.
 *  A reset link also unlocks an account locked after wrong passwords: getting the email proves it is the owner,
 *  and two-step sign-in (if on) is still asked for at the next sign-in. */
export async function redeemLink(db: DB, token: string, newPassword: string, meta: { ip?: string } = {}): Promise<Redeemed> {
  const h = sha256(token);
  const u = db.prepare(`SELECT id, email, name, status, invite_expires_at, reset_expires_at, invite_token_hash FROM users WHERE invite_token_hash = ? OR reset_token_hash = ?`).get(h, h) as any;
  if (!u) throw new AuthError(LINK_GONE);
  const kind: 'invite' | 'reset' = u.invite_token_hash === h ? 'invite' : 'reset';
  const exp = kind === 'invite' ? u.invite_expires_at : u.reset_expires_at;
  if (!exp || exp < nowIso()) throw new AuthError(LINK_GONE);
  if (u.status === 'disabled') throw new AuthError('This account is disabled.');
  const problem = passwordProblems(newPassword, getSettings(db).minPasswordLength);
  if (problem) throw Object.assign(new Error(problem), { statusCode: 400 });
  const hash = await hashPassword(newPassword);
  const unlocked = kind === 'reset' && u.status === 'locked';
  // The token is checked again in the same statement: two tabs sending the same link at once set the password once.
  // The new password and its audit entry are saved together.
  return db.transaction(() => {
  const r = db.prepare(`UPDATE users SET password_hash = ?,
      status = CASE WHEN status = 'invited' THEN 'active' WHEN status = 'locked' AND ? THEN 'active' ELSE status END,
      invite_token_hash = NULL, invite_expires_at = NULL, reset_token_hash = NULL, reset_expires_at = NULL, failed_attempts = 0
    WHERE id = ? AND (invite_token_hash = ? OR reset_token_hash = ?) AND status != 'disabled'`).run(hash, unlocked ? 1 : 0, u.id, h, h);
  if (r.changes !== 1) throw new AuthError(LINK_GONE);
  revokeAllSessions(db, u.id);
  audit(db, { actorId: u.id, actorLabel: `user:${u.id}`, action: 'auth.password_set', detail: { via: kind, unlocked }, ip: meta.ip });
  return { userId: u.id, kind, unlocked, email: u.email, name: u.name };
  })();
}
