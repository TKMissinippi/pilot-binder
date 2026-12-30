// Rotations: the draft of a month. The planner (web: RotationEditor.tsx) works on a draft: the days that differ from
// the published schedule, kept here so the work survives closing the page and can be picked up by someone else in
// the office. Flights, reminders, the rest check and the dashboard read the published schedule only; publishing
// writes the draft's days into it in one go (routes/rotations.ts).
import type { DB } from '../db/db.js';
import { daysIn } from './rotations.js';

export interface DraftDay { personId: number; day: string; code: string | null }
export interface Draft { changes: DraftDay[]; at: string | null; by: string | null }

const bounds = (month: string) => [`${month}-01`, `${month}-${String(daysIn(month)).padStart(2, '0')}`] as const;

/** The draft of a month: null when there is none. */
export function loadDraft(db: DB, month: string): Draft | null {
  const m = db.prepare('SELECT m.draft_at, u.name AS by_name FROM roster_months m LEFT JOIN users u ON u.id = m.draft_by WHERE m.month = ?').get(month) as { draft_at: string | null; by_name: string | null } | undefined;
  if (!m?.draft_at) return null;
  const [first, last] = bounds(month);
  const changes = db.prepare('SELECT person_id AS personId, day, code FROM roster_draft_days WHERE day BETWEEN ? AND ? ORDER BY person_id, day').all(first, last) as DraftDay[];
  if (!changes.length) return null; // the only people it changed were taken off the month
  return { changes, at: m.draft_at, by: m.by_name };
}

/** Replaces the draft of a month with these days (only days of that month are kept). No days: the draft is gone. */
export function saveDraft(db: DB, month: string, changes: DraftDay[], by: number | null) {
  const [first, last] = bounds(month);
  const put = db.prepare('INSERT INTO roster_draft_days (person_id, day, code) VALUES (?, ?, ?) ON CONFLICT(person_id, day) DO UPDATE SET code = excluded.code');
  db.transaction(() => {
    db.prepare('DELETE FROM roster_draft_days WHERE day BETWEEN ? AND ?').run(first, last);
    for (const c of changes) if (c.day >= first && c.day <= last) put.run(c.personId, c.day, c.code);
    db.prepare('UPDATE roster_months SET draft_at = ?, draft_by = ? WHERE month = ?').run(changes.length ? new Date().toISOString() : null, changes.length ? by : null, month);
  })();
}

export function dropDraft(db: DB, month: string): number {
  const n = loadDraft(db, month)?.changes.length ?? 0;
  saveDraft(db, month, [], null);
  return n;
}

/** Someone taken off a month: their days in its draft go too. */
export function dropDraftOf(db: DB, month: string, personId: number) {
  const [first, last] = bounds(month);
  db.prepare('DELETE FROM roster_draft_days WHERE person_id = ? AND day BETWEEN ? AND ?').run(personId, first, last);
}
