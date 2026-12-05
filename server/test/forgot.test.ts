// "Forgot password?" self-service (security/forgot.ts).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { testApp, PW } from './helpers/app.js';
import { updateSettings } from '../src/lib/settings.js';
import { verifyAuditChain } from '../src/security/audit.js';
import { sha256 } from '../src/security/crypto.js';
import { totpAt } from '../src/security/totp.js';
import { collectSecurityAlerts } from '../src/lib/securityAlerts.js';
import { emailLog } from '../src/lib/reminders.js';
import { requestPasswordReset, PER_ACCOUNT_GAP_MS } from '../src/security/forgot.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let ipN = 0;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { vi.useRealTimers(); await t.close(); });

const H = { 'x-pb-request': '1' };
/** Each call from its own address unless one is given, so the per-address limits only bite where a test means it. */
const forgot = (email: string, ip = `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}`) =>
  t.app.inject({ method: 'POST', url: '/api/auth/forgot', headers: H, payload: { email }, remoteAddress: ip });
const redeem = (token: string, password: string) => t.app.inject({ method: 'POST', url: '/api/auth/redeem', headers: H, payload: { token, password } });
const signin = (email: string, password: string) => t.app.inject({ method: 'POST', url: '/api/auth/signin', headers: H, payload: { email, password }, remoteAddress: `10.8.0.${++ipN % 250}` });
const settle = () => new Promise((r) => setTimeout(r, 30)); // the email goes out just after the answer
const tokenIn = (text: string) => text.match(/welcome#([\w-]+)/)?.[1];
const audits = (action: string) => t.db.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id').all(action) as any[];
const NEW_PW = 'A brand new pass phrase 2026';

describe('forgot password', () => {
  it('gives the same answer for every kind of account, and emails only the ones that can reset', async () => {
    t.addUser('active@x.ca', 'pilot');
    const locked = t.addUser('locked@x.ca', 'pilot'); t.db.prepare("UPDATE users SET status = 'locked' WHERE id = ?").run(locked);
    const off = t.addUser('off@x.ca', 'pilot'); t.db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(off);
    const gone = t.addUser('gone@x.ca', 'auditor'); t.db.prepare("UPDATE users SET access_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(gone);
    t.db.prepare("INSERT INTO users (email, name, role, status, entra_oid) VALUES ('ms@x.ca', 'Ms Person', 'pilot', 'active', 'oid-1')").run();
    const answers = [];
    for (const e of ['active@x.ca', 'nobody@x.ca', 'locked@x.ca', 'off@x.ca', 'gone@x.ca', 'ms@x.ca']) {
      const r = await forgot(e);
      answers.push([r.statusCode, r.body]);
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]).toEqual([200, '{"ok":true}']);
    await settle();
    const to = t.mailer.sent.map((m) => m.to).sort();
    expect(to).toEqual(['active@x.ca', 'locked@x.ca', 'ms@x.ca']);
    const ms = t.mailer.sent.find((m) => m.to === 'ms@x.ca')!;
    expect(ms.subject).toBe('Your Pilot Binder sign-in');
    expect(tokenIn(ms.text)).toBeUndefined();
    expect(ms.text).toContain('https://aka.ms/sspr');
    expect(audits('auth.reset_suppressed').map((a) => JSON.parse(a.detail).why).sort()).toEqual(['disabled', 'expired', 'unknown']);
    expect(audits('auth.reset_sent')).toHaveLength(3);
    expect(verifyAuditChain(t.db).ok).toBe(true);
  });

  it('takes about the same time whether or not the account exists', async () => {
    t.addUser('real@x.ca', 'pilot');
    const time = async (e: string) => { const s = Date.now(); await forgot(e); return Date.now() - s; };
    const known = await time('real@x.ca');
    const unknown = await time('fake@x.ca');
    expect(known).toBeGreaterThanOrEqual(390);
    expect(unknown).toBeGreaterThanOrEqual(390);
    expect(Math.abs(known - unknown)).toBeLessThan(250);
  });

  it('emails a hashed, 30-minute, one-time link to the stored address, and asking again replaces it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const id = t.addUser('Pilot.One@x.ca', 'pilot');
    // An admin-sent link is replaced too: only the newest link works.
    const admin = await t.login((t.addUser('admin@x.ca', 'admin'), 'admin@x.ca'));
    await admin.post(`/api/users/${id}/reset-password`);
    const adminToken = tokenIn(t.mailer.sent[0].text)!;

    await forgot('pilot.one@X.CA'); // case typed differently
    await settle();
    const m1 = t.mailer.sent[1];
    expect(m1.to).toBe('Pilot.One@x.ca');
    expect(m1.subject).toBe('Reset your Pilot Binder password');
    const t1 = tokenIn(m1.text)!;
    const row = t.db.prepare('SELECT reset_token_hash, reset_expires_at FROM users WHERE id = ?').get(id) as any;
    expect(row.reset_token_hash).toBe(sha256(t1));
    expect(JSON.stringify(row)).not.toContain(t1);
    const mins = (Date.parse(row.reset_expires_at) - Date.now()) / 60_000;
    expect(mins).toBeGreaterThan(29); expect(mins).toBeLessThanOrEqual(30);

    vi.setSystemTime(Date.now() + PER_ACCOUNT_GAP_MS + 1000);
    await forgot('pilot.one@x.ca');
    await settle();
    const t2 = tokenIn(t.mailer.sent[2].text)!;
    expect((await redeem(adminToken, NEW_PW)).statusCode).toBe(401);
    expect((await redeem(t1, NEW_PW)).statusCode).toBe(401);
    // Past 30 minutes the newest one is dead too.
    vi.setSystemTime(Date.now() + 31 * 60_000);
    const late = await redeem(t2, NEW_PW);
    expect(late.statusCode).toBe(401);
    expect(late.json().error).toMatch(/expired or was already used/);
  });

  it('asking signs nobody out; using the link signs out everywhere, unlocks, keeps two-step, and tells the person', async () => {
    updateSettings(t.db, { twoStepPilots: true });
    const id = t.addUser('p@x.ca', 'pilot');
    // Two-step set up, then a session on another device.
    const s1 = await signin('p@x.ca', PW);
    const cookie = `${s1.cookies[0].name}=${s1.cookies[0].value}`;
    const enrol = (await t.app.inject({ method: 'GET', url: '/api/auth/enrol', headers: { cookie } })).json();
    const full = await t.app.inject({ method: 'POST', url: '/api/auth/code', headers: { cookie, ...H }, payload: { code: totpAt(enrol.secret, Date.now()) } });
    const device = `${full.cookies[0].name}=${full.cookies[0].value}`;
    const secretBefore = (t.db.prepare('SELECT totp_secret_enc FROM users WHERE id = ?').get(id) as any).totp_secret_enc;

    await forgot('p@x.ca');
    await settle();
    expect((await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: device } })).statusCode).toBe(200);
    const token = tokenIn(t.mailer.sent[0].text)!;
    expect(t.mailer.sent[0].text).toContain('still need your authenticator code');

    t.db.prepare("UPDATE users SET status = 'locked', failed_attempts = 5 WHERE id = ?").run(id);
    const r = await redeem(token, NEW_PW);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, kind: 'reset', stage: null });
    await settle();
    expect((await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: device } })).statusCode).toBe(401);
    const u = t.db.prepare('SELECT status, failed_attempts, totp_enabled, totp_secret_enc FROM users WHERE id = ?').get(id) as any;
    expect(u).toEqual({ status: 'active', failed_attempts: 0, totp_enabled: 1, totp_secret_enc: secretBefore });
    const changed = t.mailer.sent[1];
    expect(changed.subject).toBe('Your Pilot Binder password was changed');
    expect(changed.text).toMatch(/unlocked now/);
    expect(JSON.parse(audits('auth.password_set').at(-1).detail)).toEqual({ via: 'reset', unlocked: true });
    // The next sign-in still stops at the authenticator code.
    expect((await signin('p@x.ca', NEW_PW)).json()).toEqual({ stage: 'password', enrolNeeded: false });
  });

  it('sets the password once when the same link is sent twice at the same moment', async () => {
    t.addUser('twice@x.ca', 'pilot');
    await forgot('twice@x.ca'); await settle();
    const token = tokenIn(t.mailer.sent[0].text)!;
    const [a, b] = await Promise.all([redeem(token, NEW_PW), redeem(token, 'Another long pass phrase 77')]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 401]);
    expect(audits('auth.password_set')).toHaveLength(1);
  });

  it('limits emails per account silently, and requests per address with a 429', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    t.addUser('limit@x.ca', 'pilot');
    await forgot('limit@x.ca');
    await forgot('limit@x.ca'); // within 2 minutes
    for (let i = 0; i < 3; i++) { vi.setSystemTime(Date.now() + PER_ACCOUNT_GAP_MS + 1000); await forgot('limit@x.ca'); }
    await settle();
    expect(t.mailer.sent).toHaveLength(3); // 3 a day
    expect(audits('auth.reset_suppressed').map((a) => JSON.parse(a.detail).why)).toEqual(['rate', 'rate']);

    const codes = [];
    for (let i = 0; i < 21; i++) codes.push((await forgot(`x${i}@x.ca`, '10.7.7.7')).statusCode);
    expect(codes.slice(0, 20).every((c) => c === 200)).toBe(true);
    expect(codes[20]).toBe(429);
  });

  it('alerts admins to a burst of requests from one address', async () => {
    collectSecurityAlerts(t.db);
    for (let i = 0; i < 10; i++) await requestPasswordReset(t.ctx, `probe${i}@x.ca`, { ip: '10.6.6.6' }, { floorMs: 0 });
    expect(collectSecurityAlerts(t.db).alerts.join('\n')).toMatch(/10 "Forgot password\?" requests from 10\.6\.6\.6/);
  });

  it('is off when the setting is off or email is not set up, and the sign-in page says so', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/api/auth/config' })).json().forgot).toBe('email');
    updateSettings(t.db, { selfServiceReset: false });
    expect((await t.app.inject({ method: 'GET', url: '/api/auth/config' })).json().forgot).toBe('off');
    expect((await forgot('a@x.ca')).statusCode).toBe(404);
    updateSettings(t.db, { selfServiceReset: true });
    t.mailer.enabled = false;
    expect((await t.app.inject({ method: 'GET', url: '/api/auth/config' })).json().forgot).toBe('off');
    expect((await forgot('a@x.ca')).statusCode).toBe(404);
  });

  it('in the beta, keeps the email in the email log instead of sending it', async () => {
    t.mailer.demo = true;
    t.addUser('beta@x.ca', 'pilot');
    expect((await t.app.inject({ method: 'GET', url: '/api/auth/config' })).json().forgot).toBe('beta');
    await forgot('beta@x.ca'); await settle();
    const log = emailLog(t.db);
    expect(log[0]).toMatchObject({ recipient: 'beta@x.ca', subject: 'Reset your Pilot Binder password', status: 'demo' });
    expect(tokenIn(log[0].body)).toBeTruthy();
  });

  it('still answers the same when the email cannot be sent, and records the failure', async () => {
    t.addUser('fail@x.ca', 'pilot');
    t.mailer.send = async () => { throw new Error('mail server down'); };
    const r = await forgot('fail@x.ca');
    expect(r.json()).toEqual({ ok: true });
    await settle();
    expect(JSON.parse(audits('auth.reset_send_failed')[0].detail).error).toBe('mail server down');
  });
});
