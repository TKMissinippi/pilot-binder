// Rotations and the flights booked for them (routes/rotations.ts), for the office only.
//
// The monthly pilots' schedule (an .xlsx, one row per person, one column per day, a duty code in each cell) is
// imported month by month. A rotation is a run of days in a row on duty codes ("JR3", "YTH", ...), with extra days
// and standby joined on ("EXT", "STBY"). For the people the office books flights for (the medevac captains, who live
// in larger cities), each rotation needs a flight in that lands in Winnipeg by 2:00 PM the day before it starts at
// 00:00, about ten hours to rest, and a flight home after its last day. Anything not booked is flagged.
//
// What is booked is kept apart from the schedule (rotation_bookings, matched on the rotation's first or last day),
// so importing a changed schedule never loses a booking: one whose rotation moved is listed to fix.
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import type { DB } from '../db/db.js';
import { normaliseWorkbook } from './importMaster.js';
import { parse, iso } from '../rules/dates.js';

// ---------- duty codes and settings ----------

/** The two sets of CARs fatigue rules: medevac (Part VII Division IV) and sked/charter (Division III). */
export const RULE_SETS = ['medevac', 'sked'] as const;
export type RuleSet = typeof RULE_SETS[number];

/** duty: a day of a rotation. extends: standby and extra days, a rotation too, on their own or joined to one.
 *  off: a day free from duty (protected days off, vacation, unavailable). other: its own thing, and not a day off.
 *  rules: for a duty code, the fatigue rules its rotations fall under. */
export const CodeSchema = z.object({
  code: z.string().trim().min(1, 'Every code needs a name.').max(12, 'A code can be 12 letters at most.'),
  label: z.string().trim().max(60).default(''),
  kind: z.enum(['duty', 'extends', 'off', 'other']),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().default(null),
  rules: z.enum(RULE_SETS).nullable().default(null),
});
export type DutyCode = z.infer<typeof CodeSchema>;

/** days: protected days off before and after a rotation, and the days off in a row needed in every `window` days. */
const RestRule = z.object({ days: z.number().int().min(1).max(14), window: z.number().int().min(7).max(45) })
  .refine((r) => r.days < r.window, { message: 'The days off have to fit in the window.' });
export const DEFAULT_REST = { medevac: { days: 3, window: 17 }, sked: { days: 5, window: 21 } };

export const RotationSettingsSchema = z.object({
  codes: z.array(CodeSchema).max(80),
  airport: z.string().regex(/^[A-Z]{3}$/, 'Use a 3-letter airport code.').default('YWG'),
  arriveBy: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('14:00'),
  lookAheadDays: z.number().int().min(3).max(60).default(14),
  /** The schedule's groups whose people the office flies in (new people in them start ticked). null: medevac captains. */
  flyGroups: z.array(z.string().trim().max(120)).max(40).nullable().default(null),
  /** Days off per rule set (lib/rotationRest.ts). Medevac: CARs 700.119(1)(b). Sked/charter: CARs 700.29(1)(d). */
  rest: z.object({ medevac: RestRule.default(DEFAULT_REST.medevac), sked: RestRule.default(DEFAULT_REST.sked) }).default(DEFAULT_REST),
  /** Reminders when a rotation's flight in or home isn't booked yet (lib/rotationReminders.ts), by email and in the
   *  app, the chosen days before it is needed. people: who hears; null is every admin (they book the flights). */
  reminders: z.object({
    on: z.boolean().default(true),
    days: z.array(z.number().int().min(0).max(60)).max(10).default([14, 7, 3, 1]).transform((d) => [...new Set(d)].sort((a, b) => b - a)),
    people: z.array(z.number().int().positive()).max(50).nullable().default(null),
  }).default({ on: true, days: [14, 7, 3, 1], people: null }),
  /** 2: training codes (TRN, PPC, GS) are done in Winnipeg, so they join a rotation and need a flight in.
   *  3: days off are their own kind, the legend's colour-only entries have codes, duty codes have a rule set. */
  /** Who sees each group of the published schedule in the PTR app (Taiyo, 16 Dec: "the schedule depending on the
   *  tag the employee has"). Keyed by the group's name in lower case; tag ids (jobs, aircraft, positions). A group
   *  with no tags here is seen by everyone, as before; people on a group always see it. */
  groupTags: z.record(z.string().max(120), z.array(z.number().int().positive()).max(40)).default({}),
  v: z.number().int().default(1),
});

/** Whether someone sees a group of the published schedule: they are on it, it is aimed at nobody in particular, or
 *  they hold one of the tags it is aimed at. */
export function seesGroup(s: Pick<RotationSettings, 'groupTags'>, group: string, onIt: boolean, tags: Set<number>): boolean {
  if (onIt) return true;
  const want = s.groupTags[group.trim().toLowerCase()] ?? [];
  return want.length === 0 || want.some((t) => tags.has(t));
}
export type RotationSettings = z.infer<typeof RotationSettingsSchema>;

