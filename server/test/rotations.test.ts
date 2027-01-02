// Rotations (lib/rotations.ts, routes/rotations.ts): reading the monthly schedule workbook, rotations and the flights
// booked for them, the 2 PM arrival check, a changed schedule keeping its bookings, suggested flights, and who may see it.
// Every name here is made up.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import ExcelJS from 'exceljs';
import { testApp } from './helpers/app.js';
import { toBook, loadRotations } from '../src/lib/rotations.js';
import { useSearchFetch } from '../src/lib/flightSearch.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>;
let chief: Awaited<ReturnType<T['login']>>;
let pilot: Awaited<ReturnType<T['login']>>;

/** A workbook laid out like the office's: a title, weekday letters, a row of dates, bold group rows, a name and a
 *  code per day, and the key under the grid. rows: [name, {day: code}] or a group name. */
/** A cell colour with nothing typed in it is written as '#RRGGBB' (or '#theme1'), as the office marks days off. */
const fillOf = (c: string): ExcelJS.Fill => ({ type: 'pattern', pattern: 'solid', fgColor: c.startsWith('#theme') ? { theme: Number(c.slice(6)) } : { argb: `FF${c.slice(1)}` } } as ExcelJS.Fill);
async function sheet(year: number, month: number, rows: (string | [string, Record<number, string>])[], o: { dayNumbers?: boolean; noKey?: boolean; offFill?: string } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  const n = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const name = new Date(Date.UTC(year, month - 1, 1)).toLocaleString('en', { month: 'long', timeZone: 'UTC' });
  ws.getCell('I1').value = `${name} ${year} Pilots Schedule — DRAFT`;
  ws.getCell('A3').value = 'Pilots';
  for (let d = 1; d <= n; d++) {
    ws.getCell(3, d + 1).value = 'SMTWTFS'[new Date(Date.UTC(year, month - 1, d)).getUTCDay()];
    ws.getCell(4, d + 1).value = o.dayNumbers ? d : new Date(Date.UTC(year, month - 1, d));
  }
  let r = 5;
  for (const row of rows) {
    if (typeof row === 'string') { ws.getCell(r, 1).value = row; ws.getCell(r, 1).font = { bold: true }; }
    else {
      ws.getCell(r, 1).value = row[0];
      for (const [d, c] of Object.entries(row[1])) { if (c.startsWith('#')) ws.getCell(r, Number(d) + 1).fill = fillOf(c); else ws.getCell(r, Number(d) + 1).value = /^\d+$/.test(c) ? Number(c) : c; }
    }
    r++;
  }
  r += 2;
  if (o.noKey) return Buffer.from(await wb.xlsx.writeBuffer());
  ws.getCell(r, 5).value = 'YTH'; ws.getCell(r, 6).value = '   - Thompson Medevacs';
  ws.getCell(r + 1, 5).value = 'JR3'; ws.getCell(r + 1, 6).value = '   - The Pas Medevacs';
  // Three entries of the key are a colour with no code.
  ws.getCell(r, 12).fill = fillOf(o.offFill ?? '#808080'); ws.getCell(r, 13).value = '- Protected days off';
  ws.getCell(r + 1, 12).fill = fillOf('#theme1'); ws.getCell(r + 1, 13).value = '- Unavailable';
  ws.getCell(r + 2, 12).fill = fillOf('#CC3399'); ws.getCell(r + 2, 13).value = '- Line Indoc';
  ws.getCell(r + 3, 1).value = 'Draft notes'; ws.getCell(r + 3, 1).font = { bold: true };
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const run = (from: number, to: number, code: string) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, code]));

async function importSheet(buf: Buffer, links: Record<string, number | null> = {}) {
  const p = await admin.upload('/api/rotations/import/preview', buf, 'schedule.xlsx');
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  const a = await admin.post('/api/rotations/import/apply', { token: p.body.token, links });
  expect(a.status, JSON.stringify(a.body)).toBe(200);
  return { preview: p.body, applied: a.body };
}
const rot = async (name: string, month = '2026-12') => (await admin.get(`/api/rotations?month=${month}`)).body.rotations.filter((r: any) => r.name === name);
const person = async (name: string) => (await admin.get('/api/rotations?month=2026-12')).body.people.find((p: any) => p.name === name);

// The schedules below are for December 2026 and January 2027, so this file always runs on a day in that December.
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T18:00:00Z') });

  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  t.addUser('chief@x.ca', 'chief_pilot');
  t.addPilot('Avery Tremblay', ['BE20']);
  t.addPilot('Jordan Okoye', ['BE20']);
  admin = await t.login('admin@x.ca');
  chief = await t.login('chief@x.ca');
  pilot = await t.login('averytremblay@x.ca');
});
afterAll(async () => { vi.useRealTimers(); useSearchFetch(fetch); await t.close(); });

