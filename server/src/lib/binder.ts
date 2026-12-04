// Reads a pilot's binder: every assigned item, its current approved record and its status.
import type { DB } from '../db/db.js';
import { statusFor, type RuleKind, type Status } from '../rules/engine.js';
import { today, daysBetween } from '../rules/dates.js';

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

export function binderFor(db: DB, pilotId: number, onDate = today()): BinderItem[] {
  const rows = db.prepare(`
    SELECT a.item_id, a.status AS assignment, i.name, i.rule, i.months, i.strict, i.essential, i.personal, s.num, s.name AS section_name
    FROM assignments a JOIN training_items i ON i.id = a.item_id JOIN sections s ON s.id = i.section_id
    WHERE a.pilot_id = ? ORDER BY s.num, i.name`).all(pilotId) as any[];
  const latest = db.prepare(`SELECT id, completed_on, expires_on, version, document_id, explanation FROM records
    WHERE pilot_id = ? AND item_id = ? AND status = 'approved' ORDER BY COALESCE(expires_on, '9999-12-31') DESC, id DESC LIMIT 1`);
  const pendingQ = db.prepare(`SELECT COUNT(*) n FROM records WHERE pilot_id = ? AND item_id = ? AND status = 'pending'`);
  const alts = db.prepare(`SELECT a.alt_item_id, i.name FROM item_alternates a JOIN training_items i ON i.id = a.alt_item_id WHERE a.item_id = ?`);
  const why = whyFor(db, pilotId);
  return rows.map((r) => {
    let rec = latest.get(pilotId, r.item_id) as any;
    let viaAlternate: string | undefined;
    for (const alt of alts.all(r.item_id) as { alt_item_id: number; name: string }[]) {
      const ar = latest.get(pilotId, alt.alt_item_id) as any;
      if (ar && (!rec || (ar.expires_on ?? '9999') > (rec.expires_on ?? '9999'))) { rec = ar; viaAlternate = alt.name; }
    }
    const pending = (pendingQ.get(pilotId, r.item_id) as { n: number }).n;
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
export function whyFor(db: DB, pilotId: number) {
  const tags = new Map((db.prepare('SELECT t.id, t.name FROM pilot_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.pilot_id = ?').all(pilotId) as { id: number; name: string }[]).map((t) => [t.id, t.name]));
  const anyQ = db.prepare('SELECT tag_id FROM item_any_tags WHERE item_id = ?');
  const allQ = db.prepare('SELECT t.name FROM item_all_tags a JOIN tags t ON t.id = a.tag_id WHERE a.item_id = ?');
  return (itemId: number) => {
    const any = (anyQ.all(itemId) as { tag_id: number }[]).map((r) => tags.get(r.tag_id)).filter(Boolean);
    const all = (allQ.all(itemId) as { name: string }[]).map((r) => r.name);
    const parts = [any.join(' / '), ...all].filter(Boolean);
    return parts.length ? `Required because of ${parts.join(' + ')}` : 'No longer required by this pilot’s tags';
  };
}

export const WORST: Status[] = ['expired', 'missing', 'due30', 'pending', 'due60', 'due90', 'confirm', 'current', 'on_file'];
export function overallStatus(items: BinderItem[]): Status {
  const active = items.filter((i) => i.assignment === 'active' && i.essential);
  return WORST.find((w) => active.some((i) => i.status === w)) ?? 'current';
}

/** Crew currency: a pilot is legal on a fleet today when they hold a position tag for it and no essential item is expired or missing. */
export function currency(db: DB, onDate = today()) {
  const pilots = db.prepare(`SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name`).all() as { id: number; name: string }[];
  const posQ = db.prepare(`SELECT t.name, t.fleet FROM pilot_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.pilot_id = ? AND t.fleet IS NOT NULL`);
  return pilots.map((p) => {
    const items = binderFor(db, p.id, onDate);
    const blockers = items.filter((i) => i.assignment === 'active' && i.essential && (i.status === 'expired' || i.status === 'missing'));
    const positions = posQ.all(p.id) as { name: string; fleet: string }[];
    const nextLapse = items.filter((i) => i.assignment === 'active' && i.essential && i.record?.expiresOn && i.daysLeft != null && i.daysLeft >= 0)
      .sort((a, b) => (a.daysLeft! - b.daysLeft!))[0];
    return {
      pilotId: p.id, name: p.name, positions: positions.map((x) => x.name),
      fleets: [...new Set(positions.map((x) => x.fleet))].map((fleet) => ({ fleet, legal: blockers.length === 0 })),
      blockers: blockers.map((b) => ({ item: b.name, status: b.status })),
      nextLapse: nextLapse ? { item: nextLapse.name, on: nextLapse.record!.expiresOn, daysLeft: nextLapse.daysLeft } : null,
    };
  });
}
