// What kind of thing each training item is: a licence or permit, a medical, an identity or security document, an
// outside course certificate, company training, a check. Admins can add their own kinds (Admin tools, Licences,
// certificates and training). A kind is a label and a filter, and fills in defaults for a new item; it never changes
// who needs an item or how long it lasts.
import type { DB } from '../db/db.js';

export interface ItemKind {
  id: number; key: string | null; name: string; sort: number;
  personal: boolean | null; suppliedBy: 'pilot' | 'office' | null; rule: string | null; months: number | null; items: number;
}

export function listKinds(db: DB): ItemKind[] {
  return (db.prepare(`SELECT k.*, (SELECT COUNT(*) FROM training_items i WHERE i.kind_id = k.id) AS items FROM item_kinds k ORDER BY k.sort, k.name`).all() as any[])
    .map((k) => ({ id: k.id, key: k.key, name: k.name, sort: k.sort, personal: k.personal == null ? null : !!k.personal, suppliedBy: k.supplied_by, rule: k.rule, months: k.months, items: k.items }));
}

/** The kind an item most likely is, from what is already known about it. Used once for items that have none. */
export function guessKind(i: { name: string; rule: string; personal: boolean | number; sectionNum: string }): string {
  const n = i.name.toLowerCase();
  if (i.rule === 'medical') return 'medical';
  if (/criminal record|child abuse|vulnerable sector|passport|driver.?s licence|driver.?s license|security clearance|transportation security/.test(n)) return 'identity';
  if (i.sectionNum === '25' && i.personal) return 'identity';
  if (/licen[cs]e|permit|rating|\bavop\b/.test(n)) return 'licence';
  if (i.rule === 'evidence') return 'other';
  if (/\bppc\b|\bpcc\b|flight training|line indoc|right seat conversion|pilot proficiency|line check/.test(n)) return 'check';
  // Courses taken outside the company, where the pilot sends in the certificate. Company courses that end in a
  // certificate ("BE20 MEL course certificate") stay company training.
  if (/fly garmin|trainingport|wallet card|heavy lifting|work place – ywg|cpr|first aid|dangerous goods certificate/.test(n)) return 'course';
  return 'company';
}

/** Gives every item without a kind its likely kind. Items that have one are left alone. */
export function fillKinds(db: DB): number {
  const rows = db.prepare('SELECT i.id, i.name, i.rule, i.personal, s.num FROM training_items i JOIN sections s ON s.id = i.section_id WHERE i.kind_id IS NULL').all() as { id: number; name: string; rule: string; personal: number; num: string }[];
  if (!rows.length) return 0;
  const byKey = new Map((db.prepare('SELECT id, key FROM item_kinds WHERE key IS NOT NULL').all() as { id: number; key: string }[]).map((k) => [k.key, k.id]));
  const set = db.prepare('UPDATE training_items SET kind_id = ? WHERE id = ?');
  db.transaction(() => { for (const r of rows) set.run(byKey.get(guessKind({ name: r.name, rule: r.rule, personal: r.personal, sectionNum: r.num })) ?? null, r.id); })();
  return rows.length;
}
