// A safety net for permissions: every route the server answers is listed in route-access.ts with who may use it,
// and each one is tried for real. A new route that forgets its permission check, or is not listed, fails here.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testApp } from './helpers/app.js';
import { ROUTE_ACCESS } from './route-access.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let pilotCookie: string;
let otherPilot: number;

beforeAll(async () => {
  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  const p = t.addPilot('Sam Okafor', ['BE20']);
  otherPilot = t.addPilot('Morgan Lavallee', ['BE20']).pid;
  pilotCookie = (await t.login(p.email)).cookie;
});
afterAll(async () => { await t.close(); });

const urlFor = (path: string, ids: { pilot?: number } = {}) =>
  path.replace(/:(\w+)/g, (_x, n: string) => (n === 'id' && path.startsWith('/api/pilots/') && ids.pilot ? String(ids.pilot) : n === 'id' || n.endsWith('Id') || n === 'n' ? '1' : 'x'));
const call = (route: string, cookie?: string, ids?: { pilot?: number }) => {
  const [method, path] = route.split(' ');
  return t.app.inject({ method: method as any, url: urlFor(path, ids), headers: { 'x-pb-request': '1', ...(cookie ? { cookie } : {}) }, payload: method === 'GET' || method === 'DELETE' ? undefined : {} });
};

describe('every route is listed with who may use it', () => {
  it('the list matches the routes the server has', () => {
    const listed = [...ROUTE_ACCESS.public, ...ROUTE_ACCESS.pilot, ...ROUTE_ACCESS.staff];
    // The web and phone apps' own files (served when they are built) are not API routes.
    const actual = t.app.routeList.filter((r) => /^\S+ \/(api\/|healthz)/.test(r));
    const missing = actual.filter((r) => !listed.includes(r));
    const gone = listed.filter((r) => !actual.includes(r));
    expect(missing, 'New routes: add each to test/route-access.ts, in the group that says who may use it').toEqual([]);
    expect(gone, 'Routes listed in test/route-access.ts that no longer exist: remove them').toEqual([]);
    expect(new Set(listed).size, 'A route is listed twice').toBe(listed.length);
  });
});

describe('nobody gets in without signing in', () => {
  it.each([...ROUTE_ACCESS.pilot, ...ROUTE_ACCESS.staff])('%s answers 401', async (route) => {
    expect((await call(route)).statusCode).toBe(401);
  });
});

describe('a pilot is refused every staff route', () => {
  it.each(ROUTE_ACCESS.staff)('%s answers 403', async (route) => {
    const r = await call(route, pilotCookie);
    expect(r.statusCode, r.body.slice(0, 200)).toBe(403);
  });
});

describe('a pilot cannot reach another pilot’s binder', () => {
  it.each(ROUTE_ACCESS.pilot.filter((r) => r.includes('/api/pilots/:id')))('%s refuses another pilot', async (route) => {
    const r = await call(route, pilotCookie, { pilot: otherPilot });
    expect([403, 404], r.body.slice(0, 200)).toContain(r.statusCode);
  });
});
