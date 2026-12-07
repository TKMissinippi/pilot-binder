// The company's binder layout (Admin tools > Binder layout): the order of the sections, and of the items inside each
// section, the same for every pilot. Read by every list in binder order through SECTION_ORDER and ITEM_ORDER
// (lib/sections.ts). Only the order changes here: what each pilot needs, and their records, stay exactly as they are.
import type { DB } from '../db/db.js';
import { SECTION_ORDER, ITEM_ORDER } from './sections.js';

export interface LayoutItem { id: number; name: string; kind: string | null; pilots: number }
export interface LayoutSection { id: number; num: string; name: string; items: LayoutItem[] }
export interface Layout {
  sections: LayoutSection[];
  /** True once an admin has saved a layout; false while it is still the Training Master order. */
  custom: boolean;
  /** The last change, for the line under the title. */
  last: { at: string; by: string; action: string } | null;
  pilots: number;
}

export class LayoutError extends Error { constructor(message: string, public status = 400) { super(message); } }

/** Every section and its items in use, in binder order. Items switched off (no longer used) are not listed: they keep
 *  their place, and an item turned back on returns to it. */
export function readLayout(db: DB): Layout {
  const sections = db.prepare(`SELECT s.id, s.num, s.name FROM sections s ORDER BY ${SECTION_ORDER()}`).all() as { id: number; num: string; name: string }[];
  const items = db.prepare(`SELECT i.id, i.name, i.section_id, k.name AS kind,
      (SELECT COUNT(*) FROM assignments a JOIN pilots p ON p.id = a.pilot_id WHERE a.item_id = i.id AND a.status = 'active' AND p.status = 'active') AS pilots
    FROM training_items i JOIN sections s ON s.id = i.section_id LEFT JOIN item_kinds k ON k.id = i.kind_id
    WHERE i.active = 1 ORDER BY ${SECTION_ORDER()}, ${ITEM_ORDER()}`).all() as { id: number; name: string; section_id: number; kind: string | null; pilots: number }[];
  const custom = !!db.prepare('SELECT 1 FROM sections WHERE sort IS NOT NULL UNION ALL SELECT 1 FROM training_items WHERE sort IS NOT NULL LIMIT 1').get();
  const last = db.prepare("SELECT at, actor_label AS by, action FROM audit_log WHERE action IN ('binder.layout_changed', 'binder.layout_reset') ORDER BY id DESC LIMIT 1").get() as Layout['last'] | undefined;
  const pilots = (db.prepare("SELECT COUNT(*) n FROM pilots WHERE status = 'active'").get() as { n: number }).n;
  return {
    sections: sections.map((s) => ({ ...s, items: items.filter((i) => i.section_id === s.id).map(({ section_id: _, ...i }) => i) })),
    custom, last: last ?? null, pilots,
  };
}

export interface LayoutChange {
  /** Every section id, in the new order. */
  sections: number[];
  /** For each section id (as a string, JSON keys), the ids of its items in use, in the new order. */
  items: Record<string, number[]>;
}

/** What a save changed, in names, for the audit log: the section order before and after (when it moved), and each
 *  section whose items were put in a new order. */
export interface LayoutDiff {
  sectionOrder?: { before: string[]; after: string[] };
  itemOrder: { section: string; before: string[]; after: string[] }[];
}

const label = (s: { num: string; name: string }) => `${s.num} ${s.name}`;
const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Saves a new layout. The lists must name exactly the sections and the items in use as they are now: if someone
 *  added, moved or switched off an item meanwhile, nothing is saved and the screen reloads. */
export function saveLayout(db: DB, change: LayoutChange): LayoutDiff {
  const now = readLayout(db);
  const byId = new Map(now.sections.map((s) => [s.id, s]));
  if (change.sections.length !== now.sections.length || new Set(change.sections).size !== change.sections.length || change.sections.some((id) => !byId.has(id)))
    throw new LayoutError('The list of sections changed since this page was opened. Reload and try again.', 409);
  const diff: LayoutDiff = { itemOrder: [] };
  const beforeSections = now.sections.map((s) => s.id);
  if (!same(beforeSections, change.sections))
    diff.sectionOrder = { before: beforeSections.map((id) => label(byId.get(id)!)), after: change.sections.map((id) => label(byId.get(id)!)) };
  const newItems = new Map<number, number[]>();
  for (const s of now.sections) {
    const want = change.items[String(s.id)] ?? s.items.map((i) => i.id);
    const have = s.items.map((i) => i.id);
    if (want.length !== have.length || new Set(want).size !== want.length || want.some((id) => !have.includes(id)))
      throw new LayoutError(`The items in ${label(s)} changed since this page was opened. Reload and try again.`, 409);
    newItems.set(s.id, want);
    if (!same(have, want)) {
      const name = new Map(s.items.map((i) => [i.id, i.name]));
      diff.itemOrder.push({ section: label(s), before: have.map((id) => name.get(id)!), after: want.map((id) => name.get(id)!) });
    }
  }
  db.transaction(() => {
    const sec = db.prepare('UPDATE sections SET sort = ? WHERE id = ?');
    change.sections.forEach((id, n) => sec.run(n + 1, id));
    const item = db.prepare('UPDATE training_items SET sort = ? WHERE id = ?');
    for (const ids of newItems.values()) ids.forEach((id, n) => item.run(n + 1, id));
  })();
  return diff;
}

/** Back to the Training Master order: PTR number, then name. */
export function resetLayout(db: DB) {
  db.transaction(() => {
    db.prepare('UPDATE sections SET sort = NULL').run();
    db.prepare('UPDATE training_items SET sort = NULL').run();
  })();
}
