import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { loadConfig } from '../src/config.js';
import { prepareBeta } from '../src/demo/beta.js';
import { DEMO_PASSWORD } from '../src/lib/demo.js';
import { verifyAuditChain } from '../src/security/audit.js';

const CODE = 'beta-test-code';
let t: Awaited<ReturnType<typeof testApp>> | null = null;
afterEach(async () => { await t?.close(); t = null; });

async function beta() {
  t = await testApp({ beta: { accessCode: CODE } });
  await prepareBeta(t.ctx);
  const { app } = t;
  const form = (body: Record<string, string>, cookie = '') => ({ 'content-type': 'application/x-www-form-urlencoded', cookie, body: new URLSearchParams(body).toString() });
  const open = async () => {
    const r = await app.inject({ method: 'POST', url: '/beta/access', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ code: CODE, next: '/' }).toString() });
    const c = r.cookies.find((x) => x.name.endsWith('pb_beta'))!;
    return `${c.name}=${c.value}`;
  };
  const signIn = async (gate: string, email: string) => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/signin', headers: { cookie: gate, 'x-pb-request': '1' }, payload: { email, password: DEMO_PASSWORD } });
    expect(r.statusCode).toBe(200);
    const c = r.cookies.find((x) => x.name.endsWith('pb_session'))!;
    return `${gate}; ${c.name}=${c.value}`;
  };
  return { app, db: t.db, form, open, signIn };
}

describe('hosted beta', () => {
  it('refuses to start against anything real', () => {
    const base = { masterKey: Buffer.alloc(32), dataDir: '/tmp/pb-beta-cfg' } as const;
    const withEnv = (env: Record<string, string>, fn: () => unknown) => {
      const old = { ...process.env };
      Object.assign(process.env, { PB_BETA: 'true', PB_STORAGE: 'local' }, env);
      try { return fn(); } finally { process.env = old; }
    };
    expect(() => withEnv({}, () => loadConfig(base))).toThrow(/PB_BETA_ACCESS_CODE/);
    expect(() => withEnv({ PB_BETA_ACCESS_CODE: 'short' }, () => loadConfig(base))).toThrow(/8 characters/);
    expect(() => withEnv({ PB_BETA_ACCESS_CODE: CODE, PB_ENV: 'production' }, () => loadConfig(base))).toThrow(/production/);
    expect(() => withEnv({ PB_BETA_ACCESS_CODE: CODE, PB_SMTP_HOST: 'smtp.example.com' }, () => loadConfig(base))).toThrow(/email/);
    expect(() => withEnv({ PB_BETA_ACCESS_CODE: CODE, PB_MAIL_FROM_GRAPH: 'binder@contoso.ca', PB_GRAPH_TENANT_ID: 't', PB_GRAPH_CLIENT_ID: 'c', PB_GRAPH_CLIENT_SECRET: 's' }, () => loadConfig(base))).toThrow(/does not send email/);
    expect((withEnv({ PB_BETA_ACCESS_CODE: CODE }, () => loadConfig(base)) as any).beta).toEqual({ accessCode: CODE });
  });

  it('needs the access code for every page and API call', async () => {
    const { app, open } = await beta();
    let r = await app.inject({ method: 'GET', url: '/pilot/' });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe('/beta/access?next=%2Fpilot%2F');
    r = await app.inject({ method: 'GET', url: '/api/me' });
    expect(r.statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    r = await app.inject({ method: 'POST', url: '/beta/access', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'code=nope&next=%2F' });
    expect(r.statusCode).toBe(401);
    expect(r.cookies.find((c) => c.name.endsWith('pb_beta'))).toBeUndefined();
    // An outside "next" address is never followed.
    r = await app.inject({ method: 'POST', url: '/beta/access', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `code=${CODE}&next=%2F%2Fevil.example` });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe('/');
    const gate = await open();
    r = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: gate } });
    expect(r.statusCode).toBe(401); // past the code, the normal sign-in still applies
    expect(r.json().error).toBe('Please sign in.');
    r = await app.inject({ method: 'GET', url: '/beta/help', headers: { cookie: gate } });
    expect(r.body).toContain('admin@demo.local');
  });

  it('seeds made-up pilots with sample documents, and only the admin can reset', async () => {
    const { app, db, open, signIn, form } = await beta();
    expect((db.prepare('SELECT COUNT(*) n FROM pilots').get() as any).n).toBe(9);
    expect((db.prepare('SELECT COUNT(*) n FROM records WHERE document_id IS NOT NULL').get() as any).n).toBeGreaterThan(9);
    const gate = await open();

    // A pilot can't reset.
    const pilot = await signIn(gate, 'pilot1@demo.local');
    let r = await app.inject({ method: 'GET', url: '/beta/reset', headers: { cookie: pilot } });
    expect(r.body).toContain('Only the demo admin');
    r = await app.inject({ method: 'POST', url: '/beta/reset', headers: form({ t: 'x' }, pilot), payload: 't=x' });
    expect(r.statusCode).toBe(302);

    // Make a change, then reset as the admin.
    db.prepare("UPDATE pilots SET name = 'Changed Name' WHERE id = 1").run();
    const admin = await signIn(gate, 'admin@demo.local');
    r = await app.inject({ method: 'GET', url: '/beta/reset', headers: { cookie: admin } });
    const token = /name="t" value="([^"]+)"/.exec(r.body)![1];
    r = await app.inject({ method: 'POST', url: '/beta/reset', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: admin }, payload: 't=wrong' });
    expect(r.statusCode).toBe(302);
    expect((db.prepare('SELECT name FROM pilots WHERE id = 1').get() as any).name).toBe('Changed Name');
    r = await app.inject({ method: 'POST', url: '/beta/reset', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: admin }, payload: `t=${encodeURIComponent(token)}` });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('back to the original demo data');
    expect((db.prepare("SELECT COUNT(*) n FROM pilots WHERE name = 'Changed Name'").get() as any).n).toBe(0);
    expect((db.prepare('SELECT COUNT(*) n FROM pilots').get() as any).n).toBe(9);
    // Everyone is signed out, and the audit log starts a fresh, intact chain that records the reset.
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: admin } })).statusCode).toBe(401);
    expect(verifyAuditChain(db).ok).toBe(true);
    expect((db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'beta.reset'").get() as any).n).toBe(1);
    // The audit log is append-only again after the reset.
    expect(() => db.prepare('DELETE FROM audit_log').run()).toThrow(/append-only/);
  });
});