// The legend of the December 2026 schedule. Three of its entries are a cell colour with no code in the spreadsheet
// (protected days off, unavailable, line indoc): they get a code here so they can be imported and picked.
export const DEFAULT_CODES: DutyCode[] = [
  { code: 'YTH', label: 'Thompson medevacs', kind: 'duty', color: '#00B050', rules: 'medevac' },
  { code: 'YTH2', label: 'Thompson 2nd medevacs', kind: 'duty', color: '#92D050', rules: 'medevac' },
  { code: 'JR3', label: 'The Pas medevacs', kind: 'duty', color: '#FFFF00', rules: 'medevac' },
  { code: 'JR3-2', label: 'The Pas 2nd crew', kind: 'duty', color: '#FF9933', rules: 'medevac' },
  { code: 'YNE', label: 'Norway House medevacs', kind: 'duty', color: '#FF0000', rules: 'medevac' },
  { code: 'YWG', label: 'Winnipeg extra medevac crew', kind: 'duty', color: '#8EA9DB', rules: 'medevac' },
  { code: 'YWG2', label: 'Winnipeg spare medevac crew', kind: 'duty', color: '#7030A0', rules: 'medevac' },
  { code: '550', label: 'Citation', kind: 'duty', color: '#FF6600', rules: 'medevac' },
  { code: 'Sched', label: 'Scheduled service', kind: 'duty', color: '#FFC000', rules: 'sked' },
  { code: 'EXT', label: 'Extra days', kind: 'extends', color: '#00FF00', rules: null },
  { code: 'STBY', label: 'Standby between protected days', kind: 'extends', color: '#F2F2F2', rules: null },
  { code: 'TRN', label: 'Training', kind: 'extends', color: '#00B0F0', rules: null },
  { code: 'PPC', label: 'Pilot proficiency check', kind: 'extends', color: '#00B0F0', rules: null },
  { code: 'GS', label: 'Ground school', kind: 'extends', color: '#00B0F0', rules: null },
  { code: 'OFF', label: 'Protected days off', kind: 'off', color: '#808080', rules: null },
  { code: 'VAC', label: 'Vacation / time off', kind: 'off', color: '#D9E2F3', rules: null },
  { code: 'UNAV', label: 'Unavailable', kind: 'off', color: '#000000', rules: null },
  { code: 'NFFD', label: 'Not fit for duty', kind: 'off', color: '#F4B083', rules: null },
  { code: 'INDOC', label: 'Line indoc', kind: 'other', color: '#CC3399', rules: null },
  { code: 'GND', label: 'Ground support / flight line', kind: 'other', color: '#C5E0B3', rules: null },
  { code: 'TVL', label: 'Travel to or from home', kind: 'off', color: '#808080', rules: null },
  { code: 'CRW', label: 'Company related work', kind: 'other', color: '#6600FF', rules: null },
];
const SETTINGS_V = 3;

/** A duty code always has a rule set (medevac unless said otherwise); nothing else has one. */
const withRules = (codes: DutyCode[]): DutyCode[] => codes.map((c) => ({ ...c, rules: c.kind === 'duty' ? c.rules ?? 'medevac' : null }));

