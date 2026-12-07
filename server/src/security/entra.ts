// Optional sign-in with the company's Microsoft 365 (Entra ID) accounts: OpenID Connect, authorization code
// flow with PKCE, a tenant-locked issuer, and a full check of the ID token's signature and claims.
//
// Entra decides HOW someone proves who they are (password, Authenticator, Conditional Access, device rules).
// This app still decides WHAT they may do: a Microsoft sign-in only succeeds for someone an admin has already
// added to the binder, and their binder role and permissions apply exactly as with a local account.
import crypto from 'node:crypto';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import type { EntraConfig } from '../config.js';
import { b64url, postToken } from './oauth.js';
import { encryptJson, decryptJson } from './crypto.js';
import { audit } from './audit.js';
import { createSession, AuthError, releaseExpiredLocks } from './auth.js';

export interface EntraClaims { oid: string; tid: string; email: string; name: string }

interface Jwk { kid: string; kty: string; n: string; e: string; use?: string }
const SKEW_S = 300;

/** Only a path on this site: "//evil" and "/\evil" are treated by browsers as other sites, so they become "/". */
export function safeReturnTo(r: string | undefined): string {
  if (!r || !r.startsWith('/') || r.startsWith('//') || /[\\\u0000-\u001f]/.test(r)) return '/';
  return r;
}

/** opts.selectAccount: show Microsoft's account picker. Off when Microsoft is the only way in: someone already
 *  signed in to Microsoft (by the application proxy in front) then goes straight through, signing in once. */
export function makeEntra(cfg: EntraConfig, key: Buffer, opts: { selectAccount?: boolean } = {}) {
  const selectAccount = opts.selectAccount ?? true;
  const authority = `${cfg.authorityHost.replace(/\/$/, '')}/${encodeURIComponent(cfg.tenantId)}`;
  const issuer = `${authority}/v2.0`;
  let jwks: { keys: Jwk[]; at: number } | null = null;

  async function keys(force = false): Promise<Jwk[]> {
    if (!force && jwks && Date.now() - jwks.at < 24 * 3600_000) return jwks.keys;
    const res = await fetch(`${authority}/discovery/v2.0/keys`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new AuthError('Could not reach Microsoft to check the sign-in.');
    jwks = { keys: ((await res.json()) as { keys: Jwk[] }).keys, at: Date.now() };
    return jwks.keys;
  }

  /** Step 1: where to send the browser, plus an encrypted cookie that binds the reply to this browser. */
  function begin(returnTo = '/') {
    const state = b64url(crypto.randomBytes(24));
    const nonce = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const url = new URL(`${authority}/oauth2/v2.0/authorize`);
    url.search = new URLSearchParams({
      client_id: cfg.clientId, response_type: 'code', response_mode: 'query', redirect_uri: cfg.redirectUri,
      scope: 'openid profile email', state, nonce, code_challenge: challenge, code_challenge_method: 'S256', ...(selectAccount ? { prompt: 'select_account' } : {}),
    }).toString();
    const cookie = encryptJson(key, { state, nonce, verifier, returnTo: safeReturnTo(returnTo), exp: Date.now() + 10 * 60_000 });
    return { url: url.toString(), cookie };
  }

  async function verifyIdToken(idToken: string, nonce: string): Promise<EntraClaims> {
    const [h, p, s] = idToken.split('.');
    if (!h || !p || !s) throw new AuthError('Malformed sign-in token.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    if (header.alg !== 'RS256') throw new AuthError('Unexpected token algorithm.');
    let jwk = (await keys()).find((k) => k.kid === header.kid);
    if (!jwk) jwk = (await keys(true)).find((k) => k.kid === header.kid); // Microsoft rotates keys
    if (!jwk) throw new AuthError('Sign-in token signed with an unknown key.');
    const pub = crypto.createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' });
    if (!crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), pub, Buffer.from(s, 'base64url'))) throw new AuthError('Sign-in token signature is not valid.');
    const c = JSON.parse(Buffer.from(p, 'base64url').toString());
    const now = Math.floor(Date.now() / 1000);
    if (c.iss !== issuer) throw new AuthError('Sign-in came from another organisation.');
    if (c.tid !== cfg.tenantId) throw new AuthError('Sign-in came from another organisation.');
    if (c.aud !== cfg.clientId) throw new AuthError('Sign-in token was not meant for this app.');
    if (typeof c.exp !== 'number' || c.exp + SKEW_S < now) throw new AuthError('Sign-in token has expired.');
    if (typeof c.nbf === 'number' && c.nbf - SKEW_S > now) throw new AuthError('Sign-in token is not valid yet.');
    if (c.nonce !== nonce) throw new AuthError('Sign-in reply did not match this request.');
    if (!c.oid) throw new AuthError('Sign-in token has no user id.');
    // The account is found by the sign-in name (preferred_username), never the optional "email" claim, which
    // Microsoft does not check for every kind of account and which can be set to someone else's address.
    return { oid: c.oid, tid: c.tid, email: String(c.preferred_username ?? '').toLowerCase(), name: c.name ?? '' };
  }

  /** Step 2: Microsoft sent the browser back. Exchange the code, check the token, find the binder user. */
  async function complete(db: DB, q: { code?: string; state?: string; error?: string; error_description?: string }, cookie: string | undefined, meta: { ip?: string; ua?: string }) {
    if (q.error) throw new AuthError(`Microsoft sign-in did not complete: ${q.error_description?.split('\n')[0] ?? q.error}`);
    const saved = decryptJson<{ state: string; nonce: string; verifier: string; returnTo: string; exp: number } | null>(key, cookie ?? null, null);
    if (!saved || saved.exp < Date.now() || !q.state || q.state.length !== saved.state.length || !crypto.timingSafeEqual(Buffer.from(q.state), Buffer.from(saved.state)))
      throw new AuthError('This sign-in link has expired. Start again.');
    if (!q.code) throw new AuthError('Microsoft did not return a sign-in code.');
    const tok = await postToken(cfg, { grant_type: 'authorization_code', code: q.code, redirect_uri: cfg.redirectUri, code_verifier: saved.verifier, scope: 'openid profile email' });
    if (!tok.id_token) throw new AuthError('Microsoft did not return an ID token.');
    const claims = await verifyIdToken(tok.id_token, saved.nonce);
    const userId = linkUser(db, claims, meta);
    const token = createSession(db, userId, 'full', meta);
    db.prepare('UPDATE users SET last_login_at = ?, failed_attempts = 0 WHERE id = ?').run(nowIso(), userId);
    audit(db, { actorId: userId, actorLabel: claims.email, action: 'auth.signin', detail: { via: 'entra' }, ip: meta.ip });
    return { token, returnTo: saved.returnTo };
  }

  return { begin, complete, verifyIdToken, issuer };
}

