// Validity rules (Admin tools, Validity rules): how long an item lasts. Fixed rules (medical, date on the document,
// initial only, kept on file, to be confirmed) and company rules an admin names and edits. Each item points at one;
// its rule, months and strict columns are kept in step so every other reader (binder status, the import, the
// recover screen) works unchanged. A company rule becomes engine parameters (rules/engine.ts CycleParams).
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import type { CycleParams, RuleKind } from '../rules/engine.js';

export type FixedRule = 'medical' | 'document' | 'initial' | 'evidence' | 'confirm';
export interface ValidityRule {
  id: number; name: string; fixed: FixedRule | null;
  countsFrom: 'completion' | 'issue'; n: number | null; unit: 'months' | 'years' | 'days' | null; ends: 'end_of_month' | 'same_day' | null;
  windowDays: number | null; lapseMonths: number;
  items: number; records: number; sentence: string;
  /** What an item's rule, months and strict columns become with this rule. */
  columns: { rule: RuleKind; months: number | null; strict: boolean };
}

const row = (r: any): Omit<ValidityRule, 'items' | 'records' | 'sentence' | 'columns'> => ({
  id: r.id, name: r.name, fixed: r.fixed, countsFrom: r.counts_from, n: r.n, unit: r.unit, ends: r.ends, windowDays: r.window_days, lapseMonths: r.lapse_months,
});

const FIXED_TEXT: Record<FixedRule, string> = {
  medical: 'Set by the exam date, the pilot’s age and licence (CAR 404.04). Fixed by regulation.',
  document: 'Expires on the date printed on the document.',
  initial: 'Done once. It does not expire.',
  evidence: 'Kept on file. It has no date.',
  confirm: 'The cycle is still to be confirmed, so no date is set.',
};

/** "12 months from completion, valid to the end of the month (expires on the 1st of month 13). Early renewal within
 *  90 days (Settings) keeps the anniversary. After 24 months lapsed, the initial course is needed." */
export function ruleSentence(r: Pick<ValidityRule, 'fixed' | 'countsFrom' | 'n' | 'unit' | 'ends' | 'windowDays' | 'lapseMonths'>, settingsWindow: number): string {
  if (r.fixed) return FIXED_TEXT[r.fixed];
  const cyc = r.unit === 'days' ? `${r.n} days` : r.unit === 'years' ? `${r.n} ${r.n === 1 ? 'year' : 'years'}` : `${r.n} months`;
  const months = r.unit === 'years' ? (r.n ?? 0) * 12 : r.n ?? 0;
  const end = r.ends === 'same_day' ? 'to the day' : r.unit === 'days' ? 'valid to the end of that month' : `valid to the end of the month (expires on the 1st of month ${months + 1})`;
  const w = r.windowDays ?? settingsWindow;
  const win = w > 0 ? `Early renewal within ${w} days${r.windowDays == null ? ' (the window in Settings)' : ''} keeps the anniversary.` : 'Early renewal restarts the cycle.';
  const lapse = r.lapseMonths > 0 ? ` After ${r.lapseMonths} months lapsed, the initial course is needed.` : '';
  return `${cyc} from ${r.countsFrom === 'issue' ? 'the issue date' : 'completion'}, ${end}. ${win}${lapse}`;
}

export function listRules(db: DB, settingsWindow: number): ValidityRule[] {
  const items = new Map((db.prepare('SELECT validity_rule_id id, COUNT(*) n FROM training_items WHERE validity_rule_id IS NOT NULL GROUP BY validity_rule_id').all() as { id: number; n: number }[]).map((r) => [r.id, r.n]));
  const recs = new Map((db.prepare("SELECT i.validity_rule_id id, COUNT(*) n FROM records r JOIN training_items i ON i.id = r.item_id WHERE r.status = 'approved' AND i.validity_rule_id IS NOT NULL GROUP BY i.validity_rule_id").all() as { id: number; n: number }[]).map((r) => [r.id, r.n]));
  return (db.prepare("SELECT * FROM validity_rules ORDER BY fixed IS NULL, CASE WHEN fixed IS NOT NULL THEN id END, CASE unit WHEN 'days' THEN 0 WHEN 'months' THEN 1 ELSE 2 END, n, ends, name").all() as any[]).map((r) => {
    const x = row(r);
    return { ...x, items: items.get(x.id) ?? 0, records: recs.get(x.id) ?? 0, sentence: ruleSentence(x, settingsWindow), columns: columnsFor(x) };
  });
}

