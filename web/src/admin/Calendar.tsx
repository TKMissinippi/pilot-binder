// Training calendar: a month, a week with the hours down the side, or the list of what is coming up. A booking opens
// in a panel at the side (CalendarDetail.tsx); booking and changing are in CalendarForm.tsx. Double-tap a day to book on
// it, drag across days (or down the hours of a day) to book that stretch, tap an empty hour in the week, double-tap a
// booking to change it. Booking, changing and cancelling tell the trainer and trainees (server: lib/calendar.ts).
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { api, type Me } from '../api';
import { usePath } from '../router';
import { Flash, Loading, fmt, fmtShort, todayIso, useLoad } from '../ui';
import { EventForm, QuickCreate, addDays, dayName, daySpan, fromMin, hours, notified, time, toMin, weekday, type CalEvent, type Draft, type Options } from './CalendarForm';
import { EventDetail, Faces } from './CalendarDetail';
import './calendar.css';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const endOf = (e: CalEvent) => e.endsOn ?? e.startsOn;
const onDay = (e: CalEvent, d: string) => e.startsOn <= d && endOf(e) >= d;
const byTime = (a: CalEvent, b: CalEvent) => (a.startTime ?? '').localeCompare(b.startTime ?? '') || a.id - b.id;
const names = (e: CalEvent) => (e.trainees.length > 3 ? `${e.trainees.slice(0, 2).map((t) => t.name).join(', ')} and ${e.trainees.length - 2} more` : e.trainees.map((t) => t.name).join(', '));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const addMonths = (m: string, by: number) => { const [y, n] = m.split('-').map(Number); const x = y * 12 + n - 1 + by; return `${Math.floor(x / 12)}-${String((x % 12) + 1).padStart(2, '0')}`; };
const monthName = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
const look = (e: CalEvent, today: string) => `${e.status === 'cancelled' ? ' off' : ''}${endOf(e) < today ? ' past' : ''}`;
/** Opens or closes a booking's address without jumping back to the top of the page. */
const goTo = (path: string) => { if (path !== location.pathname + location.search) history.pushState(null, '', path); window.dispatchEvent(new Event('pb:nav')); };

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
interface GridProps { events: CalEvent[]; today: string; canBook: boolean; held: Quick | null; openId: number | null; onCreate: (q: Quick) => void; onOpen: (e: CalEvent) => void }
type View = 'month' | 'week' | 'list';

