// The rest check on the pilots' schedule (lib/rotations.ts): are pilots given their days off under the CARs?
//
// The schedule has one code per day and no times, so only the rules counted in days can be checked:
//   Medevac (CARs Part VII Division IV), 700.119(1)(b): 3 days off in a row in every 17 days, so at most 14 days
//     of work between them. The office protects 3 days off before and after each medevac rotation (the grey days
//     on its spreadsheet).
//   Sked and charter (Division III), 700.29(1)(d) and (2): 120 hours off in a row with 5 local nights' rest in every
//     504 hours (21 days), so at most 16 days of work between them. The office protects 5 days off before and after
//     each sked rotation.
// Flight time, flight duty periods and the rest after each duty day are in hours: they can't be checked from here,
// and the page says so. The numbers are settings (RotationSettings.rest).
//
// A day off is a day with nothing on it or a code of kind "off" (protected days off, vacation, unavailable, not fit
// for duty). Every other code is work: rotations, standby, extra days, training, travel, ground and company work.
import type { DB } from '../db/db.js';
import { RULE_SETS, addDays, dayText, daysIn, getRotationSettings, type RotationSettings, type RuleSet } from './rotations.js';

export interface RestFinding {
  personId: number; name: string; rule: RuleSet;
  /** gap: too few days off around a rotation. window: too many days without the days off in a row. */
  kind: 'gap' | 'window';
  from: string; to: string;
  /** The day to show on the schedule. */
  day: string;
  /** The problem in a few words, without the name: the page lists the problems under each person. */
  title: string;
  /** What to do about it, in a few words. */
  fix: string;
  /** The whole explanation: what, why, how to fix. Shown when the problem is opened. */
  says: string; ref: string;
  /** A break that is too short can also make one long stretch of work. Then it is said once, here, with the short
   *  break: lengthening the break fixes both. */
  also?: string;
  stretch?: { from: string; to: string };
}
export interface ProtectedDay { personId: number; day: string; rule: RuleSet; conflict: boolean }
export interface RestAudit { findings: RestFinding[]; protected: ProtectedDay[]; notes: string[] }

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const shift = (month: string, n: number) => { const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const between = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

export const RULE_NAME: Record<RuleSet, string> = { medevac: 'medevac', sked: 'sked' };
/** Who the rule is for, in words anyone in the office reads the same way. */
const WHO: Record<RuleSet, string> = { medevac: 'Medevac pilots', sked: 'Sked and charter pilots' };
/** The CARs section the days off of a rule set come from. */
export function restRef(rule: RuleSet, r: { days: number; window: number }, part: 'gap' | 'window'): string {
  if (rule === 'sked') return part === 'gap' ? 'CARs 700.29' : 'CARs 700.29(1)(d)';
  if (part === 'gap') return 'CARs 700.119';
  return r.days === 3 && r.window === 17 ? 'CARs 700.119(1)(b)' : r.days === 4 && r.window === 19 ? 'CARs 700.119(1)(c)' : 'CARs 700.119(1)';
}

interface Block { start: string; end: string; first: string; last: string; rotation: boolean; rule: RuleSet }

/**
 * Checks the days off of everyone on the schedule. month: only what touches that month (the page); without it,
 * everything from `since` on (the dashboard).
 */
export function auditRest(db: DB, month?: string, s: RotationSettings = getRotationSettings(db), since?: string): RestAudit {
  const codes = new Map(s.codes.map((c) => [c.code.toUpperCase(), c]));
  const known = new Set((db.prepare('SELECT month FROM roster_months').all() as { month: string }[]).map((r) => r.month));
  const isKnown = (d: string) => known.has(d.slice(0, 7));
  // Two months either side of the one asked for: more than the longest window, so nothing near it is cut short.
  const lo = month ? `${shift(month, -2)}-01` : since ? addDays(since, -62) : '0000-00-00';
  const hi = month ? `${shift(month, 2)}-31` : '9999-12-31';
  const rows = db.prepare(`SELECT d.person_id, d.day, d.code, r.name, r.grp FROM roster_days d JOIN roster_people r ON r.id = d.person_id
    WHERE d.day BETWEEN ? AND ? ORDER BY d.person_id, d.day`).all(lo, hi) as { person_id: number; day: string; code: string; name: string; grp: string | null }[];

  const findings: RestFinding[] = []; const prot = new Map<string, ProtectedDay>(); const missing = new Set<string>();
  const byPerson = new Map<number, typeof rows>();
  for (const r of rows) { const l = byPerson.get(r.person_id); if (l) l.push(r); else byPerson.set(r.person_id, [r]); }

  for (const [personId, list] of byPerson) {
    const name = list[0].name;
    const fallback: RuleSet = /sked|sched|charter/i.test(list[0].grp ?? '') ? 'sked' : 'medevac';
    // Stretches of work: days in a row that are not days off.
    const work = new Set<string>(); const blocks: (Block & { rules: Set<RuleSet> })[] = [];
    for (const d of list) {
      const c = codes.get(d.code.toUpperCase());
      if (c?.kind === 'off' || !isKnown(d.day)) continue;
      work.add(d.day);
      let b = blocks.at(-1);
      if (!b || addDays(b.end, 1) !== d.day) { b = { start: d.day, end: d.day, first: d.code, last: d.code, rotation: false, rule: fallback, rules: new Set() }; blocks.push(b); }
      b.end = d.day; b.last = d.code;
      if (c?.kind === 'duty' || c?.kind === 'extends') b.rotation = true;
      if (c?.kind === 'duty') b.rules.add(c.rules ?? 'medevac');
    }
    // Mixed medevac and sked in one stretch: the stricter (sked).
    for (const b of blocks) b.rule = b.rules.has('sked') ? 'sked' : b.rules.has('medevac') ? 'medevac' : fallback;
    const need = (b: Block) => (b.rotation ? s.rest[b.rule].days : 0);

    // The protected days: before and after each rotation. One with work on it is a conflict.
    for (const b of blocks) {
      for (let i = 1; i <= need(b); i++) for (const day of [addDays(b.start, -i), addDays(b.end, i)]) {
        const k = `${personId}|${day}`; const was = prot.get(k);
        prot.set(k, { personId, day, rule: was?.rule === 'sked' ? 'sked' : b.rule, conflict: work.has(day) });
      }
    }

    // Too few days off between two stretches of work.
    const gaps: { f: RestFinding; want: number; what: string; more: string }[] = [];
    for (let i = 0; i + 1 < blocks.length; i++) {
      const a = blocks[i]; const b = blocks[i + 1];
      const want = Math.max(need(a), need(b));
      const gap = between(a.end, b.start) - 1;
      if (gap >= want) continue;
      let unknown = false;
      for (let d = addDays(a.end, 1); d < b.start; d = addDays(d, 1)) if (!isKnown(d)) { unknown = true; missing.add(d.slice(0, 7)); }
      if (unknown) continue;
      const rule = need(b) > need(a) ? b.rule : a.rule;
      const ref = restRef(rule, s.rest[rule], 'gap');
      // Plain words for someone who isn't a pilot: what happens, why it matters, what would fix it.
      const say = (code: string) => { const c = s.codes.find((x) => x.code.toUpperCase() === code.toUpperCase()); return c?.label ? `${c.label.toLowerCase()} (${c.code})` : code; };
      const off = gap === 0 ? 'no days off' : `only ${days(gap)} off`;
      const what = a.rotation && b.rotation ? `${name} has ${off} between one rotation ending ${dayText(a.end)} and the next starting ${dayText(b.start)}.`
        : a.rotation ? `${name} has ${say(b.first)} on ${dayText(b.start)}, ${gap === 0 ? 'the day right after' : `${off} after`} a rotation ending ${dayText(a.end)}.`
          : `${name} has ${say(a.last)} on ${dayText(a.end)}, ${gap === 0 ? 'the day right before' : `${off} before`} a rotation starting ${dayText(b.start)}.`;
      const more = want - gap === 1 ? '1 more day' : `${want - gap} more days`;
      const Off = gap === 0 ? 'No days off' : `Only ${days(gap)} off`;
      const title = a.rotation && b.rotation ? `${Off} between rotations` : a.rotation ? `${Off} after a rotation, before ${say(b.first)}` : `${Off} before a rotation, after ${say(a.last)}`;
      const f: RestFinding = { personId, name, rule, kind: 'gap', from: a.end, to: b.start, day: b.start, ref, title, fix: `Add ${more} off`, says: '' };
      gaps.push({ f, want, what: `${what} ${WHO[rule]} must get ${want} full days off in a row before and after every rotation, so they are rested.`, more });
      findings.push(f);
    }
    // A rotation at the edge of what is imported: the days off beyond it can't be counted yet.
    for (const b of blocks) for (let i = 1; i <= need(b); i++) for (const d of [addDays(b.start, -i), addDays(b.end, i)]) if (!isKnown(d)) missing.add(d.slice(0, 7));

    // Too long without a run of days off. "3 days off in a row in every 17 days" is read the way the schedule is
    // built: after days off, at most 14 days (17 less 3) until the next 3 days off in a row. (Sliding the 17 days
    // one day at a time would fail every 13-day rotation with its 3 days off on each side: 2 + 13 + 2.) So: work
    // joined by breaks shorter than the days off needed is one stretch, and a stretch can't be longer than the
    // window less the days off. A stretch cut by a month that isn't imported is counted as far as it is known.
    for (const rule of RULE_SETS) {
      const { days: n, window: w } = s.rest[rule];
      const ref = restRef(rule, s.rest[rule], 'window');
      const stretches: { start: string; end: string; rotation: boolean; sked: boolean }[] = [];
      for (const b of blocks) {
        const t = stretches.at(-1);
        if (t && between(t.end, b.start) - 1 < n) { t.end = b.end; t.rotation ||= b.rotation; t.sked ||= b.rotation && b.rule === 'sked'; }
        else stretches.push({ start: b.start, end: b.end, rotation: b.rotation, sked: b.rotation && b.rule === 'sked' });
      }
      for (const t of stretches) {
        const len = between(t.start, t.end) + 1;
        if (!t.rotation || (t.sked ? 'sked' : 'medevac') !== rule || len <= w - n) continue;
        let day = addDays(t.start, w - n);
        while (!work.has(day) && day < t.end) day = addDays(day, 1);
        // Made by breaks that are too short, and gone once they are long enough? Then it is said with those breaks,
        // not as a second problem: one thing to fix.
        const inside = gaps.filter((g) => g.want >= n && g.f.from >= t.start && g.f.to <= t.end);
        const cuts = [t.start, ...inside.flatMap((g) => [g.f.from, g.f.to]), t.end];
        let fixed = inside.length > 0;
        for (let i = 0; i < cuts.length; i += 2) if (between(cuts[i], cuts[i + 1]) + 1 > w - n) fixed = false;
        if (fixed) {
          for (const g of inside) {
            g.f.stretch = { from: t.start, to: t.end };
            g.f.also = `Makes ${len} days without ${n} days off in a row`;
            g.what += ` Because this break is too short, ${name} also works ${len} days, ${dayText(t.start)} to ${dayText(t.end)}, without ${n} days off in a row: the most allowed is ${w - n}.`;
          }
          continue;
        }
        findings.push({ personId, name, rule, kind: 'window', from: t.start, to: t.end, day, ref,
          title: `${len} days without ${n} days off in a row`, fix: `Give ${n} days off in a row, starting ${dayText(day)} or sooner`,
          says: `${name} works ${len} days, ${dayText(t.start)} to ${dayText(t.end)}, without ${n} days off in a row. ${WHO[rule]} can work at most ${w - n} days before they must get ${n} days off in a row, so they are rested. To fix it, give ${name} ${n} days off in a row, starting on ${dayText(day)} at the latest.` });
      }
    }
    for (const g of gaps) g.f.says = `${g.what} To fix it, add ${g.more} off between them${g.f.stretch ? ': that fixes both' : ''}.`;
  }

  const first = month ? `${month}-01` : since ?? '0000-00-00';
  const last = month ? `${month}-${String(daysIn(month)).padStart(2, '0')}` : '9999-12-31';
  const notes = [...missing].filter((m) => !month || m === shift(month, -1) || m === shift(month, 1)).sort()
    .map((m) => `${monthName(m)} isn't imported yet, so days off running into it can't be checked.`);
  return {
    findings: findings.filter((f) => (f.stretch?.to ?? f.to) >= first && (f.stretch?.from ?? f.from) <= last).sort((a, b) => a.from.localeCompare(b.from) || a.name.localeCompare(b.name)),
    protected: [...prot.values()].filter((p) => p.day >= first && p.day <= last),
    notes,
  };
}

/** For the dashboard: rest problems on the schedule from today to the end of its look-ahead (as for the flights). */
export function restToCheck(db: DB, on: string): number {
  const s = getRotationSettings(db);
  const until = addDays(on, s.lookAheadDays);
  return auditRest(db, undefined, s, on).findings.filter((f) => (f.stretch?.from ?? f.from) <= until).length;
}
