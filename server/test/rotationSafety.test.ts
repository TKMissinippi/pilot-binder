// The crew schedule's security and the speed work on it: uploads checked for viruses before they are opened, emails made
// to be slow, dates that don't exist, what a pilot is sent, and that reading only the months needed changes no answer.
// Every name here is made up.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { testApp } from './helpers/app.js';
import { openMemoryDb } from '../src/db/db.js';
import { addDays, loadRotations } from '../src/lib/rotations.js';
import { emailText, parseItinerary } from '../src/lib/itinerary.js';
import { iso, parse } from '../src/rules/dates.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>;
let pilot: Awaited<ReturnType<T['login']>>;
let avery: number; let blake: number;
const month = '2027-05';
const TRIP = 'Passenger: Avery Sample\nFlight AC 263 Toronto (YYZ) to Winnipeg (YWG) May 5, 2027 08:00 09:45';

beforeAll(async () => {
  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  const a = t.addPilot('Avery Sample', ['BE20']);
  admin = await t.login('admin@x.ca');
  pilot = await t.login(a.email);
  expect((await admin.post('/api/rotations/months', { month })).status).toBe(200);
  avery = (await admin.post(`/api/rotations/months/${month}/people`, { name: 'Avery Sample', group: 'CAPTAINS (B-200 Medevac)' })).body.id;
  blake = (await admin.post(`/api/rotations/months/${month}/people`, { name: 'Blake Sample', group: 'Caravan' })).body.id;
  await admin.patch(`/api/rotations/people/${avery}`, { homeAirport: 'YYZ', booksFlights: true, tags: ['Secret preference'] });
  for (const personId of [avery, blake]) await admin.put('/api/rotations/days', { personId, day: `${month}-06`, to: `${month}-18`, code: 'JR3' });
});
afterAll(async () => { vi.restoreAllMocks(); await t.close(); });

describe('uploads', () => {
  const urls = ['/api/rotations/import/preview', '/api/rotations/itinerary'];
  const logged = (action: string) => (t.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').get(action) as { n: number }).n;
  it('a file the virus scan flags is refused and logged', async () => {
    const scan = vi.spyOn(t.ctx.scanner, 'scan').mockResolvedValue({ clean: false, engine: 'test', threat: 'Made-up' });
    for (const url of urls) { const r = await admin.upload(url, Buffer.from(TRIP), 'trip.txt'); expect(r.status).toBe(400); expect(r.body.error).toMatch(/virus scan flagged/); }
    expect(logged('security.malware_blocked')).toBe(2);
    scan.mockRestore();
  });
  it('nothing is opened when the scan cannot run', async () => {
    const scan = vi.spyOn(t.ctx.scanner, 'scan').mockRejectedValue(new Error('no scanner'));
    for (const url of urls) expect((await admin.upload(url, Buffer.from(TRIP), 'trip.txt')).status).toBe(503);
    expect(logged('security.scan_failed')).toBe(2);
    scan.mockRestore();
  });
  it('a clean itinerary is scanned, then read', async () => {
    const scan = vi.spyOn(t.ctx.scanner, 'scan');
    const r = await admin.upload('/api/rotations/itinerary', Buffer.from(TRIP), 'trip.txt');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.proposals[0]).toMatchObject({ kind: 'in', day: `${month}-06`, personId: avery });
    expect(scan).toHaveBeenCalledTimes(1);
    scan.mockRestore();
  });
});

