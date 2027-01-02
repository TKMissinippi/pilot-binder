// Reads a pilot's binder: every assigned item, its current approved record and its status.
import { overdueBlockers } from './reading.js';
import type { DB } from '../db/db.js';
import { statusFor, type RuleKind, type Status } from '../rules/engine.js';
import { today, daysBetween } from '../rules/dates.js';
import { SECTION_ORDER, ITEM_ORDER } from './sections.js';
import { loadTagGraph, pilotEffectiveTags, pilotItemAny, effectiveTags, positionsOf, fleetOfCombined, type TagGraph } from './tags.js';

export interface BinderItem {
  itemId: number; name: string; sectionNum: string; sectionName: string; rule: RuleKind; months: number | null; strict: boolean;
  essential: boolean; personal: boolean; assignment: 'active' | 'archived'; why: string;
  /** Who gets it into the binder: the pilot sends it (licence, medical, passport) or the office / a training captain does (checks, company training). */
  by: SuppliedBy;
  /** Marked not applicable for this pilot by an admin, with the reason (kept in the audit log). */
  na: null | { reason: string; at: string; byName: string | null };
  record: null | { id: number; completedOn: string | null; expiresOn: string | null; version: number; documentId: number | null; explanation: string | null; viaAlternate?: string; paper?: boolean; lms?: string };
  pending: number; status: Status; daysLeft: number | null;
  /** Keeps them from flying today: essential, and expired, not done, or a first record still waiting for approval. */
  blocks: boolean;
  /** For an item no longer required: since when, and why ("Tags changed: BE20 Captain to C550 F/O"). */
  archivedAt?: string | null; archivedReason?: string | null;
  /** A new item not done yet, required from this date ("New from"): due by it, not missing until then. */
  newDueBy?: string;
  /** What the item is and what to send, as the office wrote it (Licences, certificates and training). */
  description?: string;
}

export type SuppliedBy = 'pilot' | 'office';

/** Who files one item, worked out the same way as in a binder read (set on the item, a check form or AeroStudies
 *  course that files it, or defaultSuppliedBy). Used by the permission check on documents. */
export function suppliedByOf(db: DB, itemId: number): SuppliedBy | null {
  const i = db.prepare('SELECT i.supplied_by, i.personal, i.rule, s.num FROM training_items i JOIN sections s ON s.id = i.section_id WHERE i.id = ?').get(itemId) as { supplied_by: SuppliedBy | null; personal: number; rule: RuleKind; num: string } | undefined;
  if (!i) return null;
  if (i.supplied_by) return i.supplied_by;
  if (db.prepare("SELECT 1 FROM form_templates WHERE item_id = ? AND status != 'retired'").get(itemId)) return 'office';
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lms_course_items'").get() && db.prepare('SELECT 1 FROM lms_course_items WHERE item_id = ?').get(itemId)) return 'office';
  return defaultSuppliedBy({ personal: i.personal, rule: i.rule, sectionNum: i.num });
}

/** The same for every item, in three reads. */
export function suppliedByAll(db: DB): Map<number, SuppliedBy> {
  const office = officeItems(db);
  return new Map((db.prepare('SELECT i.id, i.supplied_by, i.personal, i.rule, s.num FROM training_items i JOIN sections s ON s.id = i.section_id').all() as { id: number; supplied_by: SuppliedBy | null; personal: number; rule: RuleKind; num: string }[])
    .map((i) => [i.id, i.supplied_by || (office.has(i.id) ? 'office' : defaultSuppliedBy({ personal: i.personal, rule: i.rule, sectionNum: i.num }))]));
}

/** Items a check form or an AeroStudies course files. */
function officeItems(db: DB): Set<number> {
  const office = new Set((db.prepare("SELECT item_id FROM form_templates WHERE item_id IS NOT NULL AND status != 'retired'").all() as { item_id: number }[]).map((r) => r.item_id));
  // The AeroStudies tables exist only once the integration's own migrations have run.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lms_course_items'").get())
    for (const r of db.prepare('SELECT DISTINCT item_id FROM lms_course_items').all() as { item_id: number }[]) office.add(r.item_id);
  return office;
}

/** Who gets an item into the binder when the training item doesn't say: personal documents (medical, licence,
 *  passport, anything with a printed expiry) and the outside safety courses of section 02 come from the pilot;
 *  checks, company courses and flight training are filed by the office or a training captain. */
