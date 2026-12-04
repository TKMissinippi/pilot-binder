// Reads a pilot's binder: every assigned item, its current approved record and its status.
import type { DB } from '../db/db.js';
import { statusFor, type RuleKind, type Status } from '../rules/engine.js';
import { today, daysBetween } from '../rules/dates.js';
import { loadTagGraph, pilotEffectiveTags, positionsOf, fleetOfCombined, type TagGraph } from './tags.js';

export interface BinderItem {
  itemId: number; name: string; sectionNum: string; sectionName: string; rule: RuleKind; months: number | null; strict: boolean;
  essential: boolean; personal: boolean; assignment: 'active' | 'archived'; why: string;
  record: null | { id: number; completedOn: string | null; expiresOn: string | null; version: number; documentId: number | null; explanation: string | null; viaAlternate?: string };
  pending: number; status: Status; daysLeft: number | null;
}

export function ruleLabel(rule: RuleKind, months: number | null, strict: boolean) {
  switch (rule) {
    case 'recurrent': return strict ? `${months} months, strict` : `${months} months (1st of month ${(months ?? 0) + 1})`;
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
  const anyTags = new Map([...groupBy(any, (r) => r.item_id)].map(([k, v]) => [k, v.map((r) => r.tag_id)]));
  const allTagNames = new Map([...groupBy(all, (r) => r.item_id)].map(([k, v]) => [k, v.map((r) => r.name)]));
  return { graph: loadTagGraph(db), alts: groupBy(alts, (r) => r.item_id), anyTags, allTagNames };
}

// One query each for the pilot's items, their approved records and their pending counts (it used to be several
// queries per item, which made the library and dashboard slow enough to hold up everyone else at 50 pilots).
export function binderFor(db: DB, pilotId: number, onDate = today(), cat: BinderCatalog = loadCatalog(db)): BinderItem[] {
  const rows = db.prepare(`
    SELECT a.item_id, a.status AS assignment, i.name, i.rule, i.months, i.strict, i.essential, i.personal, s.num, s.name AS section_name
    FROM assignments a JOIN training_items i ON i.id = a.item_id JOIN sections s ON s.id = i.section_id
    WHERE a.pilot_id = ? ORDER BY s.num, i.name`).all(pilotId) as any[];
  // The latest approved record per item: the first row per item in this order.
  const latest = new Map<number, any>();
  for (const r of db.prepare(`SELECT id, item_id, completed_on, expires_on, version, document_id, explanation FROM records
    WHERE pilot_id = ? AND status = 'approved' ORDER BY COALESCE(expires_on, '9999-12-31') DESC, id DESC`).all(pilotId) as any[]) {
    if (!latest.has(r.item_id)) latest.set(r.item_id, r);
  }
  const pendingBy = new Map((db.prepare(`SELECT item_id, COUNT(*) n FROM records WHERE pilot_id = ? AND status = 'pending' GROUP BY item_id`).all(pilotId) as { item_id: number; n: number }[]).map((r) => [r.item_id, r.n]));
  const why = whyFor(db, pilotId, cat);
  return rows.map((r) => {
    let rec = latest.get(r.item_id);
    let viaAlternate: string | undefined;
    for (const alt of cat.alts.get(r.item_id) ?? []) {
      const ar = latest.get(alt.alt_item_id);
      if (ar && (!rec || (ar.expires_on ?? '9999') > (rec.expires_on ?? '9999'))) { rec = ar; viaAlternate = alt.name; }
    }
    const pending = pendingBy.get(r.item_id) ?? 0;
    const status: Status = r.assignment === 'archived' ? 'on_file'
      : !rec ? (pending ? 'pending' : r.rule === 'confirm' ? 'confirm' : 'missing')
      : statusFor(rec.expires_on, onDate, r.rule);
    return {
      itemId: r.item_id, name: r.name, sectionNum: r.num, sectionName: r.section_name, rule: r.rule, months: r.months, strict: !!r.strict,
      essential: !!r.essential, personal: !!r.personal, assignment: r.assignment, why: why(r.item_id), pending, status,
      daysLeft: rec?.expires_on ? daysBetween(onDate, rec.expires_on) : null,
      record: rec ? { id: rec.id, completedOn: rec.completed_on, expiresOn: rec.expires_on, version: rec.version, documentId: rec.document_id, explanation: rec.explanation, viaAlternate } : null,
    };
  });
}

/** "Required because of BE20 Captain + Medevac" for each item, from the pilot's tags. */
export function whyFor(db: DB, pilotId: number, cat: BinderCatalog = loadCatalog(db)) {
  const g = cat.graph;
  const tags = new Map([...pilotEffectiveTags(db, pilotId, g)].map((id) => [id, g.tags.get(id)!.name]));
  return (itemId: number) => {
    const any = (cat.anyTags.get(itemId) ?? []).map((id) => tags.get(id)).filter(Boolean);
    const all = cat.allTagNames.get(itemId) ?? [];
    const parts = [any.join(' / '), ...all].filter(Boolean);
    return parts.length ? `Required because of ${parts.join(' + ')}` : 'No longer required by this pilot’s tags';
  };
}

export const WORST: Status[] = ['expired', 'missing', 'due30', 'pending', 'due60', 'due90', 'confirm', 'current', 'on_file'];
export function overallStatus(items: BinderItem[]): Status {
  const active = items.filter((i) => i.assignment === 'active' && i.essential);
  return WORST.find((w) => active.some((i) => i.status === w)) ?? 'current';
}

/** Crew currency: a pilot is legal on a fleet today when they hold a position (combined tag) for it and no essential item is expired or missing. */
export function currency(db: DB, onDate = today()) {
  const pilots = db.prepare(`SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name`).all() as { id: number; name: string }[];
  const cat = loadCatalog(db);
  const g = cat.graph;
  return pilots.map((p) => {
    const items = binderFor(db, p.id, onDate, cat);
    const blockers = items.filter((i) => i.assignment === 'active' && i.essential && (i.status === 'expired' || i.status === 'missing'));
    const positions = positionsOf(g, pilotEffectiveTags(db, p.id, g)).map((t) => ({ name: t.name, fleet: t.fleet ?? fleetOfCombined(g, t.id) ?? '' }));
    const nextLapse = items.filter((i) => i.assignment === 'active' && i.essential && i.record?.expiresOn && i.daysLeft != null && i.daysLeft > 0)
      .sort((a, b) => (a.daysLeft! - b.daysLeft!))[0];
    return {
      pilotId: p.id, name: p.name, positions: positions.map((x) => x.name),
      fleets: [...new Set(positions.map((x) => x.fleet))].map((fleet) => ({ fleet, legal: blockers.length === 0 })),
      blockers: blockers.map((b) => ({ item: b.name, status: b.status })),
      nextLapse: nextLapse ? { item: nextLapse.name, on: nextLapse.record!.expiresOn, daysLeft: nextLapse.daysLeft } : null,
    };
  });
}
