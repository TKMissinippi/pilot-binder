// Rotations, Change schedule: the month as a board you rearrange. Tap a rotation to pick it up, drag it to other days
// or onto another pilot, pull its ends to make it longer or shorter, or pick a code and paint days with it. Nothing is
// saved until Save: every change can be undone, and the page says what the changes do (rest problems, flights to
// book, booked flights that no longer fit) before anything is written. Server: PUT /rotations/days/batch.
import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { api } from '../api';
import { Modal, errText } from '../ui';
import { BADGE, DOW, addDays, codeGroups, dayText, inkOn, monthName, tasksOf } from './rotationShared';
import type { Booking, Code, Data, Finding, Person, Rest, Rotation, Task } from './rotationShared';

/** Days changed from what is saved: "person|day" to the new code, null for nothing on the day. */
type Cells = Map<string, string | null>;
interface Sel { personId: number; from: string; to: string }
/** One change, as a person would say it. origin: where a moved or stretched block started, so nudges add up. */
interface Step { over: Cells; label: string; sel: Sel | null; tag?: string; origin?: Sel }
interface Preview { rotations: Rotation[]; strays: (Booking & { name: string })[]; rest: Rest }
type Drag =
  | { kind: 'paint'; personId: number; a: string; b: string; code: string | null }
  | { kind: 'range'; personId: number; a: string; b: string; moved: boolean }
  | { kind: 'move'; origin: Sel; day0: string; toPerson: number; delta: number; moved: boolean }
  | { kind: 'edge'; edge: 'a' | 'z'; origin: Sel; empty: boolean; day: string };

const key = (p: number, d: string) => `${p}|${d}`;
const span = (a: string, b: string) => { const out: string[] = []; for (let x = a; x <= b; x = addDays(x, 1)) out.push(x); return out; };
const between = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const spanText = (a: string, b: string) => (a === b ? dayText(a) : `${dayText(a)} to ${dayText(b)}`);
const nDays = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
const sameSel = (a: Sel | null, b: Sel | null) => !!a && !!b && a.personId === b.personId && a.from === b.from && a.to === b.to;