export function getRotationSettings(db: DB): RotationSettings {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'rotations'").get() as { value: string } | undefined;
  const parsed = RotationSettingsSchema.safeParse(row ? JSON.parse(row.value) : { codes: DEFAULT_CODES });
  const s = parsed.success ? parsed.data : RotationSettingsSchema.parse({ codes: DEFAULT_CODES });
  // Settings saved before version 2 had training as "other": training is done in Winnipeg, so it needs a flight in
  // the day before like a rotation (Taiyo, 14 Dec: ground school on the 27th, the flight was asked for on the 28th).
  if (s.v < 2) s.codes = s.codes.map((c) => (['TRN', 'PPC', 'GS'].includes(c.code.toUpperCase()) && c.kind === 'other' ? { ...c, kind: 'extends' } : c));
  // Before version 3 (Taiyo, 14 Dec: "you're not adding in all the legends"): the legend's colour-only entries had no
  // code, days off were "other", and medevac and sked were not told apart. Every code of the legend is put back once.
  if (s.v < 3) {
    const def = new Map(DEFAULT_CODES.map((c) => [c.code.toUpperCase(), c]));
    s.codes = s.codes.map((c) => {
      const d = def.get(c.code.toUpperCase());
      if (!d) return c;
      return { ...c, kind: d.kind === 'off' && c.kind === 'other' ? 'off' : c.kind, color: c.color ?? d.color, rules: c.rules ?? (c.kind === 'duty' ? d.rules : null) };
    });
    const have = new Set(s.codes.map((c) => c.code.toUpperCase()));
    s.codes.push(...DEFAULT_CODES.filter((c) => !have.has(c.code.toUpperCase())));
  }
  return { ...s, codes: withRules(s.codes), v: SETTINGS_V };
}
export function saveRotationSettings(db: DB, s: RotationSettings) {
  const next = { ...RotationSettingsSchema.parse(s), v: SETTINGS_V };
  const seen = new Set<string>();
  next.codes = withRules(next.codes.filter((c) => { const k = c.code.toUpperCase(); if (seen.has(k)) return false; seen.add(k); return true; }));
  db.prepare("INSERT INTO settings (key, value) VALUES ('rotations', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
  return next;
}

/** Codes given another name in Settings: the days on the schedule, and in drafts, follow. */
export function renameCodes(db: DB, renames: { from: string; to: string }[]) {
  for (const table of ['roster_days', 'roster_draft_days']) {
    const set = db.prepare(`UPDATE ${table} SET code = ? WHERE code = ? COLLATE NOCASE`);
    // By way of a name nothing else has, so two codes can trade names.
    renames.forEach((r, i) => set.run(`\u0001${i}`, r.from));
    renames.forEach((r, i) => set.run(r.to, `\u0001${i}`));
  }
}

// ---------- dates ----------

const DAY = /^\d{4}-(0[1-9]|1[0-2])-\d{2}$/;
/** Most steps stay inside a month, where no calendar is needed: reading a year of schedule takes tens of thousands. */
export const addDays = (d: string, n: number) => {
  const to = Number(d.slice(8)) + n;
  if (n !== 0 && to >= 1 && to <= 28 && to - n >= 1 && to - n <= 28 && DAY.test(d)) return `${d.slice(0, 8)}${to < 10 ? '0' : ''}${to}`;
  const t = parse(d);
  t.setUTCDate(t.getUTCDate() + n); return iso(t);
};
/** A date as typed in a booking: one that exists, or the page could not be drawn with it. */
const calendarDay = (message: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, message).refine((d) => { try { parse(d); return true; } catch { return false; } }, { message });
const monthOf = (d: string) => d.slice(0, 7);
export const daysIn = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// ---------- reading the workbook ----------

export interface SheetPerson { name: string; group: string | null; days: Record<string, string> }
export interface ParsedSchedule { title: string | null; month: string; people: SheetPerson[]; groups: string[]; warnings: string[] }

/** One name however it was typed: spaces trimmed and single, any case. */
export const cleanName = (s: string) => s.replace(/\s+/g, ' ').trim();
export const nameKey = (s: string) => cleanName(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

function cellText(v: ExcelJS.CellValue): string {
  if (v == null) return '';
  if (v instanceof Date) return iso(v);
  if (typeof v === 'object') {
    if ('result' in v) return cellText((v as ExcelJS.CellFormulaValue).result as ExcelJS.CellValue);
    if ('richText' in v) return (v as ExcelJS.CellRichTextValue).richText.map((r) => r.text).join('');
    if ('text' in v) return String((v as { text: unknown }).text);
    return '';
  }
  return String(v);
}
function cellDate(v: ExcelJS.CellValue): string | null {
  if (v instanceof Date) return iso(v);
  if (v && typeof v === 'object' && 'result' in v) return cellDate((v as ExcelJS.CellFormulaValue).result as ExcelJS.CellValue);
  return null;
}

/** A cell's fill, to tell the legend's colours apart: "808080", or "theme1" for a theme colour. White and no fill: ''. */
function fillKey(c: ExcelJS.Cell): string {
  const f = c.fill;
  if (!f || f.type !== 'pattern' || f.pattern === 'none' || !f.fgColor) return '';
  const g = f.fgColor as { argb?: string; theme?: number; tint?: number; indexed?: number };
  const k = g.argb ? g.argb.slice(-6).toUpperCase() : g.theme != null ? `theme${g.theme}${g.tint ? `:${g.tint.toFixed(2)}` : ''}` : g.indexed != null ? `indexed${g.indexed}` : '';
  return k === 'FFFFFF' || k === 'theme0' ? '' : k;
}

// The legend entries that are a colour with no code, by what the legend calls them, and the fills the office's
// sheet uses for them when a sheet has no legend to read them from.
const COLOUR_ONLY: { code: string; label: RegExp; fills: string[] }[] = [
  { code: 'OFF', label: /protected/i, fills: ['808080'] },
  { code: 'UNAV', label: /unavailable/i, fills: ['000000', 'theme1'] },
  { code: 'INDOC', label: /indoc/i, fills: ['CC3399'] },
];
const labelKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Reads the first sheet that has a row of dates (or of day numbers 1, 2, 3 ... under a title naming the month). */
export async function parseSchedule(buf: Buffer, codes: DutyCode[]): Promise<ParsedSchedule> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await normaliseWorkbook(buf)) as any);
  const canon = new Map(codes.map((c) => [c.code.toUpperCase(), c.code]));
  for (const ws of wb.worksheets) {
    // The title: the first text in the top rows that names a month and a year.
    let title: string | null = null; let titleMonth: string | null = null;
    for (let r = 1; r <= Math.min(6, ws.rowCount) && !titleMonth; r++) {
      ws.getRow(r).eachCell((c) => {
        const t = cleanName(cellText(c.value));
        const m = t.toLowerCase().match(new RegExp(`(${MONTH_NAMES.join('|')})\\s+(\\d{4})`));
        if (m && !titleMonth) { title = t; titleMonth = `${m[2]}-${String(MONTH_NAMES.indexOf(m[1]) + 1).padStart(2, '0')}`; }
      });
    }
    // The header: the first row with at least 20 dates, or 20 day numbers counting up from 1.
    let header = 0; const cols = new Map<number, string>();
    for (let r = 1; r <= Math.min(15, ws.rowCount) && !header; r++) {
      const row = ws.getRow(r);
      const dates = new Map<number, string>(); const nums = new Map<number, number>();
      row.eachCell((c, i) => {
        const d = cellDate(c.value);
        if (d) dates.set(i, d);
        else if (typeof c.value === 'number' && Number.isInteger(c.value) && c.value >= 1 && c.value <= 31) nums.set(i, c.value);
      });
      if (dates.size >= 20) { header = r; for (const [i, d] of dates) cols.set(i, d); }
      else if (nums.size >= 20 && titleMonth) {
        header = r;
        for (const [i, n] of nums) if (n <= daysIn(titleMonth)) cols.set(i, `${titleMonth}-${String(n).padStart(2, '0')}`);
      }
    }
    if (!header) continue;
    // The month most of the dates are in (a sheet can show a day or two of the months either side).
    const tally = new Map<string, number>();
    for (const d of cols.values()) tally.set(monthOf(d), (tally.get(monthOf(d)) ?? 0) + 1);
    const month = [...tally].sort((a, b) => b[1] - a[1])[0][0];
    for (const [i, d] of [...cols]) if (monthOf(d) !== month) cols.delete(i);
    const nameCol = Math.max(1, Math.min(...cols.keys()) - 1);

    const warnings: string[] = []; const groups: string[] = [];
    const people = new Map<string, SheetPerson>();
    // Days with a fill colour and nothing typed: what they are is known once the key under the grid is read.
    const filled = new Map<string, Record<string, string>>();
    let group: string | null = null; let keyRow = 0;
    for (let r = header + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const name = cleanName(cellText(row.getCell(nameCol).value));
      const days: Record<string, string> = {}; const fills: Record<string, string> = {};
      for (const [i, d] of cols) {
        const cell = row.getCell(i);
        const raw = cleanName(cellText(cell.value));
        if (raw) days[d] = canon.get(raw.toUpperCase()) ?? raw.toUpperCase();
        else { const f = fillKey(cell); if (f) fills[d] = f; }
      }
      const any = Object.keys(days).length > 0;
      // The key under the grid (codes with no name beside them) ends the list of people.
      if (!name) { if (any) { keyRow = r; break; } continue; }
      if (!any && row.getCell(nameCol).font?.bold) { group = name; if (!groups.includes(name)) groups.push(name); continue; }
      const key = nameKey(name);
      const p = people.get(key) ?? { name, group, days: {} };
      for (const [d, c] of Object.entries(days)) {
        if (p.days[d] && p.days[d] !== c) warnings.push(`${name} has two codes on ${d} (${p.days[d]} and ${c}); kept ${p.days[d]}.`);
        else p.days[d] = c;
      }
      people.set(key, p);
      filled.set(key, { ...filled.get(key), ...fills });
    }
    // The key: a code, then "- what it means". An entry with no code is a colour only (protected days off,
    // unavailable, line indoc): its colour is on the cell where the code would be, or on the words themselves.
    const byFill = new Map<string, string>(); const inKey = new Set<string>();
    for (let r = keyRow; keyRow && r <= ws.rowCount; r++) {
      ws.getRow(r).eachCell((c, i) => {
        const t = cleanName(cellText(c.value));
        if (!t.startsWith('-') || i < 2 || cleanName(cellText(ws.getRow(r).getCell(i - 1).value))) return;
        const label = t.replace(/^-\s*/, '');
        const fill = fillKey(ws.getRow(r).getCell(i - 1)) || fillKey(c);
        if (!label || !fill) return;
        const code = codes.find((x) => x.label && labelKey(x.label) === labelKey(label))?.code ?? COLOUR_ONLY.find((x) => x.label.test(label))?.code;
        if (!code) { warnings.push(`The key has a colour for "${label}" with no code. Add a code called "${label}" in Settings, then import again to read those days.`); return; }
        byFill.set(fill, canon.get(code.toUpperCase()) ?? code);
        inKey.add(code.toUpperCase());
      });
    }
    for (const x of COLOUR_ONLY) if (!inKey.has(x.code)) for (const f of x.fills) if (!byFill.has(f)) byFill.set(f, canon.get(x.code) ?? x.code);
    for (const [key, fills] of filled) {
      const p = people.get(key)!;
      for (const [d, f] of Object.entries(fills)) { const c = byFill.get(f); if (c && !p.days[d]) p.days[d] = c; }
    }
    const usedGroups = groups.filter((g) => [...people.values()].some((p) => p.group === g));
    return { title, month, people: [...people.values()], groups: usedGroups, warnings };
  }
  throw new Error('No row of dates was found. The schedule needs a row with the dates of the month across it.');
}