export function getRule(db: DB, id: number) {
  const r = db.prepare('SELECT * FROM validity_rules WHERE id = ?').get(id);
  return r ? row(r) : null;
}

/** The engine parameters of a company rule (null for a fixed rule). */
export function paramsOf(r: Pick<ValidityRule, 'fixed' | 'countsFrom' | 'n' | 'unit' | 'ends' | 'windowDays' | 'lapseMonths'> | null): CycleParams | null {
  if (!r || r.fixed || !r.n || !r.unit || !r.ends) return null;
  return { countsFrom: r.countsFrom, n: r.n, unit: r.unit, ends: r.ends, windowDays: r.windowDays, lapseMonths: r.lapseMonths };
}

/** What an item's rule, months and strict columns say for this rule. */
export function columnsFor(r: Pick<ValidityRule, 'fixed' | 'n' | 'unit' | 'ends'>): { rule: RuleKind; months: number | null; strict: boolean } {
  if (r.fixed) return { rule: r.fixed, months: null, strict: false };
  const months = r.unit === 'years' ? r.n! * 12 : r.unit === 'days' ? Math.max(1, Math.round(r.n! / 30)) : r.n!;
  return { rule: 'recurrent', months, strict: r.ends === 'same_day' };
}

/** The rule that computes exactly what an item's rule, months and strict flag compute today, made if missing: the
 *  months in the item, the renewal window in Settings, the 24-month lapse (TPM 2.8.4). */
export function ruleForColumns(db: DB, c: { rule: RuleKind; months: number | null; strict: boolean | number }): number | null {
  if (c.rule !== 'recurrent') return (db.prepare('SELECT id FROM validity_rules WHERE fixed = ?').get(c.rule) as { id: number } | undefined)?.id ?? null;
  if (!c.months || c.months < 1) return null;
  const ends = c.strict ? 'same_day' : 'end_of_month';
  const ex = db.prepare("SELECT id FROM validity_rules WHERE fixed IS NULL AND counts_from = 'completion' AND n = ? AND unit = 'months' AND ends = ? AND window_days IS NULL AND lapse_months = 24 ORDER BY id LIMIT 1").get(c.months, ends) as { id: number } | undefined;
  if (ex) return ex.id;
  let name = c.strict ? `${c.months} months, to the day` : `${c.months} months, to the end of the month`;
  for (let k = 2; db.prepare('SELECT 1 FROM validity_rules WHERE name = ?').get(name); k++) name = `${name.replace(/ \(\d+\)$/, '')} (${k})`;
  return Number(db.prepare("INSERT INTO validity_rules (name, counts_from, n, unit, ends, window_days, lapse_months, created_at) VALUES (?, 'completion', ?, 'months', ?, NULL, 24, ?)")
    .run(name, c.months, ends, nowIso()).lastInsertRowid);
}

/** Points every item without a rule at the one that matches its columns. Items that have one are left alone. */
export function linkRules(db: DB): number {
  const rows = db.prepare('SELECT id, rule, months, strict FROM training_items WHERE validity_rule_id IS NULL').all() as { id: number; rule: RuleKind; months: number | null; strict: number }[];
  if (!rows.length) return 0;
  const set = db.prepare('UPDATE training_items SET validity_rule_id = ? WHERE id = ?');
  let n = 0;
  db.transaction(() => { for (const r of rows) { const id = ruleForColumns(db, r); if (id) { set.run(id, r.id); n++; } } })();
  return n;
}

/** Points an item at a rule and brings its rule, months and strict columns in step. */
export function setItemRule(db: DB, itemId: number, ruleId: number) {
  const r = getRule(db, ruleId);
  if (!r) throw new Error('No such validity rule');
  const c = columnsFor(r);
  db.prepare('UPDATE training_items SET validity_rule_id = ?, rule = ?, months = ?, strict = ? WHERE id = ?').run(ruleId, c.rule, c.months, +c.strict, itemId);
}

/** After a company rule changes, its items' columns follow it. */
export function syncItemsOfRule(db: DB, ruleId: number) {
  for (const { id } of db.prepare('SELECT id FROM training_items WHERE validity_rule_id = ?').all(ruleId) as { id: number }[]) setItemRule(db, id, ruleId);
}

/** The engine parameters for an item: its company rule's, or null (fixed rule, or none: the columns are used). */
export function itemParams(db: DB, itemId: number): CycleParams | null {
  const r = db.prepare('SELECT v.* FROM training_items i JOIN validity_rules v ON v.id = i.validity_rule_id WHERE i.id = ?').get(itemId);
  return r ? paramsOf(row(r)) : null;
}