/** Finds the binder account for a Microsoft identity. Never creates one: an admin must add the person first. */
export function linkUser(db: DB, c: EntraClaims, meta: { ip?: string } = {}): number {
  let u = db.prepare('SELECT id, status, access_expires_at, entra_oid FROM users WHERE entra_oid = ?').get(c.oid) as any;
  if (!u && c.email) {
    u = db.prepare('SELECT id, status, access_expires_at, entra_oid FROM users WHERE email = ? AND entra_oid IS NULL').get(c.email);
    if (u) {
      db.prepare(`UPDATE users SET entra_oid = ?, status = CASE WHEN status = 'invited' THEN 'active' ELSE status END, invite_token_hash = NULL, invite_expires_at = NULL WHERE id = ?`).run(c.oid, u.id);
      audit(db, { actorId: u.id, actorLabel: c.email, action: 'auth.entra_linked', ip: meta.ip });
      u.status = u.status === 'invited' ? 'active' : u.status;
    }
  }
  if (!u) {
    audit(db, { actorLabel: c.email || c.oid, action: 'auth.signin_failed', detail: { why: 'no binder account', via: 'entra' }, ip: meta.ip });
    throw new AuthError('You signed in with Microsoft, but you do not have a binder account yet. Ask an admin to add you.');
  }
  if (u.status === 'locked' && releaseExpiredLocks(db, u.id)) u.status = 'active';
  if (u.status !== 'active' || (u.access_expires_at && u.access_expires_at < nowIso())) {
    audit(db, { actorId: u.id, actorLabel: c.email, action: 'auth.signin_failed', detail: { why: u.status, via: 'entra' }, ip: meta.ip });
    throw new AuthError('This binder account is not active. Ask an admin.');
  }
  return u.id;
}