describe('rotations', () => {
  it('is for admins and the chief pilot (unless Access levels says no); pilots have no Rotations page', async () => {
    expect((await pilot.get('/api/rotations')).status).toBe(403);
    expect((await admin.get('/api/rotations')).status).toBe(200);
    expect((await chief.get('/api/rotations')).status).toBe(200);
    expect((await chief.get('/api/me')).body.can.rotations).toBe(true);
    await admin.put('/api/access-levels/chief_pilot', { values: { rotations: 'no' } });
    expect((await chief.get('/api/rotations')).status).toBe(403);
    expect((await chief.get('/api/me')).body.can.rotations).toBe(false);
    await admin.put('/api/access-levels/chief_pilot', { values: { rotations: 'yes' } });
  });

  it('reads the schedule: groups, people matched to PTR, codes, the key left out', async () => {
    const buf = await sheet(2026, 12, [
      'CAPTAINS (B-200 Medevac)',
      ['Avery  Tremblay', run(6, 18, 'JR3')],
      ['Casey Moreau', { ...run(1, 5, 'YTH'), ...run(19, 31, 'YTH') }],
      ['Jordan', { ...run(10, 20, '550'), 21: 'EXT' }],
      ['Riley Unscheduled', {}],
      'FIRST OFFICERS (B-200 Medevac)',
      ['Sam Fieldhouse', { ...run(6, 18, 'YNE'), 19: 'ZZZ' }],
    ]);
    const p = await admin.upload('/api/rotations/import/preview', buf, 'December.xlsx');
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.month).toBe('2026-12');
    expect(p.body.groups).toEqual(['CAPTAINS (B-200 Medevac)', 'FIRST OFFICERS (B-200 Medevac)']);
    const by = (n: string) => p.body.people.find((x: any) => x.name === n);
    expect(p.body.people.map((x: any) => x.name)).toEqual(['Avery Tremblay', 'Casey Moreau', 'Jordan', 'Riley Unscheduled', 'Sam Fieldhouse']);
    expect(by('Avery Tremblay')).toMatchObject({ how: 'same', booksFlights: true, days: 13 });
    expect(by('Jordan')).toMatchObject({ how: 'guess' });            // the only PTR person called Jordan
    expect(by('Casey Moreau')).toMatchObject({ how: 'none', pilotId: null });
    expect(by('Sam Fieldhouse').booksFlights).toBe(false);           // first officers: the office doesn't book their flights
    expect(p.body.newCodes).toEqual(['ZZZ']);
    const a = await admin.post('/api/rotations/import/apply', { token: p.body.token, links: {} });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body).toMatchObject({ month: '2026-12', people: 5, newPeople: 5, newCodes: ['ZZZ'] });
  });

  it('finds each rotation and what needs booking: land by 2 PM the day before, fly home after', async () => {
    const [avery] = await rot('Avery Tremblay');
    expect(avery).toMatchObject({ start: '2026-12-06', end: '2026-12-18', codes: ['JR3'] });
    expect(avery.flyIn).toMatchObject({ state: 'missing', needBy: '2026-12-05' });
    expect(avery.flyIn.says).toBe('Needs a flight to YWG landing by 2:00 PM Sat Dec 5');
    expect(avery.flyHome).toMatchObject({ state: 'missing', needBy: '2026-12-19' });
    // Extra days stay part of the rotation.
    const [jordan] = await rot('Jordan');
    expect(jordan).toMatchObject({ start: '2026-12-10', end: '2026-12-21', codes: ['550', 'EXT'] });
    // Started before December, and runs into January: neither month is imported, so nothing is flagged yet.
    const casey = await rot('Casey Moreau');
    expect(casey.map((r: any) => [r.start, r.end])).toEqual([['2026-12-01', '2026-12-05'], ['2026-12-19', '2026-12-31']]);
    expect(casey[0].flyIn.state).toBe('unknown');
    expect(casey[0].flyHome.state).toBe('missing');
    expect(casey[1].flyHome.state).toBe('unknown');
    // The office doesn't book first officers' flights.
    const [sam] = await rot('Sam Fieldhouse');
    expect(sam.flyIn.state).toBe('not_ours');
  });

  it('checks a booking against 2 PM, and a flight home against the last day', async () => {
    const avery = await person('Avery Tremblay');
    const save = (b: object) => admin.put('/api/rotations/bookings', { personId: avery.id, kind: 'in', day: '2026-12-06', status: 'booked', ...b });
    let r = await save({ legs: [{ flight: 'AC 8571', from: 'YYZ', to: 'YWG', date: '2026-12-05', departs: '10:15', arrives: '12:40' }], confirmation: 'QX7P2L' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await rot('Avery Tremblay'))[0].flyIn).toMatchObject({ state: 'booked', says: 'AC 8571 lands 12:40 PM Sat Dec 5' });
    r = await save({ legs: [{ flight: 'WS 456', from: 'YYC', to: 'YWG', date: '2026-12-05', departs: '13:00', arrives: '15:10' }] });
    expect((await rot('Avery Tremblay'))[0].flyIn).toMatchObject({ state: 'late', says: 'Lands 3:10 PM Sat Dec 5, after 2:00 PM Sat Dec 5.' });
    // Connections: the last flight is the one that counts, and it has to land in Winnipeg.
    r = await save({ legs: [{ flight: 'AC 100', from: 'YVR', to: 'YYC', date: '2026-12-05', departs: '06:00', arrives: '08:30' }, { flight: 'AC 200', from: 'YYC', to: 'YQR', date: '2026-12-05', departs: '09:30', arrives: '11:30' }] });
    expect((await rot('Avery Tremblay'))[0].flyIn.says).toBe('Lands in YQR, not YWG.');
    expect((await admin.put('/api/rotations/bookings', { personId: avery.id, kind: 'in', day: '2026-12-06', status: 'booked', legs: [] })).status).toBe(400);
    await save({ legs: [{ flight: 'AC 8571', from: 'YYZ', to: 'YWG', date: '2026-12-05', departs: '10:15', arrives: '12:40' }] });
    // Home: leaving on the rotation's last day is too early.
    await admin.put('/api/rotations/bookings', { personId: avery.id, kind: 'home', day: '2026-12-18', status: 'booked', legs: [{ flight: 'AC 8572', from: 'YWG', to: 'YYZ', date: '2026-12-18', departs: '17:00', arrives: '20:30' }] });
    expect((await rot('Avery Tremblay'))[0].flyHome.state).toBe('late');
    await admin.put('/api/rotations/bookings', { personId: avery.id, kind: 'home', day: '2026-12-18', status: 'booked', legs: [{ flight: 'AC 8572', from: 'YWG', to: 'YYZ', date: '2026-12-19', departs: '17:00', arrives: '20:30' }] });
    expect((await rot('Avery Tremblay'))[0].flyHome).toMatchObject({ state: 'booked', says: 'AC 8572 leaves 5:00 PM Sat Dec 19' });
    // Not needed, with the reason.
    const jordan = await person('Jordan');
    await admin.put('/api/rotations/bookings', { personId: jordan.id, kind: 'in', day: '2026-12-10', status: 'not_needed', note: 'Driving in' });
    expect((await rot('Jordan'))[0].flyIn).toMatchObject({ state: 'not_needed', says: 'Not needed: Driving in' });
    // Everything is in the audit log.
    const log = t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'rotations.booking_saved'").get() as { n: number };
    expect(log.n).toBeGreaterThan(5);
  });

  it('someone who lives in Winnipeg needs no flights, and the office can stop booking for someone', async () => {
    const casey = await person('Casey Moreau');
    expect((await admin.patch(`/api/rotations/people/${casey.id}`, { homeAirport: 'ywg' })).status).toBe(200);
    expect((await rot('Casey Moreau'))[0].flyHome.state).toBe('not_ours');
    expect((await admin.patch(`/api/rotations/people/${casey.id}`, { homeAirport: 'Toronto' })).status).toBe(400);
    await admin.patch(`/api/rotations/people/${casey.id}`, { homeAirport: 'YYZ' });
    expect((await rot('Casey Moreau'))[0].flyHome.state).toBe('missing');
  });

  it('counts what is still to book in the next two weeks for the dashboard', () => {
    // Dec 1: Casey's flight home on the 6th and Jordan's home on the 22nd is too far; Avery's are booked.
    expect(toBook(t.db, '2026-12-01')).toEqual({ missing: 1, late: 0, days: 14 });
    expect(toBook(t.db, '2026-12-10')).toEqual({ missing: 2, late: 0, days: 14 }); // Jordan home Dec 22, Casey in Dec 18
  });

  it('a changed schedule keeps the bookings: one whose rotation moved is listed to fix', async () => {
    await importSheet(await sheet(2026, 12, [
      'CAPTAINS (B-200 Medevac)',
      ['Avery Tremblay', run(7, 18, 'JR3')],
      ['Casey Moreau', { ...run(1, 5, 'YTH'), ...run(19, 31, 'YTH') }],
      ['Jordan', run(10, 21, '550')],
    ], { dayNumbers: true }));
    const body = (await admin.get('/api/rotations?month=2026-12')).body;
    const avery = body.rotations.find((r: any) => r.name === 'Avery Tremblay');
    expect(avery.start).toBe('2026-12-07');
    expect(avery.flyIn.state).toBe('missing');
    expect(avery.flyHome.state).toBe('booked');                       // same last day: still matched
    expect(body.strays.map((s: any) => [s.name, s.kind, s.day])).toEqual([['Avery Tremblay', 'in', '2026-12-06']]);
    // The people not on the new sheet keep their names; the days of the month were replaced.
    expect(body.days.some((d: any) => d.personId === body.people.find((p: any) => p.name === 'Sam Fieldhouse').id)).toBe(false);
    // Removing the stray booking.
    const stray = body.strays[0];
    expect((await admin.del(`/api/rotations/bookings/${stray.id}`)).status).toBe(200);
    expect((await admin.get('/api/rotations?month=2026-12')).body.strays).toHaveLength(0);
  });

  it('importing the next month joins a rotation across the months', async () => {
    await importSheet(await sheet(2027, 1, ['CAPTAINS (B-200 Medevac)', ['Casey Moreau', run(1, 2, 'YTH')]]));
    const casey = loadRotations(t.db).rotations.filter((r) => r.name === 'Casey Moreau');
    expect(casey.map((r) => [r.start, r.end])).toEqual([['2026-12-01', '2026-12-05'], ['2026-12-19', '2027-01-02']]);
    expect(casey[1].flyHome).toMatchObject({ state: 'missing', needBy: '2027-01-03' });
  });

  it('a day can be changed by tap, with codes from the list only', async () => {
    const casey = await person('Casey Moreau');
    expect((await admin.put('/api/rotations/days', { personId: casey.id, day: '2026-12-06', code: 'yth' })).status).toBe(200);
    expect((await rot('Casey Moreau'))[0].end).toBe('2026-12-06');
    expect((await admin.put('/api/rotations/days', { personId: casey.id, day: '2026-12-06', code: 'NOPE' })).status).toBe(400);
    expect((await admin.put('/api/rotations/days', { personId: casey.id, day: '2026-12-06', code: null })).status).toBe(200);
    expect((await admin.put('/api/rotations/days', { personId: casey.id, day: '2027-05-01', code: 'YTH' })).status).toBe(400);
  });

  it('suggests flights that land by 2 PM, only once a search key is set', async () => {
    const avery = await person('Avery Tremblay');
    await admin.patch(`/api/rotations/people/${avery.id}`, { homeAirport: 'YYZ' });
    const q = `/api/rotations/suggest?personId=${avery.id}&kind=in&day=2026-12-07`;
    expect((await admin.get(q)).body.error).toMatch(/not set up/);
    let asked = '';
    useSearchFetch((async (url: string) => {
      asked = url;
      const leg = (f: string, from: string, to: string, dep: string, arr: string) => ({ flight_number: f, airline: 'Air Canada', departure_airport: { id: from, time: `2026-12-06 ${dep}` }, arrival_airport: { id: to, time: `2026-12-06 ${arr}` } });
      return new Response(JSON.stringify({
        best_flights: [{ flights: [leg('AC 261', 'YYZ', 'YWG', '13:00', '14:45')], total_duration: 165, price: 420 }],
        other_flights: [
          { flights: [leg('AC 259', 'YYZ', 'YWG', '08:00', '09:45')], total_duration: 165, price: 510 },
          { flights: [leg('WS 100', 'YYZ', 'YYC', '06:00', '08:00'), leg('WS 200', 'YYC', 'YWG', '09:00', '12:30')], total_duration: 390, price: 300 },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch);
    expect((await admin.put('/api/rotations/search-key', { key: 'test-key' })).status).toBe(200);
    expect(t.db.prepare("SELECT value FROM settings WHERE key = 'rotations.searchKey'").get()).not.toMatchObject({ value: 'test-key' }); // kept encrypted
    const r = await admin.get(q);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(asked).toContain('departure_id=YYZ');
    expect(asked).toContain('arrival_id=YWG');
    expect(asked).toContain('outbound_date=2026-12-06');
    // The 2:45 PM arrival is left out; nonstop first.
    expect(r.body.options.map((o: any) => o.legs.map((l: any) => l.flight).join('+'))).toEqual(['AC 259', 'WS 100+WS 200']);
    expect(r.body.cached).toBe(false);
    expect((await admin.get(q)).body.cached).toBe(true);
    // A refused key says so plainly.
    useSearchFetch((async () => new Response(JSON.stringify({ error: 'Invalid API key.' }), { status: 401, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch);
    expect((await admin.get(q)).body.error).toMatch(/key was refused/);
  });

  it('fills in a flight from its number: the times, and the connecting flight with it', async () => {
    const leg = (f: string, from: string, to: string, dep: string, arr: string) => ({ flight_number: f, airline: 'WestJet', departure_airport: { id: from, time: `2026-12-18 ${dep}` }, arrival_airport: { id: to, time: `2026-12-18 ${arr}` } });
    let asked = '';
    useSearchFetch((async (url: string) => {
      asked = url;
      return new Response(JSON.stringify({
        best_flights: [{ flights: [leg('WS 539', 'YWG', 'YLW', '05:50', '07:55')], total_duration: 185, price: 300 }],
        other_flights: [{ flights: [leg('WS 100', 'YWG', 'YYC', '18:00', '19:30'), leg('WS 3201', 'YYC', 'YLW', '21:00', '21:20')], total_duration: 260, price: 250 }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch);
    const r = await admin.get('/api/rotations/flight?flight=ws539&date=2026-12-18&from=ywg&to=ylw');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.legs).toMatchObject([{ flight: 'WS 539', from: 'YWG', to: 'YLW', date: '2026-12-18', departs: '05:50', arrives: '07:55' }]);
    // Late flights count too: there is no "land by" for a flight typed in.
    expect(asked).not.toContain('outbound_times');
    // The first of two connecting flights brings the second with it.
    expect((await admin.get('/api/rotations/flight?flight=WS%20100&date=2026-12-18&from=YWG&to=YLW')).body.legs.map((l: any) => l.flight)).toEqual(['WS 100', 'WS 3201']);
    const no = await admin.get('/api/rotations/flight?flight=AC%20999&date=2026-12-18&from=YWG&to=YLW');
    expect(no.status).toBe(404);
    expect(no.body.error).toMatch(/wasn't found on Google Flights/);
  });

  it('keeps the duty codes the office sets', async () => {
    const s = (await admin.get('/api/rotations')).body.settings;
    expect(s.codes.find((c: any) => c.code === 'ZZZ')).toMatchObject({ kind: 'other' });
    const next = { ...s, arriveBy: '13:00', codes: s.codes.map((c: any) => (c.code === 'ZZZ' ? { ...c, label: 'Mystery', kind: 'duty' } : c)) };
    const r = await admin.put('/api/rotations/settings', next);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await rot('Avery Tremblay'))[0].flyIn.says).toMatch(/1:00 PM/);
  });
});

describe('reading an itinerary', () => {
  it('reads a typical agency email: passenger, reference, each flight', async () => {
    const { parseItinerary } = await import('../src/lib/itinerary.js');
    const it = parseItinerary(`Your trip is confirmed
Traveller: TREMBLAY/AVERY MR
Booking reference: QX7P2L
Saturday, December 5, 2026
Air Canada 8571  Toronto (YYZ) 7:05 AM  →  Winnipeg (YWG) 8:55 AM  Economy
Saturday, December 19, 2026
AC 8572 Winnipeg (YWG) 10:10 AM  Toronto (YYZ) 1:45 PM`, '2026-12-01');
    expect(it).toMatchObject({ passenger: 'Avery Tremblay', reference: 'QX7P2L' });
    expect(it.legs).toEqual([
      { flight: 'AC 8571', from: 'YYZ', to: 'YWG', date: '2026-12-05', departs: '07:05', arrives: '08:55' },
      { flight: 'AC 8572', from: 'YWG', to: 'YYZ', date: '2026-12-19', departs: '10:10', arrives: '13:45' },
    ]);
  });

  it('reads a PDF itinerary with connections and no year, and books both ends of the rotation', async () => {
    const { PDFDocument, StandardFonts } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const f = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    const rows = ['TRAVEL ITINERARY (sample)', 'Passenger Name: Casey Moreau', 'Record Locator: ZK4M9R',
      'Date Flight From To Depart Arrive', '18Dec WS 3402 Vancouver (YVR) Calgary (YYC) 06:00 08:25', '18Dec WS 588 Calgary (YYC) Winnipeg (YWG) 09:30 12:40',
      '03Jan WS 589 Winnipeg (YWG) Calgary (YYC) 14:00 15:20'];
    rows.forEach((t, i) => page.drawText(t, { x: 40, y: 740 - i * 22, size: 11, font: f }));
    const pdf = Buffer.from(await doc.save());
    const r = await admin.upload('/api/rotations/itinerary', pdf, 'itinerary.pdf');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ passenger: 'Casey Moreau', reference: 'ZK4M9R' });
    expect(r.body.legs.map((l: any) => `${l.flight} ${l.from}-${l.to} ${l.date} ${l.departs}-${l.arrives}`)).toEqual([
      'WS 3402 YVR-YYC 2026-12-18 06:00-08:25', 'WS 588 YYC-YWG 2026-12-18 09:30-12:40', 'WS 589 YWG-YYC 2027-01-03 14:00-15:20']);
    // In for the rotation starting Dec 19, home after the one ending Jan 2.
    expect(r.body.proposals.map((p: any) => [p.name, p.kind, p.day, p.legs.length, p.confirmation])).toEqual([
      ['Casey Moreau', 'in', '2026-12-19', 2, 'ZK4M9R'], ['Casey Moreau', 'home', '2027-01-02', 1, 'ZK4M9R']]);
    // Nothing saved until the office saves it.
    expect(t.db.prepare("SELECT COUNT(*) n FROM rotation_bookings WHERE confirmation = 'ZK4M9R'").get()).toEqual({ n: 0 });
  }, 60_000); // the first PDF here loads the PDF reader, slow on a busy Windows machine (3 to 6 s as a rule, 23 s once)

  it('with no year written, takes the year that fits the day it is read, either side of New Year', async () => {
    const { parseItinerary } = await import('../src/lib/itinerary.js');
    const read = (on: string) => parseItinerary('18Dec WS 588 Calgary (YYC) Winnipeg (YWG) 09:30 12:40\n03Jan WS 589 Winnipeg (YWG) Calgary (YYC) 14:00 15:20', on).legs.map((l) => l.date);
    expect(read('2026-12-10')).toEqual(['2026-12-18', '2027-01-03']);
    expect(read('2026-12-31')).toEqual(['2026-12-18', '2027-01-03']);
    expect(read('2027-01-01')).toEqual(['2026-12-18', '2027-01-03']);
    expect(read('2027-01-20')).toEqual(['2026-12-18', '2027-01-03']);
    expect(read('2027-07-01')).toEqual(['2027-12-18', '2028-01-03']);
  });

  it('says plainly when nothing is found, and lets the office pick the person', async () => {
    expect((await admin.post('/api/rotations/itinerary', { text: 'Thank you for your payment.' })).body.error).toMatch(/No flights were found/);
    const r = await admin.post('/api/rotations/itinerary', { text: 'Passenger: Someone Else\nFlight PD 2341 Toronto (YYZ) to Winnipeg (YWG) Dec 6, 2026 08:00 10:05' });
    expect(r.body.proposals[0]).toMatchObject({ personId: null, kind: 'in', why: 'Pick who this is for.' });
    const avery = await person('Avery Tremblay');
    const again = await admin.post('/api/rotations/itinerary', { text: 'Passenger: Someone Else\nFlight PD 2341 Toronto (YYZ) to Winnipeg (YWG) Dec 6, 2026 08:00 10:05', personId: avery.id });
    expect(again.body.proposals[0]).toMatchObject({ personId: avery.id, day: '2026-12-07' });
  });
});

describe('reading a Melon calendar file', () => {
  // Laid out exactly as Melon's (.ics, folded lines), with made-up flights and reference.
  const ICS = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:adamgibbons/ics', 'METHOD:PUBLISH',
    'BEGIN:VEVENT', 'UID:a', 'SUMMARY:Flight WS539 to YYZ', 'DTSTART:20261219T105000Z', 'DTEND:20261219T165500Z',
    'DESCRIPTION:Flight: WS539\\nDeparture: YWG at Sat Dec 19 2026 05:50:00 GMT-0', '\t500\\nArrival: YYZ at Sat Dec 19 2026 09:55:00 GMT-0500\\nConfirmation: SMPL', '\tQZ',
    'LOCATION:YWG Airport', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:b', 'SUMMARY:Flight WS495 to YWG', 'DTSTART:20261231T130500Z', 'DTEND:20261231T185000Z',
    'DESCRIPTION:Flight: WS495\\nDeparture: YYZ at Thu Dec 31 2026 06:05:00 GMT-0500\\nArrival: YWG at Thu Dec 31 2026 13:50:00 GMT-0500\\nConfirmation: SMPLQZ',
    'LOCATION:YYZ Airport', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');

  it('reads each flight and the confirmation, finds the traveller from the file name, and fits the rotations', async () => {
    const r = await admin.upload('/api/rotations/itinerary', Buffer.from(ICS), 'itinerary avery.ics');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ passenger: 'avery', reference: 'SMPLQZ' });
    expect(r.body.legs).toEqual([
      { flight: 'WS 539', from: 'YWG', to: 'YYZ', date: '2026-12-19', departs: '05:50', arrives: '09:55' },
      { flight: 'WS 495', from: 'YYZ', to: 'YWG', date: '2026-12-31', departs: '06:05', arrives: '13:50' },
    ]);
    // Home after the rotation ending Dec 18; in for one starting Jan 1 (none in January for Avery here).
    expect(r.body.proposals.map((p: any) => [p.name, p.kind, p.day])).toEqual([['Avery Tremblay', 'home', '2026-12-18'], ['Avery Tremblay', 'in', null]]);
  });
});

describe('standby', () => {
  it('a run of standby alone is a rotation that needs flights', async () => {
    const { loadRotations: lr } = await import('../src/lib/rotations.js');
    const s = await testApp();
    try {
      s.addUser('admin@x.ca', 'admin');
      const a = await s.login('admin@x.ca');
      const p = await a.upload('/api/rotations/import/preview', await sheet(2027, 2, ['CAPTAINS (B-200 Medevac)', ['Robin Standby', run(7, 19, 'STBY')]]), 's.xlsx');
      await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} });
      expect(lr(s.db).rotations.map((r) => [r.start, r.end, r.flyIn.state])).toEqual([['2027-02-07', '2027-02-19', 'missing']]);
    } finally { await s.close(); }
  });
});

describe('who we fly in, and changing the schedule mid-month', () => {
  const feb = (name: string) => admin.get('/api/rotations?month=2027-02').then((r) => r.body);
  it('flies in a whole group, such as the jets, and new people in it start ticked', async () => {
    await importSheet(await sheet(2027, 2, ['CAPTAINS (B-200 MEDEVAC)', ['Kim Medevac', run(3, 16, 'YTH')], 'CITATION 550', ['Lee Jet', run(5, 12, '550')]]));
    let b = await feb('Lee Jet');
    const jet = b.people.find((p: any) => p.name === 'Lee Jet');
    expect(jet.booksFlights).toBe(false);
    const r = await admin.put('/api/rotations/fly-in', { groups: ['CAPTAINS (B-200 MEDEVAC)', 'CITATION 550'], people: b.people.map((p: any) => ({ id: p.id, booksFlights: p.booksFlights || p.id === jet.id, homeAirport: p.id === jet.id ? 'yyz' : undefined })) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    b = await feb('Lee Jet');
    expect(b.people.find((p: any) => p.name === 'Lee Jet')).toMatchObject({ booksFlights: true, homeAirport: 'YYZ' });
    expect(b.settings.flyGroups).toEqual(['CAPTAINS (B-200 MEDEVAC)', 'CITATION 550']);
    expect(b.rotations.find((x: any) => x.name === 'Lee Jet').flyIn.state).toBe('missing');
    // Someone new in the jets' group, on the next import or added by hand, is flown in too.
    const add = await admin.post('/api/rotations/months/2027-02/people', { name: 'Ray  Newjet', group: 'CITATION 550' });
    expect(add.status, JSON.stringify(add.body)).toBe(200);
    b = await feb('Ray Newjet');
    expect(b.people.find((p: any) => p.name === 'Ray Newjet').booksFlights).toBe(true);
    expect(b.sheet.groups.find((g: any) => g.name === 'CITATION 550').people).toContain(add.body.id);
  });

  it('fills several days at once, and takes someone off a month without losing them', async () => {
    let b = await feb('Ray Newjet');
    const ray = b.people.find((p: any) => p.name === 'Ray Newjet');
    const r = await admin.put('/api/rotations/days', { personId: ray.id, day: '2027-02-20', to: '2027-02-26', code: '550' });
    expect(r.body).toMatchObject({ ok: true, days: 7 });
    b = await feb('Ray Newjet');
    expect(b.days.filter((d: any) => d.personId === ray.id)).toHaveLength(7);
    expect(b.rotations.find((x: any) => x.name === 'Ray Newjet')).toMatchObject({ start: '2027-02-20', end: '2027-02-26' });
    expect((await admin.put('/api/rotations/days', { personId: ray.id, day: '2027-02-20', to: '2027-02-10', code: null })).status).toBe(400);
    expect((await admin.del(`/api/rotations/months/2027-02/people/${ray.id}`)).body).toMatchObject({ days: 7 });
    b = await feb('Ray Newjet');
    expect(b.sheet.groups.flatMap((g: any) => g.people)).not.toContain(ray.id);
    expect(b.people.some((p: any) => p.id === ray.id)).toBe(true);
  });

  it('starts a month by hand with last month\'s people when there is no spreadsheet yet', async () => {
    expect((await admin.post('/api/rotations/months', { month: '2027-03' })).body).toMatchObject({ created: true });
    expect((await admin.post('/api/rotations/months', { month: '2027-03' })).status).toBe(400);
    const b = (await admin.get('/api/rotations?month=2027-03')).body;
    expect(b.sheet.groups.map((g: any) => g.name)).toEqual(['CAPTAINS (B-200 MEDEVAC)', 'CITATION 550']);
    const lee = b.people.find((p: any) => p.name === 'Lee Jet');
    expect((await admin.put('/api/rotations/days', { personId: lee.id, day: '2027-03-02', to: '2027-03-08', code: '550' })).status).toBe(200);
    expect((await admin.get('/api/rotations?month=2027-03')).body.rotations.find((x: any) => x.name === 'Lee Jet').flyIn).toMatchObject({ state: 'missing', needBy: '2027-03-01' });
  });
});

describe('remembering people from month to month', () => {
  it('keeps home airport and fly-in from the last schedule, also when the name is written shorter or longer', async () => {
    const s = await testApp();
    try {
      s.addUser('admin@x.ca', 'admin');
      const a = await s.login('admin@x.ca');
      const imp = async (buf: Buffer) => { const p = await a.upload('/api/rotations/import/preview', buf, 's.xlsx'); await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} }); return p.body; };
      await imp(await sheet(2027, 4, ['CITATION 550', ['Parker', run(3, 9, '550')], ['Quinn Jetway', run(10, 16, '550')]]));
      const april = (await a.get('/api/rotations?month=2027-04')).body;
      for (const p of april.people) await a.patch(`/api/rotations/people/${p.id}`, { booksFlights: true, homeAirport: p.name === 'Parker' ? 'YYZ' : 'YVR' });
      const may = await imp(await sheet(2027, 5, ['CITATION 550', ['Parker Shang', run(3, 9, '550')], ['Quinn Jetway', run(10, 16, '550')], ['New Person', run(1, 5, '550')]]));
      expect(may.people.map((p: any) => [p.name, p.booksFlights, p.homeAirport, p.sameAs, p.isNew])).toEqual([
        ['Parker Shang', true, 'YYZ', 'Parker', false], ['Quinn Jetway', true, 'YVR', null, false], ['New Person', false, null, null, true]]);
      const b = (await a.get('/api/rotations?month=2027-05')).body;
      expect(b.people.map((p: any) => p.name).sort()).toEqual(['New Person', 'Parker Shang', 'Quinn Jetway']);
      expect(b.rotations.find((r: any) => r.name === 'Parker Shang')).toMatchObject({ homeAirport: 'YYZ', booksFlights: true });
    } finally { await s.close(); }
  });
  it('keeps the office\'s tags on a person from month to month', async () => {
    const s = await testApp();
    try {
      s.addUser('admin@x.ca', 'admin');
      const a = await s.login('admin@x.ca');
      const imp = async (buf: Buffer) => { const p = await a.upload('/api/rotations/import/preview', buf, 's.xlsx'); await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} }); };
      await imp(await sheet(2027, 4, ['CAPTAINS (B-200 MEDEVAC)', ['Tag Taylor', run(3, 9, 'YTH')]]));
      const id = (await a.get('/api/rotations?month=2027-04')).body.people[0].id;
      // Once each, whatever the case; a blank one or a long one is refused.
      expect((await a.patch(`/api/rotations/people/${id}`, { tags: ['Air Canada only', ' air canada only', 'Window seat'] })).status).toBe(200);
      expect((await a.patch(`/api/rotations/people/${id}`, { tags: [''] })).status).toBe(400);
      expect((await a.patch(`/api/rotations/people/${id}`, { tags: ['x'.repeat(41)] })).status).toBe(400);
      // Changing something else keeps them.
      await a.patch(`/api/rotations/people/${id}`, { homeAirport: 'YYZ' });
      await imp(await sheet(2027, 5, ['CAPTAINS (B-200 MEDEVAC)', ['Tag Taylor', run(3, 9, 'YTH')]]));
      expect((await a.get('/api/rotations?month=2027-05')).body.people[0]).toMatchObject({ name: 'Tag Taylor', homeAirport: 'YYZ', tags: ['Air Canada only', 'Window seat'] });
      await a.patch(`/api/rotations/people/${id}`, { tags: [] });
      expect((await a.get('/api/rotations?month=2027-05')).body.people[0].tags).toEqual([]);
    } finally { await s.close(); }
  });
});