// ---------- people ----------

export interface RosterPerson { id: number; name: string; pilotId: number | null; pilotName: string | null; homeAirport: string | null; booksFlights: boolean; group: string | null;
  /** The office's notes on the person, as short tags: preferences to remember when booking (Air Canada only). */
  tags: string[] }

export function loadPeople(db: DB): RosterPerson[] {
  return (db.prepare(`SELECT r.id, r.name, r.pilot_id, p.name AS pilot_name, r.home_airport, r.books_flights, r.grp, r.tags FROM roster_people r
    LEFT JOIN pilots p ON p.id = r.pilot_id ORDER BY r.name`).all() as any[])
    .map((r) => ({ id: r.id, name: r.name, pilotId: r.pilot_id, pilotName: r.pilot_name, homeAirport: r.home_airport, booksFlights: !!r.books_flights, group: r.grp, tags: JSON.parse(r.tags || '[]') as string[] }));
}

/** Medevac captains are the people the office books flights for (Taiyo, 14 Dec 2026). */
export const booksByDefault = (group: string | null, flyGroups: string[] | null = null) =>
  !!group && (flyGroups ? flyGroups.some((g) => g.toLowerCase() === group.toLowerCase()) : /captain/i.test(group) && /medevac/i.test(group));

/** The PTR person a name on the schedule most likely is: someone linked before, the same full name, or the only
 *  person whose first and last name (or, for one word, first or last name) match. */