export function defaultSuppliedBy(i: { personal: boolean | number; rule: RuleKind; sectionNum: string }): SuppliedBy {
  return i.personal || i.rule === 'medical' || i.rule === 'document' || i.sectionNum === '02' ? 'pilot' : 'office';
}

/** How far a binder is from complete: items on file (a record that has not expired, or marked not applicable),
 *  items sent and waiting for approval, and the rest. Archived items do not count. */
export interface Progress { total: number; done: number; waiting: number; todo: number; expired: number; na: number }
const DONE: Status[] = ['current', 'due30', 'due60', 'due90', 'on_file', 'na'];
// A due status with no record is a new item not yet done before its "New from" date: still to do.
export function isDone(i: Pick<BinderItem, 'status' | 'record'>) { return (DONE.includes(i.status) && !(!i.record && i.status.startsWith('due'))) || (i.status === 'confirm' && !!i.record); }
export function progressOf(items: BinderItem[]): Progress {
  const p: Progress = { total: 0, done: 0, waiting: 0, todo: 0, expired: 0, na: 0 };
  for (const i of items) {
    if (i.assignment !== 'active') continue;
    p.total++;
    if (i.status === 'na') p.na++;
    if (isDone(i)) p.done++;
    else if (i.status === 'pending') p.waiting++;
    else { p.todo++; if (i.status === 'expired') p.expired++; }
  }
  return p;
}

export function ruleLabel(rule: RuleKind, months: number | null, strict: boolean) {
  switch (rule) {
    case 'recurrent': return strict ? `${months} months, strict` : `${months} months`;
    case 'medical': return 'Age-based medical (CAR 404.04)';
    case 'document': return 'Date on document';
    case 'initial': return 'Initial only';
    case 'evidence': return 'Evidence only';
    case 'confirm': return 'Rule to confirm';
  }
}

/** What every binder read needs about the catalogue (alternates, the tags behind each item, the tag graph).
 *  Loaded in a handful of queries; a caller reading many binders (library, dashboard, reminders) loads it once. */
export interface BinderCatalog {
  graph: TagGraph;
  alts: Map<number, { alt_item_id: number; name: string }[]>;
  anyTags: Map<number, number[]>;
  allTagNames: Map<number, string[]>;
  /** Items filed by the office whatever their kind: those a check form or an AeroStudies course files. */
  office: Set<number>;
}
function groupBy<T>(rows: T[], key: (r: T) => number) {
  const m = new Map<number, T[]>();
  for (const r of rows) { const k = key(r); const a = m.get(k); if (a) a.push(r); else m.set(k, [r]); }
  return m;
}
export function loadCatalog(db: DB): BinderCatalog {
  const alts = db.prepare('SELECT a.item_id, a.alt_item_id, i.name FROM item_alternates a JOIN training_items i ON i.id = a.alt_item_id ORDER BY a.item_id, a.alt_item_id').all() as { item_id: number; alt_item_id: number; name: string }[];
  const any = db.prepare('SELECT item_id, tag_id FROM item_any_tags ORDER BY item_id, tag_id').all() as { item_id: number; tag_id: number }[];
  const all = db.prepare('SELECT a.item_id, t.name FROM item_all_tags a JOIN tags t ON t.id = a.tag_id ORDER BY a.item_id, a.tag_id').all() as { item_id: number; name: string }[];
  // With the Pilot job added to pilot items (lib/assignment.ts), so the binder says why an unrated pilot needs one.
  const graph = loadTagGraph(db);
  const anyOf = pilotItemAny(graph);
  const anyTags = new Map([...groupBy(any, (r) => r.item_id)].map(([k, v]) => [k, anyOf(v.map((r) => r.tag_id))]));
  const allTagNames = new Map([...groupBy(all, (r) => r.item_id)].map(([k, v]) => [k, v.map((r) => r.name)]));
  return { graph, alts: groupBy(alts, (r) => r.item_id), anyTags, allTagNames, office: officeItems(db) };
}

