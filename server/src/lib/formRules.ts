// The rules a filled check form must meet before it can be signed and sent for approval. One copy of this code runs
// in two places: on the tablet, where Validate outlines each box that is wrong and says why, and on the server,
// which checks the same answers again when the form is signed and has the final say. It imports nothing, so the web
// app can use this very file (web/src/admin/FormPage.tsx) and the two can never disagree.
//
// What an admin can ask of a box (set on the form template, per field):
// - required: it must be filled in (a tick box: ticked).
// - format: a ready-made pattern (licence number, registration, initials, S or U, a grade 1 to 4, a number), or
//   pattern + patternHint for anything else.
// - notFuture: a date that cannot be after today.
// - after: a date that must come after another date on the form ("Valid to" after the date of the check).
// - requiredIf: needed only when another box is filled in, ticked or has a given answer ("a U mark needs a comment").
// - group: tick boxes that go together. pick 'one' = exactly one (Passed or Failed), 'max1' = at most one
//   (PA, NPA or Circling), 'min1' = at least one. With when, the group counts only when that box is filled in.
//
// Dates are kept as YYYY-MM-DD. On the page they are typed the way the form prints them (dd/mm/yy), see parseDate.
// A form that prints a date as three separate blanks ("____ - ____ - ____ (dd/mm/yr)") has a box for each: the
// date's own box is its Day (datePart 'day'), and a Month box and a Year box show their part of the same answer
// (partOf: the Day box). The answer is one date, kept on the Day box; until all three are typed it is kept as typed
// so far ("07/12/"), and Validate asks for the rest.

export type FieldType = 'text' | 'textarea' | 'date' | 'select' | 'grade' | 'checkbox' | 'signature';
export type GroupPick = 'one' | 'max1' | 'min1';
export type DateStyle = 'dd/mm/yy' | 'dd/mm/yyyy' | 'long';
export type DatePart = 'day' | 'month' | 'year';
export const DATE_PARTS: DatePart[] = ['day', 'month', 'year'];
export interface RuleField {
  key: string; label: string; type: FieldType; required?: boolean; options?: string[];
  format?: FormatName; pattern?: string; patternHint?: string; notFuture?: boolean; after?: string;
  requiredIf?: { key: string; is?: string }; group?: { name: string; pick: GroupPick; when?: string };
  dateStyle?: DateStyle;
  /** A date printed as three blanks: which one this box is, and (Month and Year) the Day box whose date it shows. */
  datePart?: DatePart; partOf?: string;
  /** A radio button of the PDF: the choice it stands for ("Pass" of a Pass / Fail pair). */
  pdfOption?: string;
}
export interface Problem { key: string; message: string }

// Office boxes ("Date entered in PTR", "Initials"): left empty on the tablet and filled in by whoever approves the
// form in the approval queue. They are kept as one step past the last possible sign-off step (steps are 0 to 4), so
// every screen that shows a step's boxes leaves them out, or shows them greyed out, without knowing about them.
export const OFFICE_STEP = 5;
export const isOffice = (f: { step?: number }) => f.step === OFFICE_STEP;
/** Initials from a name: "Taiyo Kinemura" gives TK, "Mary-Jo O'Neil" gives MJO (at most 4 letters). */
export const initialsOf = (name: string) => (name.match(/\p{L}+/gu) ?? []).map((w) => w[0].toUpperCase()).join('').slice(0, 4);

