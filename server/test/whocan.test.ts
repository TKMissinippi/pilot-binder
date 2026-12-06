// Who can do what: the report lists every account and what their access gives them, rule by rule.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { setAccess } from '../src/security/access.js';
import { personLevels, levelReader } from '../src/security/levels.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

const row = (body: any, email: string) => body.people.find((p: any) => p.email === email);

describe('who can do what', () => {
  it('is for admins only', async () => {
    t.addUser('admin@x.ca', 'admin'); t.addUser('chief@x.ca', 'chief_pilot'); t.addUser('aud@x.ca', 'auditor');
    expect((await (await t.login('admin@x.ca')).get('/api/who-can-do-what')).status).toBe(200);
    expect((await (await t.login('chief@x.ca')).get('/api/who-can-do-what')).status).toBe(403);
    expect((await (await t.login('aud@x.ca')).get('/api/who-can-do-what')).status).toBe(403);
  });

  it('gives each person the most their access allows, and says which access gives it', async () => {
    t.addUser('admin@x.ca', 'admin');
    const p = t.addPilot('Pat One', ['BE20 Captain']);
    // Pat is also a training captain on the BE20.
    setAccess(t.db, p.uid, ['training_captain'], ['BE20']);
    const body = (await (await t.login('admin@x.ca')).get('/api/who-can-do-what')).body;
    expect(body.rules.length).toBeGreaterThan(10);
    const pat = row(body, 'patone@x.ca');
    expect(pat).toMatchObject({ roles: ['training_captain', 'pilot'], fleets: ['BE20'], active: true });
    expect(pat.can.whichPilots).toMatchObject({ value: 'fleet', label: 'Pilots on their aircraft', from: 'training_captain' });
    // Their own medical comes from being a pilot; nobody else's, from being a training captain.
    expect(pat.can.personalDocs).toMatchObject({ value: 'own', from: 'pilot' });
    expect(pat.can.approveSelf).toMatchObject({ value: 'never' });
    expect(row(body, 'admin@x.ca').can.users).toMatchObject({ value: 'yes', from: 'admin' });
  });

  it('follows the access levels an admin has set', async () => {
    t.addUser('admin@x.ca', 'admin'); t.addUser('chief@x.ca', 'chief_pilot');
    const admin = await t.login('admin@x.ca');
    expect(row((await admin.get('/api/who-can-do-what')).body, 'chief@x.ca').can.onboard.value).toBe('no');
    await admin.put('/api/access-levels/chief_pilot', { values: { onboard: 'yes' } });
    expect(row((await admin.get('/api/who-can-do-what')).body, 'chief@x.ca').can.onboard).toMatchObject({ value: 'yes', label: 'Yes', from: 'chief_pilot' });
  });

  it('marks turned-off accounts and ended auditors as not active', async () => {
    t.addUser('admin@x.ca', 'admin');
    const off = t.addUser('gone@x.ca', 'chief_pilot');
    t.db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(off);
    const aud = t.addUser('aud@x.ca', 'auditor');
    t.db.prepare("UPDATE users SET access_expires_at = '2020-01-01T23:59:59.000Z' WHERE id = ?").run(aud);
    const body = (await (await t.login('admin@x.ca')).get('/api/who-can-do-what')).body;
    expect(row(body, 'gone@x.ca').active).toBe(false);
    expect(row(body, 'aud@x.ca').active).toBe(false);
    expect(row(body, 'admin@x.ca').active).toBe(true);
  });

  it('gives no access for no roles', () => {
    const cells = personLevels(levelReader(t.db), []);
    expect(cells.every((c) => c.value === null && c.from === null)).toBe(true);
  });
});