// Three reads for any number of pilots: their items, their approved records and their pending counts. (It used to
// be several queries per item per pilot, which made the library and dashboard slow enough at 50 pilots to hold
// up everyone else; see e2e/stress.)
export function bindersFor(db: DB, pilotIds: number[], onDate = today(), cat: BinderCatalog = loadCatalog(db)): Map<number, BinderItem[]> {
  const out = new Map<number, BinderItem[]>();
  if (!pilotIds.length) return out;
  const ids = JSON.stringify(pilotIds);
  const IN = 'IN (SELECT value FROM json_each(?))';
  const rows = groupBy(db.prepare(`
    SELECT a.pilot_id, a.item_id, a.status AS assignment, i.name, i.rule, i.months, i.strict, i.essential, i.personal, i.supplied_by, i.description, i.required_from, s.num, s.name AS section_name,
      a.na_reason, a.na_at, u.name AS na_by_name, a.archived_at, a.reason AS assignment_reason
    FROM assignments a JOIN training_items i ON i.id = a.item_id JOIN sections s ON s.id = i.section_id LEFT JOIN users u ON u.id = a.na_by
    WHERE a.pilot_id ${IN} ORDER BY a.pilot_id, ${SECTION_ORDER()}, ${ITEM_ORDER()}`).all(ids) as any[], (r) => r.pilot_id);
  // The latest approved record per pilot and item: the first row per item in this order.
  const latest = new Map<number, Map<number, any>>();
  for (const r of db.prepare(`SELECT id, pilot_id, item_id, completed_on, expires_on, version, document_id, explanation, source FROM records
    WHERE pilot_id ${IN} AND status = 'approved' ORDER BY pilot_id, COALESCE(expires_on, '9999-12-31') DESC, id DESC`).all(ids) as any[]) {
    let m = latest.get(r.pilot_id);
    if (!m) latest.set(r.pilot_id, (m = new Map()));
    if (!m.has(r.item_id)) m.set(r.item_id, r);
  }
  const pending = new Map<string, number>();
  for (const r of db.prepare(`SELECT pilot_id, item_id, COUNT(*) n FROM records WHERE pilot_id ${IN} AND status = 'pending' GROUP BY pilot_id, item_id`).all(ids) as { pilot_id: number; item_id: number; n: number }[])
    pending.set(`${r.pilot_id}:${r.item_id}`, r.n);
  const direct = groupBy(db.prepare(`SELECT pilot_id, tag_id FROM pilot_tags WHERE pilot_id ${IN}`).all(ids) as { pilot_id: number; tag_id: number }[], (r) => r.pilot_id);
  for (const pilotId of pilotIds) {
    const mine = latest.get(pilotId) ?? new Map<number, any>();
    const why = whyFrom(cat, effectiveTags(cat.graph, (direct.get(pilotId) ?? []).map((r) => r.tag_id)));
    out.set(pilotId, (rows.get(pilotId) ?? []).map((r) => {
      let rec = mine.get(r.item_id);
      let viaAlternate: string | undefined;
      for (const alt of cat.alts.get(r.item_id) ?? []) {
        const ar = mine.get(alt.alt_item_id);
        if (ar && (!rec || (ar.expires_on ?? '9999') > (rec.expires_on ?? '9999'))) { rec = ar; viaAlternate = alt.name; }
      }
      const pend = pending.get(`${pilotId}:${r.item_id}`) ?? 0;
      // "New from": not done yet, and not required until that date. Shown as due by it; never makes a pilot Not ready.
      const newDue = r.assignment === 'active' && !r.na_reason && !!r.required_from && r.required_from > onDate;
      const status: Status = r.assignment === 'archived' ? 'on_file'
        : r.na_reason ? 'na'
        : !rec ? (pend ? 'pending' : r.rule === 'confirm' ? 'confirm' : newDue ? dueStatus(daysBetween(onDate, r.required_from)) : 'missing')
        : statusFor(rec.expires_on, onDate, r.rule);
      // The one rule for Ready, used by the binders list, a person's binder and Crew currency. A first record counts only
      // once it is approved (Taiyo, 30 December). Before a "New from" date, or an item only to confirm, nothing blocks.
      const firstWaiting = status === 'pending' && !newDue && r.rule !== 'confirm';
      const blocks = r.assignment === 'active' && !!r.essential && (status === 'expired' || status === 'missing' || firstWaiting);
      return {
        blocks,
        itemId: r.item_id, name: r.name, sectionNum: r.num, sectionName: r.section_name, rule: r.rule, months: r.months, strict: !!r.strict,
        essential: !!r.essential, personal: !!r.personal, assignment: r.assignment, why: why(r.item_id), pending: pend, status,
        by: r.supplied_by ?? (cat.office.has(r.item_id) ? 'office' : defaultSuppliedBy({ personal: r.personal, rule: r.rule, sectionNum: r.num })),
        na: r.na_reason ? { reason: r.na_reason, at: r.na_at, byName: r.na_by_name ?? null } : null,
        daysLeft: rec?.expires_on ? daysBetween(onDate, rec.expires_on) : null,
        ...(r.description ? { description: r.description as string } : {}),
        ...(newDue && !rec && !pend && r.rule !== 'confirm' ? { newDueBy: r.required_from as string } : {}),
        ...(r.assignment === 'archived' ? { archivedAt: r.archived_at ?? null, archivedReason: r.assignment_reason ?? null } : {}),
        record: rec ? { id: rec.id, completedOn: rec.completed_on, expiresOn: rec.expires_on, version: rec.version, documentId: rec.document_id, explanation: rec.explanation, viaAlternate, ...(rec.source === 'paper' ? { paper: true } : {}), ...(rec.source === 'aerostudies' ? { lms: 'AeroStudies' } : {}) } : null,
      };
    }));
  }
  return out;
}

