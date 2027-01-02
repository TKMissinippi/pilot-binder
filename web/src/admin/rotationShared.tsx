// The crew schedule: the shapes the server answers with (routes/rotations.ts) and the small helpers the page and the
// schedule editor share.
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

export type Kind = 'duty' | 'extends' | 'off' | 'other';
export type RuleSet = 'medevac' | 'sked';
export interface Code { code: string; label: string; kind: Kind; color: string | null; rules: RuleSet | null }
export interface RestRule { days: number; window: number }
export interface Settings { codes: Code[]; airport: string; arriveBy: string; lookAheadDays: number; flyGroups: string[] | null; rest: Record<RuleSet, RestRule>; reminders: Reminders; groupTags?: Record<string, number[]> }
/** Server: lib/rotationReminders.ts. people: who is reminded; null is every admin. */
export interface Reminders { on: boolean; days: number[]; people: number[] | null }
/** Server: lib/rotationRest.ts. gap: too few days off around a rotation. window: too long without the days off in a row. */
export interface Finding { personId: number; name: string; rule: RuleSet; kind: 'window'; from: string; to: string; day: string; title: string; fix: string; says: string; ref: string }
export interface Rest { findings: Finding[]; protected: { personId: number; day: string; rule: RuleSet; conflict: boolean }[]; notes: string[] }
export interface Leg { flight: string; from: string; to: string; date: string; departs: string | null; arrives: string | null }
export interface Booking { id: number; personId: number; kind: 'in' | 'home'; day: string; status: 'booked' | 'not_needed'; legs: Leg[]; confirmation: string | null; note: string | null; updatedAt: string; updatedBy: string | null }
export type State = 'booked' | 'late' | 'not_needed' | 'missing' | 'unknown' | 'not_ours';
export interface Check { state: State; needBy: string; says: string; booking: Booking | null }
export interface Rotation { personId: number; name: string; pilotId: number | null; group: string | null; homeAirport: string | null; booksFlights: boolean; start: string; end: string; codes: string[]; startsBefore: boolean; endsAfter: boolean; flyIn: Check; flyHome: Check }
export interface Person { id: number; name: string; pilotId: number | null; pilotName: string | null; homeAirport: string | null; booksFlights: boolean; group: string | null; tags: string[] }
export interface Data {
  month: string; months: string[]; today: string; first: string; last: string;
  sheet: { title: string | null; groups: { name: string; people: number[] }[]; file: string | null; importedAt: string; importedBy: string | null } | null;
  settings: Settings; searchReady: boolean; canOnboard: boolean; people: Person[]; days: { personId: number; day: string; code: string }[];
  rotations: Rotation[]; strays: (Booking & { name: string })[]; pilots: { id: number; name: string }[]; rest: Rest;
  staff: { id: number; name: string; email: string }[]; reminded: { id: number; name: string }[];
  /** The planner's draft of this month: the days that differ from what is published. */
  draft: { changes: { personId: number; day: string; code: string | null }[]; at: string | null; by: string | null } | null;
  training: PlanItem[];
}
/** Server: lib/rotationTraining.ts. Practical training coming due for someone on the schedule. expiresOn: the first day it is no longer valid. */
export interface PlanItem { personId: number; pilotId: number; itemId: number; item: string; expiresOn: string; days: number; band: 'expired' | 'd30' | 'd60' | 'd90' | 'later'; booked: string | null }
export interface Task { r: Rotation; kind: 'in' | 'home'; c: Check }

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
export const dayText = (d: string) => { const x = new Date(`${d}T12:00:00Z`); return `${DOW[x.getUTCDay()]} ${MONTHS[x.getUTCMonth()].slice(0, 3)} ${x.getUTCDate()}`; };
export const monthName = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
export const nextMonth = (m: string) => { const [y, n] = m.split('-').map(Number); return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, '0')}`; };
export const prevMonth = (m: string) => { const [y, n] = m.split('-').map(Number); return n === 1 ? `${y - 1}-12` : `${y}-${String(n - 1).padStart(2, '0')}`; };
export const clock = (t: string | null) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
export const hours = (min: number | null) => (min == null ? '' : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`);
export const googleFlights = (from: string, to: string, date: string) => `https://www.google.com/travel/flights?q=${encodeURIComponent(`one way flights from ${from} to ${to} on ${date}`)}`;
/** Black or white text, whichever reads on the code's colour. */
export const inkOn = (hex: string | null) => { if (!hex) return 'var(--ink)'; const n = parseInt(hex.slice(1), 16); return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 140 ? '#14182B' : '#fff'; };

export const daysOf = (d: { first: string; last: string }) => { const out: string[] = []; for (let x = d.first; x <= d.last; x = addDays(x, 1)) out.push(x); return out; };
export const isWeekend = (d: string) => [0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay());
export const shortDay = (d: string) => dayText(d).slice(4);
export const untilText = (today: string, d: string) => { const n = Math.round((Date.parse(d) - Date.parse(today)) / 86_400_000); return n < 0 ? 'Past' : n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : `In ${n} days`; };

const blend = (hex: string, onto: string, part: number) => { const c = (h: string, i: number) => parseInt(h.slice(i, i + 2), 16); return `#${[1, 3, 5].map((i) => Math.round(c(hex, i) * part + c(onto, i) * (1 - part)).toString(16).padStart(2, '0')).join('')}`; };
/** A code on screen: the office's colour, softened behind dark text, with the full colour as an edge. The printed sheet
 *  keeps the spreadsheet's own colours. */
