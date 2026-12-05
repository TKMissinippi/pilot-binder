// Tag-driven assignment. A pilot needs an item when their effective tags include ANY of its "any" tags and ALL of
// its "all" tags.
// sync() materialises that into the assignments table: new needs become active assignments, items no longer
// needed are archived (never deleted), and an item needed again is restored with its history intact.
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { effectiveTags, loadTagGraph, directTagIds } from './tags.js';

export interface SyncChange { itemId: number; itemName: string; change: 'assigned' | 'restored' | 'archived'; }

export function requiredItemIds(db: DB, pilotId: number, tagIdsOverride?: number[]): Set<number> {
  // Effective tags: what the pilot was given plus the positions those combine into (lib/tags.ts).
  const tagIds = effectiveTags(loadTagGraph(db), tagIdsOverride ?? directTagIds(db, pilotId));
  const items = db.prepare('SELECT id FROM training_items WHERE active = 1').all() as { id: number }[];
  const anyQ = db.prepare('SELECT tag_id FROM item_any_tags WHERE item_id = ?');
  const allQ = db.prepare('SELECT tag_id FROM item_all_tags WHERE item_id = ?');
  const out = new Set<number>();
  for (const { id } of items) {
    const any = (anyQ.all(id) as { tag_id: number }[]).map((r) => r.tag_id);
    const all = (allQ.all(id) as { tag_id: number }[]).map((r) => r.tag_id);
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
  const anyQ = db.prepare('SELECT tag_id FROM item_any_tags WHERE item_id = ?');
  const allQ = db.prepare('SELECT tag_id FROM item_all_tags WHERE item_id = ?');
  const name = (id: number) => g.tags.get(id)?.name ?? '?';
  const out: WaitingItem[] = [];
  for (const it of items) {
    if (need.has(it.id)) continue;
    const all = (allQ.all(it.id) as { tag_id: number }[]).map((r) => r.tag_id);
    if (!all.some((t) => held.has(t))) continue;
    const any = (anyQ.all(it.id) as { tag_id: number }[]).map((r) => r.tag_id);
    const parts: string[] = [];
    if (any.length && !any.some((t) => held.has(t))) parts.push(any.map(name).join(' or '));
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