describe('training before a rotation', () => {
  it('ground school and a PPC in Winnipeg start the rotation: the flight in is due the day before ground school', async () => {
    const { loadRotations: lr, getRotationSettings, DEFAULT_CODES } = await import('../src/lib/rotations.js');
    const s = await testApp();
    try {
      s.addUser('admin@x.ca', 'admin');
      // Settings saved before the fix had training as "other": they are put right when read.
      s.db.prepare("INSERT INTO settings (key, value) VALUES ('rotations', ?)").run(JSON.stringify({ codes: DEFAULT_CODES.map((c) => (['GS', 'PPC', 'TRN'].includes(c.code) ? { ...c, kind: 'other' } : c)) }));
      expect(getRotationSettings(s.db).codes.find((c) => c.code === 'GS')!.kind).toBe('extends');
      const a = await s.login('admin@x.ca');
      const p = await a.upload('/api/rotations/import/preview', await sheet(2026, 12, ['CAPTAINS (B-200 Medevac)', ['Robin Groundschool', { 27: 'GS', 28: 'PPC', 29: 'JR3-2', 30: 'JR3-2', 31: 'JR3-2' }]]), 's.xlsx');
      await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} });
      expect(lr(s.db).rotations.map((r) => [r.start, r.flyIn.needBy, r.flyIn.state])).toEqual([['2026-12-27', '2026-12-26', 'missing']]);
    } finally { await s.close(); }
  });
});

