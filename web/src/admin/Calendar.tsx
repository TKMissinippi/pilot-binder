// Training calendar: training booked by the office or a training captain, with its trainer, trainees and the
// training items it covers. A month, a week with the hours down the side, or the list of what is coming up.
// Double-tap a day to book on it, drag across days (or down the hours of a day) to book that stretch, double-tap a
// booking to change it. Booking, changing and cancelling tell the trainer and trainees (server: lib/calendar.ts).
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { api, type Me } from '../api';
import { navigate, usePath } from '../router';
import { Flash, Help, Loading, Modal, StatusBadge, fmt, fmtShort, todayIso, useAction, useLoad } from '../ui';
import { EventForm, QuickCreate, addDays, dayName, fromMin, hours, time, toMin, weekday, ScheduleNotes, type CalEvent, type Draft, type Options, type ResultLine, type ScheduleRun, type Standing } from './CalendarForm';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const onDay = (e: CalEvent, d: string) => e.startsOn <= d && (e.endsOn ?? e.startsOn) >= d;
const byTime = (a: CalEvent, b: CalEvent) => (a.startTime ?? '').localeCompare(b.startTime ?? '') || a.id - b.id;
const remindText = (d: number[]) => (d.length ? [...d].sort((a, b) => b - a).map((n) => (n === 0 ? 'on the day' : `${n} day${n === 1 ? '' : 's'} before`)).join(', ') : 'No reminders');
const people = (e: CalEvent) => (e.trainees.length ? e.trainees.map((t) => t.name).join(', ') : 'No trainee yet');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const told = (n: number) => (n === 1 ? '1 person told.' : `${n} people told.`);
const nextMonth = (m: string) => { const [y, n] = m.split('-').map(Number); return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, '0')}`; };
const prevMonth = (m: string) => { const [y, n] = m.split('-').map(Number); return n === 1 ? `${y - 1}-12` : `${y}-${String(n - 1).padStart(2, '0')}`; };

function useMedia(q: string) {
  const [on, setOn] = useState(() => matchMedia(q).matches);
  useEffect(() => { const m = matchMedia(q); const f = () => setOn(m.matches); f(); m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, [q]);
  return on;
}

/** One tap or two: the second tap on the same thing within a moment is a double-tap. Works the same for a mouse and a
 *  finger (phones do not send a double-click). A tap that would open something waits that moment first, so the
 *  second tap can still land. */
function useTaps() {
  const last = useRef({ key: '', at: 0, timer: 0 });
  useEffect(() => () => clearTimeout(last.current.timer), []);
  return (key: string, twice: () => void, once?: () => void, wait = false) => {
    const l = last.current, now = performance.now();
    clearTimeout(l.timer);
    if (l.key === key && now - l.at < 400) { l.key = ''; twice(); return; }
    l.key = key; l.at = now;
    if (once) { if (wait) l.timer = window.setTimeout(once, 280); else once(); }
  };
}

/** Drag to pick a stretch. A mouse just drags. A finger presses and holds first, so an ordinary swipe still scrolls
 *  the page; once the hold takes, the page stays put and the finger picks. */
function useDragSelect<T>(ref: RefObject<HTMLElement | null>, on: boolean, h: { hit: (x: number, y: number, start: boolean) => T | null; moved: (a: T, b: T) => boolean; change: (a: T, b: T) => void; done: (a: T, b: T) => void; cancel: () => void }) {
  const latest = useRef(h); latest.current = h;
  const dragged = useRef(0); // when the last drag ended: the click that follows a mouse drag is not a tap
  useEffect(() => {
    const el = ref.current;
    if (!el || !on) return;
    let a: T | null = null, b: T | null = null, active = false, timer = 0, sx = 0, sy = 0, touching = false;
    const stop = () => { clearTimeout(timer); a = b = null; active = false; touching = false; el.classList.remove('dragging'); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('keydown', key); };
    const finish = () => { const [x, y] = [a, b]; const was = active; stop(); if (was && x != null && y != null) { dragged.current = performance.now(); latest.current.done(x, y); } };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { stop(); latest.current.cancel(); } };
    // Mouse and pen.
    const move = (e: PointerEvent) => {
      if (a == null) return;
      const at = latest.current.hit(e.clientX, e.clientY, false);
      if (at == null) return;
      if (!active && !latest.current.moved(a, at)) return;
      active = true; b = at; el.classList.add('dragging');
      latest.current.change(a, at);
    };
    const up = () => finish();
    const down = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || e.button !== 0) return;
      a = latest.current.hit(e.clientX, e.clientY, true);
      if (a == null) return;
      b = a;
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('keydown', key);
    };
    // Fingers.
    const tstart = (e: TouchEvent) => {
      if (e.touches.length !== 1) { stop(); latest.current.cancel(); return; }
      const t = e.touches[0];
      a = latest.current.hit(t.clientX, t.clientY, true);
      if (a == null) return;
      b = a; sx = t.clientX; sy = t.clientY; touching = true;
      timer = window.setTimeout(() => {
        if (a == null) return;
        active = true; el.classList.add('dragging');
        try { navigator.vibrate?.(12); } catch { /* not on this device */ }
        latest.current.change(a, a);
      }, 380);
    };
    const tmove = (e: TouchEvent) => {
      if (!touching) return;
      const t = e.touches[0];
      if (!active) { if (Math.hypot(t.clientX - sx, t.clientY - sy) > 10) stop(); return; } // moved before the hold took: a scroll
      e.preventDefault();
      const at = latest.current.hit(t.clientX, t.clientY, false);
      if (at != null && a != null) { b = at; latest.current.change(a, at); }
    };
    const tend = (e: TouchEvent) => { if (!touching) return; if (active) e.preventDefault(); finish(); };
    const tcancel = () => { if (!touching) return; stop(); latest.current.cancel(); };
    const menu = (e: Event) => { if (touching) e.preventDefault(); }; // the hold is ours, not the browser's menu
    el.addEventListener('pointerdown', down);
    el.addEventListener('touchstart', tstart, { passive: true });
    el.addEventListener('touchmove', tmove, { passive: false });
    el.addEventListener('touchend', tend);
    el.addEventListener('touchcancel', tcancel);
    el.addEventListener('contextmenu', menu);
    return () => { stop(); el.removeEventListener('pointerdown', down); el.removeEventListener('touchstart', tstart); el.removeEventListener('touchmove', tmove); el.removeEventListener('touchend', tend); el.removeEventListener('touchcancel', tcancel); el.removeEventListener('contextmenu', menu); };
  }, [ref, on]);
  return dragged;
}

/** What the quick box is booking: the days, the time when a block of hours was picked, and where on screen it sits. */
interface Quick { from: string; to: string; startTime: string; endTime: string; anchor: DOMRect | null }
interface GridProps { events: CalEvent[]; today: string; canBook: boolean; held: Quick | null; onCreate: (q: Quick) => void; onOpen: (e: CalEvent) => void; onEdit: (e: CalEvent) => void }

export function Calendar({ me }: { me: Me }) {
  const path = usePath();
  const openId = Number(path.match(/^\/calendar\/(\d+)/)?.[1] ?? 0) || null;
  const today = todayIso();
  const phone = useMedia('(max-width: 640px)');
  const touch = useMedia('(pointer: coarse)');
  const [view, setView] = useState<'month' | 'week' | 'list'>(() => (matchMedia('(max-width: 640px)').matches ? 'list' : 'month'));
  const [month, setMonth] = useState(today.slice(0, 7));
  const [picked, setPicked] = useState(today);
  const [mine, setMine] = useState(false);
  const [showCancelled, setShowCancelled] = useState(false);
  const [quick, setQuick] = useState<Quick | null>(null);
  const [editing, setEditing] = useState<{ event?: CalEvent; draft?: Partial<Draft>; back?: boolean } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [tick, setTick] = useState(0); // a saved change re-reads the booking that is open
  // "Book training" on the dashboard opens the form here with the pilot and the item already picked (/calendar?book=7&item=12).
  const asked = path.match(/^\/calendar\?(.*)$/)?.[1];
  useEffect(() => {
    if (!asked) return;
    const q = new URLSearchParams(asked);
    const pilot = Number(q.get('book')), item = Number(q.get('item'));
    if (pilot > 0) setEditing({ draft: { trainees: [pilot], items: item > 0 ? [item] : [] } });
    history.replaceState(null, '', '/calendar');
  }, [asked]);

  // The month grid runs Monday to Sunday, from the week the 1st falls in to the week the last day falls in.
  const first = `${month}-01`;
  const gridStart = addDays(first, -weekday(first));
  const last = addDays(`${nextMonth(month)}-01`, -1);
  const gridEnd = addDays(last, 6 - weekday(last));
  const days: string[] = [];
  for (let d = gridStart; d <= gridEnd; d = addDays(d, 1)) days.push(d);
  // The week runs Monday to Sunday around the picked day; a phone has room for three days, starting at the picked one.
  const span = phone ? 3 : 7;
  const weekStart = phone ? picked : addDays(picked, -weekday(picked));
  const weekDays = Array.from({ length: span }, (_, i) => addDays(weekStart, i));
  const [from, to] = view === 'month' ? [gridStart, gridEnd] : view === 'week' ? [weekDays[0], weekDays[span - 1]] : [today, addDays(today, 120)];
  const cal = useLoad(() => api.get<{ events: CalEvent[]; canBook: boolean }>(`/calendar?from=${from}&to=${to}`), [from, to]);
  const canBook = !!cal.data?.canBook;
  const opts = useLoad(() => (canBook ? api.get<Options>('/calendar/options') : Promise.resolve(null)), [canBook]);

  const shown = useMemo(() => (cal.data?.events ?? []).filter((e) => (showCancelled || e.status === 'booked') && (!mine || e.trainer?.id === me.id || e.trainees.some((t) => t.pilotId === me.pilotId))).sort(byTime), [cal.data, mine, showCancelled, me]);

  const go = (d: string) => { setPicked(d); setMonth(d.slice(0, 7)); };
  const open = (e: CalEvent) => navigate(`/calendar/${e.id}`);
  const edit = (e: CalEvent) => (e.canEdit && e.status === 'booked' ? setEditing({ event: e }) : open(e));
  const grid: Omit<GridProps, 'events'> = { today, canBook, held: quick, onCreate: setQuick, onOpen: open, onEdit: edit };
  function saved(e: CalEvent, n: number, isNew: boolean) {
    const back = editing?.back;
    setQuick(null); setEditing(null); setTick((x) => x + 1); cal.reload();
    setFlash(`${isNew ? 'Booked' : 'Saved'}: ${e.title}, ${fmt(e.startsOn)}.${n ? ` ${told(n)}` : ''}`);
    if (isNew) go(e.startsOn); else if (back) navigate(`/calendar/${e.id}`);
  }
  const weekName = `${fmtShort(weekDays[0])} – ${weekDays[0].slice(0, 7) === weekDays[span - 1].slice(0, 7) ? Number(weekDays[span - 1].slice(8)) : fmtShort(weekDays[span - 1])}`;

  return (
    <>
      <div className="row between">
        <div className="row" style={{ gap: 8 }}><h1>Calendar</h1><Help label="About the calendar">
          <b>Book:</b> double-tap a day. For several days, {touch ? 'press and hold a day, then slide to the last one' : 'drag from the first day to the last'}. In Week, {touch ? 'press and hold, then slide down the hours' : 'drag down the hours'} to set the time.<br />
          <b>Change:</b> double-tap a booking. One tap shows it.<br />
          The trainer and trainees are told when it is booked, when it changes, and on the reminder days, in the app and by email. Pilots also see it on the Status screen of the PTR app.
        </Help></div>
        {canBook && <button className="btn primary" onClick={() => setEditing({ draft: { startsOn: view === 'list' ? today : picked } })} data-testid="book-training">Book training</button>}
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      <div className="row cal-bar">
        <div className="seg" role="group" aria-label="View">
          <button aria-pressed={view === 'month'} onClick={() => setView('month')}>Month</button>
          <button aria-pressed={view === 'week'} onClick={() => setView('week')}>{phone ? '3 days' : 'Week'}</button>
          <button aria-pressed={view === 'list'} onClick={() => setView('list')}>Coming up</button>
        </div>
        {view === 'month' && (
          <div className="row cal-month-nav" style={{ gap: 6 }}>
            <button className="btn small" aria-label="Previous month" onClick={() => setMonth(prevMonth(month))}>‹</button>
            <b className="cal-month-name">{MONTHS[Number(month.slice(5)) - 1]} {month.slice(0, 4)}</b>
            <button className="btn small" aria-label="Next month" onClick={() => setMonth(nextMonth(month))}>›</button>
            {month !== today.slice(0, 7) && <button className="btn small" onClick={() => go(today)}>Today</button>}
          </div>
        )}
        {view === 'week' && (
          <div className="row cal-month-nav" style={{ gap: 6 }}>
            <button className="btn small" aria-label={phone ? 'Earlier days' : 'Previous week'} onClick={() => go(addDays(picked, -span))}>‹</button>
            <b className="cal-month-name">{weekName}</b>
            <button className="btn small" aria-label={phone ? 'Later days' : 'Next week'} onClick={() => go(addDays(picked, span))}>›</button>
            {!weekDays.includes(today) && <button className="btn small" onClick={() => go(today)}>Today</button>}
          </div>
        )}
        <div className="chips" style={{ marginLeft: 'auto' }}>
          <button className={`chip ${mine ? 'on' : ''}`} aria-pressed={mine} onClick={() => setMine(!mine)}>Only mine</button>
          <button className={`chip ${showCancelled ? 'on' : ''}`} aria-pressed={showCancelled} onClick={() => setShowCancelled(!showCancelled)}>Show cancelled</button>
        </div>
      </div>
      {!cal.data ? <Loading error={cal.error} /> : view === 'month' ? (
        <div className="cal-layout">
          <div className="col" style={{ gap: 6 }}>
            <MonthGrid {...grid} events={shown} days={days} month={month} picked={picked} onPick={setPicked} />
            {canBook && <p className="tiny muted cal-hint">{touch ? 'Double-tap a day to book. Hold and slide for several days.' : 'Double-click a day to book. Drag for several days.'}</p>}
          </div>
          <section className="card cal-dayview" aria-label={dayName(picked)}>
            <div className="row between"><h2>{dayName(picked)}</h2>
              {canBook && <button className="btn small" onClick={() => setEditing({ draft: { startsOn: picked } })}>Book on this day</button>}</div>
            <EventList events={shown.filter((e) => onDay(e, picked))} empty="Nothing booked." onOpen={open} onEdit={edit} />
          </section>
        </div>
      ) : view === 'week' ? (
        <div className="col" style={{ gap: 6 }}>
          <WeekGrid {...grid} events={shown} days={weekDays} />
          {canBook && <p className="tiny muted cal-hint">{touch ? 'Hold and slide down a day to set the time. Double-tap for a quick booking.' : 'Drag down a day to set the time. Double-click for a quick booking.'}</p>}
        </div>
      ) : (
        <ComingUp events={shown} today={today} onOpen={open} onEdit={edit} />
      )}
      {openId && !editing && <EventDetail key={`${openId}-${tick}`} id={openId} me={me} onClose={() => navigate('/calendar')} onEdit={(e) => setEditing({ event: e, back: true })} onChanged={(m) => { setFlash(m); cal.reload(); }} />}
      {quick && !editing && opts.data && <QuickCreate key={`${quick.from}-${quick.to}-${quick.startTime}-${quick.endTime}`} o={opts.data} anchor={quick.anchor}
        init={{ startsOn: quick.from, endsOn: quick.to > quick.from ? quick.to : '', startTime: quick.startTime, endTime: quick.endTime }}
        onClose={() => setQuick(null)} onMore={(d) => setEditing({ draft: d })} onSaved={saved} />}
      {editing && <EventForm o={opts.data} error={opts.error} event={editing.event} draft={editing.draft} onClose={() => { setEditing(null); setQuick(null); }} onSaved={saved} />}
    </>
  );
}

// ---------- Month ----------

function MonthGrid({ events, days, month, today, picked, canBook, held, onPick, onCreate, onOpen, onEdit }: GridProps & { days: string[]; month: string; picked: string; onPick: (d: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const tap = useTaps();
  const [drag, setDrag] = useState<[string, string] | null>(null);
  const keyed = useRef(false);
  const cell = (d: string) => ref.current?.querySelector<HTMLElement>(`[data-day="${d}"]`) ?? null;
  const create = (a: string, b: string) => { const [from, to] = a <= b ? [a, b] : [b, a]; onCreate({ from, to, startTime: '', endTime: '', anchor: cell(b)?.getBoundingClientRect() ?? null }); };
  const dragged = useDragSelect<string>(ref, canBook, {
    hit: (x, y) => { const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-day]'); return el && ref.current?.contains(el) ? el.dataset.day! : null; },
    moved: (a, b) => a !== b,
    change: (a, b) => setDrag(a <= b ? [a, b] : [b, a]),
    done: (a, b) => { setDrag(null); create(a, b); },
    cancel: () => setDrag(null),
  });
  const sel = drag ?? (held && !held.startTime ? [held.from, held.to] : held ? [held.from, held.from] : null);
  // Arrow keys walk the days; the picked day is the one Tab lands on.
  useEffect(() => { if (keyed.current) { keyed.current = false; cell(picked)?.focus(); } });
  function keys(e: ReactKeyboardEvent, d: string) {
    if (e.target !== e.currentTarget) return;
    const by = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[e.key];
    if (by) { const to = addDays(d, by); if (days.includes(to)) { e.preventDefault(); keyed.current = true; onPick(to); } }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (e.key === 'Enter' && canBook) create(d, d); else onPick(d); }
  }
  const tabDay = days.includes(picked) ? picked : days.find((d) => d.slice(0, 7) === month)!;
  return (
    <div className="cal-grid card" role="grid" ref={ref} aria-label={`${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`}>
      {DAYS.map((d) => <div key={d} className="cal-head" role="columnheader">{d}</div>)}
      {days.map((d) => {
        const evs = events.filter((e) => onDay(e, d));
        const inSel = !!sel && d >= sel[0] && d <= sel[1];
        return (
          <div key={d} role="gridcell" tabIndex={d === tabDay ? 0 : -1} data-day={d} data-testid={`day-${d}`} aria-selected={d === picked}
            className={`cal-day${d.slice(0, 7) !== month ? ' other' : ''}${d === today ? ' today' : ''}${d === picked ? ' picked' : ''}${inSel ? ' sel' : ''}`}
            aria-label={`${dayName(d)}: ${evs.length ? plural(evs.length, 'booking') : 'nothing booked'}${canBook ? '. Enter books training.' : ''}`}
            onKeyDown={(e) => keys(e, d)}
            onClick={() => { if (performance.now() - dragged.current < 60) return; tap(`d${d}`, () => canBook && create(d, d), () => onPick(d)); }}>
            <span className="cal-num">{Number(d.slice(8))}</span>
            <span className="cal-evs">
              {evs.slice(0, 3).map((e) => (
                <button key={e.id} type="button" tabIndex={-1} title={`${e.title}${e.startTime ? `, ${hours(e)}` : ''}`}
                  className={`cal-ev${e.status === 'cancelled' ? ' off' : ''}${e.startsOn < d ? ' from' : ''}${(e.endsOn ?? e.startsOn) > d ? ' on' : ''}`}
                  onClick={(x) => { x.stopPropagation(); onPick(d); tap(`e${e.id}`, () => onEdit(e), () => onOpen(e), true); }}>
                  <b>{e.title}</b>{e.startsOn === d && e.startTime ? <i>{hours(e)}</i> : null}
                </button>
              ))}
              {evs.length > 3 && <span className="cal-more">+{evs.length - 3} more</span>}
            </span>
            {evs.length > 0 && <span className="cal-dots" aria-hidden="true">{evs.slice(0, 3).map((e) => <i key={e.id} className={e.status === 'cancelled' ? 'off' : ''} />)}</span>}
          </div>
        );
      })}
    </div>
  );
}

// ---------- Week ----------

const HOUR = 48; // px for an hour, as .wk-col draws it
/** An hour's height on screen: bigger than HOUR on big monitors, which zoom the whole page (styles.css). */
const hourPx = (col: HTMLElement, r: DOMRect) => (col.offsetHeight ? (r.height / col.offsetHeight) * HOUR : HOUR);
interface Slot { day: string; min: number }

/** Bookings that overlap share the day's width side by side. */
function lanes(evs: CalEvent[]) {
  const out: { e: CalEvent; start: number; end: number; lane: number; of: number }[] = [];
  let group: typeof out = [], ends: number[] = [], groupEnd = -1;
  const flush = () => { for (const g of group) g.of = ends.length; out.push(...group); group = []; ends = []; };
  for (const e of evs) {
    const start = toMin(e.startTime!);
    const end = e.endTime && toMin(e.endTime) > start ? toMin(e.endTime) : start + 60;
    if (start >= groupEnd) flush();
    let lane = ends.findIndex((x) => x <= start);
    if (lane < 0) lane = ends.length;
    ends[lane] = end; groupEnd = Math.max(groupEnd, end);
    group.push({ e, start, end, lane, of: 1 });
  }
  flush();
  return out;
}

function WeekGrid({ events, days, today, canBook, held, onCreate, onOpen, onEdit }: GridProps & { days: string[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const tap = useTaps();
  const [drag, setDrag] = useState<{ day: string; lo: number; hi: number } | null>(null);
  // 6am to 9pm, wider when something is booked outside it.
  const timed = events.filter((e) => e.startTime);
  const h0 = Math.min(6, ...timed.map((e) => Math.floor(toMin(e.startTime!) / 60)));
  const h1 = Math.max(21, ...timed.map((e) => Math.min(24, Math.ceil((e.endTime && e.endTime > e.startTime! ? toMin(e.endTime) : toMin(e.startTime!) + 60) / 60))));
  const hoursDown = Array.from({ length: h1 - h0 }, (_, i) => h0 + i);
  const col = (d: string) => ref.current?.querySelector<HTMLElement>(`.wk-col[data-day="${d}"]`) ?? null;
  const block = (a: Slot, b: Slot) => { const lo = Math.min(a.min, b.min); return { day: a.day, lo, hi: Math.min(h1 * 60, Math.max(a.min, b.min, lo + 30)) }; };
  function create(day: string, lo: number, hi: number) {
    const c = col(day), r = c?.getBoundingClientRect(), px = c && r ? hourPx(c, r) : HOUR;
    onCreate({ from: day, to: day, startTime: fromMin(lo), endTime: fromMin(hi), anchor: r ? new DOMRect(r.left, r.top + ((lo - h0 * 60) / 60) * px, r.width, ((hi - lo) / 60) * px) : null });
  }
  const slot = (x: number, y: number, snap: number, start: boolean): Slot | null => {
    const under = document.elementFromPoint(x, y);
    if (start && under?.closest('.wk-ev')) return null; // a booking is tapped, not dragged over
    // Once a drag is on, it stays in the day it began in, however far sideways the finger wanders.
    const el = start ? under?.closest<HTMLElement>('.wk-col') : dragDay.current ? col(dragDay.current) : null;
    if (!el || !ref.current?.contains(el)) return null;
    const r = el.getBoundingClientRect();
    const min = h0 * 60 + Math.round((((y - r.top) / hourPx(el, r)) * 60) / snap) * snap;
    if (start) dragDay.current = el.dataset.day!;
    return { day: el.dataset.day!, min: Math.max(h0 * 60, Math.min(h1 * 60, min)) };
  };
  const dragDay = useRef<string | null>(null);
  const dragged = useDragSelect<Slot>(ref, canBook, {
    hit: (x, y, start) => slot(x, y, 15, start),
    moved: (a, b) => Math.abs(a.min - b.min) >= 15,
    change: (a, b) => setDrag(block(a, b)),
    // A hold with no slide books two hours from there.
    done: (a, b) => { setDrag(null); const s = a.min === b.min ? { day: a.day, lo: Math.min(a.min, h1 * 60 - 60), hi: Math.min(h1 * 60, a.min + 120) } : block(a, b); create(s.day, s.lo, s.hi); },
    cancel: () => setDrag(null),
  });
  const sel = drag ?? (held && held.startTime && held.from === held.to ? { day: held.from, lo: toMin(held.startTime), hi: held.endTime ? toMin(held.endTime) : toMin(held.startTime) + 60 } : null);
  const allDay = (d: string) => onCreate({ from: d, to: d, startTime: '', endTime: '', anchor: ref.current?.querySelector(`.wk-all[data-day="${d}"]`)?.getBoundingClientRect() ?? null });
  const ev = (e: CalEvent, x: { stopPropagation: () => void }) => { x.stopPropagation(); tap(`e${e.id}`, () => onEdit(e), () => onOpen(e), true); };
  return (
    <div className="wk card" ref={ref} style={{ ['--days' as string]: days.length }}>
      <div className="wk-row wk-head">
        <span className="wk-gutter" />
        {days.map((d) => (
          <button key={d} type="button" className={`wk-day${d === today ? ' today' : ''}`} aria-label={`${dayName(d)}${canBook ? '. Enter books training.' : ''}`}
            onKeyDown={(e) => { if (e.key === 'Enter' && canBook) { e.preventDefault(); allDay(d); } }} onClick={() => tap(`h${d}`, () => canBook && allDay(d))}>
            <span>{DAYS[weekday(d)]}</span><b>{Number(d.slice(8))}</b>
          </button>
        ))}
      </div>
      <div className="wk-row wk-allrow">
        <span className="wk-gutter tiny muted">All day</span>
        {days.map((d) => (
          <div key={d} className={`wk-all${held && !held.startTime && d >= held.from && d <= held.to ? ' sel' : ''}`} data-day={d} onClick={() => tap(`a${d}`, () => canBook && allDay(d))}>
            {events.filter((e) => !e.startTime && onDay(e, d)).map((e) => (
              <button key={e.id} type="button" title={e.title} className={`cal-ev${e.status === 'cancelled' ? ' off' : ''}${e.startsOn < d ? ' from' : ''}${(e.endsOn ?? e.startsOn) > d ? ' on' : ''}`} onClick={(x) => ev(e, x)}><b>{e.title}</b></button>
            ))}
          </div>
        ))}
      </div>
      <div className="wk-row wk-body">
        <div className="wk-gutter wk-hours" aria-hidden="true">{hoursDown.map((h) => <span key={h}>{time(`${h}:00`).replace(':00', ' ')}</span>)}</div>
        {days.map((d) => (
          <div key={d} className={`wk-col${d === today ? ' today' : ''}`} data-day={d} data-testid={`week-${d}`} style={{ height: hoursDown.length * HOUR }}
            onClick={(x) => {
              if (!canBook || performance.now() - dragged.current < 60) return;
              const r = x.currentTarget.getBoundingClientRect();
              const lo = Math.min(h1 * 60 - 60, h0 * 60 + Math.floor((((x.clientY - r.top) / hourPx(x.currentTarget, r)) * 60) / 30) * 30); // the half hour that was tapped
              tap(`c${d}`, () => create(d, lo, Math.min(h1 * 60, lo + 120)));
            }}>
            {lanes(timed.filter((e) => onDay(e, d))).map(({ e, start, end, lane, of }) => (
              <button key={e.id} type="button" className={`wk-ev${e.status === 'cancelled' ? ' off' : ''}`} data-testid="wk-ev" title={`${e.title}, ${hours(e)}`} onClick={(x) => ev(e, x)}
                style={{ top: ((start - h0 * 60) / 60) * HOUR, height: Math.max(22, ((end - start) / 60) * HOUR - 2), left: `calc(${(lane / of) * 100}% + 2px)`, width: `calc(${100 / of}% - 4px)` }}>
                <b>{e.title}</b><i>{hours(e)}</i><span>{people(e)}</span>
              </button>
            ))}
            {sel && sel.day === d && (
              <div className="wk-sel" style={{ top: ((sel.lo - h0 * 60) / 60) * HOUR, height: ((sel.hi - sel.lo) / 60) * HOUR }}><b>{time(fromMin(sel.lo))}–{time(fromMin(sel.hi))}</b></div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- Lists ----------

interface ListProps { onOpen: (e: CalEvent) => void; onEdit: (e: CalEvent) => void }

function EventList({ events, empty, onOpen, onEdit }: { events: CalEvent[]; empty: string } & ListProps) {
  const tap = useTaps();
  if (!events.length) return <p className="muted small">{empty}</p>;
  return (
    <ul className="cal-list">
      {events.map((e) => (
        <li key={e.id}>
          <button className={`cal-row${e.status === 'cancelled' ? ' off' : ''}`} onClick={() => tap(`e${e.id}`, () => onEdit(e), () => onOpen(e), true)} data-testid="cal-row">
            <span className="cal-time">{hours(e) || (e.endsOn ? 'Several days' : 'All day')}</span>
            <span className="grow">
              <b>{e.title}</b>{e.status === 'cancelled' && <span className="badge b-expired" style={{ marginLeft: 8 }}>Cancelled</span>}
              <span className="small muted cal-who">{e.endsOn ? `Until ${fmtShort(e.endsOn)} · ` : ''}{people(e)}{e.trainer ? ` · with ${e.trainer.name}` : ''}{e.place ? ` · ${e.place}` : ''}</span>
            </span>
            <span className="chev" aria-hidden="true">›</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function ComingUp({ events, today, ...list }: { events: CalEvent[]; today: string } & ListProps) {
  const byDay = new Map<string, CalEvent[]>();
  for (const e of events) { const d = e.startsOn < today ? today : e.startsOn; byDay.set(d, [...(byDay.get(d) ?? []), e]); }
  if (!byDay.size) return <div className="card"><p className="muted">Nothing booked in the next four months.</p></div>;
  return (
    <div className="col">
      {[...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([d, evs]) => (
        <section key={d} className="card cal-upcoming">
          <h2>{d === today ? 'Today' : d === addDays(today, 1) ? 'Tomorrow' : dayName(d)}</h2>
          <EventList events={evs} empty="" {...list} />
        </section>
      ))}
    </div>
  );
}

function EventDetail({ id, me, onClose, onEdit, onChanged }: { id: number; me: Me; onClose: () => void; onEdit: (e: CalEvent) => void; onChanged: (m: string) => void }) {
  const one = useLoad(() => api.get<{ event: CalEvent; standing: Standing[]; results: ResultLine[]; schedule: ScheduleRun[]; today: string }>(`/calendar/${id}`), [id]);
  const act = useAction();
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const e = one.data?.event;
  async function cancel() {
    const r = await act.run(() => api.post<{ told: number }>(`/calendar/${id}/cancel`, { reason: reason.trim() || null }));
    if (r) { setCancelling(false); one.reload(); onChanged(`Cancelled. ${told(r.told)}`); }
  }
  async function restore() {
    const r = await act.run(() => api.post<{ told: number }>(`/calendar/${id}/restore`));
    if (r) { one.reload(); onChanged(`Booked again. ${told(r.told)}`); }
  }
  return (
    <Modal title={e?.title ?? 'Training'} onClose={onClose} wide>
      {!e ? <Loading error={one.error} /> : (
        <div className="col" data-testid="cal-detail">
          {e.status === 'cancelled' && <div className="flash err">This training is cancelled.</div>}
          <dl className="facts cal-facts">
            <dt>When</dt><dd>{fmt(e.startsOn)}{e.endsOn ? ` to ${fmt(e.endsOn)}` : ''}{e.startTime ? `, ${hours(e)}` : ''}</dd>
            {e.place && <><dt>Where</dt><dd>{e.place}</dd></>}
            <dt>Trainer</dt><dd>{e.trainer?.name ?? <span className="muted">Not set yet</span>}{e.trainer?.id === me.id ? ' (you)' : ''}</dd>
            <dt>Reminders</dt><dd>{remindText(e.remindDays)}</dd>
            {e.notes && <><dt>Notes</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{e.notes}</dd></>}
          </dl>
          <ScheduleNotes runs={one.data!.schedule} names={new Map(e.trainees.map((t) => [t.pilotId, t.name]))} />
          <section>
            <h3>{e.trainees.length === 1 ? 'Trainee' : `Trainees (${e.trainees.length})`}{e.items.length ? ' and where they stand' : ''}</h3>
            {!e.trainees.length ? <p className="muted small">No trainee yet.</p> : (
              <div className="cal-standing">
                {one.data!.standing.map((s) => (
                  <div key={s.pilotId} className="cal-stand-row">
                    <button className="btn link" onClick={() => navigate(`/pilots/${s.pilotId}`)}>{s.name}</button>
                    <span className="chips">
                      {e.items.map((i) => {
                        const st = s.items.find((x) => x.itemId === i.id);
                        return <span key={i.id} className="cal-item">{i.name} {st?.status ? <StatusBadge s={st.status} label={st.expiresOn && st.status !== 'na' ? `${st.status === 'expired' ? 'Expired' : 'Until'} ${fmt(st.expiresOn)}` : undefined} /> : <span className="badge b-na">Not required</span>}</span>;
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {!e.trainees.length && e.items.length > 0 && <p className="small">Covers: {e.items.map((i) => i.name).join(', ')}</p>}
          </section>
          <Results e={e} lines={one.data!.results} today={one.data!.today} onDone={(m) => { one.reload(); onChanged(m); }} />
          <p className="tiny muted">Booked by {e.createdBy ?? 'unknown'}{e.updatedBy && e.updatedBy !== e.createdBy ? `, last changed by ${e.updatedBy}` : ''}.</p>
          {act.err && <div className="flash err">{act.err}</div>}
          {e.canEdit && (cancelling ? (
            <div className="col">
              <label className="field"><span>Why is it cancelled? <span className="hint">Optional. Sent to the trainer and trainees.</span></span>
                <input value={reason} onChange={(x) => setReason(x.target.value)} maxLength={300} autoFocus /></label>
              <div className="row"><button className="btn danger" disabled={act.busy} onClick={cancel}>Cancel the training</button><button className="btn" onClick={() => setCancelling(false)}>Keep it</button></div>
            </div>
          ) : (
            <div className="row">
              {e.status === 'booked' ? <>
                <button className="btn primary" onClick={() => onEdit(e)}>Change</button>
                <button className="btn danger" onClick={() => setCancelling(true)}>Cancel training…</button>
              </> : <button className="btn" disabled={act.busy} onClick={restore}>Book it again</button>}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

/** Once the training's first day has come: tick who completed what, and a record for each goes to the approval queue
 *  with the date, so it is not typed again in each binder. What is filed another way (a check form, a certificate
 *  with its own date) links to where that is done; what is already entered says so. */
function Results({ e, lines, today, onDone }: { e: CalEvent; lines: ResultLine[]; today: string; onDone: (m: string) => void }) {
  const act = useAction();
  const last = e.endsOn ?? e.startsOn;
  const [on, setOn] = useState(last < today ? last : today);
  const [ticked, setTicked] = useState<string[]>([]);
  const shown = lines.filter((l) => l.state !== 'no');
  if (!shown.length) return null;
  const key = (l: { pilotId: number; itemId: number }) => `${l.pilotId}:${l.itemId}`;
  const can = shown.filter((l) => l.state === 'can');
  const picked = can.filter((l) => ticked.includes(key(l)));
  const several = e.items.length > 1;
  async function enter() {
    const r = await act.run(() => api.post<{ entered: number }>(`/calendar/${e.id}/results`, { completedOn: on, entries: picked.map((l) => ({ pilotId: l.pilotId, itemId: l.itemId })) }));
    if (r) { setTicked([]); onDone(`${r.entered} record${r.entered === 1 ? '' : 's'} entered. ${r.entered === 1 ? 'It is' : 'They are'} in the approval queue.`); }
  }
  return (
    <section data-testid="cal-results">
      <h3>Results</h3>
      {can.length > 0 && <p className="small muted" style={{ margin: '2px 0 0' }}>Tick who completed it. Each record goes to the approval queue with the date, the same as one added in the binder.</p>}
      <div className="cal-standing">
        {e.trainees.map((t) => {
          const mine = shown.filter((l) => l.pilotId === t.pilotId);
          if (!mine.length) return null;
          return (
            <div key={t.pilotId} className="cal-stand-row">
              <b className="cal-res-name">{t.name}</b>
              <span className="chips">
                {mine.map((l) => {
                  const item = e.items.find((i) => i.id === l.itemId)?.name ?? '';
                  const what = several ? `${item}: ` : '';
                  if (l.state === 'can') return <label key={l.itemId} className="check small"><input type="checkbox" checked={ticked.includes(key(l))} onChange={(x) => setTicked(x.target.checked ? [...ticked, key(l)] : ticked.filter((k) => k !== key(l)))} /> {several ? item : 'Completed'}</label>;
                  if (l.state === 'entered') return <span key={l.itemId} className="cal-item">{what}<span className={`badge ${l.recordStatus === 'pending' ? 'b-pending' : 'b-current'}`}>{l.recordStatus === 'pending' ? 'Entered, waiting for approval' : 'On file'}</span></span>;
                  if (l.state === 'form') return <span key={l.itemId} className="cal-item">{what}<button className="btn link small" onClick={() => navigate(`/pilots/${l.pilotId}/check`)}>Sign the check form</button></span>;
                  return <span key={l.itemId} className="cal-item">{what}<button className="btn link small" onClick={() => navigate(`/pilots/${l.pilotId}?item=${l.itemId}`)}>Add in the binder, with the certificate</button></span>;
                })}
              </span>
            </div>
          );
        })}
      </div>
      {can.length > 0 && (
        <div className="row cal-res-foot">
          <label className="field"><span>Completed on</span><input type="date" value={on} min={e.startsOn} max={today} onChange={(x) => setOn(x.target.value)} /></label>
          {can.length > 1 && <button className="btn small" onClick={() => setTicked(picked.length === can.length ? [] : can.map(key))}>{picked.length === can.length ? 'Untick everyone' : 'Tick everyone'}</button>}
          <button className="btn primary" disabled={!picked.length || !on || act.busy} onClick={enter} data-testid="cal-results-enter">{picked.length ? `Enter ${picked.length} record${picked.length === 1 ? '' : 's'}` : 'Enter records'}</button>
        </div>
      )}
    </section>
  );
}