export function Calendar({ me }: { me: Me }) {
  const path = usePath();
  const openId = Number(path.match(/^\/calendar\/(\d+)/)?.[1] ?? 0) || null;
  const today = todayIso();
  const phone = useMedia('(max-width: 640px)');
  const [view, setView] = useState<View>(() => (matchMedia('(max-width: 640px)').matches ? 'list' : 'month'));
  const [month, setMonth] = useState(today.slice(0, 7));
  const [picked, setPicked] = useState(today);
  const [slide, setSlide] = useState<'' | 'fwd' | 'back'>(''); // which way the next month or week comes in from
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
  const last = addDays(`${addMonths(month, 1)}-01`, -1);
  const gridEnd = addDays(last, 6 - weekday(last));
  const days: string[] = [];
  for (let d = gridStart; d <= gridEnd; d = addDays(d, 1)) days.push(d);
  // The week runs Monday to Sunday around the picked day; a phone has room for three days, starting at the picked one.
  const span = phone ? 3 : 7;
  const weekStart = phone ? picked : addDays(picked, -weekday(picked));
  const weekDays = Array.from({ length: span }, (_, i) => addDays(weekStart, i));
  // The month reads a little past its last week, for "Upcoming" beside it.
  const [from, to] = view === 'month' ? [gridStart, addDays(gridEnd, 45)] : view === 'week' ? [weekDays[0], weekDays[span - 1]] : [today, addDays(today, 120)];
  const cal = useLoad(() => api.get<{ events: CalEvent[]; canBook: boolean }>(`/calendar?from=${from}&to=${to}`), [from, to]);
  const canBook = !!cal.data?.canBook;
  const opts = useLoad(() => (canBook ? api.get<Options>('/calendar/options') : Promise.resolve(null)), [canBook]);

  const shown = useMemo(() => (cal.data?.events ?? []).filter((e) => (showCancelled || e.status === 'booked') && (!mine || e.trainer?.id === me.id || e.trainees.some((t) => t.pilotId === me.pilotId))).sort(byTime), [cal.data, mine, showCancelled, me]);

  const go = (d: string) => { setPicked(d); setMonth(d.slice(0, 7)); };
  const move = (by: number) => {
    setSlide(by > 0 ? 'fwd' : 'back');
    if (view === 'month') { const m = addMonths(month, by); setMonth(m); setPicked(m === today.slice(0, 7) ? today : `${m}-01`); } else go(addDays(picked, by * span));
  };
  const toToday = () => { setSlide(today < (view === 'month' ? first : weekDays[0]) ? 'back' : 'fwd'); go(today); };
  const away = view === 'month' ? month !== today.slice(0, 7) : view === 'week' && !weekDays.includes(today);
  const swap = (v: View) => { setSlide(''); setView(v); };

  // One tap opens a booking at once; a second tap in the same place within a moment goes on to change it. The panel is
  // over the calendar by then, so the place is what tells it from a quick tap on the panel's own Close.
  const pressed = useRef({ x: 0, y: 0 });
  useEffect(() => { const f = (e: PointerEvent) => { pressed.current = { x: e.clientX, y: e.clientY }; }; window.addEventListener('pointerdown', f, true); return () => window.removeEventListener('pointerdown', f, true); }, []);
  const opened = useRef<{ e: CalEvent; at: number; x: number; y: number } | null>(null);
  const editNow = () => {
    const o = opened.current, p = pressed.current;
    if (!o || performance.now() - o.at > 400 || Math.hypot(p.x - o.x, p.y - o.y) > 16 || !o.e.canEdit || o.e.status !== 'booked') return false;
    opened.current = null; goTo('/calendar'); setEditing({ event: o.e });
    return true;
  };
  const open = (e: CalEvent) => { if (opened.current?.e.id === e.id && editNow()) return; opened.current = { e, at: performance.now(), ...pressed.current }; goTo(`/calendar/${e.id}`); };
  const grid: Omit<GridProps, 'events'> = { today, canBook, held: quick, openId, onCreate: setQuick, onOpen: open };
  function saved(e: CalEvent, n: number, isNew: boolean) {
    const back = editing?.back;
    setQuick(null); setEditing(null); setTick((x) => x + 1); cal.reload();
    setFlash(`${isNew ? 'Booked' : 'Saved'}: ${e.title}, ${fmt(e.startsOn)}.${n ? ` ${notified(n)}` : ''}`);
    if (isNew) go(e.startsOn); else if (back) goTo(`/calendar/${e.id}`);
  }
  const lastDay = weekDays[span - 1];
  const name = view === 'month' ? monthName(month) : view === 'week' ? weekDays[0].slice(0, 7) === lastDay.slice(0, 7) ? daySpan(weekDays[0], lastDay).replace(/– \w+ /, '– ') : daySpan(weekDays[0], lastDay) : 'Upcoming';
  const what = view === 'month' ? 'month' : phone ? 'days' : 'week';

  return (
    <>
      <div className="row between cal-top">
        <h1>Calendar</h1>
        {canBook && <button className="btn primary" onClick={() => setEditing({ draft: { startsOn: view === 'list' ? today : picked } })} data-testid="book-training">Book training</button>}
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      <div className="cal-bar">
        <div className="cal-nav">
          {view !== 'list' && <span className="cal-arrows">
            <button className="icon-btn" aria-label={`Previous ${what}`} onClick={() => move(-1)}><Arrow back /></button>
            <button className="icon-btn" aria-label={`Next ${what}`} onClick={() => move(1)}><Arrow /></button>
          </span>}
          <h2 className="cal-name" aria-live="polite">{name}</h2>
          {away && <button className="btn small" onClick={toToday}>Today</button>}
        </div>
        <Filter mine={mine} cancelled={showCancelled} onMine={setMine} onCancelled={setShowCancelled} />
        <div className="seg cal-views" role="group" aria-label="View">
          <button aria-pressed={view === 'month'} onClick={() => swap('month')}>Month</button>
          <button aria-pressed={view === 'week'} onClick={() => swap('week')}>{phone ? '3 days' : 'Week'}</button>
          <button aria-pressed={view === 'list'} onClick={() => swap('list')}>List</button>
        </div>
      </div>
      {!cal.data ? <Loading error={cal.error} /> : view === 'month' ? (
        <div className="cal-layout">
          <MonthGrid key={month} slide={slide} {...grid} events={shown} days={days} month={month} picked={picked} onPick={setPicked} />
          <DayPanel key={picked} day={picked} today={today} events={shown} openId={openId} onOpen={open} onBook={canBook ? () => setEditing({ draft: { startsOn: picked } }) : undefined} />
        </div>
      ) : view === 'week' ? (
        <WeekGrid key={weekDays[0]} slide={slide} {...grid} events={shown} days={weekDays} />
      ) : (
        <Upcoming events={shown} mine={mine} today={today} openId={openId} onOpen={open} />
      )}
      {openId && !editing && <EventDetail key={`${openId}-${tick}`} id={openId} me={me} onTap={editNow} onClose={() => goTo('/calendar')} onEdit={(e) => setEditing({ event: e, back: true })} onChanged={(m) => { setFlash(m); cal.reload(); }} />}
      {quick && !editing && opts.data && <QuickCreate key={`${quick.from}-${quick.to}-${quick.startTime}-${quick.endTime}`} o={opts.data} anchor={quick.anchor}
        init={{ startsOn: quick.from, endsOn: quick.to > quick.from ? quick.to : '', startTime: quick.startTime, endTime: quick.endTime }}
        onClose={() => setQuick(null)} onMore={(d) => setEditing({ draft: d })} onSaved={saved} />}
      {editing && <EventForm o={opts.data} error={opts.error} event={editing.event} draft={editing.draft} onClose={() => { setEditing(null); setQuick(null); }} onSaved={saved} />}
    </>
  );
}

