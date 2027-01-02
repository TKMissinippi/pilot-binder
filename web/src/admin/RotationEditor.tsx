// Rotations, the planner: a month's draft, built the way the office builds it in Excel. Click a cell and type a code,
// move with the arrows, drag or Shift for a block, copy and paste (also to and from Excel), pull the corner to repeat,
// Ctrl+Z to undo. The draft is kept on the server as it changes and nothing else reads it: flights, reminders and the
// rest check follow the published month until Publish. The planner also says what the draft would do (rest problems,
// booked flights that no longer fit, flights to book) and shows the practical training coming due for each person,
// with days it would fit. Server: routes/rotations.ts (draft, days/batch), lib/rotationTraining.ts.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as RKeyboardEvent, type PointerEvent as RPointerEvent } from 'react';
import { ApiError, api } from '../api';
import { Help, Modal, errText } from '../ui';
import { BADGE, addDays, codeGroups, codeStyle, dayText, daysOf, GridHead, isWeekend, monthName, Plane, rowsInView, shortDay, showToday, tasksOf, useDrawn } from './rotationShared';
import type { Booking, Code, Data, Finding, Person, PlanItem, Rest, Rotation, Task } from './rotationShared';

/** Days that differ from the published month: "person|day" to the code, null for nothing on the day. */
type Cells = Map<string, string | null>;
/** A cell: its row on the page and its day of the month, both from 0. */
interface Pt { r: number; d: number }
/** The selected block: where it was started (the active cell) and where it reaches. */
interface Sel { a: Pt; b: Pt }
interface Rect { r0: number; r1: number; d0: number; d1: number }
interface Step { over: Cells; sel: Sel | null }
interface Preview { rotations: Rotation[]; strays: (Booking & { name: string })[]; rest: Rest }
type Drag =
  | { kind: 'paint'; a: Pt; b: Pt; code: string | null }
  | { kind: 'range'; a: Pt; b: Pt; moved: boolean; touch: boolean }
  | { kind: 'move'; from: Rect; at: Pt; dr: number; dd: number }
  | { kind: 'fill'; from: Rect; to: Rect }
  | { kind: 'edge'; edge: 'a' | 'z'; from: Rect; d: number };

const key = (p: number, d: string) => `${p}|${d}`;
const rectOf = (s: Sel): Rect => ({ r0: Math.min(s.a.r, s.b.r), r1: Math.max(s.a.r, s.b.r), d0: Math.min(s.a.d, s.b.d), d1: Math.max(s.a.d, s.b.d) });
const selOf = (q: Rect): Sel => ({ a: { r: q.r0, d: q.d0 }, b: { r: q.r1, d: q.d1 } });
const inRect = (q: Rect, r: number, d: number) => r >= q.r0 && r <= q.r1 && d >= q.d0 && d <= q.d1;
const nDays = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
const BAND: Record<PlanItem['band'], string> = { expired: 'bad', d30: 'bad', d60: 'warn', d90: 'soon', later: 'soon' };

