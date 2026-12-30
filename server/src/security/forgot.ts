// "Forgot password?": a person asks for a reset link by email, without an admin.
//
// - One answer for every email typed, after the same delay, so nobody can learn who has an account (OWASP Forgot
//   Password cheat sheet). The email itself is sent after the answer, so a slow mail server shows nothing either.
// - The link is the same one-time link an admin sends (/welcome#token, only its hash stored), but it lasts
//   30 minutes, and asking again replaces it. Asking changes nothing else: no one is signed out, nothing unlocks,
//   until the link is used.
// - Microsoft accounts have no password here: they get an email pointing to Microsoft's own reset.
// - Silent limits per account (3 a day, 2 minutes apart) and for the whole app (200 a day); the route adds limits per
//   network address. Every request is in the audit log, sent or not, and the security alerts watch for bursts.
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import type { Config } from '../config.js';
import { heldBack, type Mailer } from '../lib/mailer.js';
import { getSettings } from '../lib/settings.js';
import { audit } from './audit.js';
import { issueLink } from './auth.js';
import { timeZone } from '../rules/dates.js';

export const RESET_MINUTES = 30;
export const PER_ACCOUNT_PER_DAY = 3;
export const PER_ACCOUNT_GAP_MS = 2 * 60_000;
export const ALL_PER_DAY = 200;
export const MICROSOFT_RESET_URL = 'https://aka.ms/sspr';

/** What the sign-in page offers: 'email' (real email), 'beta' (the beta's outbox) or 'off' (ask Flight Ops). */
export function forgotMode(cfg: Config, db: DB, mailer: Mailer): 'email' | 'beta' | 'off' {
  if (!cfg.authModes.includes('local') || !mailer.enabled || !getSettings(db).selfServiceReset) return 'off';
  return mailer.demo ? 'beta' : 'email';
}

interface Target { id: number; email: string; name: string; status: string; access_expires_at: string | null; password_hash: string | null; entra_oid: string | null; totp_enabled: number }

type Plan =
  | { send: false; why: 'unknown' | 'disabled' | 'expired' | 'rate' | 'cap'; user?: Target }
  | { send: true; kind: 'link' | 'microsoft'; user: Target };

