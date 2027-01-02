// Reminders for rotation flights not booked yet (Taiyo, 15 Dec 2026: "someone has a rotation coming up but their
// flight hasn't been booked to come in or out ... a notification to those who do flight bookings, or admin is able
// to select who it reminds, via email and through the app").
// Once a day, at the reminder hour: every flight in or home the office books that still has nothing booked, and is
// needed within the chosen days (14, 7, 3 and 1 by default), is told to the chosen people (every admin unless
// someone was picked in Rotation settings). In the app: one notice a flight. By email: one email a person listing
// them all. A flight is told again at each of the chosen days (so 14, then 7, then 3, then 1 day before), and a
// rotation added late is told straight away. Booking the flight, or marking it not needed, clears its notices.
import crypto from 'node:crypto';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { today, parse } from '../rules/dates.js';
import { actorFor } from '../security/access.js';
import { makePolicy } from '../security/permissions.js';
import { addDays, getRotationSettings, loadRotations, dayText, clock, type Rotation, type LegCheck, type RotationSettings } from './rotations.js';

export interface FlightToBook { rotation: Rotation; kind: 'in' | 'home'; check: LegCheck; daysLeft: number; stage: number }
export interface Reminded { id: number; name: string; email: string; admin: boolean }

const daysBetween = (a: string, b: string) => Math.round((parse(b).getTime() - parse(a).getTime()) / 86_400_000);
/** The key of one flight: the person, which way, and the rotation's first day (flight in) or last day (flight home). */
export const flightKey = (personId: number, kind: 'in' | 'home', day: string) => `rotflight:${personId}:${kind}:${day}`;

/** The flights to remind about today, each with the reminder day it falls under. */
export function flightsToRemind(db: DB, on = today(), s: RotationSettings = getRotationSettings(db)): FlightToBook[] {
  if (!s.reminders.on || !s.reminders.days.length) return [];
  const out: FlightToBook[] = [];
  for (const r of loadRotations(db, s, addDays(on, -1)).rotations) {
    for (const [kind, check] of [['in', r.flyIn], ['home', r.flyHome]] as const) {
      if (check.state !== 'missing') continue;
      const daysLeft = daysBetween(on, check.needBy);
      if (daysLeft < 0) continue;
      // The closest reminder day not passed yet: 10 days out falls under "14 days", 5 days out under "7 days".
      const stage = Math.min(...s.reminders.days.filter((d) => d >= daysLeft));
      if (!Number.isFinite(stage)) continue;
      out.push({ rotation: r, kind, check, daysLeft, stage });
    }
  }
  return out.sort((a, b) => a.check.needBy.localeCompare(b.check.needBy) || a.rotation.name.localeCompare(b.rotation.name));
}

/** Who is reminded: the people picked in Rotation settings, or every admin. Active accounts only. */
export function remindedPeople(db: DB, s: RotationSettings = getRotationSettings(db)): Reminded[] {
  const policy = makePolicy(db);
  const rows = s.reminders.people
    ? (s.reminders.people.length ? db.prepare(`SELECT id, name, email FROM users WHERE status = 'active' AND id IN (${s.reminders.people.map(() => '?').join(',')}) ORDER BY name`).all(...s.reminders.people) : [])
    : db.prepare(`SELECT DISTINCT u.id, u.name, u.email FROM users u LEFT JOIN user_roles r ON r.user_id = u.id
        WHERE u.status = 'active' AND (u.role = 'admin' OR r.role = 'admin') ORDER BY u.name`).all();
  return (rows as { id: number; name: string; email: string }[]).map((u) => ({ ...u, admin: policy.can(actorFor(db, u.id), 'rotations.manage') }));
}

const when = (n: number) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`);
export function describe(f: FlightToBook, s: RotationSettings) {
  const r = f.rotation;
  const what = f.kind === 'in' ? 'flight in' : 'flight home';
  const subject = `Book ${r.name}'s ${what}: needed ${when(f.daysLeft)}`;
  const line = f.kind === 'in'
    ? `${r.name} starts ${r.codes.join(', ')} on ${dayText(r.start)} and has no flight in booked yet. Needs a flight to ${s.airport} landing by ${clock(s.arriveBy)} ${dayText(f.check.needBy)} (${when(f.daysLeft)}).`
    : `${r.name} finishes ${r.codes.join(', ')} on ${dayText(r.end)} and has no flight home booked yet. Needs a flight home on ${dayText(f.check.needBy)} or after (${when(f.daysLeft)}).`;
  return { subject, line };
}

/** The daily job. Safe to run again: nobody is told the same flight twice at the same reminder day. */
export function remindFlights(db: DB, on = today(), publicUrl?: string) {
  const s = getRotationSettings(db);
  const flights = flightsToRemind(db, on, s);
  if (!flights.length) return { flights: 0, people: 0, notices: 0, emails: 0 };
  const people = remindedPeople(db, s);
  const base = publicUrl?.replace(/\/$/, '');
  const ins = db.prepare(`INSERT OR IGNORE INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status, link) VALUES (?,?,?,?,?,?,?,?,?)`);
  let notices = 0, emails = 0;
  db.transaction(() => {
    for (const p of people) {
      // Someone picked who can't open Rotations gets the notice with nothing to open (with the expiry reminders).
      const link = p.admin ? '/rotations?view=flights' : null;
      const fresh: string[] = [];
      for (const f of flights) {
        const day = f.kind === 'in' ? f.rotation.start : f.rotation.end;
        const { subject, line } = describe(f, s);
        const key = `${flightKey(f.rotation.personId, f.kind, day)}:${f.stage}`;
        if (ins.run(p.id, p.email, 'app', subject.slice(0, 160), line, `notice|app|${key}|${p.id}`, nowIso(), 'delivered', link).changes) { notices++; fresh.push(line); }
      }
      if (!fresh.length) continue;
      // One email with every flight that is new for this person today (sent by the notices' minute flush).
      const subject = `PTR: ${fresh.length} rotation flight${fresh.length === 1 ? '' : 's'} not booked yet`;
      const body = [`These flights still need booking:`, '', ...fresh.map((l) => `- ${l}`), '',
        p.admin && base ? `Book them on the Crew schedule page: ${base}/rotations?view=flights` : 'Book them, then mark them booked on the Crew schedule page in PTR.'].join('\n');
      ins.run(p.id, p.email, 'email', subject, body, `notice|email|rotflights:${on}:${crypto.randomUUID()}|${p.id}`, nowIso(), 'queued', link);
      emails++;
    }
  })();
  return { flights: flights.length, people: people.length, notices, emails };
}

/** A flight was booked or marked not needed: its reminders in the app are cleared for everyone. */
export function clearFlightReminders(db: DB, personId: number, kind: 'in' | 'home', day: string) {
  return db.prepare("UPDATE notifications SET read_at = ? WHERE channel = 'app' AND read_at IS NULL AND dedupe_key LIKE ?")
    .run(nowIso(), `notice|app|${flightKey(personId, kind, day)}:%`).changes;
}