describe('one reader for any itinerary', () => {
  it('reads an airline email laid out its own way: labels, cities and codes', async () => {
    const { parseItinerary } = await import('../src/lib/itinerary.js');
    const r = parseItinerary(['Your WestJet itinerary', 'Guest: Jordan Madeup', 'Booking code: WJ7Q2Z', 'Flight: WS 539',
      'From: Winnipeg (YWG)', 'To: Kelowna (YLW)', 'Departs: Sat Dec 19, 2026 5:50 AM', 'Arrives: 7:55 AM', 'Seat 14C'].join('\n'), '2026-12-15');
    expect(r.reference).toBe('WJ7Q2Z');
    expect(r.legs).toEqual([{ flight: 'WS 539', from: 'YWG', to: 'YLW', date: '2026-12-19', departs: '05:50', arrives: '07:55' }]);
  });
  it('copes with what OCR makes of a page: a label split over two lines, a misread date, the times in either order', async () => {
    const { parseItinerary } = await import('../src/lib/itinerary.js');
    // Melon's page as OCR read it (made-up traveller): "Flights Number" split, the flight's own date garbled, and the
    // arriving time written before the leaving one.
    const r = parseItinerary(['Sam Fictional\'s Itinerary', 'Sat, Dec 5, 2026 9:20am', 'Flight 1', 'Vancouver to Winnipeg', 'Melon Confirmation: MELONX',
      'Air Canada - Number 292 320', 'Flights | Equipment', 'Winnipeg ( (YWG -', 'Vancouver (YVR - Pp', 'sat, 3, 2026 2:07pm', 'Dec 2h 47m Sat, 9:20am'].join('\n'), '2026-12-01');
    expect([r.passenger, r.reference]).toEqual(['Sam Fictional', 'MELONX']);
    expect(r.legs).toEqual([{ flight: 'AC 292', from: 'YVR', to: 'YWG', date: '2026-12-05', departs: '09:20', arrives: '14:07' }]);
  });
});

