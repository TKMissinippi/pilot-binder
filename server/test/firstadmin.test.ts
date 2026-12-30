// The first admin on a hosted install (security/firstAdmin.ts): a restart before the password is set keeps the link.
import { describe, it, expect, afterEach } from 'vitest';
import { testApp, PW } from './helpers/app.js';
import { makeFirstAdmin } from '../src/security/firstAdmin.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
afterEach(async () => { await t.close(); });
const H = { 'x-pb-request': '1' };

describe('first admin on start', () => {
  it('keeps the first link working across restarts, and makes a new one only once it has expired', async () => {
    t = await testApp();
    const first = makeFirstAdmin(t.db, 'boss@x.ca', 'Boss', true);
    expect(first.kind).toBe('link');
    // A restart (an update, a settings change) before the password is set: no new link, the first one still works.
    const again = makeFirstAdmin(t.db, 'boss@x.ca', 'Boss', true);
    expect(again.kind).toBe('pending');
    // Eight days later the first link has expired: a start makes a new one.
    const later = makeFirstAdmin(t.db, 'boss@x.ca', 'Boss', true, new Date(Date.now() + 8 * 24 * 3600_000));
    expect(later.kind).toBe('link');
    const token = (later as { token: string }).token;
    const r = await t.app.inject({ method: 'POST', url: '/api/auth/redeem', headers: H, payload: { token, password: PW } });
    expect(r.statusCode).toBe(200);
    // Once the password is set, starts change nothing.
    expect(makeFirstAdmin(t.db, 'boss@x.ca', 'Boss', true).kind).toBe('exists');
  });

  it('the link from the first start sets the password after a restart', async () => {
    t = await testApp();
    const first = makeFirstAdmin(t.db, 'boss@x.ca', 'Boss', true) as { kind: 'link'; token: string };
    makeFirstAdmin(t.db, 'boss@x.ca', 'Boss', true);
    const r = await t.app.inject({ method: 'POST', url: '/api/auth/redeem', headers: H, payload: { token: first.token, password: PW } });
    expect(r.statusCode).toBe(200);
  });
});