describe('an itinerary made to be slow', () => {
  it('is read in a moment (each of these held the server up for 10 seconds or more)', () => {
    const started = Date.now();
    for (const bit of ['<', '<style>', '<script', '\n', '\t \n']) { const s = bit.repeat(Math.ceil(200_000 / bit.length)); emailText(s); parseItinerary(s, '2027-05-01'); }
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it('still leaves out styles and scripts, and keeps the words around them', () => {
    expect(emailText('<style type="x">a { b }</style>One<br>Two<SCRIPT>3 < 4</SCRIPT><p class="y">Three</p><style>never closed')).toBe('One\nTwo Three\nnever closed');
  });
});

describe('dates that do not exist', () => {
  it('are refused in a booking, which could not be shown afterwards', async () => {
    const leg = { flight: 'AC 1', from: 'YYZ', to: 'YWG', date: '2027-02-31', departs: null, arrives: null };
    expect((await admin.put('/api/rotations/bookings', { personId: avery, kind: 'in', day: `${month}-06`, status: 'booked', legs: [leg] })).status).toBe(400);
    expect((await admin.put('/api/rotations/bookings', { personId: avery, kind: 'in', day: '2027-02-31', status: 'not_needed' })).status).toBe(400);
  });
  it('are not taken from an itinerary', () => {
    expect(parseItinerary('Flight AC 263 Toronto (YYZ) to Winnipeg (YWG) Feb 31, 2027 08:00 09:45', '2027-01-10').legs).toEqual([]);
  });
});

describe('what a pilot is sent', () => {
  it('is names and published days only: no draft, flights, home airports or office notes', async () => {
    await admin.put('/api/rotations/bookings', { personId: avery, kind: 'in', day: `${month}-06`, status: 'booked', confirmation: 'CONF99', note: 'Office note', legs: [{ flight: 'AC 263', from: 'YYZ', to: 'YWG', date: `${month}-05`, departs: '08:00', arrives: '09:45' }] });
    await admin.put('/api/rotations/draft', { month, changes: [{ personId: avery, day: `${month}-25`, code: 'VAC' }] });
    const r = await pilot.get(`/api/my/schedule?month=${month}`);
    expect(Object.keys(r.body).sort()).toEqual(['codes', 'days', 'groups', 'month', 'months', 'today']);
    expect(Object.keys(r.body.groups[0].people[0]).sort()).toEqual(['id', 'me', 'name']);
    expect(Object.keys(r.body.days[0]).sort()).toEqual(['code', 'day', 'personId']);
    expect(r.body.days.some((d: any) => d.day === `${month}-25`)).toBe(false);
    expect(JSON.stringify(r.body)).not.toMatch(/CONF99|Office note|Secret preference|YYZ|AC 263|VAC/);
  });
  it('leaves out a group kept for others, its people and its days, in every month', async () => {
    await admin.put('/api/rotations/group-audience', { groups: [{ name: 'Caravan', tags: [t.tagId('C208B')] }] });
    await admin.post('/api/rotations/months', { month: '2027-06' });
    await admin.put('/api/rotations/days', { personId: blake, day: '2027-06-02', code: 'JR3' });
    for (const m of [month, '2027-06']) {
      const r = await pilot.get(`/api/my/schedule?month=${m}`);
      expect(JSON.stringify(r.body)).not.toContain('Blake');
      expect(r.body.days.every((d: any) => d.personId === avery)).toBe(true);
    }
  });
  it('and nothing of the office page, its files or its searches', async () => {
    expect((await pilot.get(`/api/rotations?month=${month}`)).status).toBe(403);
    expect((await pilot.get(`/api/rotations/suggest?personId=${avery}&kind=in&day=${month}-06`)).status).toBe(403);
    expect((await pilot.upload('/api/rotations/itinerary', Buffer.from(TRIP), 'trip.txt')).status).toBe(403);
  });
});

describe('reading only the months a page needs', () => {
  it('gives the same rotations and stray bookings as reading every month', () => {
    const db = openMemoryDb();
    let seed = 11; const some = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const codes = ['JR3', 'Sched', 'STBY', 'TRN', 'OFF', 'VAC', 'GND', 'NEW'];
    for (let m = 1; m <= 12; m++) if (m !== 7) db.prepare('INSERT INTO roster_months (month, groups, imported_at) VALUES (?,?,?)').run(`2026-${String(m).padStart(2, '0')}`, '[]', 'x');
    for (let p = 0; p < 12; p++) {
      const id = Number(db.prepare('INSERT INTO roster_people (name, books_flights, created_at) VALUES (?, 1, ?)').run(`Person ${p}`, 'x').lastInsertRowid);
      // Some are on for months without a break: longer than what is read before the day asked for.
      for (let d = '2026-01-01'; d <= '2026-12-31'; d = addDays(d, some(6))) { const c = codes[some(8)]; for (let n = 1 + some(p % 3 ? 20 : 150); n-- && d <= '2026-12-31'; d = addDays(d, 1)) db.prepare('INSERT OR IGNORE INTO roster_days VALUES (?,?,?)').run(id, d, c); }
      const book = db.prepare("INSERT OR IGNORE INTO rotation_bookings (person_id, kind, day, status, legs, created_at, updated_at) VALUES (?,?,?,'not_needed','[]','x','x')");
      for (let b = 0; b < 20; b++) book.run(id, some(2) ? 'in' : 'home', addDays('2026-01-01', some(365)));
      for (const r of loadRotations(db).rotations.filter((x) => x.personId === id)) if (some(2)) book.run(id, 'in', r.start); else book.run(id, 'home', r.end);
    }
    const all = loadRotations(db);
    const fits = new Set(all.rotations.flatMap((r) => [r.flyIn.booking?.id, r.flyHome.booking?.id]));
    const bookings = (db.prepare('SELECT id FROM rotation_bookings ORDER BY id').all() as { id: number }[]).map((b) => b.id);
    expect(all.strays.map((s) => s.id).sort((a, b) => a - b)).toEqual(bookings.filter((b) => !fits.has(b)));
    expect(all.strays.length).toBeGreaterThan(20); expect(fits.size).toBeGreaterThan(20);
    for (const since of ['2026-02-28', '2026-06-15', '2026-12-30']) {
      const part = loadRotations(db, undefined, since);
      expect(part.rotations.filter((r) => r.end >= since)).toEqual(all.rotations.filter((r) => r.end >= since));
      expect(part.strays).toEqual(all.strays);
    }
  });
  it('steps from day to day as the calendar does, leap years too', () => {
    for (let d = '2027-12-20', i = 0; i < 100; i++, d = addDays(d, 1)) for (const n of [-62, -28, -1, 0, 1, 27, 62]) {
      const want = parse(d); want.setUTCDate(want.getUTCDate() + n);
      expect(addDays(d, n)).toBe(iso(want));
    }
    expect(() => addDays('2027-13-05', 1)).toThrow();
  });
});
