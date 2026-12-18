// Tag-driven assignment. A pilot needs an item when their effective tags include ANY of its "any" tags and ALL of
// its "all" tags.
// sync() materialises that into the assignments table: new needs become active assignments, items no longer
// needed are archived (never deleted), and an item needed again is restored with its history intact.
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { effectiveTags, loadTagGraph, directTagIds, pilotItemAny, positionsOf, tagsForPositions, type TagGraph } from './tags.js';
import { POSITION_TAGS } from './sections.js';
const POSITION_NAMES = new Set<string>(POSITION_TAGS.map((p) => p.name));
import { binderFor, isDone, type BinderItem } from './binder.js';
import { today } from '../rules/dates.js';

export interface SyncChange { itemId: number; itemName: string; change: 'assigned' | 'restored' | 'archived'; }

/** The "any" and "all" tags of every item, read in two queries instead of two per item (each list in tag order,
 *  as the per-item reads gave it). */
export function itemTagIds(db: DB) {
  const read = (table: 'item_any_tags' | 'item_all_tags') => {
    const m = new Map<number, number[]>();
    for (const r of db.prepare(`SELECT item_id, tag_id FROM ${table} ORDER BY item_id, tag_id`).all() as { item_id: number; tag_id: number }[]) {
      const a = m.get(r.item_id); if (a) a.push(r.tag_id); else m.set(r.item_id, [r.tag_id]);
    }
    return m;
  };
  const any = read('item_any_tags'), all = read('item_all_tags');
  return { any: (itemId: number) => any.get(itemId) ?? [], all: (itemId: number) => all.get(itemId) ?? [] };
}

export function requiredItemIds(db: DB, pilotId: number, tagIdsOverride?: number[]): Set<number> {
  // Effective tags: what the pilot was given plus the positions those combine into (lib/tags.ts).
  const g = loadTagGraph(db);
  const tagIds = effectiveTags(g, tagIdsOverride ?? directTagIds(db, pilotId));
  const items = db.prepare('SELECT id FROM training_items WHERE active = 1').all() as { id: number }[];
  const tags = itemTagIds(db);
  const anyOf = pilotItemAny(g);
  const out = new Set<number>();
  for (const { id } of items) {
    const any = anyOf(tags.any(id));
    const all = tags.all(id);
    if (any.length + all.length === 0) continue;
    if ((any.length === 0 || any.some((t) => tagIds.has(t))) && all.every((t) => tagIds.has(t))) out.add(id);
  }
  return out;
}

export interface WaitingItem { itemId: number; itemName: string; needs: string }

/** Items a qualifier tag the pilot holds (Medevac, Right seat) points at, but that are not assigned because the rest of
 *  the item's condition is not met: medevac training is for BE20 Captain or BE20 F/O only (TPM 6.2), right seat
 *  conversion for captains only (TPM 6.20). Shown beside the tag editor so a tag that changes nothing says why. */
export function waitingItems(db: DB, pilotId: number, tagIdsOverride?: number[]): WaitingItem[] {
  const g = loadTagGraph(db);
  const held = effectiveTags(g, tagIdsOverride ?? directTagIds(db, pilotId));
  const need = requiredItemIds(db, pilotId, tagIdsOverride);
  const items = db.prepare('SELECT id, name FROM training_items WHERE active = 1').all() as { id: number; name: string }[];
  const tags = itemTagIds(db);
  const name = (id: number) => g.tags.get(id)?.name ?? '?';
  const out: WaitingItem[] = [];
  for (const it of items) {
    if (need.has(it.id)) continue;
    const all = tags.all(it.id);
    if (!all.some((t) => held.has(t))) continue;
    const any = tags.any(it.id);
    const parts: string[] = [];
    // A pilot item (every position) waits on being a pilot, said in one word.
    const pilotItem = pilotItemAny(g)(any).length > any.length;
    if (any.length && !any.some((t) => held.has(t))) parts.push(pilotItem ? 'Pilot' : any.map(name).join(' or '));
    for (const t of all) if (!held.has(t)) parts.push(name(t));
    if (parts.length) out.push({ itemId: it.id, itemName: it.name, needs: parts.join(' and ') });
  }
  return out.sort((a, b) => a.needs.localeCompare(b.needs) || a.itemName.localeCompare(b.itemName));
}

