// Reports (Reports page): the 30/60/90-day expiry report and the item check ("who is valid for these items").
// Both read the same binders as the dashboard (lib/binder.ts), so a status here is always the status in the binder.
import type { DB } from '../db/db.js';
import { bindersFor, isDone, loadCatalog, type BinderItem } from './binder.js';
import { SECTION_ORDER, ITEM_ORDER } from './sections.js';
import type { Status } from '../rules/engine.js';

export type Band = 'expired' | 'd30' | 'd60' | 'd90' | 'later';
/** Which part of the report a dated item falls in: expired on or before the report date, then 1-30, 31-60, 61-90 days. */
export function bandOf(days: number): Band {
  return days <= 0 ? 'expired' : days <= 30 ? 'd30' : days <= 60 ? 'd60' : days <= 90 ? 'd90' : 'later';
}

export interface ReportPilot { id: number; name: string }

/** The chief pilot's report: training a chief pilot or training captain delivers on or about the aircraft (checks,
 *  flight training, right seat conversion, technical ground school, emergency procedures, practical and de-ice
 *  training), not the courses pilots take on their own. Any item of the kind "Check or flight training", and others
 *  by their name. Medicals and identity documents never. Admins can still add or take away items on the Reports page. */
const AIRCRAFT_TRAINING = /\b(ppc|pcc|flight training|right seat|technical ground|ground school|emergency|practical|de-?ic(e|ing)|line indoc|avop)\b|\bc208b?\W*as ?& ?gh ground\b/i;
/** People left out of the Practical training report (and of one made from an Excel file), by name, as an admin set
 *  them on the Reports page: office staff who are in the training system but are not trained by the chief pilot. */