export function matchPilot(db: DB, name: string): { pilotId: number | null; how: 'linked' | 'same' | 'guess' | 'none' } {
  const linked = db.prepare('SELECT pilot_id FROM roster_people WHERE name = ? COLLATE NOCASE').get(cleanName(name)) as { pilot_id: number | null } | undefined;
  if (linked?.pilot_id) return { pilotId: linked.pilot_id, how: 'linked' };
  const pilots = db.prepare("SELECT id, name FROM pilots WHERE status = 'active'").all() as { id: number; name: string }[];
  const k = nameKey(name);
  const same = pilots.filter((p) => nameKey(p.name) === k);
  if (same.length === 1) return { pilotId: same[0].id, how: 'same' };
  const words = k.split(' ');
  const fits = pilots.filter((p) => {
    const w = nameKey(p.name).split(' ');
    return words.length === 1 ? (w[0] === words[0] || w[w.length - 1] === words[0]) : (w[0] === words[0] && w[w.length - 1] === words[words.length - 1]);
  });
  return fits.length === 1 ? { pilotId: fits[0].id, how: 'guess' } : { pilotId: null, how: 'none' };
}

// ---------- previews ----------

const held = new Map<string, { parsed: ParsedSchedule; by: number; at: number; file: string }>();
export function holdSchedule(parsed: ParsedSchedule, by: number, file: string) {
  for (const [k, v] of held) if (Date.now() - v.at > 15 * 60_000) held.delete(k);
  const token = crypto.randomBytes(16).toString('hex');
  held.set(token, { parsed, by, at: Date.now(), file });
  return token;
}
export function takeSchedule(token: string, by: number) {
  const h = held.get(token);
  if (!h || h.by !== by || Date.now() - h.at > 15 * 60_000) return null;
  held.delete(token);
  return h;
}

/** The person already on an earlier schedule that a name on a new one means: the same name, or a short form that fits
 *  only one person ("Parker" on one month, "Parker Shang" on the next). Their home airport and fly-in choice carry over. */
export function findRosterPerson(db: DB, name: string): { id: number; name: string; pilot_id: number | null } | undefined {
  const exact = db.prepare('SELECT id, name, pilot_id FROM roster_people WHERE name = ? COLLATE NOCASE').get(cleanName(name)) as { id: number; name: string; pilot_id: number | null } | undefined;
  if (exact) return exact;
  const words = nameKey(name).split(' ');
  const all = db.prepare('SELECT id, name, pilot_id FROM roster_people').all() as { id: number; name: string; pilot_id: number | null }[];
  const fits = all.filter((r) => {
    const w = nameKey(r.name).split(' ');
    if (words.length === 1) return w.length > 1 && (w[0] === words[0] || w.at(-1) === words[0]);
    return w.length === 1 && (words[0] === w[0] || words.at(-1) === w[0]);
  });
  return fits.length === 1 ? fits[0] : undefined;
}

