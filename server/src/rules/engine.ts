import { ISODate, addMonthsClamped, ageOn, birthday, daysBetween, firstOfMonth, fmt } from './dates.js';

export type RuleKind = 'recurrent' | 'medical' | 'document' | 'initial' | 'evidence' | 'confirm';
export type LicenceType = 'ATPL' | 'CPL' | 'MPL' | 'PPL';

export interface ItemRule { rule: RuleKind; months?: number | null; strict?: boolean; params?: CycleParams | null }
/** A company validity rule (Admin tools, Validity rules). Without one, a recurrent item uses its months and strict
 *  flag with the renewal window in Settings and the 24-month lapse of TPM 2.8.4, which is the same as these:
 *  { n: months, unit: 'months', ends: strict ? 'same_day' : 'end_of_month', windowDays: null, lapseMonths: 24 }. */
export interface CycleParams {
  /** What the cycle counts from. Only the wording differs: the date entered is the completion or the issue date. */
  countsFrom?: 'completion' | 'issue';
  n: number; unit: 'months' | 'years' | 'days';
  /** end_of_month: valid to the end of the month, so it expires on the 1st of the next (TPM 2.8.1). same_day: to the day. */
  ends: 'end_of_month' | 'same_day';
  /** Early renewal keeps the anniversary within this many days before expiry. null: the window in Settings. 0: off. */
  windowDays: number | null;
  /** After a lapse of this many months the initial course is needed (TPM 2.8.4: 24). 0: off. */
  lapseMonths: number;
}
export interface PilotFacts { dob?: ISODate | null; licenceType: LicenceType; singlePilotPax: boolean; }
export interface Settings { renewalWindowDays: number; }

export interface ExpiryInput {
  item: ItemRule;
  pilot: PilotFacts;
  completedOn?: ISODate | null;          // course date, check date or medical exam date
  documentExpiry?: ISODate | null;       // the date printed on a passport, licence, etc.
  previousExpiry?: ISODate | null;       // the current approved record's expiry, for the renewal window
  settings: Settings;
}
export interface ExpiryResult { expiresOn: ISODate | null; steps: string[]; needsReview?: boolean; privateExpiresOn?: ISODate | null; }

export class RuleError extends Error {}

/**
 * Computes an expiry date and explains it. Sources:
 *  - Recurrent items: TPM 2.8.1 (valid to the 1st of the month after the cycle) and 2.8.2 (renewal within
 *    the window keeps the anniversary). "Strict" items (STRICT EXPIRE = Yes) expire on the same day N months on.
 *  - Medical: CAR 404.04 (6), (6.1), (6.2), (7), current to 2026-11-12.
 */
export function computeExpiry(input: ExpiryInput): ExpiryResult {
  const { item } = input;
  switch (item.rule) {
    case 'initial': return { expiresOn: null, steps: ['Initial only: does not expire.'] };
    case 'evidence': return { expiresOn: null, steps: ['Evidence only: kept on file, no expiry.'] };
    case 'confirm': return { expiresOn: null, needsReview: true, steps: ['The cycle for this item is still to be confirmed, so no expiry is set.'] };
    case 'document': {
      if (!input.documentExpiry) return { expiresOn: null, steps: ['No expiry printed on the document was entered.'], needsReview: true };
      return { expiresOn: input.documentExpiry, steps: [`Expiry taken from the document: ${fmt(input.documentExpiry)}.`] };
    }
    case 'recurrent': return recurrent(input);
    case 'medical': return medical(input);
  }
}

/** The cycle of a recurrent item: its company rule, or the one its months and strict flag stand for. */
export function cycleOf(item: ItemRule): CycleParams {
  if (item.params) return item.params;
  const months = item.months;
  if (!months || months < 1) throw new RuleError('A recurrent item needs a cycle in months.');
  return { n: months, unit: 'months', ends: item.strict ? 'same_day' : 'end_of_month', windowDays: null, lapseMonths: 24 };
}
const addDays = (d: ISODate, n: number): ISODate => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const cycleText = (c: CycleParams) => c.unit === 'days' ? `${c.n} days` : c.unit === 'years' ? `${c.n} ${c.n === 1 ? 'year' : 'years'}` : `${c.n} months`;
/** The date one cycle after d, before any end-of-month rounding. */
const plusCycle = (d: ISODate, c: CycleParams) => c.unit === 'days' ? addDays(d, c.n) : addMonthsClamped(d, c.unit === 'years' ? c.n * 12 : c.n);