const Arrow = ({ back }: { back?: boolean }) => <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={back ? 'M12.5 4.5 7 10l5.5 5.5' : 'M7.5 4.5 13 10l-5.5 5.5'} /></svg>;
const Plus = () => <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>;

function Filter({ mine, cancelled, onMine, onCancelled }: { mine: boolean; cancelled: boolean; onMine: (v: boolean) => void; onCancelled: (v: boolean) => void }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const shut = (e: Event) => { const el = ref.current; if (el?.open && (e instanceof KeyboardEvent ? e.key === 'Escape' : !el.contains(e.target as Node))) el.open = false; };
    document.addEventListener('pointerdown', shut); document.addEventListener('keydown', shut);
    return () => { document.removeEventListener('pointerdown', shut); document.removeEventListener('keydown', shut); };
  }, []);
  const n = Number(mine) + Number(cancelled);
  return (
    <details className="cal-filter" ref={ref}>
      <summary className={`btn small${n ? ' set' : ''}`}>Filter{n > 0 && <span className="count">{n}</span>}</summary>
      <div className="cal-filter-menu">
        <label className="check"><input type="checkbox" checked={mine} onChange={(x) => onMine(x.target.checked)} /> Only my training</label>
        <label className="check"><input type="checkbox" checked={cancelled} onChange={(x) => onCancelled(x.target.checked)} /> Show cancelled</label>
      </div>
    </details>
  );
}

// ---------- Bookings laid out across a row of days ----------

type Spot = { e: CalEvent; days: number; from: boolean; on: boolean } | null;
/** For each day of the row, its lines from the top: a booking, one bar across every day it runs, or null where a bar from
 *  an earlier day passes over. Days with more than `max` lines keep the last one for "+2 more". */
function rows(days: string[], events: CalEvent[], max = Infinity) {
  const line: (CalEvent | undefined)[][] = days.map(() => []);
  const here = events.filter((e) => days.some((d) => onDay(e, d)));
  const long = here.filter((e) => e.endsOn).sort((a, b) => a.startsOn.localeCompare(b.startsOn) || endOf(b).localeCompare(endOf(a)));
  for (const e of [...long, ...here.filter((x) => !x.endsOn)]) {
    const at = days.map((d, i) => (onDay(e, d) ? i : -1)).filter((i) => i >= 0);
    let l = 0;
    while (at.some((i) => line[i][l])) l++;
    for (const i of at) line[i][l] = e;
  }
  const cap = line.some((l) => l.length > max) ? max - 1 : max;
  return days.map((d, i) => ({
    more: line[i].slice(cap).filter(Boolean).length,
    spots: Array.from(line[i].slice(0, cap), (e): Spot => {
      if (!e || (i > 0 && e.startsOn < d)) return null;
      const end = days.filter((x) => onDay(e, x)).length;
      return { e, days: end, from: e.startsOn < d, on: endOf(e) > days[days.length - 1] };
    }),
  }));
}
function Bar({ s, today, open, onClick }: { s: Spot; today: string; open: number | null; onClick: (e: CalEvent, x: ReactMouseEvent) => void }) {
  if (!s) return <span className="cal-gap" />;
  const { e } = s;
  return (
    <button type="button" tabIndex={-1} title={[e.title, hours(e), names(e)].filter(Boolean).join('\n')} style={{ ['--n' as string]: s.days } as CSSProperties}
      className={`cal-ev${e.endsOn ? ' long' : ''}${s.from ? ' from' : ''}${s.on ? ' on' : ''}${look(e, today)}${open === e.id ? ' open' : ''}`} onClick={(x) => onClick(e, x)}>
      {e.startTime && !e.endsOn && <i>{time(e.startTime)}</i>}<b>{e.title}</b>
    </button>
  );
}

