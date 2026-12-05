// Microsoft accounts only (PB_AUTH_MODES=entra): people sign in once, through Microsoft, with no binder password.
import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { createSession } from '../src/security/auth.js';
import type { EntraConfig } from '../src/config.js';

const entra: EntraConfig = { tenantId: 'tenant-1', clientId: 'client-1', clientSecret: 'x', authorityHost: 'https://login.microsoftonline.com', redirectUri: 'https://binder.test/api/auth/entra/callback' } as EntraConfig;
type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
afterEach(async () => { await t.close(); });

/** A signed-in admin without a password sign-in (which Microsoft-only mode refuses). */
function adminClient() {
  const id = t.addUser('admin@x.ca', 'admin');
  const cookie = `__Host-pb_session=${createSession(t.db, id, 'full', {})}`;
  return (method: string, url: string, payload?: unknown) => t.app.inject({ method: method as any, url, headers: { cookie, 'x-pb-request': '1' }, payload: payload as any });
}

describe('Microsoft accounts only', () => {
  it('no password sign-in, and Microsoft goes straight through without an account picker', async () => {
    t = await testApp({ authModes: ['entra'], entra });
    expect((await t.app.inject({ method: 'GET', url: '/api/auth/config' })).json()).toMatchObject({ local: false, microsoft: true });
    const pw = await t.app.inject({ method: 'POST', url: '/api/auth/signin', headers: { 'x-pb-request': '1' }, payload: { email: 'a@x.ca', password: 'whatever' } });
    expect(pw.statusCode).toBe(400);
    const start = await t.app.inject({ method: 'GET', url: '/api/auth/entra/start' });
    expect(start.statusCode).toBe(302);
    expect(start.headers.location).toMatch(/^https:\/\/login\.microsoftonline\.com\/tenant-1\/oauth2\/v2\.0\/authorize\?/);
    expect(start.headers.location).not.toMatch(/prompt=/);
  });

  it('with passwords too, Microsoft shows the account picker as before', async () => {
    t = await testApp({ authModes: ['entra', 'local'], entra });
    const start = await t.app.inject({ method: 'GET', url: '/api/auth/entra/start' });
    expect(start.headers.location).toMatch(/prompt=select_account/);
  });

  it('the welcome email says to sign in with Microsoft, with no password link, and there is no password to reset', async () => {
    t = await testApp({ authModes: ['entra'], entra });
    const call = adminClient();
    const r = await call('POST', '/api/pilots', { name: 'Pat Example', email: 'pat@x.ca' });
    expect(r.statusCode, r.body).toBe(200);
    const mail = t.mailer.sent.find((m) => m.to === 'pat@x.ca')!;
    expect(mail.text).toMatch(/Open https:\/\/binder\.test and sign in with your company Microsoft account \(pat@x\.ca\)/);
    expect(mail.text).not.toMatch(/welcome#|Set your password/);
    const staff = await call('POST', '/api/users', { email: 'cp@x.ca', name: 'Chief', role: 'chief_pilot' });
    expect(staff.statusCode, staff.body).toBe(200);
    expect(t.mailer.sent.find((m) => m.to === 'cp@x.ca')!.text).toMatch(/company Microsoft account/);
    const reset = await call('POST', `/api/users/${staff.json().id}/reset-password`);
    expect(reset.statusCode).toBe(400);
    expect(reset.json().error).toMatch(/no binder password/);
  });

  it('with passwords, the welcome email still sets one', async () => {
    t = await testApp();
    const call = adminClient();
    expect((await call('POST', '/api/pilots', { name: 'Pat Example', email: 'pat@x.ca' })).statusCode).toBe(200);
    expect(t.mailer.sent.find((m) => m.to === 'pat@x.ca')!.text).toMatch(/Set your password here .*\nhttps:\/\/binder\.test\/welcome#/);
  });
});