describe('reading the travel agency\'s trip PDF', () => {
  // The text of Corporate Traveller's "Trip to" PDF as it comes out (made-up traveller and numbers).
  const trip = [
    '19 DEC 2026 02 JAN 2027 TRIP TO VANCOUVER BC, CANADA', 'PREPARED FOR Corporate Traveller', 'FICTIONAL/SAM', 'RESERVATION CODE TRIPXX',
    'AIRLINE RESERVATION CODE ABC123 (AC)', 'DEPARTURE: SATURDAY 19 DEC Please verify flight times prior to', 'departure',
    'AIR CANADA YWG YVR Aircraft:', 'AIRBUS INDUSTRIE', 'AC 293 WINNIPEG MB, VANCOUVER BC, CANADA', 'A320 JET', 'Duration: Distance (in 1163',
    '3hr(s) 20min(s) Departing At: Arriving At: Miles):', '6:40am 8:00am Meals:', 'Status: Confirmed',
    'DEPARTURE: SATURDAY 02 JAN Please verify flight times prior to', 'WESTJET YVR YWG Aircraft:', 'WS 102 VANCOUVER BC, WINNIPEG MB',
    'Departing At: Arriving At:', '1:15pm 6:05pm', 'OTHER: TUESDAY 15 JUN', 'OTHER EWR', 'NEWARK, NJ', 'Status:', 'Confirmed',
  ].join('\n');
  it('reads each flight, the traveller and the reservation code, into the new year', async () => {
    const { parseItinerary } = await import('../src/lib/itinerary.js');
    const r = parseItinerary(trip, '2026-12-15');
    expect([r.passenger, r.reference]).toEqual(['Sam Fictional', 'TRIPXX']);
    expect(r.legs).toEqual([
      { flight: 'AC 293', from: 'YWG', to: 'YVR', date: '2026-12-19', departs: '06:40', arrives: '08:00' },
      { flight: 'WS 102', from: 'YVR', to: 'YWG', date: '2027-01-02', departs: '13:15', arrives: '18:05' },
    ]);
  });
});

describe('reading a Melon PDF itinerary', () => {
  // The text of Melon's PDF as it comes out (made-up traveller and numbers): the leaving and arriving columns of
  // each flight are interleaved, and the second flight's arrival time comes before its departure.
  const melon = [
    'Hello Taiyo,', 'Here’s Sam Fictional’s travel itinerary for their trip to Vancouver. Please note', 'that this is not a travel ticket.',
    'Sam Fictional\'s Itinerary', 'Trip: Vancouver to Winnipeg', 'Saturday, December 5 - Saturday, December 19', 'FLIGHTS', 'YVR to YWG', 'Round-trip',
    'Sat, Dec 5, 2026 9:20am', 'Flight 1', 'Vancouver to Winnipeg', 'Cabin: Economy (L)', 'Airline Confirmation: ABCDEF', 'Melon Confirmation: MELONX',
    'E-ticket Number: 0000000000001', 'Air Canada - Flights Number 292 | Equipment 320', 'ECONOMY', 'Winnipeg (YWG -', 'Vancouver (YVR -', 'Winnipeg James',
    'Vancouver International', 'Armstrong Richardson', 'Airport)', 'International Airport)', 'Sat, Dec 5, 2026 9:20am', '2h 47m Sat, Dec 5, 2026 2:07pm',
    'Flight 2', 'Winnipeg to Vancouver', 'Airline Confirmation: GHIJKL', 'Melon Confirmation: MELONX', 'WestJet - Flights Number 297 | Equipment 320',
    'Winnipeg (YWG -', 'Vancouver (YVR -', 'Sat, Dec 19, 2026 7:50pm', 'Sat, Dec 19, 2026 6:35pm 3h 15m', 'Name: Sam Fictional',
  ].join('\n');
  it('reads each flight, the traveller and the Melon confirmation', async () => {
    const { parseItinerary } = await import('../src/lib/itinerary.js');
    const r = parseItinerary(melon, '2026-12-01');
    expect([r.passenger, r.reference]).toEqual(['Sam Fictional', 'MELONX']);
    expect(r.legs).toEqual([
      { flight: 'AC 292', from: 'YVR', to: 'YWG', date: '2026-12-05', departs: '09:20', arrives: '14:07' },
      { flight: 'WS 297', from: 'YWG', to: 'YVR', date: '2026-12-19', departs: '18:35', arrives: '19:50' },
    ]);
  });
  it('fits the flights to the traveller\'s rotation through the upload', async () => {
    const s = await testApp();
    try {
      s.addUser('admin@x.ca', 'admin');
      const a = await s.login('admin@x.ca');
      const p = await a.upload('/api/rotations/import/preview', await sheet(2026, 12, ['CAPTAINS (B-200 Medevac)', ['Sam Fictional', run(6, 18, 'JR3')]]), 's.xlsx');
      await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} });
      const r = await a.post('/api/rotations/itinerary', { text: melon, fileName: 'itinerary-638.pdf' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.proposals.map((x: any) => [x.name, x.kind, x.day, x.confirmation])).toEqual([['Sam Fictional', 'in', '2026-12-06', 'MELONX'], ['Sam Fictional', 'home', '2026-12-18', 'MELONX']]);
    } finally { await s.close(); }
  });
});