/** What would change for this pilot with these tags. Pure: writes nothing. */
export function previewSync(db: DB, pilotId: number, tagIds?: number[]): SyncChange[] {
  const need = requiredItemIds(db, pilotId, tagIds);
  const current = db.prepare('SELECT item_id, status FROM assignments WHERE pilot_id = ?').all(pilotId) as { item_id: number; status: string }[];
  const byItem = new Map(current.map((r) => [r.item_id, r.status]));
  const name = db.prepare('SELECT name FROM training_items WHERE id = ?');
  const changes: SyncChange[] = [];
  for (const id of need) {
    const st = byItem.get(id);
    if (st === 'active') continue;
    changes.push({ itemId: id, itemName: (name.get(id) as { name: string }).name, change: st === 'archived' ? 'restored' : 'assigned' });
  }
  for (const [id, st] of byItem) {
    if (st === 'active' && !need.has(id)) changes.push({ itemId: id, itemName: (name.get(id) as { name: string }).name, change: 'archived' });
  }
  return changes.sort((a, b) => a.change.localeCompare(b.change) || a.itemName.localeCompare(b.itemName));
}

/** Applies the sync for one pilot. Call inside a transaction with the tag change that caused it. */
export function applySync(db: DB, pilotId: number, reason: string): SyncChange[] {
  const changes = previewSync(db, pilotId);
  const now = nowIso();
  const upsert = db.prepare(`INSERT INTO assignments (pilot_id, item_id, status, assigned_at, reason) VALUES (?, ?, 'active', ?, ?)
    ON CONFLICT(pilot_id, item_id) DO UPDATE SET status = 'active', archived_at = NULL, reason = excluded.reason, assigned_at = excluded.assigned_at`);
  // A restore counts from now: the "New requirement" notice keys on assigned_at, so an item needed again (and still
  // not done) is announced again. The audit log keeps when it was first assigned.
  const archive = db.prepare(`UPDATE assignments SET status = 'archived', archived_at = ?, reason = ? WHERE pilot_id = ? AND item_id = ?`);
  for (const c of changes) {
    if (c.change === 'archived') archive.run(now, reason, pilotId, c.itemId);
    else upsert.run(pilotId, c.itemId, now, reason);
  }
  return changes;
}

export function syncAllPilots(db: DB, reason: string): Map<number, SyncChange[]> {
  const pilots = db.prepare(`SELECT id FROM pilots WHERE status = 'active'`).all() as { id: number }[];
  const out = new Map<number, SyncChange[]>();
  for (const p of pilots) { const c = applySync(db, p.id, reason); if (c.length) out.set(p.id, c); }
  return out;
}

// ---------- What a tag switch does, before and after saving ----------

export type Holds = 'current' | 'due' | 'expired' | 'pending' | 'na' | 'none';
export interface SwitchPreview {
  positionsBefore: string[]; positionsAfter: string[];
  /** Extras (Medevac, Right seat, other independent tags that are not an aircraft or seat) added and removed. */
  extrasAdded: string[]; extrasRemoved: string[];
  stays: { count: number; current: number; attention: number };
  added: { itemId: number; itemName: string; change: 'assigned' | 'restored'; holds: Holds; expiresOn: string | null }[];
  archived: { itemId: number; itemName: string; hasRecord: boolean }[];
  waiting: WaitingItem[];
  /** "Tags changed: BE20 Captain to C550 F/O", stored on the assignments a save touches. */
  reason: string;
}

const holdsOf = (i: BinderItem): Holds => i.status === 'na' ? 'na' : i.status === 'pending' ? 'pending' : i.status === 'expired' ? 'expired'
  : /^due/.test(i.status) ? 'due' : isDone(i) ? 'current' : 'none';

export function positionNames(g: TagGraph, tagIds: number[]) {
  return positionsOf(g, effectiveTags(g, tagIds)).map((t) => t.name).sort();
}
function extrasOf(g: TagGraph, tagIds: number[]) {
  return tagIds.map((id) => g.tags.get(id)).filter((t) => t && t.kind === 'independent' && t.category !== 'Aircraft' && t.category !== 'Seat').map((t) => t!.name).sort();
}
export function switchText(g: TagGraph, before: number[], after: number[]) {
  const pb = positionNames(g, before), pa = positionNames(g, after);
  const eb = extrasOf(g, before), ea = extrasOf(g, after);
  const parts: string[] = [];
  if (pb.join() !== pa.join()) parts.push(`${pb.join(' + ') || 'no position'} to ${pa.join(' + ') || 'no position'}`);
  const add = ea.filter((x) => !eb.includes(x)), rem = eb.filter((x) => !ea.includes(x));
  if (add.length) parts.push(`${add.join(', ')} added`);
  if (rem.length) parts.push(`${rem.join(', ')} removed`);
  return `Tags changed${parts.length ? `: ${parts.join('; ')}` : ''}`;
}