export function ScheduleEditor({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (msg: string) => void }) {
  const base = useMemo(() => new Map(data.days.map((x) => [key(x.personId, x.day), x.code])), [data.days]);
  const codes = useMemo(() => new Map(data.settings.codes.map((c) => [c.code, c])), [data.settings.codes]);
  const people = useMemo(() => new Map(data.people.map((p) => [p.id, p])), [data.people]);
  const days = useMemo(() => span(data.first, data.last), [data.first, data.last]);
  const groups = data.sheet?.groups ?? [];

  const [steps, setSteps] = useState<Step[]>([]);
  const [at, setAt] = useState(0);
  const [sel, setSel] = useState<Sel | null>(null);
  const [brush, setBrush] = useState<string | null | undefined>(undefined); // undefined: not painting; null: the eraser
  const [drag, setDrag] = useState<Drag | null>(null);
  const [ask, setAsk] = useState<{ origin: Sel; toPerson: number } | null>(null);
  const [withWho, setWithWho] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [detail, setDetail] = useState(false);
  const [pv, setPv] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const x0 = useRef(0); // where the drag started, across the screen

  const over: Cells = at ? steps[at - 1].over : new Map();
  const getIn = (o: Cells) => (p: number, d: string) => (o.has(key(p, d)) ? o.get(key(p, d))! : base.get(key(p, d)) ?? null);
  const get = getIn(over);
  const name = (id: number) => people.get(id)?.name ?? '';
  const inMonth = (d: string) => d >= data.first && d <= data.last;

  // ----- what a change does to the days -----

  /** `change` laid over `o`; a day put back to what is saved is no longer a change. */
  function lay(o: Cells, change: Cells): Cells {
    const out = new Map(o);
    for (const [k, v] of change) { if ((base.get(k) ?? null) === v) out.delete(k); else out.set(k, v); }
    return out;
  }
  /** What is on these days, in words: "JR3", "GS, PPC, JR3", or "days" when there is nothing. */
  function what(o: Cells, s: Sel, plain = false): string {
    const seen = [...new Set(span(s.from, s.to).map((d) => getIn(o)(s.personId, d)).filter(Boolean))] as string[];
    if (!seen.length) return plain ? 'nothing' : 'days';
    const rotation = !plain && seen.some((c) => { const k = codes.get(c)?.kind; return k === 'duty' || k === 'extends'; });
    return `${seen.slice(0, 3).join(', ')}${seen.length > 3 ? '…' : ''}${rotation ? ' rotation' : ''}`;
  }
  /** The block moved by `delta` days, onto `toPerson`: the days it leaves are emptied, where it lands is replaced. */
  function moved(o: Cells, s: Sel, toPerson: number, delta: number): Cells {
    const g = getIn(o); const src = span(s.from, s.to); const vals = src.map((d) => g(s.personId, d));
    const ch: Cells = new Map();
    for (const d of src) ch.set(key(s.personId, d), null);
    src.forEach((d, i) => ch.set(key(toPerson, addDays(d, delta)), vals[i]));
    return lay(o, ch);
  }
  /** Two people trade what they have on the same days. */
  function swapped(o: Cells, s: Sel, other: number): Cells {
    const g = getIn(o); const ch: Cells = new Map();
    for (const d of span(s.from, s.to)) { ch.set(key(s.personId, d), g(other, d)); ch.set(key(other, d), g(s.personId, d)); }
    return lay(o, ch);
  }
  /** The block made longer (new days take the code at that end) or shorter (days cut off are emptied). */
  function shaped(o: Cells, s: Sel, from: string, to: string): Cells {
    const g = getIn(o); const ch: Cells = new Map();
    for (const d of span(s.from, s.to)) if (d < from || d > to) ch.set(key(s.personId, d), null);
    for (const d of span(from, to)) { if (d < s.from) ch.set(key(s.personId, d), g(s.personId, s.from)); if (d > s.to) ch.set(key(s.personId, d), g(s.personId, s.to)); }
    return lay(o, ch);
  }
  function painted(o: Cells, s: Sel, code: string | null): Cells {
    return lay(o, new Map(span(s.from, s.to).map((d) => [key(s.personId, d), code])));
  }
  /** The rotation (flying, standby, training in a row) or the run of one code that a day belongs to. */
  function blockAt(personId: number, day: string): Sel {
    const cls = (d: string) => { const c = get(personId, d); if (!c) return null; const k = codes.get(c)?.kind; return k === 'duty' || k === 'extends' ? '*rotation' : c; };
    const c = cls(day);
    if (!c) return { personId, from: day, to: day };
    let from = day; let to = day;
    while (inMonth(addDays(from, -1)) && cls(addDays(from, -1)) === c) from = addDays(from, -1);
    while (inMonth(addDays(to, 1)) && cls(addDays(to, 1)) === c) to = addDays(to, 1);
    return { personId, from, to };
  }
  const isEmpty = (s: Sel) => span(s.from, s.to).every((d) => !get(s.personId, d));

  // ----- the list of changes, with undo -----

  function push(step: Step, replaceTop = false) {
    const kept = steps.slice(0, replaceTop ? at - 1 : at);
    const before = kept.at(-1)?.over ?? new Map();
    const same = before.size === step.over.size && [...step.over].every(([k, v]) => before.get(k) === v && before.has(k));
    // A change that changes nothing (dragged back to where it was) leaves no line behind.
    const next = same ? kept : [...kept, step];
    setSteps(next); setAt(next.length); setSel(step.sel); setErr(null);
  }
  /** Moves or stretches the selection. Nudging the same block again and again stays one line in the list. */
  function place(s: Sel, toPerson: number, from: string, to: string) {
    const top = at ? steps[at - 1] : null;
    const kind = between(s.from, s.to) === between(from, to) ? 'move' : 'shape';
    const again = top?.tag === kind && top.origin && sameSel(top.sel, s);
    const origin = again ? top!.origin! : s;
    const o = again ? (at > 1 ? steps[at - 2].over : new Map()) : over;
    const target = { personId: toPerson, from, to };
    if (kind === 'move') {
      const delta = between(origin.from, from);
      const label = toPerson !== origin.personId
        ? `${what(o, origin)} (${spanText(origin.from, origin.to)}) given from ${name(origin.personId)} to ${name(toPerson)}${delta ? `, now ${spanText(from, to)}` : ''}`
        : `${name(toPerson)}: ${what(o, origin)} moved ${nDays(Math.abs(delta))} ${delta > 0 ? 'later' : 'earlier'}, now ${spanText(from, to)}`;
      push({ over: moved(o, origin, toPerson, delta), label, sel: target, tag: kind, origin }, !!again);
    } else {
      push({ over: shaped(o, origin, from, to), label: `${name(toPerson)}: ${what(o, origin)} now ${spanText(from, to)} (${nDays(between(from, to) + 1)}, was ${between(origin.from, origin.to) + 1})`, sel: target, tag: kind, origin }, !!again);
    }
  }
  function paint(s: Sel, code: string | null) {
    push({ over: painted(over, s, code), label: `${name(s.personId)}: ${spanText(s.from, s.to)} ${code ? `set to ${code}` : 'cleared'}`, sel: code ? s : null });
  }
  function swap(s: Sel, other: number) {
    push({ over: swapped(over, s, other), label: `${name(s.personId)} and ${name(other)} swapped ${spanText(s.from, s.to)}`, sel: { ...s, personId: other } });
  }
  const undo = () => { if (at) { setAt(at - 1); setSel(null); } };
  const redo = () => { if (at < steps.length) { setAt(at + 1); setSel(steps[at].sel); } };

  /** By the buttons and the arrow keys: the whole block a day earlier or later, or one end of it. */
  function nudge(part: 'all' | 'a' | 'z', by: number) {
    if (!sel) return;
    const from = part === 'z' ? sel.from : addDays(sel.from, by); const to = part === 'a' ? sel.to : addDays(sel.to, by);
    if (!inMonth(from) || !inMonth(to) || from > to) return;
    if (isEmpty(sel)) setSel({ ...sel, from, to }); else place(sel, sel.personId, from, to);
  }

  // ----- what the changes would do (asked of the server a moment after each change; nothing is saved) -----

  const changes = useMemo(() => [...over].map(([k, code]) => { const [p, day] = k.split('|'); return { personId: Number(p), day, code }; }), [over]);
  useEffect(() => {
    const id = ++seq.current;
    if (!changes.length) { setPv(null); return; }
    const t = setTimeout(() => {
      api.put<Preview>('/rotations/days/batch', { month: data.month, changes, preview: true }).then((r) => { if (seq.current === id) setPv(r); }, () => {});
    }, 200);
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

  // ----- saving and leaving -----

  async function save() {
    setBusy(true); setErr(null);
    try {
      const r = await api.put<{ days: number; people: number }>('/rotations/days/batch', { month: data.month, changes });
      onSaved(`${monthName(data.month)} saved: ${nDays(r.days)} changed for ${r.people === 1 ? '1 person' : `${r.people} people`}.`);
    } catch (e) { setErr(errText(e)); setBusy(false); }
  }
  useEffect(() => {
    if (!changes.length) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changes.length]);

  // Keys: Ctrl+Z and Ctrl+Y, Esc, Delete, and the arrows to move what is selected (Shift: its last day, Alt: its first).
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    const el = e.target as HTMLElement;
    if (el.closest('input, select, textarea, [role=dialog]') || ask || withWho || leaving) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    else if (e.key === 'Escape') { if (brush !== undefined) setBrush(undefined); else setSel(null); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && sel && !isEmpty(sel)) { e.preventDefault(); paint(sel, null); }
    else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && sel) { e.preventDefault(); nudge(e.shiftKey ? 'z' : e.altKey ? 'a' : 'all', e.key === 'ArrowLeft' ? -1 : 1); }
  };
  useEffect(() => { const k = (e: KeyboardEvent) => keys.current(e); window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, []);

  // ----- the pointer: tap, drag, pull an end, paint -----

  function cellAt(x: number, y: number): { p: number; d: string } | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-d]');
    return el ? { p: Number(el.dataset.p), d: el.dataset.d! } : null;
  }
  function down(e: RPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || busy) return;
    const t = e.target as HTMLElement;
    const handle = t.closest<HTMLElement>('[data-handle]');
    const cell = t.closest<HTMLElement>('[data-d]');
    if (!cell) return;
    const p = Number(cell.dataset.p); const d = cell.dataset.d!;
    let next: Drag;
    x0.current = e.clientX;
    if (handle && sel) next = { kind: 'edge', edge: handle.dataset.handle as 'a' | 'z', origin: sel, empty: isEmpty(sel), day: handle.dataset.handle === 'a' ? sel.from : sel.to };
    else if (brush !== undefined) next = { kind: 'paint', personId: p, a: d, b: d, code: brush };
    else if (sel && sel.personId === p && d >= sel.from && d <= sel.to && !isEmpty(sel)) next = { kind: 'move', origin: sel, day0: d, toPerson: p, delta: 0, moved: false };
    else next = { kind: 'range', personId: p, a: d, b: d, moved: false };
    // A finger scrolls the schedule unless it starts on what is selected, on a handle, or while painting (styles.css).
    if (e.pointerType === 'touch' && next.kind === 'range') { setDrag(next); return; }
    e.preventDefault();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* an old browser: the drag still works inside the table */ }
    setDrag(next);
  }
  function move(e: RPointerEvent<HTMLDivElement>) {
    if (!drag) return;
    if (e.pointerType === 'touch' && drag.kind === 'range') return;
    const w = wrap.current;
    // Dragged to the left or right edge of the schedule, it scrolls along.
    if (w) { const r = w.getBoundingClientRect(); const names = w.querySelector('tbody th.rot-name')?.getBoundingClientRect().width ?? 150; if (e.clientX > r.right - 24 && e.clientX > x0.current) w.scrollLeft += 14; else if (e.clientX < r.left + names + 14 && e.clientX < x0.current) w.scrollLeft -= 14; }
    const c = cellAt(e.clientX, e.clientY);
    if (!c) return;
    if (drag.kind === 'paint') { if (c.d !== drag.b) setDrag({ ...drag, b: c.d }); }
    else if (drag.kind === 'range') { if (c.d !== drag.b) setDrag({ ...drag, b: c.d, moved: true }); }
    else if (drag.kind === 'edge') { if (c.d !== drag.day) setDrag({ ...drag, day: c.d }); }
    else {
      // Onto another pilot: the same days, so a hand that wanders sideways doesn't also shift the dates.
      let delta = c.p === drag.origin.personId ? between(drag.day0, c.d) : 0;
      delta = Math.max(between(drag.origin.from, data.first), Math.min(between(drag.origin.to, data.last), delta));
      if (delta !== drag.delta || c.p !== drag.toPerson) setDrag({ ...drag, delta, toPerson: c.p, moved: true });
    }
  }
  function up() {
    const g = drag;
    setDrag(null);
    if (!g) return;
    if (g.kind === 'paint') paint({ personId: g.personId, from: g.a < g.b ? g.a : g.b, to: g.a < g.b ? g.b : g.a }, g.code);
    else if (g.kind === 'range') {
      if (g.moved) setSel({ personId: g.personId, from: g.a < g.b ? g.a : g.b, to: g.a < g.b ? g.b : g.a });
      else setSel(blockAt(g.personId, g.a));
    } else if (g.kind === 'edge') {
      const s = edged(g);
      if (g.empty) setSel(s); else if (!sameSel(s, g.origin)) place(g.origin, s.personId, s.from, s.to);
    } else if (!g.moved || (g.delta === 0 && g.toPerson === g.origin.personId)) {
      // A second tap on a block picks the one day under the finger.
      if (!g.moved && g.origin.from !== g.origin.to) setSel({ personId: g.origin.personId, from: g.day0, to: g.day0 });
    } else if (g.toPerson !== g.origin.personId && span(g.origin.from, g.origin.to).some((d) => get(g.toPerson, d))) setAsk({ origin: g.origin, toPerson: g.toPerson });
    else place(g.origin, g.toPerson, addDays(g.origin.from, g.delta), addDays(g.origin.to, g.delta));
  }
  const edged = (g: Extract<Drag, { kind: 'edge' }>): Sel => (g.edge === 'a'
    ? { ...g.origin, from: g.day > g.origin.to ? g.origin.to : g.day }
    : { ...g.origin, to: g.day < g.origin.from ? g.origin.from : g.day });

  // While something is being dragged, the board shows where it would land.
  let shown = over; let shownSel = sel; let ghost: Sel | null = null;
  if (drag?.kind === 'paint') { ghost = { personId: drag.personId, from: drag.a < drag.b ? drag.a : drag.b, to: drag.a < drag.b ? drag.b : drag.a }; shown = painted(over, ghost, drag.code); }
  else if (drag?.kind === 'range' && drag.moved) shownSel = { personId: drag.personId, from: drag.a < drag.b ? drag.a : drag.b, to: drag.a < drag.b ? drag.b : drag.a };
  else if (drag?.kind === 'edge') { shownSel = edged(drag); if (!drag.empty) shown = shaped(over, drag.origin, shownSel.from, shownSel.to); }
  else if (drag?.kind === 'move' && drag.moved) {
    shownSel = { personId: drag.toPerson, from: addDays(drag.origin.from, drag.delta), to: addDays(drag.origin.to, drag.delta) };
    shown = moved(over, drag.origin, drag.toPerson, drag.delta);
  }
  const see = getIn(shown);

  const rotations = pv && changes.length ? pv.rotations : data.rotations;
  const rest = pv && changes.length ? pv.rest : data.rest;
  const travel = new Map<string, Task>();
  for (const r of rotations) if (r.booksFlights) for (const [kind, c] of [['in', r.flyIn], ['home', r.flyHome]] as const) if (c.state !== 'not_ours' && c.state !== 'unknown') travel.set(key(r.personId, c.needBy), { r, kind, c });
  const prot = new Set(rest.protected.map((x) => key(x.personId, x.day)));
  const flagged = new Set(rest.findings.map((f) => f.personId));
  const selPerson = sel ? people.get(sel.personId) : undefined;
  const selEmpty = sel ? isEmpty(sel) : true;
  // The bar reads out where a dragged block is now, as it moves.
  const bar = shownSel ?? sel;
  const list = steps.slice(0, at);

  const chip = (c: Code) => (
    <button key={c.code} className={`rot-brush${brush === c.code ? ' on' : ''}`} style={{ background: c.color ?? '#EEF0F3', color: inkOn(c.color) }} title={c.label || c.code}
      aria-label={c.label ? `${c.code}: ${c.label}` : c.code} aria-pressed={brush === c.code}
      onClick={() => { if (sel && brush === undefined) paint(sel, c.code); else setBrush(brush === c.code ? undefined : c.code); }}>{c.code}</button>
  );

  return (
    <div className={`rot-edit${brush !== undefined ? ' painting' : ''}${drag ? ' dragging' : ''}`} data-testid="rot-editor">
      <div className="rot-edit-top">
        <div className="row rot-edit-bar">
          <b className="rot-edit-title">Changing {monthName(data.month)}</b>
          <button className="btn small" onClick={undo} disabled={!at || busy} data-testid="rot-undo" title="Ctrl+Z">↶ Undo</button>
          <button className="btn small" onClick={redo} disabled={at >= steps.length || busy} data-testid="rot-redo" title="Ctrl+Y">↷ Redo</button>
          <span className="small muted grow" data-testid="rot-edit-count" aria-live="polite">{changes.length ? `${at === 1 ? '1 change' : `${at} changes`}, not saved yet` : 'Nothing changed yet. Nothing is saved until you press Save.'}</span>
          <button className="btn small" onClick={() => (changes.length ? setLeaving(true) : onClose())} disabled={busy} data-testid="rot-edit-cancel">{changes.length ? 'Discard' : 'Done'}</button>
          <button className="btn small primary" onClick={save} disabled={!changes.length || busy} data-testid="rot-edit-save">{busy ? 'Saving…' : 'Save changes'}</button>
        </div>
        {err && <div className="flash err">{err}</div>}
        <div className="rot-palette" role="group" aria-label="Codes">
          {codeGroups(data.settings.codes).map((g) => <span key={g.title} className="rot-palette-group" title={g.title}>{g.codes.map(chip)}</span>)}
          <span className="rot-palette-group"><button className={`rot-brush erase${brush === null ? ' on' : ''}`} aria-pressed={brush === null} aria-label="Clear days"
            onClick={() => { if (sel && brush === undefined) { if (!selEmpty) paint(sel, null); } else setBrush(brush === null ? undefined : null); }}>Clear</button></span>
        </div>
        {brush !== undefined ? (
          <div className="row rot-sel-bar painting" data-testid="rot-paint-bar">
            <span className="grow"><b>Filling in {brush ?? 'empty days'}.</b> Tap a day, or drag across several.</span>
            <button className="btn small" onClick={() => setBrush(undefined)}>Stop filling in</button>
          </div>
        ) : sel && selPerson ? (
          <div className="row rot-sel-bar" data-testid="rot-sel-bar">
            <span className="rot-sel-what" data-testid="rot-sel-what"><b>{name(bar!.personId)}</b> · {spanText(bar!.from, bar!.to)} · {nDays(between(bar!.from, bar!.to) + 1)}</span>
            {selEmpty ? <span className="small muted grow">Empty. Tap a code above to fill {sel.from === sel.to ? 'it' : 'these days'} in, or pull the ends for more days.</span> : (
              <>
                <span className="rot-nudge" role="group" aria-label="Move"><i>Move</i><button className="btn small" aria-label="Move a day earlier" onClick={() => nudge('all', -1)}>◀</button><button className="btn small" aria-label="Move a day later" onClick={() => nudge('all', 1)}>▶</button></span>
                <span className="rot-nudge" role="group" aria-label="First day"><i>First day</i><button className="btn small" aria-label="Start a day earlier" onClick={() => nudge('a', -1)}>◀</button><button className="btn small" aria-label="Start a day later" onClick={() => nudge('a', 1)}>▶</button></span>
                <span className="rot-nudge" role="group" aria-label="Last day"><i>Last day</i><button className="btn small" aria-label="End a day earlier" onClick={() => nudge('z', -1)}>◀</button><button className="btn small" aria-label="End a day later" onClick={() => nudge('z', 1)}>▶</button></span>
                <span className="grow" />
                <button className="btn small" onClick={() => setWithWho(true)} data-testid="rot-swap">Swap or give…</button>
                <button className="btn small danger" onClick={() => paint(sel, null)} data-testid="rot-clear">Clear</button>
              </>
            )}
            <button className="btn small" aria-label="Unselect" onClick={() => setSel(null)}>✕</button>
          </div>
        ) : (
          <div className="rot-sel-bar rot-how small" data-testid="rot-how">
            <span><b>Move:</b> tap a rotation, then drag it to other days or onto another pilot.</span>
            <span><b>Longer or shorter:</b> pull its ends.</span>
            <span><b>Fill in:</b> tap a code above, then tap or drag across days.</span>
          </div>
        )}
        <div className="rot-impact" data-testid="rot-effects">
          <button className="rot-impact-line" aria-expanded={detail && list.length > 0} disabled={!list.length} onClick={() => setDetail(!detail)} data-testid="rot-effects-open">
            {!list.length ? <span className="small muted">Every change is checked as you go: the rest rules, flights to book, and flights already booked.</span>
              : !effects ? <span className="small muted">Checking…</span> : (
                <>
                  {effects.fresh.length > 0 && <span className="rot-pill bad">{effects.fresh.length === 1 ? `Rest problem: ${effects.fresh[0].name}` : `${effects.fresh.length} rest problems`}</span>}
                  {effects.adrift.length > 0 && <span className="rot-pill warn">{effects.adrift.length === 1 ? `Booked flight no longer fits: ${effects.adrift[0].name}` : `${effects.adrift.length} booked flights no longer fit`}</span>}
                  {effects.toBook.length > 0 && <span className="rot-pill warn">{effects.toBook.length === 1 ? '1 flight to book changes' : `${effects.toBook.length} flights to book change`}</span>}
                  {effects.fixed.length > 0 && <span className="rot-pill ok">{effects.fixed.length === 1 ? `Rest problem fixed: ${effects.fixed[0].name}` : `${effects.fixed.length} rest problems fixed`}</span>}
                  {effects.clear && <span className="rot-pill ok">No new rest problems, no flights to change</span>}
                </>
              )}
            {list.length > 0 && <span className="rot-impact-more">{detail ? 'Hide details ▴' : 'Details ▾'}</span>}
          </button>
          {detail && list.length > 0 && (
            <div className="card rot-effects" data-testid="rot-effects-detail">
              <div className="col">
                <b className="tiny muted rot-chip-head">Your changes</b>
                <ol className="rot-steps">{list.slice().reverse().map((s, i) => <li key={list.length - i} value={list.length - i}>{s.label}</li>)}</ol>
              </div>
              <div className="col" aria-live="polite">
                <b className="tiny muted rot-chip-head">What this does</b>
                {!effects ? <span className="small muted">Checking…</span> : (
                  <>
                    {effects.fresh.map((f) => <div key={`n${f.personId}${f.from}`} className="rot-effect bad"><b>{effects.hadOne.has(f.personId) ? 'Still a rest problem' : 'New rest problem'}: {f.name}.</b> {f.title}. {f.fix}.</div>)}
                    {effects.adrift.map((s) => <div key={`s${s.id}`} className="rot-effect warn"><b>Booked flight no longer fits: {s.name}.</b> The flight {s.kind === 'in' ? 'in' : 'home'} booked for the rotation {s.kind === 'in' ? 'starting' : 'ending'} {dayText(s.day)}{s.legs[0]?.flight ? ` (${s.legs.map((l) => l.flight).filter(Boolean).join(' + ')})` : ''} will need changing with the travel agency.</div>)}
                    {effects.toBook.length > 0 && <div className="rot-effect warn"><b>Flights to book:</b> {effects.toBook.map(({ t, was }) => (was ? `${t.r.name}'s flight ${t.kind === 'in' ? 'in' : 'home'} moves from ${dayText(was)} to ${dayText(t.c.needBy)}` : `${t.r.name} needs a flight ${t.kind === 'in' ? 'in by' : 'home on'} ${dayText(t.c.needBy)}`)).join('; ')}.</div>}
                    {effects.fixed.map((f) => <div key={`f${f.personId}${f.from}`} className="rot-effect ok"><b>Fixed: {f.name}.</b> {f.title} is no longer a problem.</div>)}
                    {effects.clear && !effects.fixed.length && <div className="rot-effect ok">No new rest problems, and no flights to change.</div>}
                    {effects.left > 0 && <span className="small muted">{effects.left === 1 ? '1 rest problem' : `${effects.left} rest problems`} from before {effects.left === 1 ? 'is' : 'are'} still there.</span>}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      <section className="card rot-grid-card">
        <div className="rot-grid-wrap" ref={wrap} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDrag(null)}>
          <table className="rot-grid">
            <thead>
              <tr><th className="rot-name" />{days.map((x) => <th key={x} className={x === data.today ? 'today' : ''}>{DOW[new Date(`${x}T12:00:00Z`).getUTCDay()][0]}<br />{Number(x.slice(8))}</th>)}</tr>
            </thead>
            <tbody>
              {groups.map((g) => [
                g.name ? <tr key={`g-${g.name}`} className="rot-group"><th colSpan={days.length + 1}><span>{g.name}</span></th></tr> : null,
                ...g.people.map((id) => {
                  const p = people.get(id);
                  if (!p) return null;
                  const on = shownSel?.personId === id ? shownSel : null;
                  return (
                    <tr key={`${g.name}-${id}`} className={on ? 'focus' : undefined}>
                      <th className="rot-name">{flagged.has(id) && <span className="rot-flag" aria-label="Rest problem">!</span>}{p.name}{p.booksFlights && <span aria-label="Flights booked by the office"> ✈</span>}</th>
                      {days.map((x) => {
                        const c = see(id, x);
                        const k = c ? codes.get(c) : undefined;
                        const t = travel.get(key(id, x));
                        const off = !c || k?.kind === 'off';
                        const inSel = !!on && x >= on.from && x <= on.to;
                        const inGhost = !!ghost && ghost.personId === id && x >= ghost.from && x <= ghost.to;
                        const diff = shown.has(key(id, x));
                        const cls = [x === data.today ? 'today' : '', inSel ? 'sel' : '', inSel && x === on!.from ? 'sel-a' : '', inSel && x === on!.to ? 'sel-z' : '', inGhost ? 'ghost' : '', diff ? 'diff' : ''].filter(Boolean).join(' ');
                        return (
                          <td key={x} className={cls || undefined}>
                            <button className={`rot-cell${prot.has(key(id, x)) && !c ? ' rot-prot' : ''}`} data-p={id} data-d={x} style={c ? { background: k?.color ?? '#fff', color: inkOn(k?.color ?? null) } : undefined}
                              aria-pressed={inSel} aria-label={`${p.name}, ${dayText(x)}: ${c ?? 'nothing'}${diff ? ', changed' : ''}${t ? `, flight ${t.kind}: ${BADGE[t.c.state].text}` : ''}`}
                              onClick={(e) => { if (e.detail !== 0) return; if (brush !== undefined) paint({ personId: id, from: x, to: x }, brush); else setSel(blockAt(id, x)); }}>
                              {t && off ? '' : c ?? ''}{t && (off
                                ? <span className={`rot-travel ${t.c.state}`} aria-hidden="true">{t.c.state === 'not_needed' ? <>No<br />flight</> : <>✈<br />{t.kind === 'in' ? 'In' : 'Home'}</>}</span>
                                : <i className={`rot-plane ${t.c.state}`} aria-hidden="true">✈</i>)}
                              {inSel && !drag && brush === undefined && x === on!.from && <span className="rot-handle a" data-handle="a" aria-hidden="true" />}
                              {inSel && !drag && brush === undefined && x === on!.to && <span className="rot-handle z" data-handle="z" aria-hidden="true" />}
                            </button>
                          </td>
                        );
                      })}
                    </tr>
                  );
                }),
              ])}
            </tbody>
          </table>
        </div>
      </section>

      {ask && (
        <Modal title={`${name(ask.toPerson)} already has something on these days`} onClose={() => setAsk(null)}>
          <div className="col">
            <p className="small" style={{ margin: 0 }}>{name(ask.origin.personId)}'s {what(over, ask.origin)}, {spanText(ask.origin.from, ask.origin.to)}. {name(ask.toPerson)} has {what(over, { ...ask.origin, personId: ask.toPerson }, true)} on those days.</p>
            <button className="btn primary" data-testid="rot-ask-swap" onClick={() => { swap(ask.origin, ask.toPerson); setAsk(null); }}>Swap: they trade these days</button>
            <button className="btn" data-testid="rot-ask-give" onClick={() => { place(ask.origin, ask.toPerson, ask.origin.from, ask.origin.to); setAsk(null); }}>Give: {name(ask.toPerson)} takes them, and what they had is replaced</button>
            <button className="btn" onClick={() => setAsk(null)}>Cancel</button>
          </div>
        </Modal>
      )}
      {withWho && sel && selPerson && (
        <WhoWith groups={groups} people={people} codes={codes} sel={sel} person={selPerson} has={(id) => [...new Set(span(sel.from, sel.to).map((d) => get(id, d)).filter(Boolean))] as string[]}
          onClose={() => setWithWho(false)} onSwap={(id) => { swap(sel, id); setWithWho(false); }} onGive={(id) => { place(sel, id, sel.from, sel.to); setWithWho(false); }} />
      )}
      {leaving && (
        <Modal title={`Discard ${at === 1 ? 'this change' : `these ${at} changes`}?`} onClose={() => setLeaving(false)}>
          <div className="col">
            <p className="small" style={{ margin: 0 }}>{monthName(data.month)} goes back to how it was saved.</p>
            <div className="row"><button className="btn danger" data-testid="rot-discard" onClick={onClose}>Discard</button><button className="btn" onClick={() => setLeaving(false)}>Keep changing</button></div>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Who to swap these days with, or give them to: everyone on the month, with what they have on those days. */
function WhoWith({ groups, people, codes, sel, person, has, onClose, onSwap, onGive }: {
  groups: { name: string; people: number[] }[]; people: Map<number, Person>; codes: Map<string, Code>; sel: Sel; person: Person;
  has: (id: number) => string[]; onClose: () => void; onSwap: (id: number) => void; onGive: (id: number) => void;
}) {
  return (
    <Modal title={`${person.name}, ${spanText(sel.from, sel.to)}: who with?`} onClose={onClose}>
      <div className="col">
        <span className="small muted">Swap: the two trade these days. Give: the other person takes them, and {person.name} is left free.</span>
        <div className="rot-who">
          {groups.map((g) => [
            g.name ? <div key={`g-${g.name}`} className="rot-who-group">{g.name}</div> : null,
            ...g.people.filter((id) => id !== sel.personId && people.has(id)).map((id) => {
              const theirs = has(id);
              return (
                <div key={`${g.name}-${id}`} className="rot-who-row" data-testid="rot-who-row">
                  <span className="grow"><b>{people.get(id)!.name}</b> {theirs.length
                    ? theirs.map((c) => <span key={c} className="rot-code" style={{ background: codes.get(c)?.color ?? '#EEF0F3', color: inkOn(codes.get(c)?.color ?? null), marginLeft: 4 }}>{c}</span>)
                    : <span className="small muted">free these days</span>}</span>
                  {theirs.length > 0 && <button className="btn small" onClick={() => onSwap(id)}>Swap</button>}
                  <button className="btn small" onClick={() => onGive(id)}>Give</button>
                </div>
              );
            }),
          ])}
        </div>
      </div>
    </Modal>
  );
}
