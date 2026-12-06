// What each tag requires (reviews/2026-12-05-tag-requirements-design.md, screen 1). The page edits which tags each
// training item hangs on (item_any_tags / item_all_tags); every save then runs the same sync as a tag change, so
// nothing a pilot holds is deleted (tag-switch rules R1–R10).
//
// Scopes, derived from the tag graph so a new aircraft or position appears by itself:
//   all       every position tag                      "All pilots"
//   aircraft  the positions made with that aircraft   "BE20" = BE20 Captain + BE20 F/O
//   seat      the positions made with that seat       "Captain"
//   position  one position
//   extra     every other independent tag, in one of two ways set on the tag (tags.requires; tagAdds below):
//             narrows  (Medevac, Right seat): ticking an item puts the tag in its "all" list, so the item is for
//                      pilots in a position who ALSO hold the tag ("All pilots with Medevac")
//             adds     (Ramp Attendant, a department): ticking an item puts the tag in its "any" list, so its
//                      holders need the item TOO and nobody who needed it before loses it
import crypto from 'node:crypto';
import type { DB } from '../db/db.js';
import { loadTagGraph, type TagGraph } from './tags.js';
import { syncAllPilots } from './assignment.js';
import { bindersFor } from './binder.js';
import { getSettings } from './settings.js';
import { ruleLabel } from './binder.js';
import { today } from '../rules/dates.js';

export interface Scope { key: string; kind: 'all' | 'aircraft' | 'seat' | 'position' | 'extra'; label: string; tagId: number | null; positions: number[]; group?: boolean }
export interface ItemTags { itemId: number; any: number[]; all: number[] }

const sorted = (a: Iterable<number>) => [...new Set(a)].sort((x, y) => x - y);

export function positionTagIds(g: TagGraph): number[] {
  return [...g.tags.values()].filter((t) => t.kind === 'combined' && t.category === 'Position').map((t) => t.id).sort((a, b) => a - b);
}