/** What saving these tags would do to this pilot's binder, worked out by the real binder read: the change is applied
 *  inside a transaction, read, and rolled back, so the preview and the binder can never disagree. */
export function previewSwitch(db: DB, pilotId: number, tagIds: number[], onDate = today()): SwitchPreview {
  const g = loadTagGraph(db);
  const beforeTags = directTagIds(db, pilotId);
  const before = binderFor(db, pilotId, onDate);
  const wasActive = new Set(before.filter((i) => i.assignment === 'active').map((i) => i.itemId));
  const changes = previewSync(db, pilotId, tagIds);
  const ROLLBACK = new Error('rollback');
  let after: BinderItem[] = [];
  try {
    db.transaction(() => {
      db.prepare('DELETE FROM pilot_tags WHERE pilot_id = ?').run(pilotId);
      const ins = db.prepare('INSERT INTO pilot_tags (pilot_id, tag_id) VALUES (?, ?)');
      for (const t of new Set(tagIds)) ins.run(pilotId, t);
      applySync(db, pilotId, 'preview');
      after = binderFor(db, pilotId, onDate);
      throw ROLLBACK;
    })();
  } catch (e) { if (e !== ROLLBACK) throw e; }
  const byId = new Map(after.map((i) => [i.itemId, i]));
  const stayItems = after.filter((i) => i.assignment === 'active' && wasActive.has(i.itemId));
  const attention = stayItems.filter((i) => ['expired', 'due30', 'missing'].includes(i.status) || (i.status === 'confirm' && !i.record)).length;
  return {
    positionsBefore: positionNames(g, beforeTags), positionsAfter: positionNames(g, tagIds),
    extrasAdded: extrasOf(g, tagIds).filter((x) => !extrasOf(g, beforeTags).includes(x)),
    extrasRemoved: extrasOf(g, beforeTags).filter((x) => !extrasOf(g, tagIds).includes(x)),
    stays: { count: stayItems.length, current: stayItems.length - attention, attention },
    added: changes.filter((c) => c.change !== 'archived').map((c) => { const i = byId.get(c.itemId)!; return { itemId: c.itemId, itemName: c.itemName, change: c.change as 'assigned' | 'restored', holds: holdsOf(i), expiresOn: i.record?.expiresOn ?? null }; }),
    archived: changes.filter((c) => c.change === 'archived').map((c) => { const i = byId.get(c.itemId)!; return { itemId: c.itemId, itemName: c.itemName, hasRecord: !!i.record || i.pending > 0 }; }),
    waiting: waitingItems(db, pilotId, tagIds),
    reason: switchText(g, beforeTags, tagIds),
  };
}

/** How tags are stored: when the pilot holds seeded positions given directly ("C208B Captain"), the positions are
 *  turned back into loose parts if those combine into exactly the same positions (lib/tags.ts tagsForPositions), so a
 *  pilot back on one seat looks like everyone else. Aircraft or seat tags that make no position are kept as given. */
export function normaliseTags(db: DB, tagIds: number[]): number[] {
  const g = loadTagGraph(db);
  const given = [...new Set(tagIds)].filter((id) => g.tags.has(id));
  const isSeedPosition = (id: number) => POSITION_NAMES.has(g.tags.get(id)!.name);
  if (!given.some(isSeedPosition)) return given;
  const eff = effectiveTags(g, given);
  const positions = [...eff].filter(isSeedPosition);
  const parts = new Set(positions.flatMap((id) => g.comps.get(id) ?? []));
  const extras = given.filter((id) => !isSeedPosition(id) && !parts.has(id)).map((id) => g.tags.get(id)!.name);
  return tagsForPositions(db, positions.map((id) => g.tags.get(id)!.name), extras);
}