describe('every entry of the legend, and the rest check', () => {
  let s: T; let a: Awaited<ReturnType<T['login']>>;
  const imp = async (buf: Buffer) => { const p = await a.upload('/api/rotations/import/preview', buf, 's.xlsx'); expect(p.status, JSON.stringify(p.body)).toBe(200); const r = await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} }); expect(r.status, JSON.stringify(r.body)).toBe(200); return p.body; };
  const month = async (m: string) => (await a.get(`/api/rotations?month=${m}`)).body;
  const codesOf = (b: any, name: string) => { const id = b.people.find((p: any) => p.name === name).id; return Object.fromEntries(b.days.filter((d: any) => d.personId === id).map((d: any) => [Number(d.day.slice(8)), d.code])); };
  const says = (b: any, name: string) => b.rest.findings.filter((f: any) => f.name === name).map((f: any) => f.says);
  /** The short lines the page lists: the problem, and what to do. */
  const lines = (b: any, name: string) => b.rest.findings.filter((f: any) => f.name === name).map((f: any) => `${f.title}. ${f.fix}.${f.also ? ` ${f.also}.` : ''}`);
  beforeAll(async () => { s = await testApp(); s.addUser('admin@x.ca', 'admin'); a = await s.login('admin@x.ca'); });
  afterAll(async () => { await s.close(); });

  it('settings saved before get the new codes, days off as their own kind, and medevac or sked on each duty code', async () => {
    const { getRotationSettings, DEFAULT_CODES } = await import('../src/lib/rotations.js');
    const old = DEFAULT_CODES.filter((c) => !['OFF', 'UNAV', 'INDOC', 'TVL'].includes(c.code))
      .map(({ rules: _r, ...c }) => ({ ...c, kind: c.kind === 'off' ? 'other' : c.kind, color: c.code === 'GND' ? null : c.color }));
    s.db.prepare("INSERT INTO settings (key, value) VALUES ('rotations', ?)").run(JSON.stringify({ codes: [...old, { code: 'HELI', label: 'Our own', kind: 'duty', color: null }], arriveBy: '13:00', v: 2 }));
    const now = getRotationSettings(s.db);
    const by = (c: string) => now.codes.find((x) => x.code === c);
    expect(now).toMatchObject({ v: 3, arriveBy: '13:00', rest: { medevac: { days: 3, window: 17 }, sked: { days: 5, window: 21 } } });
    expect(by('OFF')).toMatchObject({ kind: 'off', label: 'Protected days off' });
    expect(by('UNAV')).toMatchObject({ kind: 'off' });
    expect(by('INDOC')).toMatchObject({ kind: 'other' });
    expect(by('TVL')).toBeTruthy();                                    // a code of the legend that had been lost
    expect(by('VAC')!.kind).toBe('off');
    expect(by('NFFD')!.kind).toBe('off');
    expect(by('GND')!.color).toBe('#C5E0B3');
    expect([by('YTH')!.rules, by('550')!.rules, by('Sched')!.rules, by('HELI')!.rules, by('EXT')!.rules]).toEqual(['medevac', 'medevac', 'sked', 'medevac', null]);
    // Saved again, the office's own choices stay: nothing is put back a second time.
    const r = await a.put('/api/rotations/settings', { ...now, codes: now.codes.filter((c) => c.code !== 'INDOC').map((c) => (c.code === 'HELI' ? { ...c, rules: 'sked' } : c)) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const after = getRotationSettings(s.db);
    expect(after.codes.some((c) => c.code === 'INDOC')).toBe(false);
    expect(after.codes.find((c) => c.code === 'HELI')!.rules).toBe('sked');
    s.db.prepare("DELETE FROM settings WHERE key = 'rotations'").run();
  });

  it('reads the days that are only a colour: protected days off, unavailable, line indoc', async () => {
    // The key says protected days are A6A6A6 on this sheet, so 808080 with nothing typed means nothing here.
    const p = await imp(await sheet(2027, 4, ['CAPTAINS (B-200 MEDEVAC)',
      ['Pat Colours', { 1: '#A6A6A6', 2: '#A6A6A6', 3: '#A6A6A6', ...run(4, 16, 'YTH'), 17: '#A6A6A6', 20: '#theme1', 21: '#CC3399', 22: '#FFFFFF', 23: '#808080', 24: '#123456' }],
      ['Alex Away', Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + 1, '#theme1']))],
    ], { offFill: '#A6A6A6' }));
    expect(p.newCodes).toEqual([]);
    expect(p.warnings).toEqual([]);
    const b = await month('2027-04');
    expect(codesOf(b, 'Pat Colours')).toEqual({ 1: 'OFF', 2: 'OFF', 3: 'OFF', ...run(4, 16, 'YTH'), 17: 'OFF', 20: 'UNAV', 21: 'INDOC' });
    expect(Object.values(codesOf(b, 'Alex Away'))).toEqual(Array(30).fill('UNAV'));   // a row of colour only is still a person
    expect(b.rotations.filter((r: any) => r.name === 'Pat Colours').map((r: any) => [r.start, r.end])).toEqual([['2027-04-04', '2027-04-16']]);
    // Every code of the legend can be put on a day by hand.
    const pat = b.people.find((x: any) => x.name === 'Pat Colours');
    for (const code of ['OFF', 'UNAV', 'INDOC', 'STBY', 'EXT', 'TRN', 'GND', 'NFFD', 'CRW', 'VAC', 'TVL', 'YWG', 'YWG2', 'YTH2', 'JR3-2', 'Sched', '550'])
      expect((await a.put('/api/rotations/days', { personId: pat.id, day: '2027-04-28', code })).status, code).toBe(200);
    await a.put('/api/rotations/days', { personId: pat.id, day: '2027-04-28', code: null });
  });

  it('a sheet with no key still reads the office\'s usual colours', async () => {
    await imp(await sheet(2027, 3, ['CAPTAINS (B-200 MEDEVAC)', ['Pat Colours', { 1: '#808080', 2: '#theme1', 3: '#CC3399', ...run(4, 10, 'JR3') }]], { noKey: true }));
    expect(codesOf(await month('2027-03'), 'Pat Colours')).toEqual({ 1: 'OFF', 2: 'UNAV', 3: 'INDOC', ...run(4, 10, 'JR3') });
  });

  it('extra days (EXT) put after a rotation extend it: the flight home moves', async () => {
    let b = await month('2027-04');
    const pat = b.people.find((x: any) => x.name === 'Pat Colours');
    await a.patch(`/api/rotations/people/${pat.id}`, { booksFlights: true, homeAirport: 'YYZ' });
    expect((await month('2027-04')).rotations.find((r: any) => r.name === 'Pat Colours').flyHome).toMatchObject({ needBy: '2027-04-17', state: 'missing' });
    // Two extra days over the protected day off the sheet had on the 17th.
    expect((await a.put('/api/rotations/days', { personId: pat.id, day: '2027-04-17', to: '2027-04-18', code: 'ext' })).body).toMatchObject({ ok: true, days: 2 });
    b = await month('2027-04');
    expect(b.rotations.find((r: any) => r.name === 'Pat Colours')).toMatchObject({ start: '2027-04-04', end: '2027-04-18', codes: ['YTH', 'EXT'] });
    expect(b.rotations.find((r: any) => r.name === 'Pat Colours').flyHome).toMatchObject({ needBy: '2027-04-19', state: 'missing' });
    // The protected days move with it: the three days after the 18th, and UNAV on the 20th is a day off, not a conflict.
    const prot = b.rest.protected.filter((x: any) => x.personId === pat.id).map((x: any) => [Number(x.day.slice(8)), x.conflict]).sort((x: any, y: any) => x[0] - y[0]);
    expect(prot).toEqual([[1, false], [2, false], [3, false], [19, false], [20, false], [21, true]]);      // line indoc on the 21st is work
    expect(says(b, 'Pat Colours')).toEqual(['Pat Colours works 18 days, Sun Apr 4 to Wed Apr 21, without 3 days off in a row. Medevac pilots can work at most 14 days before they must get 3 days off in a row, so they are rested. To fix it, give Pat Colours 3 days off in a row, starting on Sun Apr 18 at the latest.']);
    // Line indoc on a protected day is not a problem by itself (the CARs set no days off around a rotation): only the long stretch is.
    expect(lines(b, 'Pat Colours')).toEqual(['18 days without 3 days off in a row. Give 3 days off in a row, starting Sun Apr 18 or sooner.']);
  });

  it('checks the days off: 3 around a medevac rotation, 5 around a sked one', async () => {
    await imp(await sheet(2027, 6, [
      'CAPTAINS (B-200 MEDEVAC)',
      ['Morgan Short', { ...run(3, 12, 'YTH'), ...run(14, 20, 'YTH') }],
      ['Pat Rested', { 1: '#808080', 2: '#808080', 3: '#808080', ...run(4, 16, 'YTH'), 17: '#808080', 18: '#808080', 19: 'VAC', 20: 'NFFD', ...run(21, 24, 'STBY') }],
      ['Dana Deskwork', { ...run(1, 8, 'JR3'), 10: 'CRW' }],
      ['Edge Case', run(25, 29, 'YTH')],
      'CAPTAINS (SKED/CHARTER)',
      ['Sky Sked', { ...run(1, 10, 'Sched'), ...run(15, 24, 'Sched') }],
      ['Sam Standby', { ...run(1, 5, 'STBY'), ...run(10, 12, 'STBY') }],
    ]));
    const b = await month('2027-06');
    // Work next to a rotation is not a problem by itself: the CARs set no days off before or after a rotation, only a
    // run of days off every so often. A break that is too short shows as the long stretch it makes.
    expect(lines(b, 'Morgan Short')).toEqual(['18 days without 3 days off in a row. Give 3 days off in a row, starting Thu Jun 17 or sooner.']);
    expect(b.rest.findings.find((f: any) => f.name === 'Morgan Short')).toMatchObject({ rule: 'medevac', kind: 'window', from: '2027-06-03', to: '2027-06-20', day: '2027-06-17' });
    expect(says(b, 'Sky Sked')).toEqual([
      'Sky Sked works 24 days, Tue Jun 1 to Thu Jun 24, without 5 days off in a row. Sked and charter pilots can work at most 16 days before they must get 5 days off in a row, so they are rested. To fix it, give Sky Sked 5 days off in a row, starting on Thu Jun 17 at the latest.',
    ]);
    // Short runs are fine even with short breaks: 12 days of standby with 4 off in the middle, company work 1 day after a rotation.
    expect(says(b, 'Sam Standby')).toEqual([]);
    expect(says(b, 'Dana Deskwork')).toEqual([]);
    // A 13-day rotation with its 3 days off each side is fine. Vacation and not fit for duty are days off too.
    expect(says(b, 'Pat Rested')).toEqual([]);
    // The protected days are worked out whether or not the sheet marked them; the ones with work on them are marked.
    const morgan = b.people.find((p: any) => p.name === 'Morgan Short').id;
    const prot = (id: number) => b.rest.protected.filter((x: any) => x.personId === id).sort((x: any, y: any) => x.day.localeCompare(y.day)).map((x: any) => `${Number(x.day.slice(8))}${x.conflict ? '!' : ''}`).join(' ');
    expect(prot(morgan)).toBe('1 2 11! 12! 13 14! 15! 21 22 23');
    expect(prot(b.people.find((p: any) => p.name === 'Sky Sked').id)).toBe('10! 11 12 13 14 15! 25 26 27 28 29');
    expect(b.rest.protected.find((x: any) => x.personId === morgan)).toMatchObject({ rule: 'medevac' });
    // The months either side aren't imported: said, not flagged.
    expect(says(b, 'Edge Case')).toEqual([]);
    expect(b.rest.notes).toEqual(["May 2027 isn't imported yet, so days off running into it can't be checked.", "July 2027 isn't imported yet, so days off running into it can't be checked."]);
  });

  it('looks across the months once the next one is imported, and counts for the dashboard', async () => {
    const { restToCheck } = await import('../src/lib/rotationRest.js');
    const before = restToCheck(s.db, '2027-06-23');
    await imp(await sheet(2027, 7, ['CAPTAINS (B-200 MEDEVAC)', ['Edge Case', run(1, 10, 'YTH')]]));
    const line = 'Edge Case works 16 days, Fri Jun 25 to Sat Jul 10, without 3 days off in a row. Medevac pilots can work at most 14 days before they must get 3 days off in a row, so they are rested. To fix it, give Edge Case 3 days off in a row, starting on Fri Jul 9 at the latest.';
    const june = await month('2027-06');
    expect(says(june, 'Edge Case')).toContain(line);
    expect(june.rest.notes).toEqual(["May 2027 isn't imported yet, so days off running into it can't be checked."]);
    expect(says(await month('2027-07'), 'Edge Case')).toContain(line);
    expect(restToCheck(s.db, '2027-06-23')).toBeGreaterThan(before);
    expect(restToCheck(s.db, '2027-09-01')).toBe(0);                    // nothing from then on
    expect(restToCheck(s.db, '2027-05-01')).toBe(0);                    // the first one starts in June, past the two weeks it looks ahead
    expect(restToCheck(s.db, '2027-06-23')).toBe(2);                    // Sky Sked's long stretch (to the 24th), and Edge Case's
    const o = await a.get('/api/dashboard');
    expect(o.body.rotations).toMatchObject({ rest: expect.any(Number), days: 14 });
  });

  it('the days off needed are settings, per rule set', async () => {
    const b = await month('2027-06');
    const r = await a.put('/api/rotations/settings', { ...b.settings, rest: { medevac: { days: 1, window: 17 }, sked: { days: 4, window: 21 } } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const after = await month('2027-06');
    expect(says(after, 'Morgan Short')).toEqual([]);
    expect(says(after, 'Sky Sked')).toEqual([]);
    expect((await a.put('/api/rotations/settings', { ...b.settings, rest: { medevac: { days: 20, window: 17 }, sked: b.settings.rest.sked } })).status).toBe(400);
    // A duty code moved to the sked rules takes its rotations with it: 18 days is past the sked 16 too.
    await a.put('/api/rotations/settings', { ...b.settings, codes: b.settings.codes.map((c: any) => (c.code === 'YTH' ? { ...c, rules: 'sked' } : c)) });
    expect((await month('2027-06')).rest.findings.filter((f: any) => f.name === 'Morgan Short').map((f: any) => [f.rule, f.title])).toEqual([['sked', '18 days without 5 days off in a row']]);
  });
});