export const FORMATS = {
  licence: { label: 'Licence number', re: '^(?=.*\\d)[A-Za-z0-9][A-Za-z0-9 -]{3,18}[A-Za-z0-9]$', hint: 'letters and numbers, e.g. ATPL-A 501234' },
  registration: { label: 'Aircraft registration', re: '^[Cc]-?[A-Za-z]{4}$', hint: 'C-XXXX, e.g. C-GMSA' },
  initials: { label: 'Initials', re: '^[A-Za-z]{2,4}$', hint: '2 to 4 letters' },
  su: { label: 'S or U', re: '^[SsUu]$', hint: 'S (satisfactory) or U (unsatisfactory)' },
  grade4: { label: 'Grade 1 to 4', re: '^[1-4]$', hint: 'a grade from 1 to 4' },
  number: { label: 'Number', re: '^\\d+(\\.\\d+)?$', hint: 'a number, e.g. 1.5' },
} as const;
export type FormatName = keyof typeof FORMATS;
export const FORMAT_NAMES = Object.keys(FORMATS) as FormatName[];

const GRADES = ['1 – Unsatisfactory', '2 – Below standard', '3 – Standard', '4 – Above standard'];
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (y: number, m: number, d: number) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };
const pad = (n: number) => String(n).padStart(2, '0');

/** A date as typed on a form: dd/mm/yy, dd/mm/yyyy (or with dots or dashes), or YYYY-MM-DD. Day first, as on
 *  Canadian forms; bare digits (041226) work too, for a number keypad. A two-digit year is this century unless that puts it more than 20 years ahead. Null if it is not
 *  a real calendar date. */
