// Rotations (lib/rotations.ts): the pilots' schedule month by month, and the flights the office books for each
// rotation. Admins only.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, realDate } from './util.js';
import { today } from '../rules/dates.js';
import {
  BookingBody, CodeSchema, RotationSettingsSchema, addDays, applySchedule, booksByDefault, getRotationSettings, holdSchedule, loadPeople,
  loadRotations, matchPilot, parseSchedule, saveBooking, saveRotationSettings, takeSchedule, cleanName, daysIn, startMonth, addToMonth, removeFromMonth, findRosterPerson,
} from '../lib/rotations.js';
import { auditRest } from '../lib/rotationRest.js';
import { itineraryText, nameFromFile, parseItinerary, proposeBookings } from '../lib/itinerary.js';
import { POSITION_TAGS } from '../lib/sections.js';
import { tagsForPositions, seedTags } from '../lib/tags.js';
import { folderName, setPilotTags } from '../lib/pilots.js';
import { applySync } from '../lib/assignment.js';
import { nowIso } from '../db/db.js';
import { clearFlightReminders, remindFlights, remindedPeople } from '../lib/rotationReminders.js';
import { SearchError, lookupFlight, searchDay, searchFlights, searchKeySet, setSearchKey } from '../lib/flightSearch.js';

const isoDate = realDate();
const airport = z.string().trim().toUpperCase().regex(/^([A-Z]{3})?$/, 'Use a 3-letter airport code, like YYZ.').transform((v) => v || null);