/** Saves one month: its days replace whatever that month held before. links: name on the sheet → PTR pilot (or null). */
export function applySchedule(db: DB, p: ParsedSchedule, file: string, by: number | null, links: Record<string, number | null>) {
  const now = new Date().toISOString();
  const getPerson = db.prepare('SELECT id, pilot_id FROM roster_people WHERE name = ? COLLATE NOCASE');
  const addPerson = db.prepare('INSERT INTO roster_people (name, pilot_id, books_flights, grp, created_at) VALUES (?, ?, ?, ?, ?)');
  const setPerson = db.prepare('UPDATE roster_people SET pilot_id = ?, grp = ? WHERE id = ?');
  const addDay = db.prepare('INSERT INTO roster_days (person_id, day, code) VALUES (?, ?, ?)');
  const flyGroups = getRotationSettings(db).flyGroups;
  return db.transaction(() => {
    const removed = db.prepare('DELETE FROM roster_days WHERE substr(day, 1, 7) = ?').run(p.month).changes;
    const order: { name: string; people: number[] }[] = [];
    let added = 0; let days = 0;
    for (const person of p.people) {
      const pilotId = Object.prototype.hasOwnProperty.call(links, person.name) ? links[person.name] : matchPilot(db, person.name).pilotId;
      let row = findRosterPerson(db, person.name) as { id: number; pilot_id: number | null; name?: string } | undefined;
      // A fuller name on the new sheet replaces the short one ("Parker" becomes "Parker Shang").
      if (row?.name && row.name.toLowerCase() !== person.name.toLowerCase() && person.name.split(' ').length > row.name.split(' ').length
        && !getPerson.get(person.name)) db.prepare('UPDATE roster_people SET name = ? WHERE id = ?').run(person.name, row.id);
      if (!row) { row = { id: Number(addPerson.run(person.name, pilotId, booksByDefault(person.group, flyGroups) ? 1 : 0, person.group, now).lastInsertRowid), pilot_id: pilotId }; added++; }
      else setPerson.run(pilotId, person.group, row.id);
      for (const [d, c] of Object.entries(person.days)) { addDay.run(row.id, d, c); days++; }
      const g = person.group ?? '';
      let o = order.find((x) => x.name === g);
      if (!o) { o = { name: g, people: [] }; order.push(o); }
      if (!o.people.includes(row.id)) o.people.push(row.id);
    }
    db.prepare(`INSERT INTO roster_months (month, title, groups, file, imported_by, imported_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(month) DO UPDATE SET title = excluded.title, groups = excluded.groups, file = excluded.file, imported_by = excluded.imported_by, imported_at = excluded.imported_at`)
      .run(p.month, p.title, JSON.stringify(order), file, by, now);
    return { month: p.month, people: p.people.length, newPeople: added, days, replacedDays: removed };
  })();
}

type MonthGroups = { name: string; people: number[] }[];
function monthGroups(db: DB, month: string): MonthGroups | null {
  const r = db.prepare('SELECT groups FROM roster_months WHERE month = ?').get(month) as { groups: string } | undefined;
  return r ? JSON.parse(r.groups) : null;
}
const saveGroups = (db: DB, month: string, groups: MonthGroups) => db.prepare('UPDATE roster_months SET groups = ? WHERE month = ?').run(JSON.stringify(groups), month);

/** Starts a month without a spreadsheet, with the same people and groups as the month before it (no days yet). */
export function startMonth(db: DB, month: string, by: number | null) {
  if (monthGroups(db, month)) return { month, people: 0, created: false };
  const prev = db.prepare('SELECT groups FROM roster_months WHERE month < ? ORDER BY month DESC LIMIT 1').get(month) as { groups: string } | undefined;
  const groups: MonthGroups = prev ? JSON.parse(prev.groups) : [];
  db.prepare('INSERT INTO roster_months (month, title, groups, file, imported_by, imported_at) VALUES (?, NULL, ?, NULL, ?, ?)').run(month, JSON.stringify(groups), by, new Date().toISOString());
  return { month, people: groups.reduce((n, g) => n + g.people.length, 0), created: true };
}

