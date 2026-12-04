// Minimal OAuth 2.0 client for Microsoft Entra ID, using only Node's crypto and fetch.
// Used for two separate things:
//   1. the app's own identity when it talks to SharePoint (client credentials, app-only), and
//   2. optional staff and pilot sign-in with their Microsoft 365 account (authorization code + PKCE).
// A certificate (private_key_jwt) is preferred over a client secret: nothing reusable crosses the wire.
import fs from 'node:fs';
import crypto from 'node:crypto';

export interface ClientCreds {
  tenantId: string;
  clientId: string;
  clientSecret?: string;
  certPath?: string;
  certThumbprint?: string;
  authorityHost: string;
}

export const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function tokenEndpoint(c: ClientCreds) {
  return `${c.authorityHost.replace(/\/$/, '')}/${encodeURIComponent(c.tenantId)}/oauth2/v2.0/token`;
}

/** A signed JWT that proves the app holds the certificate's private key (RFC 7523). */
export function clientAssertion(c: ClientCreds, now = Date.now()): string {
  if (!c.certPath || !c.certThumbprint) throw new Error('No certificate configured');
  const key = crypto.createPrivateKey(fs.readFileSync(c.certPath));
  const header = { alg: 'RS256', typ: 'JWT', x5t: b64url(Buffer.from(c.certThumbprint.replace(/[^0-9a-f]/gi, ''), 'hex')) };
  const iat = Math.floor(now / 1000);
  const claims = { aud: tokenEndpoint(c), iss: c.clientId, sub: c.clientId, jti: crypto.randomUUID(), iat, nbf: iat, exp: iat + 600 };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(input), key);
  return `${input}.${b64url(sig)}`;
}

export function clientAuthParams(c: ClientCreds): Record<string, string> {
  if (c.certPath && c.certThumbprint) {
    return { client_id: c.clientId, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: clientAssertion(c) };
  }
  if (c.clientSecret) return { client_id: c.clientId, client_secret: c.clientSecret };
  throw new Error('No client credential configured');
}

export class OAuthError extends Error {
  constructor(message: string, public status?: number, public code?: string) { super(message); }
}

export async function postToken(c: ClientCreds, params: Record<string, string>) {
  const res = await fetch(tokenEndpoint(c), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...clientAuthParams(c), ...params }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new OAuthError(`Token request failed: ${body.error ?? res.status} ${body.error_description?.split('\n')[0] ?? ''}`.trim(), res.status, body.error);
  return body as { access_token: string; expires_in: number; id_token?: string; token_type: string };
}

/** Caches an app-only token and refreshes it five minutes before it expires. */
export function appTokenSource(c: ClientCreds, scope: string) {
  let cached: { token: string; until: number } | null = null;
  let inflight: Promise<string> | null = null;
  return {
    async get(): Promise<string> {
      if (cached && Date.now() < cached.until) return cached.token;
      inflight ??= postToken(c, { grant_type: 'client_credentials', scope })
        .then((t) => { cached = { token: t.access_token, until: Date.now() + (t.expires_in - 300) * 1000 }; return t.access_token; })
        .finally(() => { inflight = null; });
      return inflight;
    },
    clear() { cached = null; },
  };
}