export async function rotationRoutes(app: FastifyInstance) {
  const { db } = app.ctx;
  const g = guard(app.ctx);

  app.get('/rotations', async (req) => {
    g.allow(req, 'rotations.manage');
    const q = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() }).parse(req.query);
    const s = getRotationSettings(db);
    const { rotations, strays, months } = loadRotations(db, s);
    const now = today();
    const month = q.month ?? (months.includes(now.slice(0, 7)) ? now.slice(0, 7) : months.at(-1) ?? now.slice(0, 7));
    const first = `${month}-01`;
    const last = `${month}-${String(daysIn(month)).padStart(2, '0')}`;
    const row = db.prepare('SELECT title, groups, file, imported_at, u.name AS by_name FROM roster_months m LEFT JOIN users u ON u.id = m.imported_by WHERE month = ?').get(month) as any;
    const days = db.prepare('SELECT person_id AS personId, day, code FROM roster_days WHERE day BETWEEN ? AND ?').all(first, last);
    return {
      month, months, today: now, first, last,
      sheet: row ? { title: row.title, groups: JSON.parse(row.groups), file: row.file, importedAt: row.imported_at, importedBy: row.by_name } : null,
      settings: s, searchReady: searchKeySet(db),
      people: loadPeople(db), days,
      // Rotations with a flight in or home this month, or on duty in it.
      rotations: rotations.filter((r) => r.flyIn.needBy <= last && r.flyHome.needBy >= first),
      strays,
      // Days off under the CARs (lib/rotationRest.ts): what to look at this month, and the protected days to draw.
      rest: auditRest(db, month, s),
      pilots: db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all(),
      // Flight reminders (Rotation settings): the office staff who can be picked, and who is reminded now.
      staff: db.prepare(`SELECT id, name, email FROM users WHERE status = 'active' AND (role <> 'pilot' OR id IN (SELECT user_id FROM user_roles)) ORDER BY name`).all(),
      reminded: remindedPeople(db, s).map((u) => ({ id: u.id, name: u.name })),
    };
  });

  // ----- import -----

  app.post('/rotations/import/preview', async (req) => {
    const a = g.allow(req, 'rotations.manage');
    const file = await req.file();
    if (!file) throw new HttpError(400, 'No file was sent.');
    const buf = await file.toBuffer();
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new HttpError(400, 'Send the schedule as an .xlsx workbook.');
    let parsed;
    try { parsed = await parseSchedule(buf, getRotationSettings(db).codes); }
    catch (e) { throw new HttpError(400, e instanceof Error && /row of dates/.test(e.message) ? e.message : 'The workbook could not be read.'); }
    const s = getRotationSettings(db);
    const knownCodes = new Set(s.codes.map((c) => c.code.toUpperCase()));
    const newCodes = [...new Set(parsed.people.flatMap((p) => Object.values(p.days)))].filter((c) => !knownCodes.has(c.toUpperCase())).sort();
    const existing = db.prepare('SELECT imported_at, file FROM roster_months WHERE month = ?').get(parsed.month) as { imported_at: string; file: string } | undefined;
    const people = parsed.people.map((p) => {
      const was = findRosterPerson(db, p.name);
      const known = was ? db.prepare('SELECT name, pilot_id, books_flights, home_airport FROM roster_people WHERE id = ?').get(was.id) as { name: string; pilot_id: number | null; books_flights: number; home_airport: string | null } : undefined;
      const m = known?.pilot_id ? { pilotId: known.pilot_id, how: 'linked' as const } : matchPilot(db, p.name);
      return { name: p.name, group: p.group, days: Object.keys(p.days).length, pilotId: m.pilotId, how: m.how,
        booksFlights: known ? !!known.books_flights : booksByDefault(p.group, s.flyGroups), homeAirport: known?.home_airport ?? null,
        sameAs: known && known.name.toLowerCase() !== p.name.toLowerCase() ? known.name : null, isNew: !known };
    });
    g.log(req, 'rotations.previewed', 'roster_month', parsed.month, { file: file.filename, people: people.length });
    return {
      token: holdSchedule(parsed, a.id, file.filename), month: parsed.month, title: parsed.title, groups: parsed.groups, people,
      newCodes, warnings: parsed.warnings, replaces: existing ? { importedAt: existing.imported_at, file: existing.file } : null,
      pilots: db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all(),
    };
  });

  app.post('/rotations/import/apply', async (req) => {
    const a = g.allow(req, 'rotations.manage');
    const b = z.object({ token: z.string().length(32), links: z.record(z.string(), z.number().int().positive().nullable()).default({}) }).parse(req.body);
    const h = takeSchedule(b.token, a.id);
    if (!h) throw new HttpError(400, 'This preview has expired. Choose the file again.');
    for (const id of Object.values(b.links)) if (id != null && !db.prepare('SELECT 1 FROM pilots WHERE id = ?').get(id)) throw new HttpError(400, 'One of the people chosen is not in PTR.');
    // Codes the office hasn't described yet are added as "other" (not part of a rotation) until someone says what they are.
    const s = getRotationSettings(db);
    const known = new Set(s.codes.map((c) => c.code.toUpperCase()));
    const fresh = [...new Set(h.parsed.people.flatMap((p) => Object.values(p.days)))].filter((c) => !known.has(c.toUpperCase()));
    if (fresh.length) saveRotationSettings(db, { ...s, codes: [...s.codes, ...fresh.map((code) => CodeSchema.parse({ code, kind: 'other' }))] });
    const r = applySchedule(db, h.parsed, h.file, a.id, b.links);
    g.log(req, 'rotations.imported', 'roster_month', r.month, { file: h.file, ...r, newCodes: fresh });
    return { ...r, newCodes: fresh };
  });

  // ----- bookings -----

  app.put('/rotations/bookings', async (req) => {
    const a = g.allow(req, 'rotations.manage');
    const b = BookingBody.parse(req.body);
    const p = db.prepare('SELECT name FROM roster_people WHERE id = ?').get(b.personId) as { name: string } | undefined;
    if (!p) throw new HttpError(404, 'No such person on the schedule.');
    saveBooking(db, a.id, b);
    clearFlightReminders(db, b.personId, b.kind, b.day);
    g.log(req, 'rotations.booking_saved', 'roster_person', b.personId, { name: p.name, kind: b.kind, day: b.day, status: b.status, legs: b.legs.map((l) => `${l.flight} ${l.from}-${l.to} ${l.date} ${l.departs ?? ''}-${l.arrives ?? ''}`.trim()), note: b.note });
    return { ok: true };
  });

  app.delete('/rotations/bookings/:id', async (req) => {
    g.allow(req, 'rotations.manage');
    const id = idParam(req);
    const b = db.prepare('SELECT b.person_id, b.kind, b.day, r.name FROM rotation_bookings b JOIN roster_people r ON r.id = b.person_id WHERE b.id = ?').get(id) as any;
    if (!b) throw new HttpError(404, 'No such booking.');
    db.prepare('DELETE FROM rotation_bookings WHERE id = ?').run(id);
    g.log(req, 'rotations.booking_removed', 'roster_person', b.person_id, { name: b.name, kind: b.kind, day: b.day });
    return { ok: true };
  });

  // ----- adding the schedule's people to PTR as pilots -----
  // Taiyo, 16 Dec: everyone on the schedule onboarded as a pilot "in their names, no emails, no phone numbers, no
  // personal information at all". A pilot with no account: a binder with a name and a position, nothing else.

  /** Who on a month's schedule isn't in PTR yet, with the position their group suggests. */
  app.get('/rotations/onboard', async (req) => {
    g.allow(req, 'rotations.manage'); g.allow(req, 'pilots.onboard');
    const q = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }).parse(req.query);
    const row = db.prepare('SELECT groups FROM roster_months WHERE month = ?').get(q.month) as { groups: string } | undefined;
    if (!row) throw new HttpError(404, 'That month is not on the schedule.');
    const groups = JSON.parse(row.groups) as { name: string; people: number[] }[];
    const people = new Map(loadPeople(db).map((p) => [p.id, p]));
    const inMonth = new Set((db.prepare("SELECT DISTINCT person_id FROM roster_days WHERE day LIKE ?").all(`${q.month}-%`) as { person_id: number }[]).map((r) => r.person_id));
    const seen = new Set<number>();
    type Row = { id: number; name: string; match: { pilotId: number; name: string } | null };
    const out: { group: string | null; position: string | null; medevac: boolean; people: Row[] }[] = [];
    const pilotName = db.prepare('SELECT name FROM pilots WHERE id = ?');
    const add = (group: string | null, ids: number[]) => {
      const list = ids.map((id) => people.get(id)).filter((p): p is NonNullable<typeof p> => !!p && !seen.has(p.id) && p.pilotId == null);
      list.forEach((p) => seen.add(p.id));
      // Someone who may already be in PTR under the same or a similar name: offered to link instead of adding twice.
      const rows = list.map((p): Row => { const m = matchPilot(db, p.name); return { id: p.id, name: p.name, match: m.pilotId != null ? { pilotId: m.pilotId, name: (pilotName.get(m.pilotId) as { name: string }).name } : null }; });
      if (rows.length) out.push({ group, ...positionFor(group), people: rows });
    };
    for (const gr of groups) add(gr.name, gr.people);
    add(null, [...inMonth]);
    return { month: q.month, positions: POSITION_TAGS.map((p) => p.name), groups: out };
  });

  app.post('/rotations/onboard', async (req) => {
    g.allow(req, 'rotations.manage'); g.allow(req, 'pilots.onboard');
    const names = new Set<string>(POSITION_TAGS.map((p) => p.name));
    const b = z.object({ people: z.array(z.object({
      personId: z.number().int().positive(),
      /** Link to this PTR pilot instead of adding a new one. */
      linkTo: z.number().int().positive().nullable().default(null),
      position: z.string().nullable().default(null),
      medevac: z.boolean().default(false),
    }).refine((x) => x.linkTo != null || (x.position != null && names.has(x.position)), { message: 'Pick a position for everyone being added.' })).min(1).max(200) }).parse(req.body);
    seedTags(db);
    const added: { personId: number; pilotId: number; name: string; assigned: number }[] = [];
    const linked: { personId: number; pilotId: number; name: string }[] = [];
    db.transaction(() => {
      for (const x of b.people) {
        const p = db.prepare('SELECT id, name, pilot_id FROM roster_people WHERE id = ?').get(x.personId) as { id: number; name: string; pilot_id: number | null } | undefined;
        if (!p) throw new HttpError(404, 'Someone picked is no longer on the schedule.');
        if (p.pilot_id != null) continue; // already linked to a PTR pilot
        if (x.linkTo != null) {
          if (!db.prepare('SELECT 1 FROM pilots WHERE id = ?').get(x.linkTo)) throw new HttpError(400, 'That person is not in PTR.');
          db.prepare('UPDATE roster_people SET pilot_id = ? WHERE id = ?').run(x.linkTo, p.id);
          linked.push({ personId: p.id, pilotId: x.linkTo, name: p.name });
          continue;
        }
        // A pilot with no account (user_id NULL): no email, no invite, no profile. Their name and position only.
        const pilotId = Number(db.prepare('INSERT INTO pilots (user_id, name, folder, onboarded_at) VALUES (NULL, ?, ?, ?)').run(p.name, folderName(db, p.name), nowIso().slice(0, 10)).lastInsertRowid);
        setPilotTags(db, pilotId, tagsForPositions(db, [x.position!], x.medevac ? ['Medevac'] : []));
        const assigned = applySync(db, pilotId, 'Onboarded from the pilots schedule').length;
        db.prepare('UPDATE roster_people SET pilot_id = ? WHERE id = ?').run(pilotId, p.id);
        added.push({ personId: p.id, pilotId, name: p.name, assigned });
      }
    })();
    for (const a of added) g.log(req, 'pilot.onboarded', 'pilot', a.pilotId, { from: 'pilots schedule', assigned: a.assigned, noAccount: true });
    for (const l of linked) g.log(req, 'rotations.person_changed', 'roster_person', l.personId, { name: l.name, pilotId: l.pilotId });
    return { added: added.length, linked: linked.length, people: added };
  });

  // ----- people, days, settings -----

  app.patch('/rotations/people/:id', async (req) => {
    g.allow(req, 'rotations.manage');
    const id = idParam(req);
    const before = db.prepare('SELECT * FROM roster_people WHERE id = ?').get(id) as any;
    if (!before) throw new HttpError(404, 'No such person on the schedule.');
    const b = z.object({ homeAirport: airport.optional(), booksFlights: z.boolean().optional(), pilotId: z.number().int().positive().nullable().optional(), tags: z.array(z.string().trim().min(1).max(40)).max(12).optional() }).parse(req.body);
    // Tags: once each, whatever the case ("air canada only" is "Air Canada only").
    const tags = b.tags?.filter((t, i, all) => all.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i);
    if (b.pilotId != null && !db.prepare('SELECT 1 FROM pilots WHERE id = ?').get(b.pilotId)) throw new HttpError(400, 'That person is not in PTR.');
    const next = { home_airport: b.homeAirport !== undefined ? b.homeAirport : before.home_airport, books_flights: b.booksFlights !== undefined ? (b.booksFlights ? 1 : 0) : before.books_flights, pilot_id: b.pilotId !== undefined ? b.pilotId : before.pilot_id };
    db.prepare('UPDATE roster_people SET home_airport = ?, books_flights = ?, pilot_id = ?, tags = ? WHERE id = ?').run(next.home_airport, next.books_flights, next.pilot_id, tags ? JSON.stringify(tags) : before.tags, id);
    g.log(req, 'rotations.person_changed', 'roster_person', id, { name: before.name, ...b });
    return { ok: true };
  });

  app.put('/rotations/days', async (req) => {
    g.allow(req, 'rotations.manage');
    const b = z.object({ personId: z.number().int().positive(), day: isoDate, to: isoDate.optional(), code: z.string().trim().max(12).nullable() }).parse(req.body);
    const p = db.prepare('SELECT name FROM roster_people WHERE id = ?').get(b.personId) as { name: string } | undefined;
    if (!p) throw new HttpError(404, 'No such person on the schedule.');
    const to = b.to ?? b.day;
    if (to < b.day || addDays(b.day, 62) < to) throw new HttpError(400, 'Pick an end day on or after the first, within two months.');
    const days: string[] = [];
    for (let d = b.day; d <= to; d = addDays(d, 1)) days.push(d);
    for (const m of new Set(days.map((d) => d.slice(0, 7)))) if (!db.prepare('SELECT 1 FROM roster_months WHERE month = ?').get(m)) throw new HttpError(400, 'Import or start that month first.');
    const s = getRotationSettings(db);
    const code = b.code ? (s.codes.find((c) => c.code.toUpperCase() === cleanName(b.code!).toUpperCase())?.code ?? null) : null;
    if (b.code && !code) throw new HttpError(400, 'Add that code under Duty codes first.');
    const get = db.prepare('SELECT code FROM roster_days WHERE person_id = ? AND day = ?');
    const put = db.prepare('INSERT INTO roster_days (person_id, day, code) VALUES (?, ?, ?) ON CONFLICT(person_id, day) DO UPDATE SET code = excluded.code');
    const del = db.prepare('DELETE FROM roster_days WHERE person_id = ? AND day = ?');
    const before = days.map((d) => (get.get(b.personId, d) as { code: string } | undefined)?.code ?? null);
    db.transaction(() => { for (const d of days) { if (code) put.run(b.personId, d, code); else del.run(b.personId, d); } })();
    g.log(req, 'rotations.day_changed', 'roster_person', b.personId, { name: p.name, day: b.day, to, from: [...new Set(before)], code });
    return { ok: true, days: days.length };
  });

  /** Starts a month by hand, with last month's people, for a month the office has no spreadsheet for yet. */
  app.post('/rotations/months', async (req) => {
    const a = g.allow(req, 'rotations.manage');
    const b = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).parse(req.body);
    const r = startMonth(db, b.month, a.id);
    if (!r.created) throw new HttpError(400, 'That month is already on the schedule.');
    g.log(req, 'rotations.month_started', 'roster_month', b.month, { people: r.people });
    return r;
  });

  /** Adds someone to a month (extra flying mid-month). */
  app.post('/rotations/months/:month/people', async (req) => {
    g.allow(req, 'rotations.manage');
    const month = z.string().regex(/^\d{4}-\d{2}$/).parse((req.params as any).month);
    const b = z.object({ name: z.string().trim().min(2).max(80), group: z.string().trim().max(120).nullable().default(null) }).parse(req.body);
    let r;
    try { r = addToMonth(db, month, b.name, b.group || null); } catch { throw new HttpError(400, 'Import or start that month first.'); }
    g.log(req, 'rotations.person_added', 'roster_person', r.id, { name: r.name, month, group: b.group });
    return r;
  });

  /** Takes someone off a month: their days in it go; the person and their bookings are kept. */
  app.delete('/rotations/months/:month/people/:id', async (req) => {
    g.allow(req, 'rotations.manage');
    const month = z.string().regex(/^\d{4}-\d{2}$/).parse((req.params as any).month);
    const id = idParam(req);
    const p = db.prepare('SELECT name FROM roster_people WHERE id = ?').get(id) as { name: string } | undefined;
    if (!p) throw new HttpError(404, 'No such person on the schedule.');
    const days = removeFromMonth(db, month, id);
    g.log(req, 'rotations.person_removed', 'roster_person', id, { name: p.name, month, days });
    return { ok: true, days };
  });

  /** Who the office flies in: groups (new people in them start ticked) and each person. */
  app.put('/rotations/fly-in', async (req) => {
    g.allow(req, 'rotations.manage');
    const b = z.object({
      groups: z.array(z.string().trim().max(120)).max(40),
      people: z.array(z.object({ id: z.number().int().positive(), booksFlights: z.boolean(), homeAirport: airport.optional() })).max(500),
    }).parse(req.body);
    const s = getRotationSettings(db);
    const set = db.prepare('UPDATE roster_people SET books_flights = ? WHERE id = ?');
    const home = db.prepare('UPDATE roster_people SET home_airport = ? WHERE id = ?');
    const changed: string[] = [];
    db.transaction(() => {
      saveRotationSettings(db, { ...s, flyGroups: b.groups });
      for (const p of b.people) {
        const was = db.prepare('SELECT name, books_flights, home_airport FROM roster_people WHERE id = ?').get(p.id) as { name: string; books_flights: number; home_airport: string | null } | undefined;
        if (!was) continue;
        if (!!was.books_flights !== p.booksFlights) { set.run(p.booksFlights ? 1 : 0, p.id); changed.push(`${was.name}: ${p.booksFlights ? 'fly in' : 'not flown in'}`); }
        if (p.homeAirport !== undefined && p.homeAirport !== was.home_airport) { home.run(p.homeAirport, p.id); changed.push(`${was.name}: flies from ${p.homeAirport ?? 'nowhere set'}`); }
      }
    })();
    g.log(req, 'rotations.fly_in_changed', 'settings', 'rotations', { groups: b.groups, changed });
    return { ok: true, changed: changed.length };
  });

  // The flight reminders the server sends each morning, now. Safe to press again: nobody is told the same flight twice a stage.
  app.post('/rotations/reminders/run', async (req) => {
    g.allow(req, 'rotations.manage');
    const r = remindFlights(db, today(), app.ctx.cfg.publicUrl);
    g.log(req, 'rotations.reminders_run', 'settings', 'rotations', r);
    return r;
  });

  app.put('/rotations/settings', async (req) => {
    g.allow(req, 'rotations.manage');
    const before = getRotationSettings(db);
    const next = saveRotationSettings(db, RotationSettingsSchema.parse(req.body));
    g.log(req, 'rotations.settings_changed', 'settings', 'rotations', { before, after: next });
    return next;
  });

  app.put('/rotations/search-key', async (req) => {
    g.allow(req, 'rotations.manage');
    const b = z.object({ key: z.string().trim().max(200).nullable() }).parse(req.body);
    setSearchKey(db, app.ctx.key, b.key || null);
    g.log(req, b.key ? 'rotations.search_key_set' : 'rotations.search_key_removed', 'settings', 'rotations');
    return { searchReady: !!b.key };
  });

  /** Suggested flights for one rotation: in to the meeting airport by the arrival time the day before, or home. */
  app.get('/rotations/suggest', async (req) => {
    g.allow(req, 'rotations.manage');
    const q = z.object({ personId: z.coerce.number().int().positive(), kind: z.enum(['in', 'home']), day: isoDate, from: airport.optional() }).parse(req.query);
    const p = db.prepare('SELECT name, home_airport FROM roster_people WHERE id = ?').get(q.personId) as { name: string; home_airport: string | null } | undefined;
    if (!p) throw new HttpError(404, 'No such person on the schedule.');
    const home = q.from ?? p.home_airport;
    if (!home) throw new HttpError(400, `Add the airport ${p.name} flies from first.`);
    const s = getRotationSettings(db);
    const date = searchDay(q.kind, q.day);
    try {
      const r = q.kind === 'in'
        ? await searchFlights(db, app.ctx.key, { from: home, to: s.airport, date, arriveBy: { date, time: s.arriveBy } })
        : await searchFlights(db, app.ctx.key, { from: s.airport, to: home, date });
      if (!r.cached) g.log(req, 'rotations.searched', 'roster_person', q.personId, { kind: q.kind, from: q.kind === 'in' ? home : s.airport, to: q.kind === 'in' ? s.airport : home, date, found: r.options.length });
      return { ...r, from: q.kind === 'in' ? home : s.airport, to: q.kind === 'in' ? s.airport : home, date };
    } catch (e) {
      if (e instanceof SearchError) throw new HttpError(400, e.message);
      throw e;
    }
  });

  /** Fills in a flight from its number and day: the times, and the connecting flights when it is the first of them. */
  app.get('/rotations/flight', async (req) => {
    g.allow(req, 'rotations.manage');
    const q = z.object({ flight: z.string().trim().min(2).max(10), date: isoDate, from: airport, to: airport }).parse(req.query);
    if (!q.from || !q.to) throw new HttpError(400, 'Fill in where the flight leaves from and lands (3 letters each) first.');
    try {
      const legs = await lookupFlight(db, app.ctx.key, { flight: q.flight, from: q.from, to: q.to, date: q.date });
      if (!legs) throw new HttpError(404, `${q.flight.toUpperCase()} from ${q.from} to ${q.to} on ${q.date} wasn't found on Google Flights. Check the number, the day and the airports, or fill it in by hand.`);
      g.log(req, 'rotations.flight_looked_up', 'settings', 'rotations', { flight: q.flight, from: q.from, to: q.to, date: q.date, legs: legs.length });
      return { legs };
    } catch (e) {
      if (e instanceof SearchError) throw new HttpError(400, e.message);
      throw e;
    }
  });

  /** Reads a travel agency itinerary (PDF, or the email saved or pasted as text) and says which rotations its flights
   *  are for. Nothing is saved: the office checks it, then saves each part as a booking. The itinerary isn't kept. */
  app.post('/rotations/itinerary', async (req) => {
    g.allow(req, 'rotations.manage');
    let text: string; let personId: number | null = null; let fileName: string | null = null;
    if (req.isMultipart()) {
      const file = await req.file();
      if (!file) throw new HttpError(400, 'No file was sent.');
      fileName = file.filename;
      const buf = await file.toBuffer();
      if (buf.length > 10_000_000) throw new HttpError(400, 'That file is too big for an itinerary.');
      try { text = await itineraryText(buf); } catch { throw new HttpError(400, 'The itinerary could not be read. Try the PDF, or paste the email text.'); }
    } else {
      const b = z.object({ text: z.string().max(200_000), personId: z.number().int().positive().nullable().default(null), fileName: z.string().max(200).nullable().default(null) }).parse(req.body);
      fileName = b.fileName;
      text = b.text.includes('<') && !/^\s*BEGIN:VCALENDAR/.test(b.text) ? (await import('../lib/itinerary.js')).emailText(b.text) : b.text;
      personId = b.personId;
    }
    const it = parseItinerary(text, today());
    // A calendar file names nobody inside: Melon names the file after the traveller.
    if (!it.passenger && fileName) it.passenger = nameFromFile(fileName);
    if (!it.legs.length) throw new HttpError(400, 'No flights were found in it. Check it is the itinerary, or fill the flight in by hand.');
    const proposals = proposeBookings(db, it, personId);
    g.log(req, 'rotations.itinerary_read', 'roster_person', proposals[0]?.personId ?? undefined, { passenger: it.passenger, reference: it.reference, flights: it.legs.map((l) => `${l.flight} ${l.from}-${l.to} ${l.date}`) });
    return { passenger: it.passenger, reference: it.reference, legs: it.legs, proposals, text: it.text.slice(0, 20_000), fileName };
  });
}

/** The position a schedule group suggests: "CAPTAINS (B-200 Medevac)" is a BE20 Captain with Medevac. Groups that
 *  don't name the aircraft and the seat (Sked/Charter, Citation 550) suggest what they can, and the office picks. */
export function positionFor(group: string | null): { position: string | null; medevac: boolean } {
  const g = (group ?? '').toUpperCase();
  const aircraft = /B-?200|BE-?20|KING ?AIR/.test(g) ? 'BE20' : /C-?208|CARAVAN/.test(g) ? 'C208B' : null;
  const seat = /FIRST OFFICER|F\/O|\bFO\b/.test(g) ? 'F/O' : /CAPTAIN/.test(g) ? 'Captain' : null;
  return { position: aircraft && seat ? `${aircraft} ${seat}` : null, medevac: /MEDEVAC|CITATION|550/.test(g) };
}