export function binderFor(db: DB, pilotId: number, onDate = today(), cat: BinderCatalog = loadCatalog(db)): BinderItem[] {
  return bindersFor(db, [pilotId], onDate, cat).get(pilotId)!;
}

/** "Required because of BE20 Captain + Medevac" for each item, from the pilot's tags. */
function whyFrom(cat: BinderCatalog, effective: Set<number>) {
  const tags = new Map([...effective].map((id) => [id, cat.graph.tags.get(id)!.name]));
  return (itemId: number) => {
    const any = (cat.anyTags.get(itemId) ?? []).map((id) => tags.get(id)).filter(Boolean);
    const all = cat.allTagNames.get(itemId) ?? [];
    const parts = [any.join(' / '), ...all].filter(Boolean);
    return parts.length ? `Required because of ${parts.join(' + ')}` : 'No longer required by this pilot’s tags';
  };
}

const dueStatus = (d: number): Status => (d <= 30 ? 'due30' : d <= 60 ? 'due60' : 'due90');

export const WORST: Status[] = ['expired', 'missing', 'due30', 'pending', 'due60', 'due90', 'confirm', 'current', 'on_file', 'na'];
export function overallStatus(items: BinderItem[]): Status {
  const active = items.filter((i) => i.assignment === 'active' && i.essential);
  return WORST.find((w) => active.some((i) => i.status === w)) ?? 'current';
}

/** Crew currency: a pilot is legal on a fleet today when they hold a position (combined tag) for it and no item blocks them (BinderItem.blocks). */
// sees: for a training captain, the items they may see. Hidden items (medicals, passports, other fleets)
// still count toward legality, but their names and dates are not shown.
export function currency(db: DB, onDate = today(), sees?: (itemId: number) => boolean) {
  const pilots = db.prepare(`SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name`).all() as { id: number; name: string }[];
  const cat = loadCatalog(db);
  const g = cat.graph;
  const binders = bindersFor(db, pilots.map((p) => p.id), onDate, cat);
  const readingLate = overdueBlockers(db, undefined, onDate); // Required reading overdue that counts against being current
  return pilots.map((p) => {
    const items = binders.get(p.id)!;
    const late = readingLate.get(p.id) ?? [];
    const blockers = [...items.filter((i) => i.blocks).map((i) => ({ itemId: i.itemId as number | null, name: i.name, status: i.status as string })),
      ...late.map((r) => ({ itemId: null, name: `Required reading: ${r.title}`, status: 'overdue' }))];
    const positions = positionsOf(g, pilotEffectiveTags(db, p.id, g)).map((t) => ({ name: t.name, fleet: t.fleet ?? fleetOfCombined(g, t.id) ?? '' }));
    const nextLapse = items.filter((i) => i.assignment === 'active' && i.essential && (!sees || sees(i.itemId)) && i.record?.expiresOn && i.daysLeft != null && i.daysLeft > 0)
      .sort((a, b) => (a.daysLeft! - b.daysLeft!))[0];
    return {
      pilotId: p.id, name: p.name, positions: positions.map((x) => x.name),
      fleets: [...new Set(positions.map((x) => x.fleet))].map((fleet) => ({ fleet, legal: blockers.length === 0 })),
      blockers: blockers.map((b) => (!sees || b.itemId == null || sees(b.itemId) ? { item: b.name, status: b.status } : { item: 'An item you can\'t see', status: 'hidden' })),
      nextLapse: nextLapse ? { item: nextLapse.name, on: nextLapse.record!.expiresOn, daysLeft: nextLapse.daysLeft } : null,
    };
  });
}