describe('training next to a rotation', () => {
  it('training on the protected days is fine; only a long stretch of work, training included, is a problem', async () => {
    const { auditRest } = await import('../src/lib/rotationRest.js');
    const s = await testApp();
    try {
      s.addUser('admin@x.ca', 'admin');
      const a = await s.login('admin@x.ca');
      const p = await a.upload('/api/rotations/import/preview', await sheet(2027, 9, ['CAPTAINS (B-200 MEDEVAC)',
        ['Sim Sam', { ...run(1, 4, 'TRN'), 5: 'PPC', ...run(8, 20, 'YTH') }],
        ['Long Lee', { ...run(1, 16, 'TRN') }]]), 's.xlsx');
      await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} });
      const r = auditRest(s.db, '2027-09');
      // Sim Sam: 5 days of training, 2 days off, a 13-day rotation: no 3 days off in a row in 20 days.
      expect(r.findings.map((f) => [f.name, f.title])).toEqual([['Long Lee', '16 days without 3 days off in a row'], ['Sim Sam', '20 days without 3 days off in a row']]);
      // With 3 days off before the rotation, it is fine, though the training is on the days the office protects.
      await a.put('/api/rotations/days', { personId: r.findings.find((f) => f.name === 'Sim Sam')!.personId, day: '2027-09-05', code: null });
      expect(auditRest(s.db, '2027-09').findings.map((f) => f.name)).toEqual(['Long Lee']);
    } finally { await s.close(); }
  });
});

describe('travel home on protected days', () => {
  it('flying to or from home (TVL) on the protected days off is not a rest problem', async () => {
    const { auditRest } = await import('../src/lib/rotationRest.js');
    const s = await testApp();
    try {
      s.addUser('admin@x.ca', 'admin');
      const a = await s.login('admin@x.ca');
      const p = await a.upload('/api/rotations/import/preview', await sheet(2027, 8, ['CAPTAINS (B-200 MEDEVAC)', ['Terry Traveller', { 5: 'TVL', ...run(6, 18, 'YTH'), 19: 'TVL' }]]), 's.xlsx');
      await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} });
      const r = auditRest(s.db, '2027-08');
      expect(r.findings).toEqual([]);
      expect(r.protected.filter((d) => d.conflict)).toEqual([]);
    } finally { await s.close(); }
  });
});

describe('changing the schedule: many days at once, looked at before saving', () => {
  it('previews what a change does without saving it, then saves it all in one go', async () => {
    const s = await testApp();
    try {
      s.addUser('admin@x.ca', 'admin');
      s.addUser('capt@x.ca', 'training_captain');
      const a = await s.login('admin@x.ca');
      const p = await a.upload('/api/rotations/import/preview', await sheet(2027, 10, ['CAPTAINS (B-200 MEDEVAC)',
        ['Mo Mover', run(6, 18, 'JR3')], ['Sid Swapper', run(20, 24, 'YTH')]]), 's.xlsx');
      await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} });
      const month = async () => (await a.get('/api/rotations?month=2027-10')).body;
      const before = await month();
      const mo = before.people.find((x: any) => x.name === 'Mo Mover'); const sid = before.people.find((x: any) => x.name === 'Sid Swapper');
      await a.patch(`/api/rotations/people/${mo.id}`, { homeAirport: 'YYZ' });
      await a.put('/api/rotations/bookings', { personId: mo.id, kind: 'in', day: '2027-10-06', status: 'booked', legs: [{ flight: 'AC 263', from: 'YYZ', to: 'YWG', date: '2027-10-05', departs: '08:00', arrives: '09:45' }] });

      // Mo's rotation two days later and two days longer (15 days): the booked flight no longer fits, and it is too long.
      const changes = [
        { personId: mo.id, day: '2027-10-06', code: null }, { personId: mo.id, day: '2027-10-07', code: null },
        ...[19, 20, 21, 22].map((d) => ({ personId: mo.id, day: `2027-10-${d}`, code: 'jr3' })),
        // Sid's days given to nobody, and a day that stays as it is (not a change).
        { personId: sid.id, day: '2027-10-24', code: null }, { personId: sid.id, day: '2027-10-20', code: 'YTH' },
      ];
      const pv = await a.put('/api/rotations/days/batch', { month: '2027-10', changes, preview: true });
      expect(pv.status, JSON.stringify(pv.body)).toBe(200);
      expect(pv.body.days).toBe(7);
      expect(pv.body.rotations.find((r: any) => r.name === 'Mo Mover')).toMatchObject({ start: '2027-10-08', end: '2027-10-22' });
      expect(pv.body.strays.map((x: any) => [x.name, x.kind, x.day])).toEqual([['Mo Mover', 'in', '2027-10-06']]);
      expect(pv.body.rest.findings.map((f: any) => [f.name, f.title])).toEqual([['Mo Mover', '15 days without 3 days off in a row']]);
      // Nothing was saved by looking.
      const still = await month();
      expect(still.days).toEqual(before.days);
      expect(still.strays).toEqual([]);
      expect(still.rest.findings).toEqual([]);
      expect(s.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'rotations.schedule_changed'").get()).toEqual({ n: 0 });

      // A code that isn't on the list, a month that isn't started, nothing to save, and a chief pilot: all refused, nothing half done.
      expect((await a.put('/api/rotations/days/batch', { month: '2027-10', changes: [...changes, { personId: mo.id, day: '2027-10-25', code: 'NOPE' }] })).status).toBe(400);
      expect((await a.put('/api/rotations/days/batch', { month: '2027-10', changes: [{ personId: mo.id, day: '2028-03-01', code: 'JR3' }] })).status).toBe(400);
      expect((await a.put('/api/rotations/days/batch', { month: '2027-10', changes: [] })).status).toBe(400);
      expect((await (await s.login('capt@x.ca')).put('/api/rotations/days/batch', { month: '2027-10', changes })).status).toBe(403);
      expect((await month()).days).toEqual(before.days);

      const saved = await a.put('/api/rotations/days/batch', { month: '2027-10', changes });
      expect(saved.body).toMatchObject({ ok: true, days: 7, people: 2 });
      const after = await month();
      expect(after.rotations.find((r: any) => r.name === 'Mo Mover')).toMatchObject({ start: '2027-10-08', end: '2027-10-22' });
      expect(after.rotations.find((r: any) => r.name === 'Sid Swapper')).toMatchObject({ start: '2027-10-20', end: '2027-10-23' });
      expect(after.strays).toHaveLength(1);
      // One line per person in the audit log, with the days that changed the same way joined up.
      const log = s.db.prepare("SELECT detail FROM audit_log WHERE action = 'rotations.schedule_changed' ORDER BY id").all() as { detail: string }[];
      expect(log).toHaveLength(2);
      expect(JSON.parse(log[0].detail)).toMatchObject({ name: 'Mo Mover', days: 6, changes: [{ day: '2027-10-06', to: '2027-10-07', from: 'JR3', code: null }, { day: '2027-10-19', to: '2027-10-22', from: null, code: 'JR3' }] });
    } finally { await s.close(); }
  });
});