export function SchedulePlanner({ data, onLeave, onAdd }: { data: Data; onLeave: (msg: string | null) => void; onAdd: () => void }) {
  const base = useMemo(() => new Map(data.days.map((x) => [key(x.personId, x.day), x.code])), [data.days]);
  const codes = useMemo(() => new Map(data.settings.codes.map((c) => [c.code, c])), [data.settings.codes]);
  const byUpper = useMemo(() => new Map(data.settings.codes.map((c) => [c.code.toUpperCase(), c.code])), [data.settings.codes]);
  const people = useMemo(() => new Map(data.people.map((p) => [p.id, p])), [data.people]);
  const days = useMemo(() => daysOf({ first: data.first, last: data.last }), [data.first, data.last]);
  const groups = useMemo(() => data.sheet?.groups ?? [], [data.sheet]);
  /** The rows as they are on the page, top to bottom. */
  const rows = useMemo(() => groups.flatMap((g) => g.people.filter((id) => people.has(id))), [groups, people]);
  /** The draft as it was when the planner opened: where Undo ends, even after the page has loaded again (Add person). */
  const [stored] = useState<Cells>(() => new Map((data.draft?.changes ?? []).map((c) => [key(c.personId, c.day), c.code])));

  const [steps, setSteps] = useState<Step[]>([]);
  const [at, setAt] = useState(0);
  const [sel, setSel] = useState<Sel | null>(null);
  const [brush, setBrush] = useState<string | null | undefined>(undefined); // undefined: not filling in; null: clearing
  const [drag, setDrag] = useState<Drag | null>(null);
  const [typing, setTyping] = useState<{ text: string; bad: boolean } | null>(null);
  const [ask, setAsk] = useState<{ from: Rect; toRow: number } | null>(null);
  const [modal, setModal] = useState<'who' | 'discard' | 'publish' | null>(null);
  const [detail, setDetail] = useState(false);
  const [train, setTrain] = useState<number | 'all' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pv, setPv] = useState<Preview | null>(null);
  const [saving, setSaving] = useState<'saved' | 'saving' | 'error'>('saved');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const lastTap = useRef<{ r: number; d: number; t: number } | null>(null);

  useLayoutEffect(() => showToday(wrap.current), []);
  // Someone added above moves the rows down: what is selected stays with its people.
  const wasRows = useRef(rows);
  useLayoutEffect(() => {
    const was = wasRows.current; wasRows.current = rows;
    if (was.length === rows.length && was.every((id, i) => rows[i] === id)) return;
    const row = (r: number) => (rows[r] === was[r] ? r : rows.indexOf(was[r]));
    const follow = (s: Sel | null): Sel | null => { if (!s) return null; const a = row(s.a.r); const b = row(s.b.r); return a < 0 || b < 0 ? null : { a: { r: a, d: s.a.d }, b: { r: b, d: s.b.d } }; };
    setSel(follow); setSteps((l) => l.map((x) => ({ ...x, sel: follow(x.sel) })));
  }, [rows]);

  const over: Cells = at ? steps[at - 1].over : stored;
  const getIn = (o: Cells) => (p: number, d: string) => (o.has(key(p, d)) ? o.get(key(p, d))! : base.get(key(p, d)) ?? null);
  const get = getIn(over);
  const cellIn = (o: Cells, r: number, d: number) => getIn(o)(rows[r], days[d]);
  const kindOf = (c: string | null) => (c ? codes.get(c)?.kind ?? 'other' : null);
  const onRotation = (c: string | null) => { const k = kindOf(c); return k === 'duty' || k === 'extends'; };
  const clampPt = (p: Pt): Pt => ({ r: Math.max(0, Math.min(rows.length - 1, p.r)), d: Math.max(0, Math.min(days.length - 1, p.d)) });

  // ----- what a change does to the days -----

  /** `change` laid over `o`; a day put back to what is published is no longer a change. */
  function lay(o: Cells, change: Cells): Cells {
    const out = new Map(o);
    for (const [k, v] of change) { if ((base.get(k) ?? null) === v) out.delete(k); else out.set(k, v); }
    return out;
  }
  const each = (x: Rect, f: (r: number, d: number) => void) => { for (let r = x.r0; r <= x.r1; r++) for (let d = x.d0; d <= x.d1; d++) f(r, d); };
  function painted(o: Cells, x: Rect, code: string | null): Cells {
    const ch: Cells = new Map(); each(x, (r, d) => ch.set(key(rows[r], days[d]), code)); return lay(o, ch);
  }
  /** The block moved by rows and days: where it was is emptied, where it lands is replaced. */
  function moved(o: Cells, x: Rect, dr: number, dd: number): Cells {
    const ch: Cells = new Map(); const vals: (string | null)[] = [];
    each(x, (r, d) => { vals.push(cellIn(o, r, d)); ch.set(key(rows[r], days[d]), null); });
    let i = 0; each(x, (r, d) => ch.set(key(rows[r + dr], days[d + dd]), vals[i++]));
    return lay(o, ch);
  }
  /** Two people trade what they have on the same days. */
  function swapped(o: Cells, x: Rect, otherId: number): Cells {
    const g = getIn(o); const ch: Cells = new Map(); const id = rows[x.r0];
    for (let d = x.d0; d <= x.d1; d++) { ch.set(key(id, days[d]), g(otherId, days[d])); ch.set(key(otherId, days[d]), g(id, days[d])); }
    return lay(o, ch);
  }
  /** As Excel's fill handle: what is selected, repeated over the bigger block. */
  function filled(o: Cells, src: Rect, to: Rect): Cells {
    const h = src.r1 - src.r0 + 1; const w = src.d1 - src.d0 + 1; const ch: Cells = new Map();
    each(to, (r, d) => { if (!inRect(src, r, d)) ch.set(key(rows[r], days[d]), cellIn(o, src.r0 + ((((r - src.r0) % h) + h) % h), src.d0 + ((((d - src.d0) % w) + w) % w))); });
    return lay(o, ch);
  }
  /** One row made longer (new days take the code at that end) or shorter (days cut off are emptied). */
  function shaped(o: Cells, x: Rect, d0: number, d1: number): Cells {
    const ch: Cells = new Map(); const id = rows[x.r0];
    for (let d = x.d0; d <= x.d1; d++) if (d < d0 || d > d1) ch.set(key(id, days[d]), null);
    for (let d = d0; d <= d1; d++) { if (d < x.d0) ch.set(key(id, days[d]), cellIn(o, x.r0, x.d0)); if (d > x.d1) ch.set(key(id, days[d]), cellIn(o, x.r0, x.d1)); }
    return lay(o, ch);
  }
  /** The rotation (flying, standby, training in a row) or the run of one code that a day belongs to. */
  function blockAt(p: Pt): Sel {
    const cls = (d: number) => { const c = cellIn(over, p.r, d); return !c ? null : onRotation(c) ? '*' : c; };
    const c = cls(p.d);
    if (!c) return { a: p, b: p };
    let d0 = p.d; let d1 = p.d;
    while (d0 > 0 && cls(d0 - 1) === c) d0--;
    while (d1 < days.length - 1 && cls(d1 + 1) === c) d1++;
    return { a: { r: p.r, d: d0 }, b: { r: p.r, d: d1 } };
  }
  const emptyIn = (o: Cells, x: Rect) => { let any = false; each(x, (r, d) => { if (cellIn(o, r, d)) any = true; }); return !any; };

  // ----- undo, and keeping the draft -----

  function push(next: Cells, nextSel: Sel | null) {
    const same = next.size === over.size && [...next].every(([k, v]) => over.has(k) && over.get(k) === v);
    if (!same) { const kept = [...steps.slice(0, at), { over: next, sel: nextSel }]; setSteps(kept); setAt(kept.length); }
    setSel(nextSel); setErr(null);
  }
  const undo = () => { if (at) { setAt(at - 1); setTyping(null); } };
  const redo = () => { if (at < steps.length) { setAt(at + 1); setSel(steps[at].sel); } };
  const changes = useMemo(() => [...over].map(([k, code]) => { const [p, day] = k.split('|'); return { personId: Number(p), day, code }; }), [over]);

  // The draft is kept as it changes, a moment after the last change.
  const dirty = useRef(false);
  const latest = useRef(changes); latest.current = changes;
  const gone = useRef(false); // discarded: nothing more is kept
  // One save at a time, in order: an earlier one still on its way can't land after Publish, Discard or a later one.
  const queue = useRef<Promise<boolean>>(Promise.resolve(true));
  const flush = () => (queue.current = queue.current.then(async () => {
    if (!dirty.current || gone.current) return true;
    dirty.current = false; setSaving('saving');
    try { await api.put('/rotations/draft', { month: data.month, changes: latest.current }); if (!dirty.current) setSaving('saved'); return true; }
    catch (e) { dirty.current = true; setSaving('error'); refused.current = e instanceof ApiError && e.status >= 400 && e.status < 500; if (refused.current) setErr(errText(e)); return false; }
  }));
  // No connection: tried again until it is back. Something the server refused is said, and waits for the next change.
  const refused = useRef(false);
  useEffect(() => {
    if (saving !== 'error' || refused.current) return;
    const t = setTimeout(flush, 3000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saving]);
  // Leaving by the menu a moment after a change: it is kept too.
  useEffect(() => () => { void flush(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    dirty.current = true; setSaving('saving');
    const t = setTimeout(flush, 700);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty.current) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  // What the draft would do if it were published (asked of the server; nothing is saved by asking).
  useEffect(() => {
    const id = ++seq.current;
    if (!changes.length) { setPv(null); return; }
    const t = setTimeout(() => {
      api.put<Preview>('/rotations/days/batch', { month: data.month, changes, preview: true }).then((r) => { if (seq.current === id) setPv(r); }, () => {});
    }, 250);
    return () => clearTimeout(t);
  }, [changes, data.month]);

  const effects = useMemo(() => {
    if (!pv || !changes.length) return null;
    const fk = (f: Finding) => `${f.personId}|${f.from}|${f.to}|${f.title}`;
    const was = new Set(data.rest.findings.map(fk)); const now = new Set(pv.rest.findings.map(fk));
    const fresh = pv.rest.findings.filter((f) => !was.has(fk(f)));
    const fixed = data.rest.findings.filter((f) => !now.has(fk(f)) && !fresh.some((x) => x.personId === f.personId));
    const hadOne = new Set(data.rest.findings.map((f) => f.personId));
    // Flights still to book: new ones, and ones whose day moved with the rotation.
    const tk = (t: Task) => `${t.r.personId}|${t.kind}|${t.c.needBy}`;
    const open = (rs: Rotation[]) => tasksOf(rs, data.first, data.last).filter((t) => t.c.state === 'missing' || t.c.state === 'late');
    const before = open(data.rotations); const after = open(pv.rotations);
    const wasKeys = new Set(before.map(tk)); const nowKeys = new Set(after.map(tk));
    const gone = before.filter((t) => !nowKeys.has(tk(t)));
    const toBook = after.filter((t) => !wasKeys.has(tk(t))).map((t) => {
      const i = gone.findIndex((g) => g.r.personId === t.r.personId && g.kind === t.kind);
      return { t, was: i < 0 ? null : gone.splice(i, 1)[0].c.needBy };
    });
    const had = new Set(data.strays.map((s) => s.id));
    const adrift = pv.strays.filter((s) => !had.has(s.id));
    return { fresh, fixed, hadOne, toBook, adrift, left: pv.rest.findings.length - fresh.length, clear: !fresh.length && !adrift.length && !toBook.length };
  }, [pv, changes.length, data]);

  /** The draft in words: for each person, the runs of days that change and what they become. */
  const summary = useMemo(() => {
    const by = new Map<number, { day: string; code: string | null }[]>();
    for (const c of changes) { const l = by.get(c.personId); if (l) l.push(c); else by.set(c.personId, [c]); }
    return [...by].map(([id, list]) => {
      list.sort((x, y) => x.day.localeCompare(y.day));
      const runs: { from: string; to: string; code: string | null }[] = [];
      for (const c of list) { const r = runs.at(-1); if (r && addDays(r.to, 1) === c.day && r.code === c.code) r.to = c.day; else runs.push({ from: c.day, to: c.day, code: c.code }); }
      return { id, name: people.get(id)?.name ?? '', text: runs.map((r) => `${shortDay(r.from)}${r.to !== r.from ? ` to ${shortDay(r.to).replace(/^\w+ /, '')}` : ''} ${r.code ?? 'cleared'}`).join(', ') };
    }).sort((x, y) => x.name.localeCompare(y.name));
  }, [changes, people]);

  const NOT_KEPT = 'The draft could not be saved. Check the connection and try again.';
  async function leave() {
    setBusy(true);
    if (await flush()) onLeave(null); else { setErr((e) => e ?? NOT_KEPT); setBusy(false); }
  }
  async function publish() {
    setBusy(true); setErr(null);
    try {
      if (!(await flush())) throw new Error(NOT_KEPT);
      const r = await api.post<{ days: number; people: number }>('/rotations/draft/publish', { month: data.month });
      onLeave(`${monthName(data.month)} published: ${nDays(r.days)} changed for ${r.people === 1 ? '1 person' : `${r.people} people`}.`);
    } catch (e) { setErr(errText(e)); setBusy(false); setModal(null); }
  }
  async function discard() {
    setBusy(true); gone.current = true;
    try { await queue.current; await api.del(`/rotations/draft?month=${data.month}`); onLeave(`${monthName(data.month)} draft discarded.`); }
    catch (e) { gone.current = false; setErr(errText(e)); setBusy(false); setModal(null); }
  }

  // ----- actions on what is selected -----

  const q = sel ? rectOf(sel) : null;
  const oneRow = !!q && q.r0 === q.r1;
  const selEmpty = q ? emptyIn(over, q) : true;
  const fit = (x: Rect, dr: number, dd: number) => x.r0 + dr >= 0 && x.r1 + dr < rows.length && x.d0 + dd >= 0 && x.d1 + dd < days.length;
  function paint(x: Rect, code: string | null, keep: Sel | null = sel) { push(painted(over, x, code), keep); }
  function nudge(dr: number, dd: number) {
    if (!q || !fit(q, dr, dd)) return;
    const to = selOf({ r0: q.r0 + dr, r1: q.r1 + dr, d0: q.d0 + dd, d1: q.d1 + dd });
    if (selEmpty) setSel(to); else push(moved(over, q, dr, dd), to);
  }
  function reshape(part: 'a' | 'z', by: number) {
    if (!q || !oneRow) return;
    const d0 = part === 'a' ? q.d0 + by : q.d0; const d1 = part === 'z' ? q.d1 + by : q.d1;
    if (d0 < 0 || d1 >= days.length || d0 > d1) return;
    const to = selOf({ ...q, d0, d1 });
    if (selEmpty) setSel(to); else push(shaped(over, q, d0, d1), to);
  }
  /** The code a person typed, as the office spells it: the exact one, or the only one that starts that way. */
  function codeFor(text: string): string | null | undefined {
    const t = text.trim().toUpperCase();
    if (!t) return null;
    if (byUpper.has(t)) return byUpper.get(t)!;
    const starts = [...byUpper].filter(([k]) => k.startsWith(t));
    return starts.length === 1 ? starts[0][1] : undefined;
  }
  function commit(text: string, then: 'down' | 'right' | 'stay') {
    if (!sel || !q) return;
    const code = codeFor(text);
    if (code === undefined) { setTyping({ text, bad: true }); return; }
    setTyping(null);
    const one = q.r0 === q.r1 && q.d0 === q.d1;
    const next = one && then !== 'stay' ? clampPt({ r: sel.a.r + (then === 'down' ? 1 : 0), d: sel.a.d + (then === 'right' ? 1 : 0) }) : null;
    push(painted(over, q, code), next ? { a: next, b: next } : sel);
  }
  function copyText(x: Rect) {
    const lines: string[] = [];
    for (let r = x.r0; r <= x.r1; r++) { const l: string[] = []; for (let d = x.d0; d <= x.d1; d++) l.push(cellIn(over, r, d) ?? ''); lines.push(l.join('\t')); }
    return lines.join('\n');
  }
  /** Pasted cells, from here or from Excel: one cell fills the selection; a block lands from the active cell. */
  function paste(text: string) {
    if (!q) return;
    const grid = text.replace(/\r/g, '').replace(/\n$/, '').split('\n').map((l) => l.split('\t'));
    if (!grid.length || !grid[0].length) return;
    const unknown = new Set<string>(); const ch: Cells = new Map();
    const put = (r: number, d: number, raw: string) => {
      if (r >= rows.length || d >= days.length) return;
      const t = raw.trim();
      const code = t ? byUpper.get(t.toUpperCase()) : null;
      if (code === undefined) { unknown.add(t); return; }
      ch.set(key(rows[r], days[d]), code);
    };
    const single = grid.length === 1 && grid[0].length === 1;
    if (single) each(q, (r, d) => put(r, d, grid[0][0]));
    else grid.forEach((l, i) => l.forEach((v, j) => put(q.r0 + i, q.d0 + j, v)));
    const to = single ? sel : { a: { r: q.r0, d: q.d0 }, b: clampPt({ r: q.r0 + grid.length - 1, d: q.d0 + Math.max(...grid.map((l) => l.length)) - 1 }) };
    push(lay(over, ch), to);
    setNote(unknown.size ? `Not pasted, not codes on the list: ${[...unknown].slice(0, 6).join(', ')}${unknown.size > 6 ? '…' : ''}` : null);
  }

  // Keys, as in Excel. Typing a letter starts a code in the active cell.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    const el = e.target as HTMLElement;
    if (el.closest('input, select, textarea, [role=dialog]') || ask || modal || busy) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key;
    if (mod && k.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (mod && k.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (k === 'Escape') { if (brush !== undefined) setBrush(undefined); else if (train !== null) setTrain(null); else setSel(null); return; }
    if (!sel || !q) return;
    const arrow = k === 'ArrowLeft' ? [0, -1] : k === 'ArrowRight' ? [0, 1] : k === 'ArrowUp' ? [-1, 0] : k === 'ArrowDown' ? [1, 0] : null;
    if (arrow) {
      e.preventDefault();
      if (e.altKey) nudge(arrow[0], arrow[1]);
      else if (e.shiftKey) setSel({ a: sel.a, b: clampPt({ r: sel.b.r + arrow[0], d: sel.b.d + arrow[1] }) });
      else { const p = clampPt({ r: sel.a.r + arrow[0], d: sel.a.d + arrow[1] }); setSel({ a: p, b: p }); }
    } else if (k === 'Enter' || k === 'Tab') {
      e.preventDefault();
      const p = clampPt({ r: sel.a.r + (k === 'Enter' ? (e.shiftKey ? -1 : 1) : 0), d: sel.a.d + (k === 'Tab' ? (e.shiftKey ? -1 : 1) : 0) }); setSel({ a: p, b: p });
    } else if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); if (!selEmpty) paint(q, null); }
    else if (k === 'F2') { e.preventDefault(); setTyping({ text: cellIn(over, sel.a.r, sel.a.d) ?? '', bad: false }); }
    else if (mod && (k.toLowerCase() === 'd' || k.toLowerCase() === 'r')) {
      e.preventDefault();
      push(filled(over, k.toLowerCase() === 'd' ? { ...q, r1: q.r0 } : { ...q, d1: q.d0 }, q), sel);
    } else if (!mod && !e.altKey && k.length === 1 && /\S/.test(k)) { e.preventDefault(); setTyping({ text: k.toUpperCase(), bad: false }); }
  };
  useEffect(() => {
    const kd = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', kd);
    return () => window.removeEventListener('keydown', kd);
  }, []);
  const clip = useRef<(e: ClipboardEvent, what: 'copy' | 'cut' | 'paste') => void>(() => {});
  clip.current = (e, what) => {
    if ((e.target as HTMLElement).closest?.('input, select, textarea, [role=dialog]') || !q || ask || modal) return;
    e.preventDefault();
    if (what === 'paste') paste(e.clipboardData?.getData('text/plain') ?? '');
    else { e.clipboardData?.setData('text/plain', copyText(q)); if (what === 'cut' && !selEmpty) paint(q, null); }
  };
  useEffect(() => {
    const c = (e: ClipboardEvent) => clip.current(e, 'copy'); const x = (e: ClipboardEvent) => clip.current(e, 'cut'); const v = (e: ClipboardEvent) => clip.current(e, 'paste');
    document.addEventListener('copy', c); document.addEventListener('cut', x); document.addEventListener('paste', v);
    return () => { document.removeEventListener('copy', c); document.removeEventListener('cut', x); document.removeEventListener('paste', v); };
  }, []);
  // The active cell stays in view as the arrows move it.
  useEffect(() => { if (sel && !drag) wrap.current?.querySelector(`[data-r="${sel.b.r}"][data-d="${sel.b.d}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [sel, drag]);

  // ----- the pointer -----

  function cellAt(x: number, y: number): Pt | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-d]');
    return el ? { r: Number(el.dataset.r), d: Number(el.dataset.d) } : null;
  }
  const x0 = useRef(0);
  function down(e: RPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || busy) return;
    const t = e.target as HTMLElement;
    if (t.closest('input')) return;
    const cell = t.closest<HTMLElement>('[data-d]');
    if (!cell) return;
    if (typing) commit(typing.text, 'stay');
    const p = { r: Number(cell.dataset.r), d: Number(cell.dataset.d) };
    const touch = e.pointerType === 'touch';
    const grab = t.closest<HTMLElement>('[data-grab]')?.dataset.grab;
    x0.current = e.clientX;
    let next: Drag;
    if (grab === 'move' && q) next = { kind: 'move', from: q, at: p, dr: 0, dd: 0 };
    else if (grab === 'fill' && q) next = { kind: 'fill', from: q, to: q };
    else if ((grab === 'a' || grab === 'z') && q) next = { kind: 'edge', edge: grab, from: q, d: grab === 'a' ? q.d0 : q.d1 };
    else if (brush !== undefined) next = { kind: 'paint', a: p, b: p, code: brush };
    else if (e.shiftKey && sel) { setSel({ a: sel.a, b: p }); return; }
    else next = { kind: 'range', a: p, b: p, moved: false, touch };
    // A finger scrolls the schedule unless it starts on a handle or while filling in (styles.css).
    if (!(touch && next.kind === 'range')) { e.preventDefault(); try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* the drag still works inside the table */ } }
    if (next.kind === 'range' && !touch) setSel({ a: p, b: p });
    setDrag(next);
  }
  function move(e: RPointerEvent<HTMLDivElement>) {
    if (!drag || (drag.kind === 'range' && drag.touch)) return;
    const w = wrap.current;
    // Dragged to the left or right edge of the schedule, it scrolls along.
    if (w) { const r = w.getBoundingClientRect(); const names = w.querySelector('tbody th.rot-name')?.getBoundingClientRect().width ?? 150; if (e.clientX > r.right - 24 && e.clientX > x0.current) w.scrollLeft += 14; else if (e.clientX < r.left + names + 14 && e.clientX < x0.current) w.scrollLeft -= 14; }
    const c = cellAt(e.clientX, e.clientY);
    if (!c) return;
    if (drag.kind === 'paint') { if (c.r !== drag.b.r || c.d !== drag.b.d) setDrag({ ...drag, b: c }); }
    else if (drag.kind === 'range') { if (c.r !== drag.b.r || c.d !== drag.b.d) { setDrag({ ...drag, b: c, moved: true }); setSel({ a: drag.a, b: c }); } }
    else if (drag.kind === 'edge') { if (c.d !== drag.d) setDrag({ ...drag, d: c.d }); }
    else if (drag.kind === 'move') {
      const f = drag.from;
      const dr = Math.max(-f.r0, Math.min(rows.length - 1 - f.r1, c.r - drag.at.r)); const dd = Math.max(-f.d0, Math.min(days.length - 1 - f.d1, c.d - drag.at.d));
      if (dr !== drag.dr || dd !== drag.dd) setDrag({ ...drag, dr, dd });
    } else {
      // The fill handle: across the days, or down the rows, whichever the pointer went further.
      const f = drag.from; const across = Math.max(f.d0 - c.d, c.d - f.d1, 0); const downBy = Math.max(f.r0 - c.r, c.r - f.r1, 0);
      const to = across >= downBy ? { ...f, d0: Math.min(f.d0, c.d), d1: Math.max(f.d1, c.d) } : { ...f, r0: Math.min(f.r0, c.r), r1: Math.max(f.r1, c.r) };
      if (to.r0 !== drag.to.r0 || to.r1 !== drag.to.r1 || to.d0 !== drag.to.d0 || to.d1 !== drag.to.d1) setDrag({ ...drag, to });
    }
  }
  const edged = (g: Extract<Drag, { kind: 'edge' }>): Rect => (g.edge === 'a' ? { ...g.from, d0: Math.min(g.d, g.from.d1) } : { ...g.from, d1: Math.max(g.d, g.from.d0) });
  function up() {
    const g = drag;
    setDrag(null);
    if (!g) return;
    if (g.kind === 'paint') { const x = rectOf({ a: g.a, b: g.b }); push(painted(over, x, g.code), selOf(x)); }
    else if (g.kind === 'range') {
      if (g.moved) return;
      // A second tap or click on the same cell picks up its whole rotation.
      const now = Date.now(); const l = lastTap.current;
      const twice = !!l && l.r === g.a.r && l.d === g.a.d && now - l.t < 450;
      lastTap.current = twice ? null : { r: g.a.r, d: g.a.d, t: now };
      setSel(twice ? blockAt(g.a) : { a: g.a, b: g.a });
    } else if (g.kind === 'edge') setSel(selOf(edged(g)));
    else if (g.kind === 'fill') { if (g.to !== g.from) push(filled(over, g.from, g.to), selOf(g.to)); }
    else if (g.dr || g.dd) {
      const f = g.from; const one = f.r0 === f.r1;
      const busyThere = one && g.dr !== 0 && g.dd === 0 && !emptyIn(over, { ...f, r0: f.r0 + g.dr, r1: f.r1 + g.dr });
      if (busyThere) setAsk({ from: f, toRow: f.r0 + g.dr });
      else push(moved(over, f, g.dr, g.dd), selOf({ r0: f.r0 + g.dr, r1: f.r1 + g.dr, d0: f.d0 + g.dd, d1: f.d1 + g.dd }));
    }
  }

  // While something is dragged, the board shows where it would land.
  let shown = over; let box = q; let ghost: Rect | null = null;
  if (drag?.kind === 'paint') { ghost = rectOf({ a: drag.a, b: drag.b }); shown = painted(over, ghost, drag.code); }
  else if (drag?.kind === 'edge') box = edged(drag);
  else if (drag?.kind === 'fill') { box = drag.to; shown = filled(over, drag.from, drag.to); }
  else if (drag?.kind === 'move' && (drag.dr || drag.dd)) {
    const f = drag.from; box = { r0: f.r0 + drag.dr, r1: f.r1 + drag.dr, d0: f.d0 + drag.dd, d1: f.d1 + drag.dd };
    shown = moved(over, f, drag.dr, drag.dd);
  }
  const see = getIn(shown);

  // ----- training to plan -----

  const trainCode = (c: string) => { const k = codes.get(c); return k?.kind === 'extends' && (/^(TRN|PPC|GS)$/i.test(c) || /train|check|school/i.test(k.label)); };
  /** The code to put on a day for this training: PPC for a check, GS for ground school, else TRN, as far as the list has them. */
  const codeForItem = (item: string) => {
    const want = /ppc|pcc|check|ride/i.test(item) ? 'PPC' : /ground/i.test(item) ? 'GS' : 'TRN';
    return byUpper.get(want) ?? byUpper.get('TRN') ?? [...codes.keys()].find(trainCode) ?? null;
  };
  const training = useMemo(() => {
    const onPage = new Set(rows);
    const by = new Map<number, (PlanItem & { planned: string | null; ideas: { day: string; why: string }[] })[]>();
    for (const t of data.training) {
      if (!onPage.has(t.personId)) continue;
      const g = getIn(over); const id = t.personId;
      const from = data.today > data.first ? data.today : data.first;
      // Days it could go on: from today, in this month, while it is still valid.
      const open = days.filter((d) => d >= from && (t.expiresOn <= from || d < t.expiresOn));
      const planned = open.find((d) => { const c = g(id, d); return !!c && trainCode(c); }) ?? null;
      const free = open.filter((d) => { const c = g(id, d); return !c || c.toUpperCase() === 'OFF'; });
      const rot = (d: string) => { const c = g(id, d); return !!c && onRotation(c) && !trainCode(c) ? c : null; };
      // Best: the day before a rotation (they are flying in anyway), then the day after one, then the first free days.
      const ideas: { day: string; why: string }[] = [];
      for (const d of free) { const n = rot(addDays(d, 1)); if (n && ideas.length < 2) ideas.push({ day: d, why: `before ${n}` }); }
      for (const d of free) { const b = rot(addDays(d, -1)); if (b && ideas.length < 3 && !ideas.some((i) => i.day === d)) ideas.push({ day: d, why: `after ${b}` }); }
      for (const d of free) if (ideas.length < 3 && !ideas.some((i) => i.day === d)) ideas.push({ day: d, why: 'free' });
      const row = { ...t, planned, ideas: ideas.sort((x, y) => x.day.localeCompare(y.day)) };
      const l = by.get(id); if (l) l.push(row); else by.set(id, [row]);
    }
    for (const l of by.values()) l.sort((x, y) => x.expiresOn.localeCompare(y.expiresOn));
    return by;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.training, over, rows, days]);
  const todoOf = (id: number) => (training.get(id) ?? []).filter((t) => !t.planned && !t.booked);
  const trainTodo = [...training.keys()].reduce((n, id) => n + todoOf(id).length, 0);
  const dueOn = useMemo(() => new Map(data.training.map((t) => [key(t.personId, t.expiresOn), t])), [data.training]);
  function planOn(personId: number, day: string, item: string) {
    const code = codeForItem(item); const r = rows.indexOf(personId); const d = days.indexOf(day);
    if (!code || r < 0 || d < 0) return;
    const p = { r, d }; push(painted(over, { r0: r, r1: r, d0: d, d1: d }, code), { a: p, b: p });
  }

  // ----- what is on the page -----

  const rotations = pv && changes.length ? pv.rotations : data.rotations;
  const rest = pv && changes.length ? pv.rest : data.rest;
  const travel = useMemo(() => {
    const out = new Map<string, Task>();
    for (const r of rotations) if (r.booksFlights) for (const [kind, c] of [['in', r.flyIn], ['home', r.flyHome]] as const) if (c.state !== 'not_ours' && c.state !== 'unknown') out.set(key(r.personId, c.needBy), { r, kind, c });
    return out;
  }, [rotations]);
  const prot = useMemo(() => new Set(rest.protected.map((x) => key(x.personId, x.day))), [rest]);
  const flagged = new Set(rest.findings.map((f) => f.personId));
  /** How many people are on each rotation code each day, for the codes in use this month. */
  const cover = useMemo(() => {
    const out = new Map<string, number[]>(); const seen = new Set<number>();
    rows.forEach((id) => { if (seen.has(id)) return; seen.add(id); days.forEach((day, d) => { const c = getIn(shown)(id, day); if (c && codes.get(c)?.kind === 'duty') { let l = out.get(c); if (!l) { l = days.map(() => 0); out.set(c, l); } l[d]++; } }); });
    return data.settings.codes.filter((c) => out.has(c.code)).map((c) => ({ c, n: out.get(c.code)! }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, rows, days]);
  const selWho = q ? (oneRow ? people.get(rows[q.r0])?.name ?? '' : `${q.r1 - q.r0 + 1} people`) : '';
  const bq = box ?? q;

  const chip = (c: Code) => (
    <button key={c.code} className={`rot-brush${brush === c.code ? ' on' : ''}`} style={codeStyle(c.color)} title={c.label || c.code}
      aria-label={c.label ? `${c.code}: ${c.label}` : c.code} aria-pressed={brush === c.code}
      onClick={() => { if (q && brush === undefined) paint(q, c.code); else setBrush(brush === c.code ? undefined : c.code); }}>{c.code}</button>
  );
  let rowAt = -1;
  const atOnce = rowsInView(34);
  const handles = !!q && !drag && brush === undefined && !typing;
  // What the rows do, always as the planner is now, without giving them anything new to draw.
  const now = useRef<RowActs>(null!);
  now.current = {
    pick: (r, d) => { if (brush !== undefined) paint({ r0: r, r1: r, d0: d, d1: d }, brush); else setSel({ a: { r, d }, b: { r, d } }); },
    train: (id) => setTrain(id),
    type: (text) => setTyping({ text, bad: false }),
    typed: () => { if (typing && codeFor(typing.text) !== undefined) commit(typing.text, 'stay'); else setTyping(null); },
    typeKey: (e) => {
      if (!typing) return;
      if (e.key === 'Enter') { e.preventDefault(); commit(typing.text, 'down'); } else if (e.key === 'Tab') { e.preventDefault(); commit(typing.text, 'right'); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setTyping(null); }
    },
  };

  return (
    <div className={`rot-edit${brush !== undefined ? ' painting' : ''}${drag ? ' dragging' : ''}`} data-testid="rot-editor">
      <div className="rot-edit-top">
        <div className="cs-plan-bar">
          <button className="btn small" onClick={leave} disabled={busy} data-testid="rot-edit-done">‹ Back</button>
          <h1>{monthName(data.month)}</h1><span className="badge b-pending">Draft</span>
          <span className={`small rot-saved ${saving}`} data-testid="rot-saved" aria-live="polite">{saving === 'saved' ? (changes.length ? 'Draft saved' : '') : saving === 'saving' ? 'Saving…' : 'Not saved'}</span>
          <span className="grow" />
          {changes.length > 0 && <button className="btn small danger" onClick={() => setModal('discard')} disabled={busy} data-testid="rot-edit-cancel">Discard</button>}
          <button className="btn small primary" onClick={() => setModal('publish')} disabled={!changes.length || busy} data-testid="rot-edit-save">Publish</button>
        </div>
        <div className="cs-plan-bar cs-tools">
          <span className="cs-undo" role="group" aria-label="Undo and redo">
            <button onClick={undo} disabled={!at || busy} data-testid="rot-undo" title="Undo (Ctrl+Z)" aria-label="Undo"><Turn /></button>
            <button onClick={redo} disabled={at >= steps.length || busy} data-testid="rot-redo" title="Redo (Ctrl+Y)" aria-label="Redo"><Turn flip /></button>
          </span>
          <button className="rot-impact-line" data-testid="rot-effects-open" aria-expanded={detail && changes.length > 0} disabled={!changes.length} onClick={() => setDetail(!detail)}>
            <span className="rot-impact-more" data-testid="rot-edit-count">{!changes.length ? 'No changes' : `${nDays(changes.length)} changed`}{changes.length > 0 && <span className="chev" aria-hidden="true">›</span>}</span>
            <span className="rot-impact-pills" data-testid="rot-effects" aria-live="polite">
              {changes.length > 0 && (!effects ? <span className="small muted">Checking…</span> : (
                <>
                  {effects.fresh.length > 0 && <span className="rot-pill bad">{effects.fresh.length === 1 ? `Rest problem: ${effects.fresh[0].name}` : `${effects.fresh.length} rest problems`}</span>}
                  {effects.adrift.length > 0 && <span className="rot-pill warn">{effects.adrift.length === 1 ? `Flight no longer fits: ${effects.adrift[0].name}` : `${effects.adrift.length} flights no longer fit`}</span>}
                  {effects.toBook.length > 0 && <span className="rot-pill warn">{effects.toBook.length === 1 ? '1 flight to book' : `${effects.toBook.length} flights to book`}</span>}
                  {effects.fixed.length > 0 && <span className="rot-pill ok">{effects.fixed.length === 1 ? `Rest problem fixed: ${effects.fixed[0].name}` : `${effects.fixed.length} rest problems fixed`}</span>}
                  {effects.clear && <span className="rot-pill ok">No problems</span>}
                </>
              ))}
            </span>
          </button>
          <span className="grow" />
          {data.training.length > 0 && <button className={`btn small${train !== null ? ' on' : ''}`} aria-pressed={train !== null} onClick={() => setTrain(train === null ? 'all' : null)} data-testid="rot-train-open">Training due{trainTodo > 0 && <b className="cs-n">{trainTodo}</b>}</button>}
          <button className="btn small" onClick={onAdd} disabled={busy} data-testid="rot-plan-add">Add person</button>
          <Help label="Shortcuts">
            <dl className="cs-shortcuts">
              {[['Type', 'Enter a code'], ['Arrows', 'Move'], ['Shift + arrows', 'Select days'], ['Double-click', 'Select a rotation'], ['Alt + arrows', 'Move a rotation'], ['Delete', 'Clear'], ['Ctrl + C, V', 'Copy and paste, Excel too'], ['Ctrl + Z', 'Undo']].map(([k, what]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{what}</dd></div>)}
            </dl>
          </Help>
          {detail && changes.length > 0 && (
            <div className="card rot-effects" data-testid="rot-effects-detail">
              <div className="col">
                <b className="cs-label-text">Changes</b>
                <ul className="rot-steps">{summary.map((s) => <li key={s.id}><b>{s.name}:</b> {s.text}</li>)}</ul>
              </div>
              <div className="col">
                <b className="cs-label-text">Effect</b>
                <Effects effects={effects} />
              </div>
            </div>
          )}
        </div>
        {err && <div className="flash err">{err}</div>}
        {note && <div className="flash warn" data-testid="rot-note">{note}<button className="btn small" onClick={() => setNote(null)}>OK</button></div>}
        <div className="rot-palette" role="group" aria-label="Codes">
          {codeGroups(data.settings.codes).map((g) => <span key={g.title} className="rot-palette-group" title={g.title}>{g.codes.map(chip)}</span>)}
          <span className="rot-palette-group"><button className={`rot-brush erase${brush === null ? ' on' : ''}`} aria-pressed={brush === null} aria-label="Clear days"
            onClick={() => { if (q && brush === undefined) { if (!selEmpty) paint(q, null); } else setBrush(brush === null ? undefined : null); }}>Clear</button></span>
        </div>
        {brush !== undefined ? (
          <div className="row rot-sel-bar painting" data-testid="rot-paint-bar">
            <span className="grow"><b>{brush ? `Filling in ${brush}` : 'Clearing days'}</b></span>
            <button className="btn small" onClick={() => setBrush(undefined)}>Stop</button>
          </div>
        ) : q && bq ? (
          <div className="row rot-sel-bar" data-testid="rot-sel-bar">
            <span className="rot-sel-what" data-testid="rot-sel-what"><b>{bq.r0 === bq.r1 ? people.get(rows[bq.r0])?.name : `${bq.r1 - bq.r0 + 1} people`}</b> · {bq.d0 === bq.d1 ? dayText(days[bq.d0]) : `${dayText(days[bq.d0])} to ${dayText(days[bq.d1])} · ${nDays(bq.d1 - bq.d0 + 1)}`}</span>
            {!selEmpty && (
              <>
                <span className="rot-nudge" role="group" aria-label="Move"><i>Move</i><button className="btn small" aria-label="Move a day earlier" onClick={() => nudge(0, -1)}>‹</button><button className="btn small" aria-label="Move a day later" onClick={() => nudge(0, 1)}>›</button></span>
                {oneRow && <span className="rot-nudge" role="group" aria-label="First day"><i>First day</i><button className="btn small" aria-label="Start a day earlier" onClick={() => reshape('a', -1)}>‹</button><button className="btn small" aria-label="Start a day later" onClick={() => reshape('a', 1)}>›</button></span>}
                {oneRow && <span className="rot-nudge" role="group" aria-label="Last day"><i>Last day</i><button className="btn small" aria-label="End a day earlier" onClick={() => reshape('z', -1)}>‹</button><button className="btn small" aria-label="End a day later" onClick={() => reshape('z', 1)}>›</button></span>}
              </>
            )}
            <span className="grow" />
            {!selEmpty && oneRow && <button className="btn small" onClick={() => setModal('who')} data-testid="rot-swap">Swap or give…</button>}
            {!selEmpty && <button className="btn small danger" onClick={() => paint(q, null)} data-testid="rot-clear">Clear</button>}
          </div>
        ) : (
          <div className="rot-sel-bar rot-how small" data-testid="rot-how">Click a day, then type or pick a code</div>
        )}
      </div>

      {rows.length === 0 && <div className="card cs-empty" data-testid="rot-plan-empty"><h2>No crew on {monthName(data.month)}</h2><button className="btn primary" onClick={onAdd}>Add person</button></div>}
      <div className={`rot-plan${train !== null ? ' with-side' : ''}`}>
        <section className="card rot-grid-card">
          <div className="rot-grid-wrap" ref={wrap} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDrag(null)}>
            <table className="rot-grid">
              <GridHead data={data} days={days}><th className="rot-sum" title="Days worked">Days</th></GridHead>
              <tbody>
                {groups.map((g) => [
                  g.name ? <tr key={`g-${g.name}`} className="rot-group"><th colSpan={days.length + 2}><span>{g.name}</span></th></tr> : null,
                  ...g.people.map((id) => {
                    const p = people.get(id);
                    if (!p) return null;
                    const r = ++rowAt;
                    const todo = todoOf(id); const all = training.get(id) ?? [];
                    const sx = bq && r >= bq.r0 && r <= bq.r1 ? bq : null; const gx = ghost && r >= ghost.r0 && r <= ghost.r1 ? ghost : null;
                    const active = !!sel && !drag && sel.a.r === r;
                    return (
                      <PlanRow key={`${g.name}-${id}`} id={id} name={p.name} r={r} days={days} today={data.today} codes={codes} travel={travel} prot={prot} dueOn={dueOn} flagged={flagged.has(id)}
                        cells={days.map((x) => see(id, x) ?? '').join('\n')} diff={days.map((x) => (shown.has(key(id, x)) ? '1' : '0')).join('')}
                        s0={sx ? sx.d0 : -1} s1={sx ? sx.d1 : -1} top={!!sx && r === sx.r0} bottom={!!sx && r === sx.r1} g0={gx ? gx.d0 : -1} g1={gx ? gx.d1 : -1}
                        cur={active ? sel.a.d : !sel && r === 0 ? 'first' : null} handles={!!sx && handles} selEmpty={!!sx && selEmpty} typing={active ? typing : null}
                        due={all.length ? (todo.length ? BAND[todo[0].band] : 'done') : null} todo={todo.length} dueText={all.map((t) => `${t.item}: ${t.days <= 0 ? 'expired' : `expires ${shortDay(t.expiresOn)}`}`).join('\n')}
                        atOnce={r < atOnce || (!!sel && (r === sel.a.r || r === sel.b.r))} now={now} />
                    );
                  }),
                ])}
              </tbody>
              {cover.length > 0 && (
                <tfoot data-testid="rot-cover">
                  <tr className="rot-group"><th colSpan={days.length + 2}><span>On duty each day</span></th></tr>
                  {cover.map(({ c, n }) => (
                    <tr key={c.code} className="rot-cover">
                      <th className="rot-name" title={c.label || undefined}><span className="rot-code" style={codeStyle(c.color)}>{c.code}</span></th>
                      {n.map((v, d) => <td key={d} className={v ? undefined : 'none'}>{v}</td>)}
                      <td className="rot-sum" />
                    </tr>
                  ))}
                </tfoot>
              )}
            </table>
          </div>
        </section>
        {train !== null && (
          <aside className="card rot-side" data-testid="rot-train">
            <div className="row between"><h2>Training due</h2><button className="btn small" onClick={() => setTrain(null)}>Close</button></div>
            {train !== 'all' && <button className="btn link small" onClick={() => setTrain('all')}>All crew</button>}
            {[...training].filter(([id]) => train === 'all' || id === train).sort((x, y) => x[1][0].expiresOn.localeCompare(y[1][0].expiresOn)).map(([id, list]) => (
              <div key={id} className="rot-side-person" data-testid="rot-train-person">
                <button className="btn link" onClick={() => { const r = rows.indexOf(id); if (r >= 0) { const p = { r, d: sel?.a.d ?? 0 }; setSel({ a: p, b: p }); } }}><b>{people.get(id)?.name}</b></button>
                {list.map((t) => (
                  <div key={t.itemId} className="rot-side-item">
                    <div className="row" style={{ gap: 6 }}><span className="grow">{t.item}</span><span className={`rot-pill ${t.planned || t.booked ? 'ok' : BAND[t.band]}`}>{t.days <= 0 ? 'Expired' : `Expires ${shortDay(t.expiresOn)}`}</span></div>
                    {t.booked ? <span className="small muted">Booked on the calendar, {shortDay(t.booked)}</span>
                      : t.planned ? <span className="small muted">Training on {shortDay(t.planned)}</span>
                      : t.ideas.length ? <div className="chips">{t.ideas.map((i) => <button key={i.day} className="chip" onClick={() => planOn(id, i.day, t.item)} title={`Put ${codeForItem(t.item) ?? 'training'} on this day`}>{shortDay(i.day)} <span className="small muted">{i.why}</span></button>)}</div>
                      : <span className="small muted">{t.expiresOn > data.last ? 'No free day this month' : 'No free day before it expires'}</span>}
                  </div>
                ))}
              </div>
            ))}
            {![...training.keys()].some((id) => train === 'all' || id === train) && <span className="small muted">Nothing coming due.</span>}
          </aside>
        )}
      </div>

      {ask && (
        <Modal title={`${people.get(rows[ask.toRow])?.name} is already scheduled`} onClose={() => setAsk(null)}>
          <div className="cs-dialog-foot">
            <button className="btn primary" data-testid="rot-ask-swap" onClick={() => { push(swapped(over, ask.from, rows[ask.toRow]), selOf({ ...ask.from, r0: ask.toRow, r1: ask.toRow })); setAsk(null); }}>Swap days</button>
            <button className="btn" data-testid="rot-ask-give" onClick={() => { const dr = ask.toRow - ask.from.r0; push(moved(over, ask.from, dr, 0), selOf({ ...ask.from, r0: ask.toRow, r1: ask.toRow })); setAsk(null); }}>Replace their days</button>
            <button className="btn" onClick={() => setAsk(null)}>Cancel</button>
          </div>
        </Modal>
      )}
      {modal === 'who' && q && oneRow && (
        <WhoWith title={`${selWho}, ${dayText(days[q.d0])}${q.d1 > q.d0 ? ` to ${dayText(days[q.d1])}` : ''}`} groups={groups} people={people} codes={codes} self={rows[q.r0]}
          has={(id) => { const out: string[] = []; for (let d = q.d0; d <= q.d1; d++) { const c = get(id, days[d]); if (c && !out.includes(c)) out.push(c); } return out; }}
          onClose={() => setModal(null)}
          onSwap={(id) => { const r = rows.indexOf(id); push(swapped(over, q, id), selOf({ ...q, r0: r, r1: r })); setModal(null); }}
          onGive={(id) => { const r = rows.indexOf(id); push(moved(over, q, r - q.r0, 0), selOf({ ...q, r0: r, r1: r })); setModal(null); }} />
      )}
      {modal === 'discard' && (
        <Modal title={`Discard the draft of ${monthName(data.month)}?`} onClose={() => setModal(null)}>
          <div className="row"><button className="btn danger" data-testid="rot-discard" disabled={busy} onClick={discard}>Discard</button><button className="btn" onClick={() => setModal(null)}>Keep it</button></div>
        </Modal>
      )}
      {modal === 'publish' && (
        <Modal title={`Publish ${monthName(data.month)}?`} onClose={() => setModal(null)}>
          <div className="col">
            <span className="small">{nDays(changes.length)} changed for {summary.length === 1 ? '1 person' : `${summary.length} people`}.</span>
            <Effects effects={effects} />
            <div className="row"><button className="btn primary" data-testid="rot-publish" disabled={busy} onClick={publish}>{busy ? 'Publishing…' : 'Publish'}</button><button className="btn" onClick={() => setModal(null)}>Not yet</button></div>
          </div>
        </Modal>
      )}
    </div>
  );
}

interface RowActs { pick: (r: number, d: number) => void; train: (id: number) => void; type: (text: string) => void; typed: () => void; typeKey: (e: RKeyboardEvent) => void }

/** One person's month in the planner. Everything it is given is plain text and numbers, or the same from one change to the
 *  next, so moving about, selecting and typing draw only the rows they touch. */
const PlanRow = memo(function PlanRow({ id, name, r, days, today, codes, travel, prot, dueOn, flagged, cells, diff, s0, s1, top, bottom, g0, g1, cur, handles, selEmpty, typing, due: band, todo, dueText, atOnce, now }: {
  id: number; name: string; r: number; days: string[]; today: string; codes: Map<string, Code>; travel: Map<string, Task>; prot: Set<string>; dueOn: Map<string, PlanItem>; flagged: boolean;
  /** The code of each day, a line each, and whether it differs from the published month, a 1 or 0 each. */
  cells: string; diff: string;
  /** The days selected on this row (-1: none), whether the block starts or ends at it, and the days being filled in. */
  s0: number; s1: number; top: boolean; bottom: boolean; g0: number; g1: number;
  /** The active day. first: nothing is selected yet, and Tab lands on the first day. */
  cur: number | 'first' | null; handles: boolean; selEmpty: boolean; typing: { text: string; bad: boolean } | null;
  due: string | null; todo: number; dueText: string; atOnce: boolean; now: { current: RowActs };
}) {
  const { row, drawn } = useDrawn(atOnce);
  const list = cells.split('\n');
  const worked = list.filter((c) => c && (codes.get(c)?.kind ?? 'other') !== 'off').length;
  return (
    <tr ref={row} className={s0 >= 0 ? 'focus' : undefined}>
      <th className="rot-name"><div><span className="cs-nm" title={name}>{name}</span>{flagged && <span className="rot-flag" title="Rest problem" aria-label="Rest problem">!</span>}
        {band && <button className={`rot-train ${band}`} data-testid="rot-train-badge" onClick={() => now.current.train(id)} title={dueText} aria-label={`${name}: ${todo ? `${todo} training to plan` : 'training planned'}`}>{todo || '✓'}</button>}</div></th>
      {!drawn ? <td colSpan={days.length} /> : days.map((x, d) => {
        const c = list[d] || null;
        const k = c ? codes.get(c) : undefined;
        const t = travel.get(key(id, x));
        const off = !c || k?.kind === 'off';
        const inSel = s0 >= 0 && d >= s0 && d <= s1;
        const inGhost = g0 >= 0 && d >= g0 && d <= g1;
        const changed = diff[d] === '1';
        const active = cur === d;
        const due = dueOn.get(key(id, x));
        const cls = [isWeekend(x) ? 'we' : '', x === today ? 'today' : '', inSel ? 'sel' : '', inSel && top ? 'sel-t' : '', inSel && bottom ? 'sel-b' : '', inSel && d === s0 ? 'sel-a' : '', inSel && d === s1 ? 'sel-z' : '', inGhost ? 'ghost sel-t sel-b' : '', changed ? 'diff' : '', active ? 'cur' : ''].filter(Boolean).join(' ');
        const grips = inSel && handles;
        return (
          <td key={x} className={cls || undefined}>
            <button className={`rot-cell${c && !(t && off) ? ` bar${c.length > 4 ? ' longer' : c.length > 3 ? ' long' : ''}` : ''}${prot.has(key(id, x)) && !c ? ' rot-prot' : ''}`} data-r={r} data-d={d} tabIndex={active || (cur === 'first' && d === 0) ? 0 : -1} style={c && !(t && off) ? codeStyle(k?.color ?? null) : undefined}
              aria-pressed={inSel} title={due ? `${due.item} expires` : undefined}
              aria-label={`${name}, ${dayText(x)}: ${c ?? 'nothing'}${changed ? ', changed' : ''}${t ? `, flight ${t.kind}: ${BADGE[t.c.state].text}` : ''}${due ? `, ${due.item} expires` : ''}`}
              onClick={(e) => { if (e.detail === 0) now.current.pick(r, d); }}>
              {t && off ? <Plane kind={t.kind} state={t.c.state} /> : c ?? ''}{t && !off && <i className={`rot-dot ${t.c.state}`} aria-hidden="true" />}
              {due && <span className={`rot-due ${BAND[due.band]}`} aria-hidden="true" />}
              {grips && !selEmpty && top && d === s0 && <span className="rot-grab move" data-grab="move" title="Drag to move" aria-hidden="true" />}
              {grips && bottom && d === s1 && <span className="rot-grab fill" data-grab="fill" title="Drag to repeat" aria-hidden="true" />}
              {grips && top && bottom && d === s0 && <span className="rot-handle a" data-grab="a" aria-hidden="true" />}
              {grips && top && bottom && d === s1 && <span className="rot-handle z" data-grab="z" aria-hidden="true" />}
            </button>
            {active && typing && (
              <input className={`rot-type${typing.bad ? ' bad' : ''}`} autoFocus value={typing.text} aria-label="Code" data-testid="rot-type" title={typing.bad ? 'Not a code on the list' : undefined}
                onChange={(e) => now.current.type(e.target.value.toUpperCase())} onBlur={() => now.current.typed()} onKeyDown={(e) => now.current.typeKey(e)} />
            )}
          </td>
        );
      })}
      <td className="rot-sum">{worked || ''}</td>
    </tr>
  );
});

interface EffectList {
  fresh: Finding[]; fixed: Finding[]; hadOne: Set<number>; toBook: { t: Task; was: string | null }[]; adrift: (Booking & { name: string })[]; left: number; clear: boolean;
}
/** What publishing the draft would do, line by line. */
function Effects({ effects }: { effects: EffectList | null }) {
  if (!effects) return <span className="small muted">Checking…</span>;
  return (
    <>
      {effects.fresh.map((f) => <div key={`n${f.personId}${f.from}`} className="rot-effect bad"><b>{effects.hadOne.has(f.personId) ? 'Still a rest problem' : 'New rest problem'}: {f.name}.</b> {f.title}. {f.fix}.</div>)}
      {effects.adrift.map((s) => <div key={`s${s.id}`} className="rot-effect warn"><b>Flight no longer fits: {s.name}.</b> Flight {s.kind === 'in' ? 'in' : 'home'}, {dayText(s.day)}{s.legs[0]?.flight ? ` (${s.legs.map((l) => l.flight).filter(Boolean).join(' + ')})` : ''}. Rebook it.</div>)}
      {effects.toBook.length > 0 && <div className="rot-effect warn"><b>Flights to book:</b> {effects.toBook.map(({ t, was }) => `${t.r.name} ${t.kind === 'in' ? 'in by' : 'home'} ${dayText(t.c.needBy)}${was ? ` (was ${dayText(was)})` : ''}`).join('; ')}.</div>}
      {effects.fixed.map((f) => <div key={`f${f.personId}${f.from}`} className="rot-effect ok"><b>Fixed: {f.name}.</b> {f.title}.</div>)}
      {effects.clear && !effects.fixed.length && <div className="rot-effect ok">No problems.</div>}
      {effects.left > 0 && <span className="small muted">{effects.left === 1 ? '1 earlier rest problem remains.' : `${effects.left} earlier rest problems remain.`}</span>}
    </>
  );
}

/** The arrow on undo, turned round for redo. */
const Turn = ({ flip }: { flip?: boolean }) => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={flip ? { transform: 'scaleX(-1)' } : undefined}><path d="M8.5 5 4.5 9l4 4M5 9h9.5a5 5 0 0 1 0 10H10" /></svg>;

/** Who to swap these days with, or give them to: everyone on the month, with what they have on those days. */
function WhoWith({ title, groups, people, codes, self, has, onClose, onSwap, onGive }: {
  title: string; groups: { name: string; people: number[] }[]; people: Map<number, Person>; codes: Map<string, Code>; self: number;
  has: (id: number) => string[]; onClose: () => void; onSwap: (id: number) => void; onGive: (id: number) => void;
}) {
  return (
    <Modal title={title} onClose={onClose}>
      <div className="rot-who">
        {groups.map((g) => [
          g.name ? <div key={`g-${g.name}`} className="rot-who-group">{g.name}</div> : null,
          ...g.people.filter((id) => id !== self && people.has(id)).map((id) => {
            const theirs = has(id);
            return (
              <div key={`${g.name}-${id}`} className="rot-who-row" data-testid="rot-who-row">
                <span className="grow"><b>{people.get(id)!.name}</b> {theirs.length
                  ? theirs.map((c) => <span key={c} className="rot-code" style={codeStyle(codes.get(c)?.color ?? null)}>{c}</span>)
                  : <span className="small muted">free</span>}</span>
                {theirs.length > 0 && <button className="btn small" onClick={() => onSwap(id)}>Swap</button>}
                <button className="btn small" onClick={() => onGive(id)}>Give</button>
              </div>
            );
          }),
        ])}
      </div>
    </Modal>
  );
}
