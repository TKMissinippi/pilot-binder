import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { loadConfig } from '../src/config.js';
import { banner, prepareBeta, resetBeta } from '../src/demo/beta.js';
import { localNow } from '../src/jobs/scheduler.js';
import { judgeDisk, runHealthChecks } from '../src/setup/health.js';
import { DEMO_PASSWORD } from '../src/lib/demo.js';
import { verifyAuditChain } from '../src/security/audit.js';
import { accessOf, setAccess } from '../src/security/access.js';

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

  it('Microsoft sign-in and SharePoint only with PB_BETA_ALLOW_M365, a named admin and a test folder', () => {
    const base = { masterKey: Buffer.alloc(32), dataDir: '/tmp/pb-beta-cfg' } as const;
    const withEnv = (env: Record<string, string>, fn: () => unknown) => {
      const old = { ...process.env };
      Object.assign(process.env, { PB_BETA: 'true', PB_STORAGE: 'local', PB_BETA_ACCESS_CODE: CODE }, env);
      try { return fn(); } finally { process.env = old; }
    };
    const entra = { PB_ENTRA_CLIENT_ID: 'c', PB_ENTRA_TENANT_ID: 't', PB_ENTRA_CLIENT_SECRET: 's', PB_AUTH_MODES: 'local,entra' };
    const graph = { PB_GRAPH_TENANT_ID: 't', PB_GRAPH_CLIENT_ID: 'c', PB_GRAPH_CLIENT_SECRET: 's', PB_SHAREPOINT_SITE_ID: 'site', PB_SHAREPOINT_DRIVE_ID: 'drive' };
    // Off by default: both are refused, as before.
    expect(() => withEnv(entra, () => loadConfig(base))).toThrow(/does not use Microsoft sign-in/);
    expect(() => withEnv({ ...graph, PB_STORAGE: 'sharepoint' }, () => loadConfig(base))).toThrow(/PB_STORAGE=local/);
    const on = { PB_BETA_ALLOW_M365: 'true', PB_BETA_M365_ADMIN: 'Test.Admin@Example.ca' };
    expect(() => withEnv({ ...entra, PB_BETA_ALLOW_M365: 'true' }, () => loadConfig(base))).toThrow(/PB_BETA_M365_ADMIN/);
    expect(() => withEnv({ ...on, PB_BETA_M365_ADMIN: '<b>@x.ca' }, () => loadConfig(base))).toThrow(/PB_BETA_M365_ADMIN/);
    expect(() => withEnv(on, () => loadConfig(base))).toThrow(/set at least one/);
    expect(() => withEnv({ ...on, ...entra, PB_AUTH_MODES: 'entra' }, () => loadConfig(base))).toThrow(/must include local/);
    // Still never production, never email.
    expect(() => withEnv({ ...on, ...entra, PB_ENV: 'production' }, () => loadConfig(base))).toThrow(/production/);
    expect(() => withEnv({ ...on, ...entra, PB_SMTP_HOST: 'smtp.example.com' }, () => loadConfig(base))).toThrow(/email/);
    expect((withEnv({ ...on, ...entra }, () => loadConfig(base)) as any).beta).toEqual({ accessCode: CODE, m365: { admin: 'test.admin@example.ca' } });
    // SharePoint: only into a folder named as a test, never the default "Pilot Binders", no off-site copies there.
    const sp = { ...on, ...graph, PB_STORAGE: 'sharepoint' };
    expect(() => withEnv(sp, () => loadConfig(base))).toThrow(/test folder/);
    expect(() => withEnv({ ...sp, PB_SHAREPOINT_ROOT: 'Pilot Binders' }, () => loadConfig(base))).toThrow(/test folder/);
    expect(() => withEnv({ ...sp, PB_SHAREPOINT_ROOT: 'PTR beta', PB_OFFSITE_SHAREPOINT_FOLDER: 'Offsite beta' }, () => loadConfig(base))).toThrow(/off-site/);
    const ok = withEnv({ ...sp, PB_SHAREPOINT_ROOT: 'PTR beta' }, () => loadConfig(base)) as any;
    expect(ok.storage).toMatchObject({ kind: 'sharepoint', rootFolder: 'PTR beta' });
  });

  it('with Microsoft 365 testing on, the Microsoft admin is there, says so in the banner, and survives a reset', async () => {
    t = await testApp({ beta: { accessCode: CODE, m365: { admin: 'test.admin@example.ca' } } });
    await prepareBeta(t.ctx);
    const admin = () => t!.db.prepare('SELECT role, status, password_hash FROM users WHERE email = ?').get('test.admin@example.ca');
    expect(admin()).toEqual({ role: 'admin', status: 'active', password_hash: null });   // Microsoft sign-in only
    const r = await t.app.inject({ method: 'POST', url: '/beta/access', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ code: CODE, next: '/' }).toString() });
    const c = r.cookies.find((x) => x.name.endsWith('pb_beta'))!;
    const page = await t.app.inject({ method: 'GET', url: '/beta/help', headers: { cookie: `${c.name}=${c.value}` } });
    const home = await t.app.inject({ method: 'GET', url: '/', headers: { cookie: `${c.name}=${c.value}` } });
    if (home.headers['content-type']?.toString().startsWith('text/html') && home.body.includes('<body')) expect(home.body).toContain('Connected to Microsoft 365 for testing');
    expect(page.statusCode).toBe(200);
    expect(banner(true)).toContain('Connected to Microsoft 365 for testing');
    expect(banner(false)).not.toContain('Microsoft');
    await resetBeta(t.ctx, 'test');
    expect(admin()).toEqual({ role: 'admin', status: 'active', password_hash: null });
    expect(await prepareBeta(t.ctx)).toBe(false);
    expect(admin()).toMatchObject({ role: 'admin' });
    // Admin taken away on Users and access stays taken away after a restart (a restart used to make it admin again).
    const id = (t.db.prepare('SELECT id FROM users WHERE email = ?').get('test.admin@example.ca') as { id: number }).id;
    setAccess(t.db, id, ['chief_pilot'], []);
    expect(await prepareBeta(t.ctx)).toBe(false);
    expect(accessOf(t.db, id).roles).toEqual(['chief_pilot']);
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

  it('lets a phone fetch the home-screen icons and manifests without the code', async () => {
    const { app } = await beta();
    for (const base of ['', '/pilot']) {
      for (const f of ['/manifest.webmanifest', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/favicon.ico']) {
        const r = await app.inject({ method: 'GET', url: base + f });
        expect(r.headers.location, base + f).toBeUndefined();
        expect(r.statusCode, base + f).not.toBe(401);
      }
    }
    // Anything else in the app folders still needs the code.
    expect((await app.inject({ method: 'GET', url: '/pilot/sw.js' })).statusCode).toBe(302);
  });

  it('an invite link opened without the code keeps its token through the code step', async () => {
    const { app } = await beta();
    // /welcome#token: the server only sees /welcome, and sends the visitor to the access page.
    let r = await app.inject({ method: 'GET', url: '/welcome' });
    expect(r.headers.location).toBe('/beta/access?next=%2Fwelcome');
    // The form has no action, so the browser posts to the page's own address with the #token still on it, and keeps
    // the token on the redirect that follows (it has no fragment of its own). An action would drop the token.
    r = await app.inject({ method: 'GET', url: '/beta/access?next=%2Fwelcome' });
    expect(r.body).toMatch(/<form method="post">/);
    expect(r.body).not.toMatch(/<form[^>]*action=/);
    r = await app.inject({ method: 'POST', url: '/beta/access?next=%2Fwelcome', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `code=${CODE}&next=%2Fwelcome` });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe('/welcome');
    expect(r.cookies.find((c) => c.name.endsWith('pb_beta'))).toBeDefined();
  });

  it('leaves today\'s reminders for the "Send today\'s reminders now" button, after a first start and a reset', async () => {
    const { db } = await beta();
    const marker = () => (db.prepare("SELECT value FROM settings WHERE key = 'job.reminders'").get() as { value: string } | undefined)?.value;
    expect(marker()).toBe(localNow(t!.ctx.cfg.timezone).date);
    expect((db.prepare("SELECT COUNT(*) n FROM notifications").get() as any).n).toBe(0);
    await resetBeta(t!.ctx, 'test');
    expect(marker()).toBe(localNow(t!.ctx.cfg.timezone).date);
  });

  it('keeps the phone notification key through a reset, so phones that had notifications on can still be reached', async () => {
    await beta();
    const key = t!.app.push.publicKey();
    await resetBeta(t!.ctx, 'test');
    expect(t!.app.push.publicKey()).toBe(key);
  });

  it('keeps the access page out of search engines and out of saved passwords, and tells the apps when the code lapsed', async () => {
    const { app } = await beta();
    let r = await app.inject({ method: 'GET', url: '/beta/access' });
    expect(r.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(r.body).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(r.body).toMatch(/name="code" type="text" autocomplete="off"/);
    expect(r.body).not.toContain('current-password');
    r = await app.inject({ method: 'GET', url: '/robots.txt' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('Disallow: /');
    r = await app.inject({ method: 'GET', url: '/api/me' });
    expect(r.statusCode).toBe(401);
    expect(r.headers['x-pb-beta-gate']).toBe('1');
  });

  it('offers "Reset demo data" in the banner to the admin only', async () => {
    const { app, open, signIn } = await beta();
    expect(banner(false)).toContain('/beta/reset');
    expect(banner(false, false)).not.toContain('/beta/reset');
    const gate = await open();
    const home = async (cookie: string, url = '/') => app.inject({ method: 'GET', url, headers: { cookie } });
    const first = await home(gate);
    // The apps' pages are there only when they are built (as in CI and the beta image).
    if (!String(first.headers['content-type'] ?? '').startsWith('text/html') || !first.body.includes('<body')) return;
    expect(first.body).toContain('/beta/reset');
    expect((await home(await signIn(gate, 'admin@demo.local'))).body).toContain('/beta/reset');
    const pilot = await signIn(gate, 'pilot1@demo.local');
    expect((await home(pilot)).body).not.toContain('/beta/reset');
    const pilotApp = await home(gate, '/pilot/');
    if (pilotApp.body.includes('<body')) expect(pilotApp.body).not.toContain('/beta/reset');
  });

  it('server health: a small, mostly free disk is fine, and lines that cannot apply to the beta are not problems', async () => {
    expect(judgeDisk(0.9 * 1024 ** 3, 1024 ** 3, '/data').status).toBe('ok');           // the beta's 1 GB disk
    expect(judgeDisk(0.5 * 1024 ** 3, 500 * 1024 ** 3, 'D:\\PilotBinder').status).toBe('fail');
    expect(judgeDisk(3 * 1024 ** 3, 500 * 1024 ** 3, 'D:\\PilotBinder').status).toBe('warn');
    expect(judgeDisk(0.05 * 1024 ** 3, 1024 ** 3, '/data').status).toBe('fail');
    expect(judgeDisk(0.9 * 1024 ** 3, 1024 ** 3, '/data').detail).toContain('(/data)');
    await beta();
    const checks = await runHealthChecks(t!.ctx);
    const by = (id: string) => checks.find((c) => c.id === id)!;
    expect(by('email')).toMatchObject({ status: 'off' });
    expect(by('email').detail).toContain('Email log');
    expect(by('signdoor')).toMatchObject({ status: 'off' });
    expect(by('storage').status).toBe('ok');
    for (const c of checks.filter((x) => ['email', 'signdoor', 'storage', 'backup', 'av'].includes(x.id))) expect(`${c.detail} ${c.fix ?? ''}`).not.toMatch(/setup wizard/);
  });

  it('limits wrong access codes to 10 a minute from one address', async () => {
    const { app, open } = await beta();
    const guess = (remoteAddress: string, code = 'wrong-guess') => app.inject({ method: 'POST', url: '/beta/access', remoteAddress, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ code, next: '/' }).toString() });
    for (let i = 0; i < 10; i++) expect((await guess('198.51.100.7')).statusCode).toBe(401);
    expect((await guess('198.51.100.7')).statusCode).toBe(429);
    expect((await guess('198.51.100.7', CODE)).statusCode).toBe(429); // even the right code waits out the minute
    expect((await guess('198.51.100.8')).statusCode).toBe(401);       // another address has its own allowance
    // The reset form, past the access code, has the same limit.
    const gate = await open();
    const reset = () => app.inject({ method: 'POST', url: '/beta/reset', remoteAddress: '198.51.100.9', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: gate }, payload: 't=x' });
    for (let i = 0; i < 10; i++) expect((await reset()).statusCode).toBe(302);
    expect((await reset()).statusCode).toBe(429);
  });

  it('seeds made-up pilots with sample documents, and only the admin can reset', async () => {
    const { app, db, open, signIn, form } = await beta();
    expect((db.prepare('SELECT COUNT(*) n FROM pilots').get() as any).n).toBe(14);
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
    // The reset empties the backup folder but keeps the folder itself (its parent may not be writable, as on Render).
    const backupDir = t!.ctx.cfg.backupDir;
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'old.bak'), 'x');
    const folderId = fs.statSync(backupDir).ino;
    r = await app.inject({ method: 'POST', url: '/beta/reset', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: admin }, payload: `t=${encodeURIComponent(token)}` });
    expect(fs.statSync(backupDir).ino).toBe(folderId);
    expect(fs.existsSync(path.join(backupDir, 'old.bak'))).toBe(false);
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('back to the original demo data');
    expect((db.prepare("SELECT COUNT(*) n FROM pilots WHERE name = 'Changed Name'").get() as any).n).toBe(0);
    expect((db.prepare('SELECT COUNT(*) n FROM pilots').get() as any).n).toBe(14);
    // Everyone is signed out, and the audit log starts a fresh, intact chain that records the reset.
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: admin } })).statusCode).toBe(401);
    expect(verifyAuditChain(db).ok).toBe(true);
    expect((db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'beta.reset'").get() as any).n).toBe(1);
    // The audit log is append-only again after the reset.
    expect(() => db.prepare('DELETE FROM audit_log').run()).toThrow(/append-only/);
    // The demo accounts work again straight after the reset.
    for (const e of ['admin@demo.local', 'chief@demo.local', 'pilot1@demo.local']) expect(await signIn(await open(), e)).toBeTruthy();
  });
});
