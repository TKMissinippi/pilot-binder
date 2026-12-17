// The beta with real email (PB_BETA_ALLOW_EMAIL=true): someone onboarded with a real address gets a real invite and
// can sign in with it, while the made-up demo accounts' email stays in the outbox as before.
import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { loadConfig } from '../src/config.js';
import { prepareBeta } from '../src/demo/beta.js';
import { DEMO_PASSWORD } from '../src/lib/demo.js';
import { betaMailer, heldBack, isDemoAddress, memoryMailer } from '../src/lib/mailer.js';
import { runReminders } from '../src/lib/reminders.js';

const CODE = 'beta-test-code';
let t: Awaited<ReturnType<typeof testApp>> | null = null;
afterEach(async () => { await t?.close(); t = null; });

const withEnv = (env: Record<string, string>, fn: () => unknown) => {
  const old = { ...process.env };
  Object.assign(process.env, { PB_BETA: 'true', PB_STORAGE: 'local', PB_BETA_ACCESS_CODE: CODE }, env);
  try { return fn(); } finally { process.env = old; }
};
const base = { masterKey: Buffer.alloc(32), dataDir: '/tmp/pb-beta-cfg' } as const;

describe('beta with real email', () => {
  it('is off unless PB_BETA_ALLOW_EMAIL=true, and then needs a way to send', () => {
    const smtp = { PB_SMTP_HOST: 'smtp.example.com', PB_SMTP_FROM: 'binder@example.ca' };
    expect(() => withEnv(smtp, () => loadConfig(base))).toThrow(/PB_BETA_ALLOW_EMAIL/);
    expect(() => withEnv({ PB_BETA_ALLOW_EMAIL: 'true' }, () => loadConfig(base))).toThrow(/needs a way to send/);
    expect((withEnv({ ...smtp, PB_BETA_ALLOW_EMAIL: 'true' }, () => loadConfig(base)) as any).beta).toEqual({ accessCode: CODE, email: true });
    const graph = { PB_MAIL_FROM_GRAPH: 'binder@contoso.ca', PB_GRAPH_TENANT_ID: 't', PB_GRAPH_CLIENT_ID: 'c', PB_GRAPH_CLIENT_SECRET: 's', PB_BETA_ALLOW_EMAIL: 'true' };
    expect((withEnv(graph, () => loadConfig(base)) as any).beta.email).toBe(true);
  });

  it('sends to real addresses and keeps demo addresses in the outbox', async () => {
    expect(['pilot1@demo.local', 'a@b.test', 'x@example.com', 'y@sub.example', 'z@localhost'].every(isDemoAddress)).toBe(true);
    expect(['taiyo@missinippiair.ca', 'someone@gmail.com', 'me@demo.local.ca'].some(isDemoAddress)).toBe(false);
    const real = memoryMailer();
    const m = betaMailer(real);
    await m.send('pilot1@demo.local', 'a', 'b');
    await m.send('new.pilot@missinippiair.ca', 'c', 'd');
    expect(real.sent.map((s) => s.to)).toEqual(['new.pilot@missinippiair.ca']);
    expect(m.sent.map((s) => s.to)).toEqual(['pilot1@demo.local']);
    expect(heldBack(m, 'pilot1@demo.local')).toBe(true);
    expect(heldBack(m, 'new.pilot@missinippiair.ca')).toBe(false);
  });

  it('onboarding a pilot with a real address emails a working invite; the new pilot sets a password and signs in', async () => {
    const real = memoryMailer();
    t = await testApp({ beta: { accessCode: CODE, email: true } }, { mailer: betaMailer(real) });
    await prepareBeta(t.ctx);
    const { app } = t;
    const g = await app.inject({ method: 'POST', url: '/beta/access', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ code: CODE, next: '/' }).toString() });
    const gc = g.cookies.find((x) => x.name.endsWith('pb_beta'))!;
    const gate = `${gc.name}=${gc.value}`;
    const si = await app.inject({ method: 'POST', url: '/api/auth/signin', headers: { cookie: gate, 'x-pb-request': '1' }, payload: { email: 'admin@demo.local', password: DEMO_PASSWORD } });
    const sc = si.cookies.find((x) => x.name.endsWith('pb_session'))!;
    const admin = { cookie: `${gate}; ${sc.name}=${sc.value}`, 'x-pb-request': '1' };
    const sentBefore = real.sent.length;

    // A real person: the invite goes out for real, and no link is shown (as in production).
    const r = await app.inject({ method: 'POST', url: '/api/pilots', headers: admin, payload: { name: 'Riley Real', email: 'riley.real@missinippiair.ca' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ emailed: true });
    expect(r.json().link).toBeUndefined();
    const mail = real.sent.slice(sentBefore).find((s) => s.to === 'riley.real@missinippiair.ca')!;
    expect(mail.subject).toBe('Your Missinippi Airways Portal account');
    const token = mail.text.match(/\/welcome#([\w-]+)/)![1];

    // The new pilot opens the link, sets a password and is signed in; later sign-ins work with that password.
    const red = await app.inject({ method: 'POST', url: '/api/auth/redeem', headers: { cookie: gate, 'x-pb-request': '1' }, payload: { token, password: 'Lantern-orbit-maple-47' } });
    expect(red.statusCode, red.body).toBe(200);
    expect(red.json()).toMatchObject({ ok: true, kind: 'invite', pilot: true });
    const again = await app.inject({ method: 'POST', url: '/api/auth/signin', headers: { cookie: gate, 'x-pb-request': '1' }, payload: { email: 'riley.real@missinippiair.ca', password: 'Lantern-orbit-maple-47' } });
    expect(again.statusCode).toBe(200);

    // A made-up address: nothing real is sent, and the admin is shown the link to pass on.
    const d = await app.inject({ method: 'POST', url: '/api/pilots', headers: admin, payload: { name: 'Dana Demo', email: 'dana@demo.local' } });
    expect(d.json()).toMatchObject({ emailed: false });
    expect(d.json().link).toMatch(/\/welcome#/);
    expect(real.sent.some((s) => s.to === 'dana@demo.local')).toBe(false);

    // Staff invites work the same way.
    const s = await app.inject({ method: 'POST', url: '/api/users', headers: admin, payload: { name: 'Casey Chief', email: 'casey@missinippiair.ca', role: 'chief_pilot', fleet: null } });
    expect(s.statusCode).toBe(200);
    expect(s.json()).toMatchObject({ emailed: true });
    expect(real.sent.some((m) => m.to === 'casey@missinippiair.ca')).toBe(true);

    // The demo pilots' reminders never reach a real mailbox.
    await runReminders(t.ctx.db, t.ctx.mailer);
    expect(real.sent.every((m) => !isDemoAddress(m.to))).toBe(true);
  });
});