export function parseDate(s: string, today = new Date().toISOString().slice(0, 10)): string | null {
  const t = s.trim();
  if (ISO.test(t)) return realDate(+t.slice(0, 4), +t.slice(5, 7), +t.slice(8, 10)) ? t : null;
  // Typed with separators (04/12/26), or as bare digits on a number keypad (041226, 04122026).
  const m = /^(\d{1,2})[/.\-\s](\d{1,2})[/.\-\s](\d{2}|\d{4})$/.exec(t) ?? /^(\d{2})(\d{2})(\d{2}|\d{4})$/.exec(t);
  if (!m) return null;
  let y = +m[3];
  if (m[3].length === 2) { const c = +today.slice(0, 2) * 100; y = c + y > +today.slice(0, 4) + 20 ? c - 100 + y : c + y; }
  const d = +m[1], mo = +m[2];
  return realDate(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A YYYY-MM-DD date the way the form prints it. */
export function formatDate(iso: string, style: DateStyle = 'long'): string {
  if (!ISO.test(iso)) return iso;
  const [y, m, d] = [iso.slice(0, 4), iso.slice(5, 7), iso.slice(8, 10)];
  return style === 'dd/mm/yy' ? `${d}/${m}/${y.slice(2)}` : style === 'dd/mm/yyyy' ? `${d}/${m}/${y}` : `${MONTHS[+m - 1]} ${+d}, ${y}`;
}

/** One part of a date answer, as its own box shows it: from a full date, in the form's style (the year in two
 *  digits unless the form prints dd/mm/yyyy); from a date still being typed box by box ("07/12/"), what was typed
 *  in that box. */
export function datePartText(v: unknown, part: DatePart, style?: DateStyle): string {
  const s = String(v ?? '');
  if (ISO.test(s)) return part === 'day' ? s.slice(8, 10) : part === 'month' ? s.slice(5, 7) : style === 'dd/mm/yyyy' || style === 'long' ? s.slice(0, 4) : s.slice(2, 4);
  const bits = s.split('/');
  return bits.length === 3 ? bits[DATE_PARTS.indexOf(part)].trim() : part === 'day' ? s : '';
}
/** The date answer once one of its boxes is typed in: a full date (YYYY-MM-DD) when the day, month and year make a
 *  real one, otherwise what is typed so far, day/month/year, for Validate to point at. Empty when all three are. */
export function withDatePart(v: unknown, part: DatePart, text: string, style?: DateStyle, today?: string): string {
  const bits = DATE_PARTS.map((p) => datePartText(v, p, style));
  bits[DATE_PARTS.indexOf(part)] = text.replace(/\D/g, '').slice(0, part === 'year' ? 4 : 2);
  if (bits.every((b) => !b)) return '';
  const typed = bits.join('/');
  return bits.every(Boolean) ? parseDate(typed, today) ?? typed : typed;
}
/** The fillable box of a date's Month or Year in a form downloaded to fill in offline (its Day is the date's own). */
export const partName = (dayKey: string, part: DatePart) => (part === 'day' ? dayKey : `${dayKey}__${part}`);
/** The Day box a Month or Year box belongs to (a box that is not part of a date is its own). */
export const dateOwner = <F extends RuleField>(fields: F[], f: F): F => (f.partOf ? fields.find((x) => x.key === f.partOf) ?? f : f);

const filled = (v: unknown) => (typeof v === 'boolean' ? v : v != null && String(v).trim() !== '');
const same = (a: unknown, b: string) => String(a ?? '').trim().toLowerCase() === b.trim().toLowerCase();
const regexOf = (f: RuleField): { re: RegExp; hint: string } | null => {
  if (f.format && FORMATS[f.format]) return { re: new RegExp(FORMATS[f.format].re), hint: FORMATS[f.format].hint };
  if (f.pattern) { try { return { re: new RegExp(f.pattern), hint: f.patternHint || 'the format this form asks for' }; } catch { return null; } }
  return null;
};
/** Words for a list of boxes: "Passed or Failed", "PA, NPA or Circling". */
const orList = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);

/** Every problem with the answers, in the order the boxes are listed, each tied to the box to outline. Signature
 *  boxes are left to the caller (they are drawn, not typed). Rules that name a box not in `fields` are skipped, so a
 *  sign-off step is checked only on the boxes that step fills in. */
export function checkAnswers(fields: RuleField[], data: Record<string, unknown>, o: { today?: string } = {}): Problem[] {
  const today = o.today ?? new Date().toISOString().slice(0, 10);
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const out: Problem[] = [];
  const push = (key: string, message: string) => out.push({ key, message });
  const seenGroups = new Set<string>();
  for (const f of fields) {
    if (f.partOf) continue; // the Month or Year of a date: checked with its Day box
    const v = data[f.key];
    const has = filled(v);
    const needed = f.required || (!!f.requiredIf && byKey.has(f.requiredIf.key) &&
      (f.requiredIf.is == null ? filled(data[f.requiredIf.key]) : same(data[f.requiredIf.key], f.requiredIf.is)));
    // A signature box on the page is signed (true) or left empty (false). One that says neither is a signature
    // taken on a pad beside the form, which the caller checks. With requiredIf it must be signed only then
    // ("sign the right-seat certification when Applicable is ticked").
    if (f.type === 'signature') {
      if (typeof v === 'boolean' && needed && !v) push(f.key, f.requiredIf && !f.required ? `${f.label}: sign it (needed when ${byKey.get(f.requiredIf.key)?.label ?? 'another box'} is ${f.requiredIf.is ?? 'filled in'})` : `${f.label}: sign it`);
      continue;
    }
    if (f.group) {
      if (seenGroups.has(f.group.name)) continue;
      seenGroups.add(f.group.name);
      const members = fields.filter((x) => x.group?.name === f.group!.name);
      const when = f.group.when;
      if (when && byKey.has(when) && !filled(data[when])) continue;
      const n = members.filter((x) => data[x.key] === true).length;
      const names = orList(members.map((x) => x.label));
      const pick = f.group.pick;
      if (pick === 'one' && n !== 1) push(f.key, n === 0 ? `Tick one of ${names}` : `Tick only one of ${names}`);
      if (pick === 'max1' && n > 1) push(f.key, `Tick only one of ${names}`);
      if (pick === 'min1' && n === 0) push(f.key, `Tick at least one of ${names}`);
      continue;
    }
    if (f.type === 'checkbox') {
      if (needed && v !== true) push(f.key, f.requiredIf && !f.required ? `${f.label} must be ticked when ${byKey.get(f.requiredIf.key)?.label ?? 'the box before it'} is filled in` : `${f.label} must be ticked`);
      continue;
    }
    if (!has) {
      if (f.required) push(f.key, `${f.label} is required`);
      else if (needed) {
        const other = byKey.get(f.requiredIf!.key)?.label ?? 'another box';
        push(f.key, f.requiredIf!.is == null ? `${f.label} is needed when ${other} is filled in` : `${f.label} is needed when ${other} is ${f.requiredIf!.is}`);
      }
      continue;
    }
    const s = String(v).trim();
    if (f.type === 'date') {
      if (f.datePart && !ISO.test(s)) {
        const bits = DATE_PARTS.map((p) => datePartText(s, p));
        push(f.key, bits.every(Boolean) ? `${f.label}: ${bits.join('/')} is not a real date` : `${f.label}: fill in the ${orList(DATE_PARTS.filter((_, i) => !bits[i])).replace(' or ', ' and ')}`);
        continue;
      }
      if (!ISO.test(s) || !parseDate(s, today)) { push(f.key, `${f.label}: use ${f.dateStyle && f.dateStyle !== 'long' ? f.dateStyle : 'a date'}${f.dateStyle && f.dateStyle !== 'long' ? `, e.g. ${formatDate(today, f.dateStyle)}` : ''}`); continue; }
      if (f.notFuture && s > today) { push(f.key, `${f.label} cannot be in the future. Check the year.`); continue; }
      const a = f.after ? byKey.get(f.after) : undefined;
      if (a && ISO.test(String(data[a.key] ?? '')) && s <= String(data[a.key])) push(f.key, `${f.label} must be after ${a.label}`);
      continue;
    }
    if (f.type === 'select' && f.options && !f.options.includes(s)) { push(f.key, `${f.label} is not one of the choices`); continue; }
    if (f.type === 'grade' && !GRADES.includes(s)) { push(f.key, `${f.label} needs a grade`); continue; }
    const rx = regexOf(f);
    if (rx && !rx.re.test(s)) push(f.key, `${f.label}: use ${rx.hint}`);
  }
  return out;
}

// ---------- The form's own pass or fail ----------
export const PASS = /^(pass|passed|satisfactory|sat|competent|yes)\b/i;
export const FAIL = /^(fail|failed|not passed|unsatisfactory|unsat|not yet competent|nyc|no)\b/i;
/** The form's own result question: a choice with a pass and a fail option. */
export const resultField = <F extends RuleField>(fields: F[]) => fields.find((f) => f.type === 'select' && f.options?.some((o) => PASS.test(o)) && f.options.some((o) => FAIL.test(o)));
export const resultOf = (v: unknown): 'pass' | 'fail' | null => (typeof v !== 'string' || !v ? null : PASS.test(v) ? 'pass' : FAIL.test(v) ? 'fail' : null);
/** Or two tick boxes, "Passed" and "Failed", as on most official check forms (or a Pass / Fail pair of radio buttons). */
export function resultBoxes<F extends RuleField>(fields: F[]): { pass: F; fail: F } | null {
  const boxes = fields.filter((f) => f.type === 'checkbox');
  const pass = boxes.find((f) => /^\s*(pass|passed|competent|satisfactory)\s*$/i.test(f.pdfOption ?? f.label));
  const fail = boxes.find((f) => /^\s*(fail|failed|not passed|not competent|unsatisfactory|not yet competent)\s*$/i.test(f.pdfOption ?? f.label));
  if (pass && fail) return { pass, fail };
  // Otherwise by the box's own option, its label or its name in the PDF; the word may end a longer label
  // ("Competency check: Passed", "overall_result_fail"). A fail word is checked first: "not competent" is not a pass.
  const FAILW = /(^|[\s:_\-–(])(fail|failed|not passed|not competent|unsatisfactory|not yet competent|nyc)\s*\)?\s*$/i;
  const PASSW = /(^|[\s:_\-–(])(pass|passed|competent|satisfactory)\s*\)?\s*$/i;
  const says = (f: F, re: RegExp) => [f.pdfOption, f.label, (f as RuleField & { pdfName?: string }).pdfName].some((t) => t != null && re.test(t));
  const fails = boxes.filter((f) => says(f, FAILW));
  const passes = boxes.filter((f) => !fails.includes(f) && says(f, PASSW));
  // Exactly one of each, or it is not a result the app can read by itself (the examiner is asked instead).
  return passes.length === 1 && fails.length === 1 ? { pass: passes[0], fail: fails[0] } : null;
}
/** Whether the form asks pass or fail itself (so nobody is asked a second time). */
export const hasOwnResult = (fields: RuleField[]) => !!resultField(fields) || !!resultBoxes(fields);
/** The form's own answer to pass or fail; null when it has none or it is not answered (or both boxes are ticked). */
export function formResult(fields: RuleField[], data: Record<string, unknown>): 'pass' | 'fail' | null {
  const rf = resultField(fields);
  if (rf) return resultOf(data[rf.key]);
  const b = resultBoxes(fields);
  if (!b) return null;
  const p = data[b.pass.key] === true, f = data[b.fail.key] === true;
  return p === f ? null : p ? 'pass' : 'fail';
}

/** The rules a form has without anyone setting them: its own Passed and Failed boxes take exactly one tick. */
export function withImplicitRules<F extends RuleField>(fields: F[]): F[] {
  const b = resultBoxes(fields);
  // (Radio buttons come grouped as "at most one"; a result needs exactly one.)
  const loose = (f: RuleField) => !f.group || (f.pdfOption != null && f.group.pick === 'max1');
  if (!b || !loose(b.pass) || !loose(b.fail)) return fields;
  return fields.map((f) => (f === b.pass || f === b.fail ? { ...f, group: { name: 'result', pick: 'one' as const } } : f));
}

// ---------- How an answer sits in its box (the same on the screen and in the filed PDF) ----------
/** One text size for the whole form, from its usual one-line box height, so a mark in a taller row is not bigger
 *  than the rest; a box too short for it gets a smaller size. Short boxes (a mark, initials) are centred. Points. */
/** A grade as it is printed in its box: "b 3" is B3, "n/a" is N/A, "s" is S. Only in a box that checks its answer
 *  (S or U, 1 to 4, or the form's own rule), and only for an answer shaped like a grade; anything else as typed. */
export function tidyGrade(f: { type: FieldType; format?: string; pattern?: string }, v: string): string {
  if (f.type !== 'text' || !(f.format === 'su' || f.format === 'grade4' || f.pattern)) return v;
  const t = v.trim();
  if (/^[bB]\s*[1-4]?$/.test(t)) return t.replace(/\s+/g, '').toUpperCase();
  if (/^[nN]\s*\/?\s*[aA]$/.test(t)) return 'N/A';
  if (/^[sSuU1-4]$/.test(t)) return t.toUpperCase();
  return v;
}

export function boxText(fields: { type: FieldType; place?: { h: number; w: number } }[], f: { type: FieldType; place?: { h: number; w: number } }): { size: number; center: boolean; top: boolean } {
  const hs = fields.filter((x) => x.place && (x.type === 'text' || x.type === 'date')).map((x) => x.place!.h).sort((a, b) => a - b);
  const usual = hs.length ? hs[Math.floor(hs.length / 2)] : 14;
  const base = Math.max(6, Math.min(10, usual * 0.8));
  const h = f.place?.h ?? usual, w = f.place?.w ?? 200;
  const size = f.type === 'textarea' ? Math.min(9, base) : Math.max(5, Math.min(base, h * 0.85));
  // A one-line box much taller than its text (it spans a two-line row) takes the answer on its top line, level
  // with the row's label, instead of across the rule in its middle.
  return { size: Math.round(size * 10) / 10, center: f.type !== 'textarea' && w <= 60, top: f.type !== 'textarea' && h > size * 2.2 };
}