describe('a draft of a month, and the training to plan', () => {
  it('keeps a draft apart from the published month until it is published or discarded', async () => {
    const s = await testApp();
    try {
      s.addUser('admin@x.ca', 'admin');
      s.addUser('capt@x.ca', 'training_captain');
      const deePilot = s.addPilot('Dee Drafter', ['BE20']);
      const a = await s.login('admin@x.ca');
      const imp = async () => { const p = await a.upload('/api/rotations/import/preview', await sheet(2027, 11, ['CAPTAINS (B-200 MEDEVAC)', ['Dee Drafter', run(6, 18, 'JR3')]]), 's.xlsx'); return { p: p.body, r: (await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} })).body }; };
      await imp();
      const month = async () => (await a.get('/api/rotations?month=2027-11')).body;
      const dee = (await month()).people.find((x: any) => x.name === 'Dee Drafter');
      expect((await month()).draft).toBeNull();

      // The draft: the rotation two days later. Days of another month are not part of it; a code not on the list is refused.
      const changes = [{ personId: dee.id, day: '2027-11-06', code: null }, { personId: dee.id, day: '2027-11-07', code: null }, { personId: dee.id, day: '2027-11-19', code: 'jr3' }, { personId: dee.id, day: '2027-11-20', code: 'JR3' }];
      expect((await a.put('/api/rotations/draft', { month: '2027-11', changes: [...changes, { personId: dee.id, day: '2027-12-01', code: 'JR3' }] })).body).toMatchObject({ ok: true, days: 4 });
      expect((await a.put('/api/rotations/draft', { month: '2027-11', changes: [{ personId: dee.id, day: '2027-11-21', code: 'NOPE' }] })).status).toBe(400);
      expect((await (await s.login('capt@x.ca')).put('/api/rotations/draft', { month: '2027-11', changes })).status).toBe(403);
      let b = await month();
      expect(b.draft.changes).toEqual([{ personId: dee.id, day: '2027-11-06', code: null }, { personId: dee.id, day: '2027-11-07', code: null }, { personId: dee.id, day: '2027-11-19', code: 'JR3' }, { personId: dee.id, day: '2027-11-20', code: 'JR3' }]);
      // Everything else still reads the published month.
      expect(b.rotations.find((r: any) => r.name === 'Dee Drafter')).toMatchObject({ start: '2027-11-06', end: '2027-11-18' });

      // A pilot sees the published schedule and nothing else: no draft, no flights, no notes on people.
      await a.patch(`/api/rotations/people/${dee.id}`, { pilotId: deePilot.pid, homeAirport: 'YYZ', tags: ['Window seat'] });
      await a.put('/api/rotations/bookings', { personId: dee.id, kind: 'in', day: '2027-11-06', status: 'booked', legs: [{ flight: 'AC 263', from: 'YYZ', to: 'YWG', date: '2027-11-05', departs: '08:00', arrives: '09:45' }] });
      const mine = await (await s.login('deedrafter@x.ca')).get('/api/my/schedule?month=2027-11');
      expect(mine.status).toBe(200);
      expect(mine.body.groups).toEqual([{ name: 'CAPTAINS (B-200 MEDEVAC)', people: [{ id: dee.id, name: 'Dee Drafter', me: true }] }]);
      expect(mine.body.days.map((d: any) => d.day)).toEqual(Array.from({ length: 13 }, (_, i) => `2027-11-${String(i + 6).padStart(2, '0')}`));
      expect(mine.body.codes.map((c: any) => c.code)).toEqual(['JR3']);
      expect(JSON.stringify(mine.body)).not.toMatch(/AC 263|YYZ|Window seat|draft/);
      expect((await (await s.login('deedrafter@x.ca')).get('/api/rotations?month=2027-11')).status).toBe(403);

      // Discarded: gone, and the month is as it was.
      expect((await a.del('/api/rotations/draft?month=2027-11')).body).toMatchObject({ days: 4 });
      expect((await month()).draft).toBeNull();
      expect((await a.post('/api/rotations/draft/publish', { month: '2027-11' })).status).toBe(400);

      // Saved again and published: the days are in the month, the draft is gone, and it is in the audit log.
      await a.put('/api/rotations/draft', { month: '2027-11', changes });
      expect((await a.post('/api/rotations/draft/publish', { month: '2027-11' })).body).toMatchObject({ ok: true, days: 4, people: 1 });
      b = await month();
      expect(b.draft).toBeNull();
      expect(b.rotations.find((r: any) => r.name === 'Dee Drafter')).toMatchObject({ start: '2027-11-08', end: '2027-11-20' });
      expect(s.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action IN ('rotations.draft_published', 'rotations.draft_discarded', 'rotations.schedule_changed')").get()).toEqual({ n: 3 });

      // Importing the month's spreadsheet again replaces the month and drops a draft made on the old one.
      await a.put('/api/rotations/draft', { month: '2027-11', changes: [{ personId: dee.id, day: '2027-11-25', code: 'VAC' }] });
      const again = await imp();
      expect(again.p.replaces.draft).toBe(1);
      expect(again.r.draftDropped).toBe(1);
      expect((await month()).draft).toBeNull();
    } finally { await s.close(); }
  });

  it('lists the practical training coming due for the people on the schedule who are linked to PTR', async () => {
    const { trainingToPlan } = await import('../src/lib/rotationTraining.js');
    const s = await testApp();
    try {
      const admin = s.addUser('admin@x.ca', 'admin');
      const ppc = s.addItem('BE20 PPC', { section: '15', months: 12, any: ['BE20'] });
      const cpr = s.addItem('CPR / First Aid', { section: '02', months: 36, any: ['BE20'] });   // not practical training
      const pat = s.addPilot('Pat Planner', ['BE20']);
      const una = s.addPilot('Una Unscheduled', ['BE20']);                                      // not on the schedule
      for (const p of [pat, una]) for (const i of [ppc, cpr]) {
        s.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, i);
        s.db.prepare("INSERT INTO records (pilot_id, item_id, completed_on, expires_on, status, version, entered_by, created_at) VALUES (?, ?, '2026-01-01', '2027-02-20', 'approved', 1, ?, 'x')").run(p.pid, i, admin);
      }
      const a = await s.login('admin@x.ca');
      const p = await a.upload('/api/rotations/import/preview', await sheet(2027, 1, ['CAPTAINS (B-200 MEDEVAC)', ['Pat Planner', run(6, 18, 'JR3')], ['Nora Nolink', run(6, 18, 'YTH')]]), 's.xlsx');
      await a.post('/api/rotations/import/apply', { token: p.body.token, links: {} });
      const plan = trainingToPlan(s.db, '2027-01-01', '2027-04-01');
      expect(plan.map((x) => [x.item, x.expiresOn, x.days, x.band, x.booked])).toEqual([['BE20 PPC', '2027-02-20', 50, 'd60', null]]);
      expect(plan[0].pilotId).toBe(pat.pid);
      // Not yet in the window: nothing.
      expect(trainingToPlan(s.db, '2027-01-01', '2027-02-01')).toEqual([]);
      // Booked on the training calendar: said so.
      const ev = s.db.prepare("INSERT INTO calendar_events (title, starts_on, booked_on, created_by, created_at, updated_by, updated_at) VALUES ('PPC', '2027-02-03', '2027-01-01', ?, 'x', ?, 'x')").run(admin, admin).lastInsertRowid;
      s.db.prepare('INSERT INTO calendar_trainees (event_id, pilot_id) VALUES (?, ?)').run(ev, pat.pid);
      s.db.prepare('INSERT INTO calendar_items (event_id, item_id) VALUES (?, ?)').run(ev, ppc);
      expect(trainingToPlan(s.db, '2027-01-01', '2027-04-01')[0].booked).toBe('2027-02-03');
      // And it comes with the month.
      expect((await a.get('/api/rotations?month=2027-01')).body.training).toBeInstanceOf(Array);
    } finally { await s.close(); }
  });
});