const since = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Decides what to do for one request, and records it. Synchronous: one SQLite transaction, no mail yet. */
function plan(db: DB, typed: string, ip?: string): Plan {
  const u = db.prepare('SELECT id, email, name, status, access_expires_at, password_hash, entra_oid, totp_enabled FROM users WHERE email = ?')
    .get(typed) as Target | undefined;
  const suppress = (why: Extract<Plan, { send: false }>['why']): Plan => {
    audit(db, { actorId: u?.id ?? null, actorLabel: u?.email ?? typed, action: 'auth.reset_suppressed', detail: { why }, ip });
    return { send: false, why, user: u };
  };
  if (!u) return suppress('unknown');
  if (u.status === 'disabled') return suppress('disabled');
  if (u.access_expires_at && u.access_expires_at < nowIso()) return suppress('expired');
  // Counted from the audit log (append-only), so the limits need no columns of their own.
  const recent = db.prepare("SELECT at FROM audit_log WHERE action = 'auth.reset_requested' AND actor_id = ? AND at >= ? ORDER BY id DESC")
    .all(u.id, since(86_400_000)) as { at: string }[];
  if (recent.length >= PER_ACCOUNT_PER_DAY || (recent[0] && Date.parse(recent[0].at) > Date.now() - PER_ACCOUNT_GAP_MS)) return suppress('rate');
  const all = (db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.reset_requested' AND at >= ?").get(since(86_400_000)) as { n: number }).n;
  if (all >= ALL_PER_DAY) return suppress('cap');
  const kind = !u.password_hash && u.entra_oid ? 'microsoft' : 'link';
  audit(db, { actorId: u.id, actorLabel: u.email, action: 'auth.reset_requested', detail: { kind }, ip });
  return { send: true, kind, user: u };
}

export function resetEmail(cfg: Config, u: Target, token: string) {
  const link = `${cfg.publicUrl.replace(/\/$/, '')}/welcome#${token}`;
  return {
    subject: 'Reset your portal password',
    text: `Hello ${u.name},\n\nSomeone asked to reset the password for your Missinippi Airways Portal account. Use this link within ${RESET_MINUTES} minutes to choose a new one:\n${link}\n\n`
      + `The link works once.${u.totp_enabled ? ' You will still need your authenticator code to sign in.' : ''}\n`
      + `${u.entra_oid ? `\nYou can also sign in with your Microsoft work account; its password is reset at ${MICROSOFT_RESET_URL}.\n` : ''}`
      + '\nIf you did not ask for this, ignore this email; your password has not changed. If it keeps happening, tell Flight Ops.',
  };
}

export function microsoftEmail(u: Target) {
  return {
    subject: 'Your portal sign-in',
    text: `Hello ${u.name},\n\nYou sign in to the portal with your Microsoft work account, so there is no separate password to reset. `
      + `To reset your Microsoft password go to ${MICROSOFT_RESET_URL} or ask IT.\n\nIf you did not ask for this, ignore this email.`,
  };
}

/** Sends one email. The beta's outbox also lists it in the email log (Reminders), the only way to read it there. */
async function deliver(db: DB, mailer: Mailer, userId: number, to: string, subject: string, text: string): Promise<void> {
  await mailer.send(to, subject, `${text}\n\n— Missinippi Airways Portal`);
  // Real email is not copied into the log: it would keep a working link in the database, and failed log entries are retried.
  if (heldBack(mailer, to)) {
    db.prepare("INSERT INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, sent_at, status) VALUES (?,?,'email',?,?,?,?,?,'demo')")
      .run(userId, to, subject, text, `auth:${userId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, nowIso(), nowIso());
  }
}

/**
 * Handles "Forgot password?" for one typed email. Resolves after a fixed delay whatever happened; the email goes
 * out afterwards. `done` resolves when the email has been sent (tests wait on it).
 */
export async function requestPasswordReset(
  deps: { db: DB; cfg: Config; mailer: Mailer },
  typed: string,
  meta: { ip?: string },
  opts: { floorMs?: number } = {},
): Promise<{ done: Promise<void> }> {
  const { db, cfg, mailer } = deps;
  const started = Date.now();
  const p = db.transaction(() => plan(db, typed.trim(), meta.ip))();
  let token: string | null = null;
  if (p.send && p.kind === 'link') token = issueLink(db, p.user.id, 'reset', RESET_MINUTES);

  const done = (async () => {
    if (!p.send) return;
    const u = p.user;
    const m = token ? resetEmail(cfg, u, token) : microsoftEmail(u);
    try {
      await deliver(db, mailer, u.id, u.email, m.subject, m.text); // always the stored address, never what was typed
      audit(db, { actorId: u.id, actorLabel: u.email, action: 'auth.reset_sent', detail: { kind: p.kind, demo: heldBack(mailer, u.email) } });
    } catch (e) {
      audit(db, { actorId: u.id, actorLabel: u.email, action: 'auth.reset_send_failed', detail: { error: String((e as Error).message).slice(0, 300) } });
    }
  })();

  // The same wait for every answer (400-500 ms), so the time taken says nothing about the account.
  const floor = opts.floorMs ?? 400 + Math.floor(Math.random() * 100);
  const left = floor - (Date.now() - started);
  if (left > 0) await new Promise((r) => setTimeout(r, left));
  return { done };
}

/** "Your password was changed": to the account itself, after a reset link (not an invite) is used. */
export async function sendPasswordChanged(db: DB, mailer: Mailer, u: { userId: number; email: string; name: string; unlocked: boolean }) {
  if (!mailer.enabled) return;
  const when = new Date().toLocaleString('en-CA', { timeZone: timeZone(), year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
  const text = `Hello ${u.name},\n\nThe password for your Missinippi Airways Portal account was changed on ${when}. Every device was signed out.`
    + `${u.unlocked ? ' Your account was locked after wrong passwords; it is unlocked now.' : ''}\n\nIf this was not you, call Flight Ops right away.`;
  try {
    await deliver(db, mailer, u.userId, u.email, 'Your portal password was changed', text);
  } catch (e) {
    audit(db, { actorId: u.userId, actorLabel: u.email, action: 'auth.password_changed_notice_failed', detail: { error: String((e as Error).message).slice(0, 300) } });
  }
}