const LEFT_OUT_KEY = 'reports.practicalLeftOut';
export function practicalLeftOut(db: DB): string[] {
  try {
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(LEFT_OUT_KEY) as { value: string } | undefined;
    const v = r ? JSON.parse(r.value) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}
export function setPracticalLeftOut(db: DB, names: string[]) {
  const clean = [...new Set(names.map((n) => n.replace(/\s+/g, ' ').trim()).filter(Boolean))];
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(LEFT_OUT_KEY, JSON.stringify(clean));
  return clean;
}
/** Whether a person is on the list: the same words in any order and case ("Bea Enriquez" is "ENRIQUEZ, BEA"). */
export function isLeftOut(list: string[], name: string) {
  const key = (n: string) => n.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
  const k = key(name);
  return !!k && list.some((n) => key(n) === k);
}

export function isAircraftTraining(i: { name: string; kindKey: string | null; personal: number | boolean }) {
  return !i.personal && (i.kindKey === 'check' || AIRCRAFT_TRAINING.test(i.name));
}
/** For a training captain: the items they may see. Everyone else sees every item. */
export type Sees = ((itemId: number) => boolean) | null;

export interface ExpiryRow {
  pilotId: number; pilot: string; itemId: number; item: string; sectionNum: string; section: string;
  expiresOn: string; days: number; band: Band; pending: boolean; essential: boolean;
  /** The status another system's report gave it (a Skyline report read on the Reports page), when not Ok. */
  status?: string;
}
export interface MissingRow { pilotId: number; pilot: string; itemId: number; item: string; sectionNum: string; section: string; essential: boolean; pending: boolean; dueBy: string | null; status?: string }

export interface ExpiryReport {
  on: string; days: number; sections: string[]; pilots: ReportPilot[];
  rows: ExpiryRow[]; missing: MissingRow[];
  totals: Record<Band, number> & { missing: number };
}

/** Every dated item, in the chosen sections (and, when given, of the chosen items) and for the chosen pilots, that expires within `days` of `on` (and, with
 *  `expired`, those already expired). With `missing`, also what is assigned and not done. Archived items and items
 *  marked not applicable are left out. */
export function expiryReport(db: DB, pilots: ReportPilot[], o: { on: string; days: number; sections: string[]; items?: number[]; expired: boolean; missing: boolean; sees: (pilotId: number) => Sees }): ExpiryReport {
  const binders = bindersFor(db, pilots.map((p) => p.id), o.on);
  const inSection = (i: BinderItem) => (!o.sections.length || o.sections.includes(i.sectionNum)) && (!o.items?.length || o.items.includes(i.itemId));
  const rows: ExpiryRow[] = []; const missing: MissingRow[] = [];
  const totals = { expired: 0, d30: 0, d60: 0, d90: 0, later: 0, missing: 0 };
  for (const p of pilots) {
    const sees = o.sees(p.id);
    for (const i of binders.get(p.id)!) {
      if (i.assignment !== 'active' || i.status === 'na' || !inSection(i)) continue;
      if (sees && (i.personal || !sees(i.itemId))) continue;
      const base = { pilotId: p.id, pilot: p.name, itemId: i.itemId, item: i.name, sectionNum: i.sectionNum, section: `${i.sectionNum} ${i.sectionName}`, essential: i.essential, pending: i.pending > 0 };
      const exp = i.record?.expiresOn;
      if (exp && i.daysLeft != null) {
        const band = bandOf(i.daysLeft);
        if (i.daysLeft > o.days || (band === 'expired' && !o.expired)) continue;
        rows.push({ ...base, expiresOn: exp, days: i.daysLeft, band });
        totals[band]++;
      } else if (o.missing && !i.record && (i.status === 'missing' || i.status === 'pending' || i.newDueBy)) {
        missing.push({ ...base, dueBy: i.newDueBy ?? null });
        totals.missing++;
      }
    }
  }
  rows.sort((x, y) => x.expiresOn.localeCompare(y.expiresOn) || x.pilot.localeCompare(y.pilot) || x.item.localeCompare(y.item));
  missing.sort((x, y) => x.pilot.localeCompare(y.pilot) || x.sectionNum.localeCompare(y.sectionNum) || x.item.localeCompare(y.item));
  return { on: o.on, days: o.days, sections: o.sections, pilots, rows, missing, totals };
}

// ---- Item check ----

/** One person's standing on one item: 'valid' (on file and not expired, or not applicable), 'expired', 'missing'
 *  (assigned, nothing on file), 'pending' (sent, waiting for approval), or 'not_required' (not in their binder). */
export type Standing = 'valid' | 'expiring' | 'expired' | 'missing' | 'pending' | 'not_required';
export interface ItemCell { standing: Standing; status: Status | null; completedOn: string | null; expiresOn: string | null; daysLeft: number | null; na: boolean }
export interface ItemCheckRow { pilotId: number; pilot: string; cells: Record<number, ItemCell>; required: number; valid: number; complete: boolean }
export interface ItemCheck {
  on: string; items: { id: number; name: string; sectionNum: string; section: string }[];
  rows: ItemCheckRow[];
  /** Per item: how many people need it, and how many of them are valid, expiring within 30 days, expired, not done, waiting. */
  byItem: Record<number, Record<Standing, number>>;
}

export function standingOf(i: BinderItem | undefined): Standing {
  if (!i || i.assignment !== 'active') return 'not_required';
  if (i.status === 'expired') return 'expired';
  if (isDone(i)) return i.status === 'due30' ? 'expiring' : 'valid';
  if (i.status === 'pending' || i.pending > 0) return 'pending';
  return 'missing';
}

/** For the chosen items, every chosen pilot's standing. With `everyone`, pilots who need none of the items are kept
 *  (shown as not required); otherwise only those who need at least one. */
export function itemCheck(db: DB, pilots: ReportPilot[], o: { on: string; itemIds: number[]; everyone: boolean; sees: (pilotId: number) => Sees }): ItemCheck {
  const ids = JSON.stringify(o.itemIds);
  const items = (db.prepare(`SELECT i.id, i.name, s.num, s.name AS section FROM training_items i JOIN sections s ON s.id = i.section_id
    WHERE i.id IN (SELECT value FROM json_each(?)) ORDER BY ${SECTION_ORDER()}, ${ITEM_ORDER()}`).all(ids) as { id: number; name: string; num: string; section: string }[])
    .map((i) => ({ id: i.id, name: i.name, sectionNum: i.num, section: `${i.num} ${i.section}` }));
  const binders = bindersFor(db, pilots.map((p) => p.id), o.on, loadCatalog(db));
  const empty = (): Record<Standing, number> => ({ valid: 0, expiring: 0, expired: 0, missing: 0, pending: 0, not_required: 0 });
  const byItem: Record<number, Record<Standing, number>> = Object.fromEntries(items.map((i) => [i.id, empty()]));
  const rows: ItemCheckRow[] = [];
  for (const p of pilots) {
    const sees = o.sees(p.id);
    const mine = new Map(binders.get(p.id)!.map((i) => [i.itemId, i]));
    const cells: Record<number, ItemCell> = {};
    let required = 0; let valid = 0;
    for (const it of items) {
      const b = mine.get(it.id);
      // A training captain does not see medicals, passports or other fleets' items: shown as not required to them.
      const hidden = !!sees && (!!b?.personal || !sees(it.id));
      const standing = hidden ? 'not_required' : standingOf(b);
      cells[it.id] = { standing, status: hidden || !b ? null : b.status, completedOn: hidden ? null : b?.record?.completedOn ?? null, expiresOn: hidden ? null : b?.record?.expiresOn ?? null, daysLeft: hidden ? null : b?.daysLeft ?? null, na: !hidden && b?.status === 'na' };
      byItem[it.id][standing]++;
      if (standing !== 'not_required') { required++; if (standing === 'valid' || standing === 'expiring') valid++; }
    }
    if (!o.everyone && required === 0) continue;
    rows.push({ pilotId: p.id, pilot: p.name, cells, required, valid, complete: required > 0 && valid === required });
  }
  return { on: o.on, items, rows, byItem };
}