/** Adds someone to a month of the schedule (mid-month extra flying): a person already known keeps their settings. */
export function addToMonth(db: DB, month: string, name: string, group: string | null) {
  const groups = monthGroups(db, month);
  if (!groups) throw new Error('month');
  const clean = cleanName(name);
  let row = db.prepare('SELECT id, grp FROM roster_people WHERE name = ? COLLATE NOCASE').get(clean) as { id: number; grp: string | null } | undefined;
  const g = group ?? row?.grp ?? '';
  return db.transaction(() => {
    if (!row) {
      const { pilotId } = matchPilot(db, clean);
      const id = Number(db.prepare('INSERT INTO roster_people (name, pilot_id, books_flights, grp, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(clean, pilotId, booksByDefault(g || null, getRotationSettings(db).flyGroups) ? 1 : 0, g || null, new Date().toISOString()).lastInsertRowid);
      row = { id, grp: g || null };
    }
    for (const x of groups) x.people = x.people.filter((p) => p !== row!.id);
    let o = groups.find((x) => x.name.toLowerCase() === g.toLowerCase());
    if (!o) { o = { name: g, people: [] }; groups.push(o); }
    o.people.push(row.id);
    saveGroups(db, month, groups);
    return { id: row.id, name: clean };
  })();
}

/** Takes someone off one month: their days in it go, the person and their bookings stay. */
export function removeFromMonth(db: DB, month: string, personId: number) {
  const groups = monthGroups(db, month);
  if (!groups) return 0;
  return db.transaction(() => {
    for (const x of groups) x.people = x.people.filter((p) => p !== personId);
    saveGroups(db, month, groups.filter((x) => x.people.length || x.name));
    return db.prepare('DELETE FROM roster_days WHERE person_id = ? AND substr(day, 1, 7) = ?').run(personId, month).changes;
  })();
}

// ---------- rotations ----------

export interface Leg { flight: string; from: string; to: string; date: string; departs: string | null; arrives: string | null }
export interface Booking { id: number; personId: number; kind: 'in' | 'home'; day: string; status: 'booked' | 'not_needed'; legs: Leg[]; confirmation: string | null; note: string | null; updatedAt: string; updatedBy: string | null }
export type LegState = 'booked' | 'late' | 'not_needed' | 'missing' | 'unknown' | 'not_ours';
export interface LegCheck { state: LegState; needBy: string; says: string; booking: Booking | null }
export interface Rotation {
  personId: number; name: string; pilotId: number | null; group: string | null; homeAirport: string | null; booksFlights: boolean;
  start: string; end: string; codes: string[]; startsBefore: boolean; endsAfter: boolean;
  flyIn: LegCheck; flyHome: LegCheck;
}

const LEG = z.object({
  flight: z.string().trim().max(20).default(''),
  from: z.string().trim().toUpperCase().regex(/^([A-Z]{3})?$/, 'Use 3-letter airport codes.').default(''),
  to: z.string().trim().toUpperCase().regex(/^([A-Z]{3})?$/, 'Use 3-letter airport codes.').default(''),
  date: calendarDay('Choose the date of each flight.'),
  departs: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().default(null),
  arrives: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().default(null),
});
export const BookingBody = z.object({
  personId: z.number().int().positive(),
  kind: z.enum(['in', 'home']),
  day: calendarDay('That is not a real date.'),
  status: z.enum(['booked', 'not_needed']),
  legs: z.array(LEG).max(4).default([]),
  confirmation: z.string().trim().max(30).nullable().default(null).transform((v) => v || null),
  note: z.string().trim().max(300).nullable().default(null).transform((v) => v || null),
}).refine((b) => b.status !== 'booked' || b.legs.length > 0, { message: 'Add the flight.', path: ['legs'] });
export type BookingInput = z.infer<typeof BookingBody>;

export function loadBookings(db: DB): Booking[] {
  return (db.prepare(`SELECT b.*, u.name AS by_name FROM rotation_bookings b LEFT JOIN users u ON u.id = b.updated_by ORDER BY b.day`).all() as any[])
    .map((r) => ({ id: r.id, personId: r.person_id, kind: r.kind, day: r.day, status: r.status, legs: JSON.parse(r.legs), confirmation: r.confirmation, note: r.note, updatedAt: r.updated_at, updatedBy: r.by_name }));
}

export function saveBooking(db: DB, by: number | null, b: BookingInput) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO rotation_bookings (person_id, kind, day, status, legs, confirmation, note, created_by, created_at, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(person_id, kind, day) DO UPDATE SET status = excluded.status, legs = excluded.legs,
    confirmation = excluded.confirmation, note = excluded.note, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(b.personId, b.kind, b.day, b.status, JSON.stringify(b.status === 'booked' ? b.legs : []), b.confirmation, b.note, by, now, by, now);
}

/** "2:00 PM" from "14:00". */
export const clock = (t: string) => { const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const dayText = (d: string) => { const t = parse(d); return `${DOW[t.getUTCDay()]} ${MON[t.getUTCMonth()]} ${t.getUTCDate()}`; };

/** When the last flight lands: its date, plus a day when it lands earlier in the clock than it left (overnight). */
function landing(l: Leg): { day: string; time: string | null } {
  const next = l.departs && l.arrives && l.arrives < l.departs;
  return { day: next ? addDays(l.date, 1) : l.date, time: l.arrives };
}

export function checkIn(s: RotationSettings, start: string, b: Booking | undefined, ours: boolean, known: boolean): LegCheck {
  const needBy = addDays(start, -1);
  const by = `${clock(s.arriveBy)} ${dayText(needBy)}`;
  if (b?.status === 'not_needed') return { state: 'not_needed', needBy, says: b.note ? `Not needed: ${b.note}` : 'Not needed', booking: b };
  if (b?.status === 'booked' && b.legs.length) {
    const last = b.legs[b.legs.length - 1];
    const land = landing(last);
    const where = last.to && last.to !== s.airport ? ` Lands in ${last.to}, not ${s.airport}.` : '';
    if (land.day > needBy || (land.day === needBy && land.time && land.time > s.arriveBy))
      return { state: 'late', needBy, says: `Lands ${land.time ? `${clock(land.time)} ` : ''}${dayText(land.day)}, after ${by}.${where}`, booking: b };
    if (where) return { state: 'late', needBy, says: where.trim(), booking: b };
    return { state: 'booked', needBy, says: `${last.flight || 'Flight'} lands ${land.time ? `${clock(land.time)} ` : ''}${dayText(land.day)}`, booking: b };
  }
  if (!known) return { state: 'unknown', needBy, says: `Started before ${dayText(start)}: the month before isn't imported`, booking: null };
  if (!ours) return { state: 'not_ours', needBy, says: 'Not booked by the office', booking: null };
  return { state: 'missing', needBy, says: `Needs a flight to ${s.airport} landing by ${by}`, booking: null };
}

export function checkHome(s: RotationSettings, end: string, b: Booking | undefined, ours: boolean, known: boolean): LegCheck {
  const needBy = addDays(end, 1);
  if (b?.status === 'not_needed') return { state: 'not_needed', needBy, says: b.note ? `Not needed: ${b.note}` : 'Not needed', booking: b };
  if (b?.status === 'booked' && b.legs.length) {
    const first = b.legs[0];
    if (first.date <= end) return { state: 'late', needBy, says: `Leaves ${dayText(first.date)}, before the rotation ends (${dayText(end)}).`, booking: b };
    return { state: 'booked', needBy, says: `${first.flight || 'Flight'} leaves ${first.departs ? `${clock(first.departs)} ` : ''}${dayText(first.date)}`, booking: b };
  }
  if (!known) return { state: 'unknown', needBy, says: 'Runs into next month: check once its schedule is imported', booking: null };
  if (!ours) return { state: 'not_ours', needBy, says: 'Not booked by the office', booking: null };
  return { state: 'missing', needBy, says: `Needs a flight home on ${dayText(needBy)} or after`, booking: null };
}

/** Every rotation of every person, from all the imported months, with what is booked for it.
 *  since: only what ends on or after this day is wanted (older ones may be missing or cut short), so a page about this
 *  month doesn't read through the years before it. strays (bookings that fit no rotation) are always complete. */
export function loadRotations(db: DB, s = getRotationSettings(db), since?: string): { rotations: Rotation[]; strays: (Booking & { name: string })[]; months: string[] } {
  const kind = new Map(s.codes.map((c) => [c.code.toUpperCase(), c.kind]));
  const months = (db.prepare('SELECT month FROM roster_months ORDER BY month').all() as { month: string }[]).map((r) => r.month);
  const known = new Set(months);
  const people = new Map(loadPeople(db).map((p) => [p.id, p]));
  const onDuty = (code: string | null) => { const k = code ? kind.get(code.toUpperCase()) ?? 'other' : null; return k === 'duty' || k === 'extends'; };
  const read = db.prepare('SELECT person_id, day, code FROM roster_days WHERE day >= ? ORDER BY person_id, day');
  // From a month before; further back while someone is in the middle of a rotation on the first day read.
  let from = since ? addDays(since, -31) : '';
  let days = read.all(from) as { person_id: number; day: string; code: string }[];
  while (from && days.some((d) => d.day === from && onDuty(d.code))) { from = addDays(from, -62); days = read.all(from) as typeof days; }
  const bookings = loadBookings(db);
  const bookingFor = new Map(bookings.map((b) => [`${b.personId}|${b.kind}|${b.day}`, b]));
  const rotations: Rotation[] = [];
  let run: { personId: number; start: string; end: string; codes: string[]; duty: boolean } | null = null;
  const close = () => {
    if (!run || !run.duty) { run = null; return; }
    const p = people.get(run.personId)!;
    const startsBefore = !known.has(monthOf(addDays(run.start, -1)));
    const endsAfter = !known.has(monthOf(addDays(run.end, 1)));
    const bIn = bookingFor.get(`${p.id}|in|${run.start}`); const bHome = bookingFor.get(`${p.id}|home|${run.end}`);
    const local = !!p.homeAirport && p.homeAirport === s.airport;
    const ours = p.booksFlights && !local;
    rotations.push({ personId: p.id, name: p.name, pilotId: p.pilotId, group: p.group, homeAirport: p.homeAirport, booksFlights: p.booksFlights,
      start: run.start, end: run.end, codes: run.codes, startsBefore, endsAfter,
      flyIn: checkIn(s, run.start, bIn, ours, !startsBefore), flyHome: checkHome(s, run.end, bHome, ours, !endsAfter) });
    run = null;
  };
  for (const d of days) {
    const onRotation = onDuty(d.code);
    if (run && (run.personId !== d.person_id || d.day !== addDays(run.end, 1) || !onRotation)) close();
    if (!onRotation) continue;
    if (!run) run = { personId: d.person_id, start: d.day, end: d.day, codes: [], duty: false };
    run.end = d.day;
    if (!run.codes.includes(d.code)) run.codes.push(d.code);
    run.duty = true; // standby on its own is a rotation too: the captain is at base (Jan 2027: 13 days of STBY)
  }
  close();
  // A booking fits when its day is the first of a rotation (flight in) or the last (flight home).
  const fits = new Set((db.prepare(`SELECT b.id, d.code, n.code AS beyond FROM rotation_bookings b JOIN roster_days d ON d.person_id = b.person_id AND d.day = b.day
    LEFT JOIN roster_days n ON n.person_id = b.person_id AND n.day = date(b.day, CASE b.kind WHEN 'in' THEN '-1 day' ELSE '+1 day' END)`).all() as { id: number; code: string; beyond: string | null }[])
    .filter((b) => onDuty(b.code) && !onDuty(b.beyond)).map((b) => b.id));
  const strays = bookings.filter((b) => !fits.has(b.id)).map((b) => ({ ...b, name: people.get(b.personId)?.name ?? '' }));
  return { rotations, strays, months };
}

/** What the office still has to book: flights in by the arrival day, and home flights, within the next days. */
export function toBook(db: DB, on: string) {
  const s = getRotationSettings(db);
  const until = addDays(on, s.lookAheadDays);
  const { rotations } = loadRotations(db, s, addDays(on, -1));
  let n = 0; let late = 0;
  for (const r of rotations) for (const c of [r.flyIn, r.flyHome]) {
    if (c.needBy < on || c.needBy > until) continue;
    if (c.state === 'missing') n++;
    if (c.state === 'late') late++;
  }
  return { missing: n, late, days: s.lookAheadDays };
}
