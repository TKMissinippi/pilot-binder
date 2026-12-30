import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import QRCode from 'qrcode';
import { signInPassword, signInCode, startTotpEnrolment, revokeSession, redeemLink, getSession, createSession, needsTwoStep, AuthError } from '../security/auth.js';
import { totpUri } from '../security/totp.js';
import { getSettings } from '../lib/settings.js';
import { audit } from '../security/audit.js';
import { requireActor, HttpError } from '../app.js';
import { requestPasswordReset, sendPasswordChanged, forgotMode, MICROSOFT_RESET_URL } from '../security/forgot.js';
import { addressCeiling, signInKey, SIGNIN_PER_ACCOUNT, AUTH_PER_ADDRESS } from '../security/limits.js';

export async function authRoutes(app: FastifyInstance) {
  const { db, key, cfg, entra, mailer } = app.ctx;
  const meta = (req: any) => ({ ip: req.ip, ua: req.headers['user-agent'] });
  // Each sign-in step: 10 a minute per address and account, and 300 a minute per address in all (security/limits.ts).
  // Counted after the body is read, so the account is known.
  const ceiling = addressCeiling();
  const strict = { onRequest: ceiling, config: { rateLimit: { max: SIGNIN_PER_ACCOUNT, timeWindow: '1 minute', hook: 'preHandler' as const, keyGenerator: signInKey(app.cookieName) } } };
  // Microsoft sign-in has no account until Microsoft answers, so only the per-address ceiling applies.
  const entraLimit = { onRequest: ceiling, config: { rateLimit: { max: AUTH_PER_ADDRESS, timeWindow: '1 minute' } } };

  app.get('/auth/config', async () => ({
    local: cfg.authModes.includes('local'),
    microsoft: cfg.authModes.includes('entra') && !!entra,
    breakGlass: !cfg.authModes.includes('local'), // Microsoft only: the administrator's emergency password sign-in
    forgot: forgotMode(cfg, db, mailer),
    microsoftReset: MICROSOFT_RESET_URL,
  }));

  // "Forgot password?" (security/forgot.ts). The same answer, after the same wait, whatever was typed.
  // Limits: 10 a minute per address and email (like sign-in), and 20 an hour per address.
  const forgotCeiling = addressCeiling(20, 3600_000);
  app.post('/auth/forgot', { onRequest: [ceiling, forgotCeiling], config: strict.config }, async (req) => {
    if (forgotMode(cfg, db, mailer) === 'off') throw new HttpError(404, 'Ask Flight Ops to send you a reset link.');
    const b = z.object({ email: z.string().email().max(200) }).parse(req.body);
    const r = await requestPasswordReset({ db, cfg, mailer }, b.email, { ip: req.ip });
    r.done.catch((e) => req.log.error(e));
    return { ok: true };
  });

  app.post('/auth/signin', strict, async (req, reply) => {
    const b = z.object({ email: z.string().email().max(200), password: z.string().min(1).max(256), breakGlass: z.boolean().optional() }).parse(req.body);
    // Microsoft accounts only: a password works only as the administrator's emergency way in, for when Microsoft
    // sign-in is down (docs/SECURITY-REVIEW.md: one break-glass admin, password in the vault, with two-step).
    const breakGlass = !cfg.authModes.includes('local');
    if (breakGlass && !b.breakGlass) throw new HttpError(400, 'Sign in with your Microsoft account.');
    const r = await signInPassword(db, key, b.email, b.password, meta(req), { breakGlass });
    app.setSessionCookie(reply, r.token);
    return { stage: r.stage, enrolNeeded: r.enrolNeeded };
  });

  // Mid sign-in only: show the authenticator QR code the first time.
  app.get('/auth/enrol', strict, async (req) => {
    const sess = getSession(db, req.cookies[app.cookieName], { allowPartial: true });
    if (!sess || sess.stage !== 'password') throw new AuthError('Start again from your email and password.');
    const user = db.prepare('SELECT email FROM users WHERE id = ?').get(sess.user_id) as { email: string };
    const secret = startTotpEnrolment(db, key, sess.user_id);
    const uri = totpUri(secret, user.email, 'PTR');
    return { secret, uri, qr: await QRCode.toDataURL(uri, { margin: 1, width: 220 }) };
  });

  app.post('/auth/code', strict, async (req, reply) => {
    const b = z.object({ code: z.string().regex(/^\d{6}$/, 'Six digits') }).parse(req.body);
    const r = signInCode(db, key, req.cookies[app.cookieName] ?? '', b.code, meta(req));
    app.setSessionCookie(reply, r.token);
    return { ok: true };
  });

  app.post('/auth/signout', async (req, reply) => {
    const token = req.cookies[app.cookieName];
    if (token) {
      if (req.actor) audit(db, { actorId: req.actor.id, actorLabel: req.actor.name, action: 'auth.signout', ip: req.ip });
      revokeSession(db, token);
    }
    app.setSessionCookie(reply, null);
    return { ok: true };
  });

  // Invite and password-reset links land here.
  // Setting the password signs the person in, so nobody types it again straight away: the link proved the inbox
  // and they have just chosen the password. Two-step sign-in still applies: the session starts at the code step
  // (or the authenticator set-up), exactly as after typing the password.
  app.post('/auth/redeem', strict, async (req, reply) => {
    const b = z.object({ token: z.string().min(20).max(200), password: z.string().min(1).max(256) }).parse(req.body);
    const r = await redeemLink(db, b.token, b.password, { ip: req.ip });
    // A reset signs out every device and tells the person by email; they sign in again with the new password.
    if (r.kind === 'reset') { sendPasswordChanged(db, mailer, r).catch((e) => req.log.error(e)); return { ok: true, kind: r.kind, stage: null }; }
    const userId = r.userId;
    const u = db.prepare('SELECT email, role, status, totp_enabled FROM users WHERE id = ?').get(userId) as { email: string; role: any; status: string; totp_enabled: number };
    if (!cfg.authModes.includes('local') || u.status !== 'active') return { ok: true, kind: r.kind, stage: null };
    const stage = needsTwoStep(db, u.role) || u.totp_enabled ? 'password' : 'full';
    const session = db.transaction(() => { // saved with its audit entry
      const s = createSession(db, userId, stage, meta(req));
      audit(db, { actorId: userId, actorLabel: u.email, action: stage === 'full' ? 'auth.signin' : 'auth.password_ok', detail: { via: 'password set from link' }, ip: req.ip });
      if (stage === 'full') db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), userId);
      return s;
    })();
    app.setSessionCookie(reply, session);
    return { ok: true, kind: r.kind, stage, enrolNeeded: stage === 'password' && !u.totp_enabled, pilot: u.role === 'pilot' };
  });

  app.get('/me', async (req) => {
    const a = requireActor(req);
    const s = getSettings(db);
    const u = db.prepare('SELECT email, totp_enabled, tour_seen_at FROM users WHERE id = ?').get(a.id) as { email: string; totp_enabled: number; tour_seen_at: string | null };
    const unread = (db.prepare('SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND channel = \'app\' AND read_at IS NULL').get(a.id) as { n: number }).n;
    return {
      ...a, email: u.email, twoStep: !!u.totp_enabled, unread,
      // New to PTR: the tour plays by itself, once (web/src/tour/Tour.tsx).
      tourSeen: !!u.tour_seen_at,
      // What the screens offer; every one is checked again on the server when used.
      can: { onboard: app.ctx.policy.can(a, 'pilots.onboard'), approveProfile: app.ctx.policy.can(a, 'pilot.approveProfile'), approveOwnEntries: app.ctx.policy.approvesOwnEntries(a), bookTraining: app.ctx.policy.can(a, 'calendar.edit'), rotations: app.ctx.policy.can(a, 'rotations.manage') },
      settings: { idleMinutes: s.idleMinutes, pilotsCanSeeDocs: s.pilotsCanSeeDocs, pilotsCanUpload: s.pilotsCanUpload, pilotsCanEditProfile: s.pilotsCanEditProfile, staffPortalUrl: s.staffPortalUrl,
        // This person's own binder shows them only how current they are (Admin settings): no documents in the pilot app.
        currencyOnly: app.ctx.policy.currencyOnly(a, a.pilotId) },
      storage: cfg.storage.kind,
    };
  });

  if (entra) {
    app.get('/auth/entra/start', entraLimit, async (req, reply) => {
      const q = z.object({ returnTo: z.string().max(200).optional() }).parse(req.query);
      const { url, cookie } = entra.begin(q.returnTo);
      reply.setCookie('pb_oidc', cookie, { httpOnly: true, secure: !cfg.devInsecureCookies, sameSite: 'lax', path: '/api/auth/entra', maxAge: 600 });
      return reply.redirect(url);
    });
    app.get('/auth/entra/callback', entraLimit, async (req, reply) => {
      reply.clearCookie('pb_oidc', { path: '/api/auth/entra' });
      try {
        const r = await entra.complete(db, req.query as any, req.cookies.pb_oidc, meta(req));
        app.setSessionCookie(reply, r.token);
        return reply.redirect(r.returnTo);
      } catch (e) {
        const msg = e instanceof AuthError ? e.message : 'Microsoft sign-in failed.';
        if (!(e instanceof AuthError)) req.log.error(e);
        return reply.redirect(`/signin?error=${encodeURIComponent(msg)}`);
      }
    });
  }

  // The tour has been shown (finished, skipped or closed): it does not play by itself again, on any device.
  app.post('/me/tour-seen', async (req) => {
    const a = requireActor(req);
    db.prepare('UPDATE users SET tour_seen_at = ? WHERE id = ? AND tour_seen_at IS NULL').run(new Date().toISOString(), a.id);
    return { ok: true };
  });

  // Sessions of the signed-in user (to see and end other devices).
  app.get('/me/sessions', async (req) => {
    const a = requireActor(req);
    return db.prepare('SELECT substr(id,1,8) AS id, created_at, last_seen_at, ip, user_agent FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND stage = \'full\' AND expires_at > ? ORDER BY last_seen_at DESC').all(a.id, new Date().toISOString());
  });
}