// ---------- Month ----------

function MonthGrid({ events, days, month, today, picked, canBook, held, openId, slide, onPick, onCreate, onOpen }: GridProps & { days: string[]; month: string; picked: string; slide: string; onPick: (d: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const tap = useTaps();
  const [drag, setDrag] = useState<[string, string] | null>(null);
  const keyed = useRef(false);
  const cell = (d: string) => ref.current?.querySelector<HTMLElement>(`[data-day="${d}"]`) ?? null;
  // The day under a point. By position, not by what is there: a bar over several days belongs to the day it starts on.
  const dayAt = (x: number, y: number) => Array.from(ref.current?.querySelectorAll<HTMLElement>('[data-day]') ?? []).find((el) => { const r = el.getBoundingClientRect(); return x >= r.left && x < r.right && y >= r.top && y < r.bottom; })?.dataset.day ?? null;
  const create = (a: string, b: string) => { const [from, to] = a <= b ? [a, b] : [b, a]; onCreate({ from, to, startTime: '', endTime: '', anchor: cell(b)?.getBoundingClientRect() ?? null }); };
  const dragged = useDragSelect<string>(ref, canBook, {
    hit: dayAt,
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
  const laid = useMemo(() => { const out: ReturnType<typeof rows> = []; for (let i = 0; i < days.length; i += 7) out.push(...rows(days.slice(i, i + 7), events, 4)); return out; }, [days[0], days.length, events]);
  return (
    <div className={`cal-grid card ${slide}`} role="grid" ref={ref} aria-label={monthName(month)}>
      {DAYS.map((d) => <div key={d} className="cal-head" role="columnheader">{d}</div>)}
      {days.map((d, i) => {
        const evs = events.filter((e) => onDay(e, d));
        const inSel = !!sel && d >= sel[0] && d <= sel[1];
        return (
          <div key={d} role="gridcell" tabIndex={d === tabDay ? 0 : -1} data-day={d} data-testid={`day-${d}`} aria-selected={d === picked}
            className={`cal-day${d.slice(0, 7) !== month ? ' other' : ''}${d === today ? ' today' : ''}${d === picked ? ' picked' : ''}${inSel ? ' sel' : ''}`}
            aria-label={`${dayName(d)}: ${evs.length ? plural(evs.length, 'booking') : 'nothing booked'}${canBook ? '. Enter books training.' : ''}`}
            onKeyDown={(e) => keys(e, d)}
            onClick={() => { if (performance.now() - dragged.current < 60) return; tap(`d${d}`, () => canBook && create(d, d), () => onPick(d)); }}>
            <span className="cal-day-top">
              <span className="cal-num">{Number(d.slice(8))}</span>
              {canBook && <button type="button" tabIndex={-1} className="cal-add" title="Book training" aria-label={`Book training on ${dayName(d)}`} onClick={(x) => { x.stopPropagation(); onPick(d); create(d, d); }}><Plus /></button>}
            </span>
            <span className="cal-evs">
              {laid[i].spots.map((s, n) => <Bar key={s ? s.e.id : `gap${n}`} s={s} today={today} open={openId} onClick={(e, x) => { x.stopPropagation(); if (performance.now() - dragged.current < 60) return; onPick(dayAt(x.clientX, x.clientY) ?? d); onOpen(e); }} />)}
              {laid[i].more > 0 && <span className="cal-more">+{laid[i].more} more</span>}
            </span>
            {evs.length > 0 && <span className="cal-dots" aria-hidden="true">{evs.slice(0, 3).map((e) => <i key={e.id} className={look(e, today)} />)}</span>}
          </div>
        );
      })}
    </div>
  );
}

/** Beside the month: the chosen day, then the next few bookings after it. */
function DayPanel({ day, today, events, openId, onOpen, onBook }: { day: string; today: string; events: CalEvent[]; openId: number | null; onOpen: (e: CalEvent) => void; onBook?: () => void }) {
  const here = events.filter((e) => onDay(e, day));
  const next = events.filter((e) => (day < today ? e.startsOn >= today : e.startsOn > day) && e.status === 'booked').sort((a, b) => a.startsOn.localeCompare(b.startsOn) || byTime(a, b)).slice(0, 4);
  return (
    <aside className="cal-side">
      <section className="card cal-dayview" aria-label={dayName(day)}>
        <div className="row between"><div><h2>{dayName(day)}</h2>{day === today && <span className="small muted">Today</span>}</div>
          {onBook && <button className="btn small" onClick={onBook} aria-label={`Book on ${dayName(day)}`}><Plus /> Book</button>}</div>
        {here.length ? <ul className="cal-list">{here.map((e) => <Row key={e.id} e={e} today={today} open={openId === e.id} onOpen={onOpen} />)}</ul> : <p className="cal-none">No training booked</p>}
      </section>
      {next.length > 0 && (
        <section className="card cal-dayview cal-next" aria-label="Upcoming">
          <h3>Upcoming</h3>
          <ul className="cal-list">{next.map((e) => <Row key={e.id} e={e} today={today} open={openId === e.id} onOpen={onOpen} dated />)}</ul>
        </section>
      )}
    </aside>
  );
}
function Row({ e, today, open, onOpen, dated }: { e: CalEvent; today: string; open: boolean; onOpen: (e: CalEvent) => void; dated?: boolean }) {
  const days = e.endsOn ? daySpan(e.startsOn, e.endsOn) : dated ? fmtShort(e.startsOn) : '';
  return (
    <li>
      <button className={`cal-row${look(e, today)}${open ? ' open' : ''}`} onClick={() => onOpen(e)} data-testid="cal-row">
        <span className="cal-when-line">{[days, hours(e)].filter(Boolean).join(', ') || 'All day'}</span>
        <b>{e.title}</b>
        <span className="cal-who">{names(e) || 'No trainees yet'}</span>
        {e.status === 'cancelled' && <span className="badge b-expired">Cancelled</span>}
      </button>
    </li>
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

function WeekGrid({ events, days, today, canBook, held, openId, slide, onCreate, onOpen }: GridProps & { days: string[]; slide: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const tap = useTaps();
  const [drag, setDrag] = useState<{ day: string; lo: number; hi: number } | null>(null);
  const clock = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
  const [now, setNow] = useState(clock);
  useEffect(() => { const t = setInterval(() => setNow(clock()), 60_000); return () => clearInterval(t); }, []);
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
  const ev = (e: CalEvent, x: { stopPropagation: () => void }) => { x.stopPropagation(); onOpen(e); };
  const all = rows(days, events.filter((e) => !e.startTime));
  return (
    <div className={`wk card ${slide}`} ref={ref} style={{ ['--days' as string]: days.length }}>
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
        <span className="wk-gutter">All day</span>
        {days.map((d, n) => (
          <div key={d} className={`wk-all${held && !held.startTime && d >= held.from && d <= held.to ? ' sel' : ''}`} data-day={d} onClick={() => tap(`a${d}`, () => canBook && allDay(d))}>
            {all[n].spots.map((s, k) => <Bar key={s ? s.e.id : `gap${k}`} s={s} today={today} open={openId} onClick={ev} />)}
          </div>
        ))}
      </div>
      <div className="wk-row wk-body">
        <div className="wk-gutter wk-hours" aria-hidden="true">{hoursDown.map((h) => <span key={h}>{time(`${h}:00`)}</span>)}</div>
        {days.map((d) => (
          <div key={d} className={`wk-col${d === today ? ' today' : ''}`} data-day={d} data-testid={`week-${d}`} style={{ height: hoursDown.length * HOUR }}
            onClick={(x) => {
              if (!canBook || performance.now() - dragged.current < 60) return;
              const r = x.currentTarget.getBoundingClientRect();
              const lo = Math.min(h1 * 60 - 60, h0 * 60 + Math.floor((((x.clientY - r.top) / hourPx(x.currentTarget, r)) * 60) / 30) * 30); // the half hour that was tapped
              create(d, lo, Math.min(h1 * 60, lo + 120));
            }}>
            {lanes(timed.filter((e) => onDay(e, d))).map(({ e, start, end, lane, of }) => (
              <button key={e.id} type="button" className={`wk-ev${look(e, today)}${openId === e.id ? ' open' : ''}`} data-testid="wk-ev" title={`${e.title}, ${hours(e)}`} onClick={(x) => ev(e, x)}
                style={{ top: ((start - h0 * 60) / 60) * HOUR, height: Math.max(22, ((end - start) / 60) * HOUR - 2), left: `calc(${(lane / of) * 100}% + 2px)`, width: `calc(${100 / of}% - 4px)` }}>
                <b>{e.title}</b><i>{hours(e)}</i>{e.trainees.length > 0 && end - start >= 75 && <span>{names(e)}</span>}
              </button>
            ))}
            {d === today && now >= h0 * 60 && now <= h1 * 60 && <div className="wk-now" style={{ top: ((now - h0 * 60) / 60) * HOUR }} aria-hidden="true" />}
            {sel && sel.day === d && (
              <div className="wk-sel" style={{ top: ((sel.lo - h0 * 60) / 60) * HOUR, height: ((sel.hi - sel.lo) / 60) * HOUR }}><b>{hours({ startTime: fromMin(sel.lo), endTime: fromMin(sel.hi) })}</b></div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- List ----------

/** What is coming up, by week: the day on the left, its bookings in columns that line up down the page. */
function Upcoming({ events, mine, today, openId, onOpen }: { events: CalEvent[]; mine: boolean; today: string; openId: number | null; onOpen: (e: CalEvent) => void }) {
  const monday = addDays(today, -weekday(today));
  const groups: { name: string; days: Map<string, CalEvent[]> }[] = [];
  const day = (e: CalEvent) => (e.startsOn < today ? today : e.startsOn);
  for (const e of events.filter((x) => endOf(x) >= today).sort((a, b) => day(a).localeCompare(day(b)) || byTime(a, b))) {
    const d = day(e);
    const name = d < addDays(monday, 7) ? 'This week' : d < addDays(monday, 14) ? 'Next week' : monthName(d.slice(0, 7));
    if (groups[groups.length - 1]?.name !== name) groups.push({ name, days: new Map() });
    const g = groups[groups.length - 1].days;
    g.set(d, [...(g.get(d) ?? []), e]);
  }
  if (!groups.length) return <div className="card cal-none">{mine ? 'You have no training' : 'No training booked'} in the next four months</div>;
  return (
    <div className="cal-up">
      {groups.map((g) => (
        <section key={g.name}>
          <h3>{g.name}</h3>
          <div className="card cal-up-card">
            {[...g.days].map(([d, evs]) => (
              <div key={d} className={`cal-up-day${d === today ? ' today' : ''}`}>
                <div className="cal-up-date"><b>{Number(d.slice(8))}</b><span>{d === today ? 'Today' : <>{DAYS[weekday(d)]} {MONTHS[Number(d.slice(5, 7)) - 1].slice(0, 3)}</>}</span></div>
                <ul>
                  {evs.map((e) => (
                    <li key={e.id}><button className={`cal-up-row${look(e, today)}${openId === e.id ? ' open' : ''}`} onClick={() => onOpen(e)} data-testid="cal-row">
                      <span className="cal-up-time">{e.endsOn ? <>{e.startsOn < today ? '' : hours(e)}{' '}<small>to {fmtShort(e.endsOn)}</small></> : hours(e) || 'All day'}</span>
                      <span className="cal-up-what"><b>{e.title}</b>{e.place && <small>{e.place}</small>}</span>
                      <span className="cal-up-trainer">{e.trainer ? e.trainer.name : 'No trainer yet'}</span>
                      <span className="cal-up-who">{e.trainees.length ? <><Faces people={e.trainees.map((t) => t.name)} /><span>{names(e)}</span></> : 'No trainees yet'}</span>
                      {e.status === 'cancelled' && <span className="badge b-expired">Cancelled</span>}
                    </button></li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
