// Links between features, so the office types a thing once and every screen that needs it has it.
//
// - bookedTraining: the training booked on the calendar for a pilot and item, shown wherever that item is listed as
//   expiring or not done (dashboard, binder), so nobody books it twice or chases something already arranged.
// - scheduleDuring: what the pilots' schedule (Rotations) says about a pilot on given days, shown when training is
//   booked for them, so a booking is not put on a rotation or a vacation by mistake.
// - lapsesOnDuty: someone on the schedule to fly on or after the day something essential of theirs runs out.
//
// All three only read. Rotations names are linked to PTR people on the schedule import (roster_people.pilot_id).
import type { DB } from '../db/db.js';
import { today } from '../rules/dates.js';
import { bindersFor } from './binder.js';
import { getRotationSettings, addDays, type DutyCode } from './rotations.js';

export interface BookedFor { eventId: number; title: string; startsOn: string; endsOn: string | null; trainerId: number | null; createdBy: number | null }
export const bookedKey = (pilotId: number, itemId: number) => `${pilotId}:${itemId}`;

/** The next training booked (not cancelled, not over) for each pilot and item it covers, keyed by bookedKey. */
export function bookedTraining(db: DB, onDate = today(), pilotIds?: number[]): Map<string, BookedFor> {
  const rows = db.prepare(`SELECT ct.pilot_id, ci.item_id, e.id, e.title, e.starts_on, e.ends_on, e.trainer_id, e.created_by
    FROM calendar_events e JOIN calendar_trainees ct ON ct.event_id = e.id JOIN calendar_items ci ON ci.event_id = e.id
    WHERE e.status = 'booked' AND COALESCE(e.ends_on, e.starts_on) >= ? ${pilotIds ? 'AND ct.pilot_id IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY e.starts_on, e.id`).all(...(pilotIds ? [onDate, JSON.stringify(pilotIds)] : [onDate])) as
    { pilot_id: number; item_id: number; id: number; title: string; starts_on: string; ends_on: string | null; trainer_id: number | null; created_by: number | null }[];
  const out = new Map<string, BookedFor>();
  for (const r of rows) {
    const k = bookedKey(r.pilot_id, r.item_id);
    if (!out.has(k)) out.set(k, { eventId: r.id, title: r.title, startsOn: r.starts_on, endsOn: r.ends_on, trainerId: r.trainer_id, createdBy: r.created_by });
  }
  return out;
}

/** Who sees a booking: admins, chief pilots and auditors all of them; anyone else the ones they train on, are booked
 *  on or booked themselves (the calendar's own rule, routes/calendar.ts). */
export function seesBooking(a: { id: number; roles: string[]; pilotId?: number | null }, b: BookedFor, pilotId: number) {
  return a.roles.some((r) => r === 'admin' || r === 'chief_pilot' || r === 'auditor') || b.trainerId === a.id || b.createdBy === a.id || (a.pilotId != null && a.pilotId === pilotId);
}

/** Training on the schedule: a booking on such a day is what the day is for. */
const isTraining = (c: { code: string; label: string }) => /^(TRN|PPC|GS|INDOC)$/i.test(c.code) || /train|proficiency|check|school|indoc/i.test(c.label);

export interface ScheduleRun { pilotId: number; from: string; to: string; code: string; label: string; kind: DutyCode['kind']; training: boolean }

/** What the schedule says for these pilots from one day to another: runs of the same code, in date order. Days with
 *  nothing on the schedule (or a month not imported) say nothing. */
export function scheduleDuring(db: DB, pilotIds: number[], from: string, to: string): ScheduleRun[] {
  if (!pilotIds.length) return [];
  const codes = new Map(getRotationSettings(db).codes.map((c) => [c.code.toUpperCase(), c]));
  const rows = db.prepare(`SELECT p.pilot_id, d.day, d.code FROM roster_days d JOIN roster_people p ON p.id = d.person_id
    WHERE p.pilot_id IN (SELECT value FROM json_each(?)) AND d.day >= ? AND d.day <= ? ORDER BY p.pilot_id, d.day`).all(JSON.stringify(pilotIds), from, to) as { pilot_id: number; day: string; code: string }[];
  const out: ScheduleRun[] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last && last.pilotId === r.pilot_id && last.code.toUpperCase() === r.code.toUpperCase() && addDays(last.to, 1) === r.day) { last.to = r.day; continue; }
    const c = codes.get(r.code.toUpperCase());
    const label = c?.label || r.code;
    out.push({ pilotId: r.pilot_id, from: r.day, to: r.day, code: r.code, label, kind: c?.kind ?? 'other', training: isTraining({ code: r.code, label }) });
  }
  return out;
}

export interface DutyLapse {
  pilotId: number; pilot: string; itemId: number; item: string; personal: boolean;
  /** The first day it is no longer valid. */
  expiresOn: string;
  /** The first day on the schedule, from then on, that they are down to fly, and as what. */
  day: string; code: string; label: string;
  /** A renewal is already in the approval queue. */
  pending: boolean;
}

/** People on the schedule to fly (a duty code) on or after the day something essential of theirs runs out. One line
 *  per person and item, soonest first. Something whose renewal is already approved has a later date, so it is not
 *  listed; one waiting for approval is listed and marked. */
export function lapsesOnDuty(db: DB, onDate = today()): DutyLapse[] {
  const duty = new Map(getRotationSettings(db).codes.filter((c) => c.kind === 'duty').map((c) => [c.code.toUpperCase(), c]));
  const days = db.prepare(`SELECT p.pilot_id, d.day, d.code FROM roster_days d JOIN roster_people p ON p.id = d.person_id JOIN pilots x ON x.id = p.pilot_id
    WHERE x.status = 'active' AND d.day >= ? ORDER BY d.day`).all(onDate) as { pilot_id: number; day: string; code: string }[];
  const flying = new Map<number, { day: string; code: string }[]>();
  for (const d of days) {
    if (!duty.has(d.code.toUpperCase())) continue;
    const list = flying.get(d.pilot_id);
    if (list) list.push(d); else flying.set(d.pilot_id, [d]);
  }
  if (!flying.size) return [];
  const names = new Map((db.prepare('SELECT id, name FROM pilots').all() as { id: number; name: string }[]).map((p) => [p.id, p.name]));
  const binders = bindersFor(db, [...flying.keys()], onDate);
  const out: DutyLapse[] = [];
  for (const [pilotId, list] of flying) {
    for (const i of binders.get(pilotId) ?? []) {
      if (i.assignment !== 'active' || !i.essential || i.na || !i.record?.expiresOn) continue;
      const exp = i.record.expiresOn;
      const hit = list.find((d) => d.day >= exp);
      if (!hit) continue;
      out.push({ pilotId, pilot: names.get(pilotId) ?? '', itemId: i.itemId, item: i.name, personal: i.personal, expiresOn: exp, day: hit.day, code: hit.code,
        label: duty.get(hit.code.toUpperCase())?.label || hit.code, pending: i.pending > 0 });
    }
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.pilot.localeCompare(b.pilot) || a.item.localeCompare(b.item));
}
