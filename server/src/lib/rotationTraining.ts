// Rotations: the training to plan, for the planner. The same list as the Practical training report (lib/reports.ts:
// checks, flight and ground training someone has to deliver, not the online courses) for the people on the schedule
// who are linked to a person in PTR, so whoever builds the month sees what is coming due and can fit it in.
import type { DB } from '../db/db.js';
import { expiryReport, isAircraftTraining, isLeftOut, practicalLeftOut, type Band } from './reports.js';
import { addDays } from './rotations.js';

export interface PlanItem {
  personId: number; pilotId: number; itemId: number; item: string;
  /** The first day it is no longer valid. */
  expiresOn: string; days: number; band: Band;
  /** Already booked on the training calendar, on this day. */
  booked: string | null;
}

/** What expires from `on` (already expired included) up to `until`, for everyone on the schedule linked to PTR. */
export function trainingToPlan(db: DB, on: string, until: string): PlanItem[] {
  const leftOut = practicalLeftOut(db);
  const people = (db.prepare(`SELECT r.id AS personId, p.id, p.name FROM roster_people r JOIN pilots p ON p.id = r.pilot_id WHERE p.status = 'active'`).all() as { personId: number; id: number; name: string }[])
    .filter((p) => !isLeftOut(leftOut, p.name));
  if (!people.length) return [];
  const items = (db.prepare(`SELECT i.id, i.name, i.personal, k.key AS kindKey FROM training_items i LEFT JOIN item_kinds k ON k.id = i.kind_id`).all() as { id: number; name: string; personal: number; kindKey: string | null }[])
    .filter(isAircraftTraining).map((i) => i.id);
  if (!items.length) return [];
  const days = Math.min(400, Math.max(1, Math.round((Date.parse(until) - Date.parse(on)) / 86_400_000)));
  // One row per PTR person, though the schedule may list them under two names.
  const pilots = [...new Map(people.map((p) => [p.id, { id: p.id, name: p.name }])).values()];
  const r = expiryReport(db, pilots, { on, days, sections: [], items, expired: true, missing: false, sees: () => null });
  // The first booking of each pilot and item, looked up once for everyone.
  const booked = new Map((db.prepare(`SELECT t.pilot_id, i.item_id, MIN(e.starts_on) AS day FROM calendar_events e JOIN calendar_trainees t ON t.event_id = e.id JOIN calendar_items i ON i.event_id = e.id
    WHERE e.status = 'booked' AND e.starts_on >= ? GROUP BY t.pilot_id, i.item_id`).all(addDays(on, -1)) as { pilot_id: number; item_id: number; day: string }[]).map((b) => [`${b.pilot_id}|${b.item_id}`, b.day]));
  const out: PlanItem[] = [];
  for (const row of r.rows) for (const p of people) {
    if (p.id !== row.pilotId) continue;
    out.push({ personId: p.personId, pilotId: p.id, itemId: row.itemId, item: row.item, expiresOn: row.expiresOn, days: row.days, band: row.band,
      booked: booked.get(`${p.id}|${row.itemId}`) ?? null });
  }
  return out;
}