export function scopesOf(db: DB, g = loadTagGraph(db)): Scope[] {
  const positions = positionTagIds(g);
  const name = (id: number) => g.tags.get(id)!.name;
  const byName = (a: number, b: number) => name(a).localeCompare(name(b));
  const madeWith = (id: number) => positions.filter((p) => (g.comps.get(p) ?? []).includes(id));
  const out: Scope[] = [{ key: 'all', kind: 'all', label: 'All pilots', tagId: null, positions }];
  for (const t of [...g.tags.values()].filter((t) => t.kind === 'independent' && t.category === 'Aircraft').sort((a, b) => a.name.localeCompare(b.name)))
    out.push({ key: `tag:${t.id}`, kind: 'aircraft', label: t.name, tagId: t.id, positions: madeWith(t.id) });
  for (const t of [...g.tags.values()].filter((t) => t.kind === 'independent' && t.category === 'Seat').sort((a, b) => a.name.localeCompare(b.name)))
    out.push({ key: `tag:${t.id}`, kind: 'seat', label: t.name, tagId: t.id, positions: madeWith(t.id) });
  for (const p of [...positions].sort(byName)) out.push({ key: `tag:${p}`, kind: 'position', label: name(p), tagId: p, positions: [p] });
  const usedAll = new Set((db.prepare('SELECT DISTINCT tag_id FROM item_all_tags').all() as { tag_id: number }[]).map((r) => r.tag_id));
  for (const t of [...g.tags.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if (t.kind !== 'independent' || t.category === 'Aircraft' || t.category === 'Seat') continue;
    // Every other independent tag can carry requirements, so a tag added later (Ramp Attendant, a base) works at once.
    out.push({ key: `tag:${t.id}`, kind: 'extra', label: t.name, tagId: t.id, positions: [], group: tagAdds(t, usedAll) });
  }
  return out;
}

/** Does ticking an item for this extra add its holders (true) or narrow the item to pilots who also hold it (false)?
 *  The tag's own setting, or, when it has none, how it is used today (in an item's "all" list = narrows). */
export function tagAdds(t: { id: number; requires?: string | null }, usedAll: Set<number>) {
  return t.requires ? t.requires === 'adds' : !usedAll.has(t.id);
}

export function itemTags(db: DB, ids?: number[]): Map<number, ItemTags> {
  const out = new Map<number, ItemTags>();
  const rows = db.prepare('SELECT id FROM training_items').all() as { id: number }[];
  for (const { id } of rows) if (!ids || ids.includes(id)) out.set(id, { itemId: id, any: [], all: [] });
  for (const r of db.prepare('SELECT item_id, tag_id FROM item_any_tags').all() as { item_id: number; tag_id: number }[]) out.get(r.item_id)?.any.push(r.tag_id);
  for (const r of db.prepare('SELECT item_id, tag_id FROM item_all_tags').all() as { item_id: number; tag_id: number }[]) out.get(r.item_id)?.all.push(r.tag_id);
  for (const v of out.values()) { v.any = sorted(v.any); v.all = sorted(v.all); }
  return out;
}

/** "All pilots", "BE20, C208B", "BE20 Captain with Right seat", "All pilots, and anyone with Ramp Attendant": who
 *  needs an item, in words. A group tag (not an aircraft, seat or position) in the "any" list is an addition. */
export function whoNeeds(g: TagGraph, t: ItemTags): string {
  if (!t.any.length && !t.all.length) return 'Nobody';
  const positions = positionTagIds(g);
  const name = (id: number) => g.tags.get(id)?.name ?? '?';
  const isGroup = (id: number) => { const x = g.tags.get(id); return !!x && x.kind === 'independent' && !['Aircraft', 'Seat', 'Position'].includes(x.category ?? ''); };
  const groups = t.any.filter(isGroup).sort((x, y) => name(x).localeCompare(name(y)));
  const any = t.any.filter((id) => !groups.includes(id));
  let who: string;
  if (positions.length && positions.every((p) => any.includes(p)) && any.length === positions.length) who = 'All pilots';
  else if (!any.length) who = '';
  else {
    // Whole aircraft first (every seat of BE20 = "BE20"), then single positions.
    const left = new Set(any);
    const parts: string[] = [];
    for (const a of [...g.tags.values()].filter((x) => x.kind === 'independent' && x.category === 'Aircraft').sort((x, y) => x.name.localeCompare(y.name))) {
      const ps = positions.filter((p) => (g.comps.get(p) ?? []).includes(a.id));
      if (ps.length && ps.every((p) => left.has(p))) { parts.push(a.name); ps.forEach((p) => left.delete(p)); }
    }
    for (const id of [...left].sort((x, y) => name(x).localeCompare(name(y)))) parts.push(name(id));
    who = parts.join(', ');
  }
  if (groups.length) who = who ? `${who}, and anyone with ${groups.map(name).join(' or ')}` : `Anyone with ${groups.map(name).join(' or ')}`;
  else if (!who) who = 'Anyone';
  return t.all.length ? `${who} with ${t.all.map(name).join(' + ')}` : who;
}

/** The page's data: scopes, and every item with its tags and the words for who needs it. */
export function requirementsView(db: DB) {
  const g = loadTagGraph(db);
  const tags = itemTags(db);
  const items = db.prepare(`SELECT i.id, i.name, i.rule, i.months, i.strict, i.active, i.essential, s.num AS section_num, s.name AS section_name,
    (SELECT COUNT(*) FROM assignments a JOIN pilots p ON p.id = a.pilot_id WHERE a.item_id = i.id AND a.status = 'active' AND p.status = 'active') AS pilots
    FROM training_items i JOIN sections s ON s.id = i.section_id ORDER BY s.num, i.name`).all() as any[];
  return {
    scopes: scopesOf(db, g),
    items: items.map((i) => ({
      id: i.id, name: i.name, sectionNum: i.section_num, sectionName: i.section_name, active: !!i.active, essential: !!i.essential,
      lasts: ruleLabel(i.rule, i.months, !!i.strict), pilots: i.pilots, ...tags.get(i.id)!, who: whoNeeds(g, tags.get(i.id)!),
    })),
  };
}

// ---------- Review and save ----------

export interface Change { itemId: number; any: number[]; all: number[] }
export type Outcome = 'not_done' | 'on_file' | 'on_file_expired' | 'pending' | 'archived_with_record' | 'removed_nothing_on_file' | 'archived_pending';
export interface ReviewItem {
  itemId: number; name: string; essential: boolean;
  before: { any: number[]; all: number[]; who: string }; after: { any: number[]; all: number[]; who: string };
  pilots: { pilotId: number; name: string; change: 'added' | 'removed'; outcome: Outcome }[];
  nobodyAfter: boolean;
}

/** The state a review was made against: every item's tags and every active pilot's tags. A save whose review no
 *  longer matches (someone else saved in between) is refused. */
function stateHash(db: DB, changes: Change[]) {
  const h = crypto.createHash('sha256');
  h.update(JSON.stringify([...itemTags(db).values()]));
  h.update(JSON.stringify(db.prepare("SELECT pt.pilot_id, pt.tag_id FROM pilot_tags pt JOIN pilots p ON p.id = pt.pilot_id WHERE p.status = 'active' ORDER BY 1, 2").all()));
  h.update(JSON.stringify(normalise(changes)));
  return h.digest('hex').slice(0, 32);
}
function normalise(changes: Change[]) {
  const m = new Map<number, Change>();
  for (const c of changes) m.set(c.itemId, { itemId: c.itemId, any: sorted(c.any), all: sorted(c.all) });
  return [...m.values()].sort((a, b) => a.itemId - b.itemId);
}

function writeTags(db: DB, changes: Change[]) {
  const delAny = db.prepare('DELETE FROM item_any_tags WHERE item_id = ?'), delAll = db.prepare('DELETE FROM item_all_tags WHERE item_id = ?');
  const insAny = db.prepare('INSERT OR IGNORE INTO item_any_tags (item_id, tag_id) VALUES (?, ?)'), insAll = db.prepare('INSERT OR IGNORE INTO item_all_tags (item_id, tag_id) VALUES (?, ?)');
  for (const c of changes) {
    delAny.run(c.itemId); delAll.run(c.itemId);
    for (const t of c.any) insAny.run(c.itemId, t);
    for (const t of c.all) insAll.run(c.itemId, t);
  }
}

export class RequirementsError extends Error { constructor(message: string, readonly status = 400) { super(message); } }

function validate(db: DB, changes: Change[]) {
  const g = loadTagGraph(db);
  const items = new Set((db.prepare('SELECT id FROM training_items').all() as { id: number }[]).map((r) => r.id));
  for (const c of changes) {
    if (!items.has(c.itemId)) throw new RequirementsError('Unknown training item.');
    if ([...c.any, ...c.all].some((t) => !g.tags.has(t))) throw new RequirementsError('Unknown tag.');
  }
}

/** A dry run of the changes, worked out by the real sync and binder read inside a savepoint that is rolled back. */
export function reviewChanges(db: DB, raw: Change[], onDate = today()) {
  const changes = normalise(raw);
  validate(db, changes);
  const g = loadTagGraph(db);
  const before = itemTags(db);
  const pilots = db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all() as { id: number; name: string }[];
  const ids = pilots.map((p) => p.id);
  const activeBefore = new Map(ids.map((id) => [id, new Set((db.prepare("SELECT item_id FROM assignments WHERE pilot_id = ? AND status = 'active'").all(id) as { item_id: number }[]).map((r) => r.item_id))]));
  const changed = new Set(changes.map((c) => c.itemId));
  const out = new Map<number, ReviewItem>();
  const names = db.prepare('SELECT name, essential FROM training_items WHERE id = ?');
  for (const c of changes) {
    const b = before.get(c.itemId)!;
    const row = names.get(c.itemId) as { name: string; essential: number };
    out.set(c.itemId, { itemId: c.itemId, name: row.name, essential: !!row.essential, before: { ...b, who: whoNeeds(g, b) }, after: { any: c.any, all: c.all, who: whoNeeds(g, c) }, pilots: [], nobodyAfter: !c.any.length && !c.all.length });
  }
  db.exec('SAVEPOINT requirements_review');
  try {
    writeTags(db, changes);
    syncAllPilots(db, 'review');
    const binders = bindersFor(db, ids, onDate);
    for (const p of pilots) {
      for (const i of binders.get(p.id)!) {
        if (!changed.has(i.itemId)) continue;
        const was = activeBefore.get(p.id)!.has(i.itemId);
        const now = i.assignment === 'active';
        if (was === now) continue;
        let outcome: Outcome;
        if (now) outcome = i.status === 'pending' ? 'pending' : i.record ? (i.status === 'expired' ? 'on_file_expired' : 'on_file') : 'not_done';
        else outcome = i.record ? 'archived_with_record' : i.pending ? 'archived_pending' : 'removed_nothing_on_file';
        out.get(i.itemId)!.pilots.push({ pilotId: p.id, name: p.name, change: now ? 'added' : 'removed', outcome });
      }
    }
  } finally { db.exec('ROLLBACK TO requirements_review'); db.exec('RELEASE requirements_review'); }
  const items = [...out.values()].filter((r) => r.before.any.join() !== r.after.any.join() || r.before.all.join() !== r.after.all.join());
  const pilotsAffected = new Set(items.flatMap((r) => r.pilots.map((p) => p.pilotId))).size;
  return { items, pilotsAffected, autoSync: getSettings(db).autoSync, expect: stateHash(db, changes) };
}

/** "Requirements changed for BE20: + TKS Training, − 1300 Differences". */
export function changeText(scope: string | null, review: ReturnType<typeof reviewChanges>) {
  const parts = review.items.map((r) => {
    const was = new Set([...r.before.any, ...r.before.all.map((x) => -x)]), now = new Set([...r.after.any, ...r.after.all.map((x) => -x)]);
    const gained = [...now].some((x) => !was.has(x)), lost = [...was].some((x) => !now.has(x));
    return `${gained && lost ? '±' : gained ? '+' : '−'} ${r.name}`;
  });
  return `Requirements changed${scope ? ` for ${scope}` : ''}: ${parts.join(', ')}`;
}

/** Saves the reviewed changes in one transaction and re-syncs every pilot (when auto-sync is on). */
export function saveChanges(db: DB, raw: Change[], expect: string, scope: string | null) {
  const changes = normalise(raw);
  return db.transaction(() => {
    const review = reviewChanges(db, changes);
    if (review.expect !== expect) throw new RequirementsError('Someone changed the requirements or a pilot\'s tags since this review. Review again.', 409);
    const reason = changeText(scope, review);
    const counts = { records: db.prepare('SELECT COUNT(*) n FROM records').get() as { n: number }, assignments: db.prepare('SELECT COUNT(*) n FROM assignments').get() as { n: number } };
    writeTags(db, changes);
    const synced = review.autoSync ? syncAllPilots(db, reason) : new Map();
    const after = { records: db.prepare('SELECT COUNT(*) n FROM records').get() as { n: number }, assignments: db.prepare('SELECT COUNT(*) n FROM assignments').get() as { n: number } };
    // Belt and braces: a requirements change only flips assignments and adds rows, never removes any.
    if (after.records.n < counts.records.n || after.assignments.n < counts.assignments.n) throw new RequirementsError('Refused: this would have removed records.', 500);
    const archived = [...synced.values()].flat().filter((c) => c.change === 'archived').length;
    return { review, reason, pilotsChanged: synced.size, archived };
  })();
}