function recurrent(input: ExpiryInput): ExpiryResult {
  const c = cycleOf(input.item);
  if (!c.n || c.n < 1) throw new RuleError('A recurrent item needs a cycle.');
  if (!input.completedOn) throw new RuleError(c.countsFrom === 'issue' ? 'The issue date is needed.' : 'A completion date is needed.');
  const done = input.completedOn;
  const steps = [`${c.countsFrom === 'issue' ? 'Issued' : 'Completed'} ${fmt(done)}; cycle ${cycleText(c)}${c.ends === 'same_day' ? ', strict' : ''}.`];
  const prev = input.previousExpiry;
  const window = c.windowDays ?? input.settings.renewalWindowDays;
  if (prev) {
    const before = daysBetween(done, prev);
    // TPM 2.8.4: training expired for 24 months or more is regained with the initial course, not the recurrent one.
    if (c.lapseMonths > 0 && addMonthsClamped(prev, c.lapseMonths) <= done) {
      steps.push(`The previous validity ended ${fmt(prev)}, ${c.lapseMonths} months or more before this completion: ${c.lapseMonths === 24 ? 'TPM 2.8.4 requires' : 'this rule requires'} the initial training course. Check the record is for initial training.`);
      return { ...restart(done, c, steps), needsReview: true };
    }
    // "Within 90 days prior to that date" (TPM 2.8.2, and 4.6 for a PPC or PCC). expires_on is the first day the
    // item is no longer valid, so training done on that day is already late and restarts the cycle.
    if (window > 0 && before >= 1 && before <= window) {
      const out = plusCycle(prev, c);
      steps.push(`Renewed ${before} days before the current expiry (${fmt(prev)}), inside the ${window}-day window, so the anniversary is kept (TPM 2.8.2).`);
      steps.push(`New expiry ${fmt(out)}.`);
      return { expiresOn: out, steps };
    }
    steps.push(before > window ? (c.windowDays === 0 ? 'This rule keeps no anniversary for early renewal, so the cycle restarts.' : `Renewed ${before} days early, outside the ${window}-day window, so the cycle restarts.`) : `Renewed on or after the previous expiry (${fmt(prev)}), so the cycle restarts.`);
  }
  return restart(done, c, steps);
}

function restart(done: ISODate, c: CycleParams, steps: string[]): ExpiryResult {
  if (c.ends === 'same_day') {
    const out = plusCycle(done, c);
    steps.push(`Strict: expires ${cycleText(c)} to the day, ${fmt(out)}.`);
    return { expiresOn: out, steps };
  }
  if (c.unit === 'days') {
    const out = firstOfMonth(addDays(done, c.n), 1);
    steps.push(`Valid to the end of the month ${cycleText(c)} after ${fmt(done)}: expires ${fmt(out)}.`);
    return { expiresOn: out, steps };
  }
  const months = c.unit === 'years' ? c.n * 12 : c.n;
  const out = firstOfMonth(done, months + 1);
  steps.push(`Valid to the 1st of month ${months + 1} after the month of completion (TPM 2.8.1): ${fmt(out)}.`);
  return { expiresOn: out, steps };
}

function medical(input: ExpiryInput): ExpiryResult {
  const { pilot } = input;
  const exam = input.completedOn;
  if (!exam) throw new RuleError('The medical exam date is needed.');
  if (!pilot.dob) throw new RuleError('The pilot\'s date of birth is needed for the medical rule. Add it to their profile.');
  const start = firstOfMonth(exam, 1);
  const age = ageOn(pilot.dob, exam);
  const steps = [`Exam ${fmt(exam)}, so validity counts from ${fmt(start)}, the first day of the next month (404.04(7)).`, `Age on the exam date: ${age}.`];
  const pplMonths = age < 40 ? 60 : 24;
  const privateEnd = firstOfMonth(start, pplMonths);
  if (pilot.licenceType === 'PPL') {
    steps.push(`Private pilot licence: ${pplMonths} months (404.04(6)), until ${fmt(privateEnd)}.`);
    return { expiresOn: privateEnd, privateExpiresOn: privateEnd, steps };
  }
  const reduced = age >= 60 || (age >= 40 && pilot.singlePilotPax);
  const months = reduced ? 6 : 12;
  steps.push(age >= 60 ? 'Age 60 or older: 6 months (404.04(6.2)(b)).'
    : reduced ? 'Age 40 or older on single-pilot flights with passengers: 6 months (404.04(6.2)(a)).'
    : 'Flying for hire or reward: 12 months (404.04(6.1)).');
  let end = firstOfMonth(start, months);
  if (!reduced) {
    // Conservative reading: once the pilot turns 60 (or 40 on single-pilot passenger flights) the 6-month limit
    // applies, so validity ends at the later of that birthday and the 6-month date, if that is sooner.
    const thresholds: [number, string][] = [[60, '60th']];
    if (pilot.singlePilotPax) thresholds.push([40, '40th']);
    for (const [n, label] of thresholds) {
      const b = birthday(pilot.dob, n);
      if (b > exam && b < end) {
        const six = firstOfMonth(start, 6);
        const cut = six > b ? six : b;
        if (cut < end) { end = cut; steps.push(`The ${label} birthday (${fmt(b)}) falls inside the period, so the 6-month limit applies from then: ${fmt(cut)}.`); }
      }
    }
  }
  steps.push(`Commercial privileges valid until ${fmt(end)}.`);
  steps.push(`Private pilot privileges continue until ${fmt(privateEnd)} (404.04(6.3)).`);
  return { expiresOn: end, privateExpiresOn: privateEnd, steps };
}

// 'na': marked not applicable for this one pilot by an admin (set in lib/binder.ts, never by the rules).
export type Status = 'expired' | 'due30' | 'due60' | 'due90' | 'current' | 'on_file' | 'confirm' | 'missing' | 'pending' | 'na';
export function statusFor(expiresOn: string | null, onDate: ISODate, rule: RuleKind): Status {
  if (rule === 'confirm') return 'confirm';
  if (!expiresOn) return 'on_file';
  const d = daysBetween(onDate, expiresOn);
  if (d <= 0) return 'expired';  // expires_on is the first day it is no longer valid (TPM 2.8.1 "valid to the 1st")
  if (d <= 30) return 'due30';
  if (d <= 60) return 'due60';
  if (d <= 90) return 'due90';
  return 'current';
}
// Decided with Flight Ops (Dec 2026): an item is valid up to and including the day before expires_on, and expired
// on expires_on itself. The binder, dashboard, crew currency and reminders all follow this one function.
