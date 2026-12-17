import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T | null = null;
afterEach(async () => { await t?.close(); t = null; });

describe('changing a sign-in email', () => {
  it('moves the account to the new address without losing anything, and tells both addresses', async () => {
    t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    const ann = t.addPilot('Ann Able', ['BE20 Captain'], 'ann.test@x.ca');
    t.db.prepare("UPDATE users SET entra_oid = 'oid-1' WHERE id = ?").run(ann.uid);
    const admin = await t.login('admin@x.ca');
    const old = await t.login('ann.test@x.ca');
    expect((await old.get('/api/my/binder')).status).toBe(200);

    const r = await admin.post(`/api/users/${ann.uid}/email`, { email: ' Ann.Able@X.ca ' });
    expect(r.body).toEqual({ ok: true, changed: true, signedOut: true });
    const u = t.db.prepare('SELECT email, entra_oid, password_hash IS NOT NULL AS pw FROM users WHERE id = ?').get(ann.uid) as any;
    expect(u).toEqual({ email: 'ann.able@x.ca', entra_oid: null, pw: 1 });
    expect(t.db.prepare('SELECT id FROM pilots WHERE user_id = ?').get(ann.uid)).toEqual({ id: ann.pid });
    // Signed out on the old session; signs in at the new address with the same password.
    expect((await old.get('/api/my/binder')).status).toBe(401);
    await expect(t.login('ann.test@x.ca')).rejects.toThrow();
    expect((await (await t.login('ann.able@x.ca')).get('/api/my/binder')).status).toBe(200);
    expect(t.mailer.sent.filter((m) => m.subject === 'Your portal sign-in email changed').map((m) => m.to).sort()).toEqual(['ann.able@x.ca', 'ann.test@x.ca']);
    expect(t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'user.email_changed'").get()).toEqual({ n: 1 });
  });

  it('refuses an address someone else signs in with, or one that is not an email', async () => {
    t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    const ann = t.addPilot('Ann Able', ['BE20 Captain'], 'ann@x.ca');
    t.addPilot('Bob Baker', ['BE20 Captain'], 'bob@x.ca');
    const admin = await t.login('admin@x.ca');
    expect((await admin.post(`/api/users/${ann.uid}/email`, { email: 'BOB@x.ca' })).status).toBe(409);
    expect((await admin.post(`/api/users/${ann.uid}/email`, { email: 'not an email' })).status).toBe(400);
    expect((await admin.post(`/api/users/${ann.uid}/email`, { email: 'ann@x.ca' })).body).toEqual({ ok: true, changed: false });
    const bob = await t.login('bob@x.ca');
    expect((await bob.post(`/api/users/${ann.uid}/email`, { email: 'x@x.ca' })).status).toBe(403);
  });
});

describe('a binder for someone who already signs in', () => {
  it('adds a binder to an admin account, keeping their access, with no invite', async () => {
    t = await testApp();
    const admin = await (async () => { t!.addUser('admin@x.ca', 'admin'); return t!.login('admin@x.ca'); })();
    const cheryl = t.addUser('cheryl@x.ca', 'admin');
    const sent = t.mailer.sent.length;
    const r = await admin.post('/api/pilots', { name: 'Cheryl Example', email: 'Cheryl@x.ca' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ existingAccount: true, emailed: false });
    expect(t.db.prepare('SELECT user_id FROM pilots WHERE id = ?').get(r.body.pilotId)).toEqual({ user_id: cheryl });
    expect(t.db.prepare('SELECT role, status FROM users WHERE id = ?').get(cheryl)).toMatchObject({ role: 'admin' });
    expect(t.mailer.sent.length).toBe(sent);
    const c = await t.login('cheryl@x.ca');
    expect((await c.get('/api/my/binder')).status).toBe(200);
    expect((await c.get('/api/integrations/aerostudies')).status).toBe(200); // still an admin
    expect((await admin.post('/api/pilots', { name: 'Cheryl Example', email: 'cheryl@x.ca' })).status).toBe(409);
  });
});