export function codeStyle(hex: string | null): CSSProperties {
  const c = hex ?? '#EFF0F6'; const n = parseInt(c.slice(1), 16);
  const light = ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000;
  return { background: blend(c, '#FFFFFF', 0.42), color: '#14182B', '--edge': light > 190 ? blend(c, '#14182B', 0.8) : c } as CSSProperties;
}

export const RULE: Record<RuleSet, { name: string; ref: string }> = { medevac: { name: 'Medevac', ref: 'CARs 700.119' }, sked: { name: 'Sked / charter', ref: 'CARs 700.29' } };
/** The codes in the order of the key: rotations by their rules, then what joins a rotation, days off, the rest. */
export function codeGroups(codes: Code[]): { title: string; codes: Code[] }[] {
  const all = codes.filter((c) => c.code);
  return [
    { title: 'Medevac', codes: all.filter((c) => c.kind === 'duty' && c.rules !== 'sked') },
    { title: 'Sked and charter', codes: all.filter((c) => c.kind === 'duty' && c.rules === 'sked') },
    { title: 'Standby and training', codes: all.filter((c) => c.kind === 'extends') },
    { title: 'Days off', codes: all.filter((c) => c.kind === 'off') },
    { title: 'Other work', codes: all.filter((c) => c.kind === 'other') },
  ].filter((g) => g.codes.length);
}

/** The office's own tags on a person (Air Canada only...), to remember when booking. */
export function Tags({ tags }: { tags?: string[] }) {
  if (!tags?.length) return null;
  return <span className="rot-tags">{tags.map((t) => <span key={t} className="rot-tag">{t}</span>)}</span>;
}

export const BADGE: Record<State, { text: string; cls: string }> = {
  missing: { text: 'To book', cls: 'b-missing' },
  late: { text: 'Check', cls: 'b-due30' },
  booked: { text: 'Booked', cls: 'b-current' },
  not_needed: { text: 'Not needed', cls: 'b-na' },
  unknown: { text: 'Next import', cls: 'b-na' },
  not_ours: { text: 'Not ours', cls: 'b-na' },
};

/** The flights the office has to deal with in a month: in and home, for each rotation of the people it books. */
export function tasksOf(rotations: Rotation[], first: string, last: string): Task[] {
  const out: Task[] = [];
  for (const r of rotations) {
    if (!r.booksFlights) continue;
    for (const [kind, c] of [['in', r.flyIn], ['home', r.flyHome]] as const) {
      if (c.needBy < first || c.needBy > last || c.state === 'not_ours') continue;
      out.push({ r, kind, c });
    }
  }
  return out.sort((a, b) => a.c.needBy.localeCompare(b.c.needBy) || a.r.name.localeCompare(b.r.name));
}

/** The codes of a rotation, without the standby and extra days joined on to it. */
export function CodeChips({ codes, all }: { codes: string[]; all: Code[] }) {
  const main = codes.filter((c) => all.find((x) => x.code === c)?.kind !== 'extends');
  return <span className="rot-codes">{(main.length ? main : codes).map((c) => <span key={c} className="rot-code" style={codeStyle(all.find((x) => x.code === c)?.color ?? null)}>{c}</span>)}</span>;
}

/** A flight: nose down for in, up for home, in the colour of where it stands. */
export function Plane({ kind, state }: { kind: 'in' | 'home'; state: State }) {
  return (
    <span className={`cs-plane ${state}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" style={{ transform: `rotate(${kind === 'in' ? 125 : 50}deg)` }}><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z" /></svg>
    </span>
  );
}

/** The rows of the schedule that fit on the screen when it opens, and a few more. */
export const rowsInView = (rowHeight: number) => Math.ceil(Math.max(420, window.innerHeight - 262) / rowHeight) + 1;

/** Whether a person's row draws its days yet. A month is thousands of cells, most of them below the fold: a row off the
 *  screen is its name and one empty cell until it is nearly scrolled to, and stays drawn from then on. */
export function useDrawn(atOnce: boolean) {
  const [near, setNear] = useState(atOnce);
  const row = useRef<HTMLTableRowElement>(null);
  const drawn = near || atOnce;
  useLayoutEffect(() => {
    if (drawn) { setNear(true); return; }
    const el = row.current!;
    const io = new IntersectionObserver((seen) => { if (seen.some((x) => x.isIntersecting)) setNear(true); }, { root: el.closest('.rot-grid-wrap'), rootMargin: '400px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [drawn]);
  return { row, drawn };
}

/** Opens the month on today, when it is wider than the screen (iPad, phone). Only the schedule itself scrolls. */
export function showToday(wrap: HTMLElement | null) {
  const th = wrap?.querySelector<HTMLElement>('thead th.today'); const names = wrap?.querySelector<HTMLElement>('thead .rot-name');
  if (!wrap || !th || !names) return;
  const room = wrap.clientWidth - names.offsetWidth;
  wrap.scrollLeft = th.offsetLeft - names.offsetWidth - (room - th.offsetWidth) / 2;
}

/** The days across the top, shared with the planner. */
export function GridHead({ data, days, children }: { data: Data; days: string[]; children?: ReactNode }) {
  return <thead><tr><th className="rot-name" />{days.map((x) => <th key={x} className={[isWeekend(x) ? 'we' : '', x === data.today ? 'today' : ''].filter(Boolean).join(' ') || undefined}><span>{DOW[new Date(`${x}T12:00:00Z`).getUTCDay()][0]}</span><b>{Number(x.slice(8))}</b></th>)}{children}</tr></thead>;
}
