// Booking training: the quick box that opens on a double-tapped day or a dragged range (name or items, time, trainer,
// trainees), and the full form behind "More options". One draft feeds both, so nothing typed in the quick box is lost
// when the full form opens.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { api, type Status } from '../api';
import { Loading, Modal, fmtShort, todayIso, useAction } from '../ui';

export interface CalEvent {
  id: number; title: string; startsOn: string; endsOn: string | null; startTime: string | null; endTime: string | null;
  place: string | null; notes: string | null; status: 'booked' | 'cancelled'; remindDays: number[];
  trainer: { id: number; name: string } | null; trainees: { pilotId: number; name: string }[]; items: { id: number; name: string }[];
  createdBy: string | null; updatedBy: string | null; updatedAt: string; canEdit: boolean;
}
export interface Options { trainers: { id: number; name: string; role: string }[]; pilots: { id: number; name: string }[]; items: { id: number; name: string; section: string }[]; remindChoices: number[] }
/** What the pilots' schedule (Rotations) says about a trainee on the days of a booking. Sent only to the office. */
export interface ScheduleRun { pilotId: number; from: string; to: string; code: string; label: string; kind: 'duty' | 'extends' | 'off' | 'other'; training: boolean }
/** Entering the result of a booking (server routes/calendar.ts). */
export interface ResultLine { pilotId: number; itemId: number; state: 'entered' | 'can' | 'form' | 'certificate' | 'no'; recordStatus: 'pending' | 'approved' | null }
export interface Standing { pilotId: number; name: string; items: { itemId: number; status: Status | null; expiresOn: string | null }[] }

export const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
export const weekday = (d: string) => (new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday first
export const dayName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-CA', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
const dayShort = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-CA', { weekday: 'short', timeZone: 'UTC' });
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
export const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
export const fromMin = (n: number) => { const m = Math.max(0, Math.min(23 * 60 + 59, Math.round(n))); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
/** "9am", "9:30am". */
export const time = (t: string | null) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`; };
/** "9am – 4pm", or "1 – 3pm" when both are the same half of the day. */
export const hours = (e: { startTime: string | null; endTime: string | null }) => {
  if (!e.startTime) return '';
  if (!e.endTime) return time(e.startTime);
  const [a, b] = [time(e.startTime), time(e.endTime)];
  return `${a.slice(-2) === b.slice(-2) ? a.slice(0, -2) : a} – ${b}`;
};
const persons = (n: number) => (n === 1 ? '1 person' : `${n} people`);
export const notified = (n: number) => `${persons(n)} notified.`;
/** "Dec 16 – Dec 18", "Jan 4 – Jan 6, 2027": a year both days share is said once, at the end. */
export const daySpan = (from: string, to: string) => `${from.slice(0, 4) === to.slice(0, 4) ? fmtShort(from).replace(/, \d{4}$/, '') : fmtShort(from)} – ${fmtShort(to)}`;
/** "Wed, Dec 16", or "Dec 16 – Dec 18 (3 days)". */
export const rangeText = (from: string, to: string | null) => (to && to > from ? `${daySpan(from, to)} (${daysBetween(from, to) + 1} days)` : `${dayShort(from)}, ${fmtShort(from)}`);

/** What is being booked or changed, as the forms hold it. */
export interface Draft {
  title: string; titleTouched: boolean; startsOn: string; endsOn: string; startTime: string; endTime: string; place: string;
  trainerId: number | null; trainees: number[]; items: number[]; remind: number[]; notes: string;
}
export function newDraft(event?: CalEvent, init: Partial<Draft> = {}): Draft {
  return {
    title: event?.title ?? '', titleTouched: !!event, startsOn: event?.startsOn ?? todayIso(), endsOn: event?.endsOn ?? '', startTime: event?.startTime ?? '', endTime: event?.endTime ?? '',
    place: event?.place ?? '', trainerId: event?.trainer?.id ?? null, trainees: event?.trainees.map((t) => t.pilotId) ?? [], items: event?.items.map((i) => i.id) ?? [],
    remind: event?.remindDays ?? [7, 1], notes: event?.notes ?? '', ...init,
  };
}
/** The name follows the items picked until one is typed: "BE20 PPC" or "BE20 PPC and CRM recurrent". */
function autoTitle(d: Draft, o: Options) {
  const names = d.items.map((id) => o.items.find((i) => i.id === id)?.name).filter(Boolean) as string[];
  return names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} more`;
}
const titleOf = (d: Draft, o: Options) => (d.titleTouched ? d.title.trim() : '') || autoTitle(d, o);
const timesBad = (d: Draft) => !!d.startTime && !!d.endTime && d.endTime <= d.startTime && !(d.endsOn && d.endsOn > d.startsOn);

type Saved = (e: CalEvent, told: number, isNew: boolean) => void;
function useSave(d: Draft, o: Options, event: CalEvent | undefined, onSaved: Saved) {
  const act = useAction();
  const title = titleOf(d, o);
  async function save() {
    const body = {
      title, startsOn: d.startsOn, endsOn: d.endsOn && d.endsOn > d.startsOn ? d.endsOn : null, startTime: d.startTime || null, endTime: d.startTime && d.endTime ? d.endTime : null,
      place: d.place || null, notes: d.notes || null, trainerId: d.trainerId, traineeIds: d.trainees, itemIds: d.items, remindDays: d.remind,
    };
    const r = await act.run(() => (event ? api.put<{ event: CalEvent; told: number }>(`/calendar/${event.id}`, body) : api.post<{ event: CalEvent; told: number }>('/calendar', body)));
    if (r) onSaved(r.event, r.told, !event);
  }
  return { act, save, title, ok: !!title && !!d.startsOn && !timesBad(d) && !act.busy };
}

// ---------- Fields ----------

const LENGTHS = [60, 120, 180, 240, 480];
const lengthText = (n: number) => (n % 60 ? `${n >= 60 ? `${Math.floor(n / 60)} h ` : ''}${n % 60} min` : `${n / 60} h`);

/** All day, or a start and an end to the minute, with the usual lengths one tap away. */
function When({ d, set }: { d: Draft; set: (p: Partial<Draft>) => void }) {
  const { startTime: start, endTime: end } = d;
  const several = !!d.endsOn && d.endsOn > d.startsOn;
  const length = start && end ? toMin(end) - toMin(start) : 0;
  // Moving the start keeps the length; the end never passes midnight.
  const setStart = (s: string) => s && set({ startTime: s, endTime: length > 0 ? fromMin(Math.min(23 * 60 + 59, toMin(s) + length)) : end });
  return (
    <div className="field cal-time" role="group" aria-label="Time">
      <span>Time</span>
      <div className="seg"><button type="button" aria-pressed={!start} onClick={() => set({ startTime: '', endTime: '' })}>All day</button>
        <button type="button" aria-pressed={!!start} onClick={() => !start && set({ startTime: '09:00', endTime: '12:00' })}>Set hours</button></div>
      {start && <>
        <div className="cal-hours">
          <input type="time" step={300} value={start} aria-label="Starts at" onChange={(x) => setStart(x.target.value)} />
          <span>to</span>
          <input type="time" step={300} value={end} aria-label="Ends at" onChange={(x) => set({ endTime: x.target.value })} />
        </div>
        {!several && <div className="chips" role="group" aria-label="Length">
          {LENGTHS.filter((n) => toMin(start) + n < 24 * 60).map((n) => <button key={n} type="button" className={`chip ${length === n ? 'on' : ''}`} aria-pressed={length === n} onClick={() => set({ endTime: fromMin(toMin(start) + n) })}>{lengthText(n)}</button>)}
          {length > 0 && !LENGTHS.includes(length) && <span className="small muted">{lengthText(length)}</span>}
        </div>}
      </>}
      {timesBad(d) && <span className="cal-bad" role="alert">The end time is before the start time.</span>}
    </div>
  );
}

function Trainer({ o, d, set }: { o: Options; d: Draft; set: (p: Partial<Draft>) => void }) {
  return (
    <label className="field"><span>Trainer</span>
      <select aria-label="Trainer" value={d.trainerId ?? ''} onChange={(x) => set({ trainerId: Number(x.target.value) || null })}>
        <option value="">Not assigned</option>
        {o.trainers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
    </label>
  );
}

interface Choice { id: number; name: string; sub?: string }
/** Pick several from a list: what is picked sits in the box as chips, and typing narrows the list under it. Given
 *  `text`, what is typed is kept as the name of the training too. */
function Combo({ label, options, value, onChange, find, testId, text, onText, autoFocus, onEnter }: { label: string; options: Choice[]; value: number[]; onChange: (v: number[]) => void; find: string; testId: string; text?: string; onText?: (v: string) => void; autoFocus?: boolean; onEnter?: () => void }) {
  const [typed, setTyped] = useState('');
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const free = onText != null; // a free name: suggestions only once something is typed
  const q = text ?? typed;
  const type = (v: string) => { (onText ?? setTyped)(v); setAt(-1); setOpen(true); };
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const picked = value.map((id) => options.find((o) => o.id === id)).filter(Boolean) as Choice[];
  const list = free && !words.length ? [] : options.filter((o) => !value.includes(o.id) && words.every((w) => `${o.name} ${o.sub ?? ''}`.toLowerCase().includes(w))).slice(0, free ? 5 : 80);
  const add = (o: Choice) => { onChange([...value, o.id]); (onText ?? setTyped)(''); setAt(-1); input.current?.focus(); setOpen(false); };
  const keys = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true); setAt((x) => Math.max(-1, Math.min(list.length - 1, x + (e.key === 'ArrowDown' ? 1 : -1)))); }
    else if (e.key === 'Enter') { e.preventDefault(); const o = list[at] ?? (!free && words.length ? list[0] : undefined); if (o) add(o); else onEnter?.(); }
    else if (e.key === 'Backspace' && !q && value.length) onChange(value.slice(0, -1));
    else if (e.key === 'Escape' && open && list.length) { e.nativeEvent.stopPropagation(); setOpen(false); }
  };
  const show = open && (list.length > 0 || (!free && words.length > 0));
  return (
    <div className="field combo" data-testid={testId} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) { setOpen(false); if (!free) setTyped(''); } }}>
      <span>{label}</span>
      <div className="combo-box" onClick={(e) => { if (e.target === e.currentTarget) input.current?.focus(); }}>
        {picked.map((o) => <span key={o.id} className="combo-chip">{o.name}<button type="button" aria-label={`Remove ${o.name}`} onClick={() => onChange(value.filter((x) => x !== o.id))}>×</button></span>)}
        <input ref={input} value={q} onChange={(x) => type(x.target.value)} onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onKeyDown={keys} maxLength={120} autoFocus={autoFocus} autoComplete="off"
          role="combobox" aria-expanded={show} aria-controls={listId} aria-activedescendant={at >= 0 ? `${listId}-${at}` : undefined} aria-label={find} placeholder={picked.length ? '' : find} />
      </div>
      {show && (
        <ul className="combo-list" role="listbox" id={listId} aria-label={label} onMouseDown={(e) => e.preventDefault()}>
          {list.map((o, i) => <li key={o.id} role="option" id={`${listId}-${i}`} aria-selected={i === at} className={i === at ? 'at' : ''} onClick={() => add(o)} ref={i === at ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}>{o.name}{o.sub && <small>{o.sub}</small>}</li>)}
          {!list.length && <li className="none">No match</li>}
        </ul>
      )}
    </div>
  );
}

/** A trainee who is down for something else on the pilots' schedule on these days: a rotation, vacation, days off.
 *  Training days on the schedule (TRN, PPC, GS) are what the booking is, so they are not listed. */
export function ScheduleNotes({ runs, names }: { runs: ScheduleRun[]; names: Map<number, string> }) {
  const clash = runs.filter((r) => !r.training);
  if (!clash.length) return null;
  return (
    <div className="flash warn cal-sched" data-testid="cal-schedule">
      <div>
        <b>Already on the crew schedule</b>
        <ul>
          {clash.map((r) => <li key={`${r.pilotId}-${r.from}`}>{names.get(r.pilotId) ?? 'A trainee'}: {r.label}{r.label !== r.code ? ` (${r.code})` : ''}, {r.from === r.to ? fmtShort(r.from) : `${fmtShort(r.from)} – ${fmtShort(r.to)}`}</li>)}
        </ul>
      </div>
    </div>
  );
}

/** The same check while booking: looked up again whenever the days or the trainees change. */
function OnSchedule({ d, o }: { d: Draft; o: Options }) {
  const [runs, setRuns] = useState<ScheduleRun[]>([]);
  const last = d.endsOn && d.endsOn > d.startsOn ? d.endsOn : d.startsOn;
  const who = d.trainees.join(',');
  useEffect(() => {
    if (!who || !d.startsOn) { setRuns([]); return; }
    let on = true;
    api.get<{ runs: ScheduleRun[] }>(`/calendar/schedule?from=${d.startsOn}&to=${last}&pilots=${who}`).then((r) => on && setRuns(r.runs), () => on && setRuns([]));
    return () => { on = false; };
  }, [who, d.startsOn, last]);
  return <ScheduleNotes runs={runs} names={new Map(o.pilots.map((p) => [p.id, p.name]))} />;
}

// ---------- Quick create ----------

/** A small box beside the day (or block of time) it books; on a phone, a sheet from the bottom. */
function QuickShell({ title, anchor, onClose, keep, children }: { title: string; anchor: DOMRect | null; onClose: () => void; keep: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const born = useRef(performance.now()); // the second click of a double-click on an hour lands out here: not a tap outside
  const [pos, setPos] = useState<CSSProperties>({ opacity: 0, top: 0, left: 0 }); // unseen, not hidden: a hidden field cannot take the cursor. At the top, so taking it scrolls nothing
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const place = () => {
      if (matchMedia('(max-width: 640px)').matches || !anchor) return setPos({});
      // Big monitors zoom the whole page (styles.css), so screen pixels and the box's own pixels differ by that zoom.
      const z = el.offsetHeight ? el.getBoundingClientRect().height / el.offsetHeight || 1 : 1;
      const w = el.offsetWidth * z, h = el.scrollHeight * z, vw = window.innerWidth, vh = window.innerHeight, gap = 10;
      // Beside what was picked: to its right when there is room, else its left, else over the middle.
      const left = anchor.right + gap + w <= vw - 8 ? anchor.right + gap : anchor.left - gap - w >= 8 ? anchor.left - gap - w : Math.max(8, (vw - w) / 2);
      // Level with it, moved up as far as it takes to fit; taller than the screen, it scrolls inside with Book it in view.
      const top = Math.max(8, Math.min(anchor.top, vh - h - 8));
      setPos({ left: left / z, top: top / z, maxHeight: (vh - top - 8) / z });
    };
    place();
    // Its parts are watched too: once it is as tall as the screen allows, what grows inside no longer changes its size.
    const ro = new ResizeObserver(place);
    ro.observe(el);
    for (const c of Array.from(el.children)) ro.observe(c);
    const mo = new MutationObserver(() => { for (const c of Array.from(el.children)) ro.observe(c); place(); });
    mo.observe(el, { childList: true });
    window.addEventListener('resize', place);
    return () => { ro.disconnect(); mo.disconnect(); window.removeEventListener('resize', place); };
  }, [anchor]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    // A tap outside closes it only while it is still empty, so a slip of the finger does not lose what was picked.
    <div className="qc-back" onMouseDown={(e) => e.target === e.currentTarget && !keep && performance.now() - born.current > 400 && onClose()}>
      <div className="qc" ref={box} style={pos} role="dialog" aria-modal="true" aria-label={`Book training, ${title}`} data-testid="quick-create">
        <div className="qc-head"><h2>{title}</h2><button className="icon-btn" aria-label="Close" onClick={onClose}>×</button></div>
        {children}
      </div>
    </div>
  );
}

export function QuickCreate({ o, init, anchor, onClose, onMore, onSaved }: { o: Options; init: Partial<Draft>; anchor: DOMRect | null; onClose: () => void; onMore: (d: Draft) => void; onSaved: Saved }) {
  const [d, setD] = useState(() => newDraft(undefined, init));
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const { act, save, ok } = useSave(d, o, undefined, onSaved);
  const typed = d.titleTouched ? d.title : '';
  const dirty = !!typed.trim() || d.items.length > 0 || d.trainees.length > 0 || d.trainerId != null;
  const touch = matchMedia('(pointer: coarse)').matches; // no keyboard popping up over the sheet until the name is tapped
  return (
    <QuickShell title={rangeText(d.startsOn, d.endsOn || null)} anchor={anchor} onClose={onClose} keep={dirty}>
      <Combo label="Training" testId="pick-what" find="Name or training item" options={o.items.map((i) => ({ id: i.id, name: i.name, sub: i.section }))} value={d.items} onChange={(items) => set({ items })}
        text={typed} onText={(title) => set({ title, titleTouched: !!title })} autoFocus={!touch} onEnter={() => ok && void save()} />
      <When d={d} set={set} />
      <Trainer o={o} d={d} set={set} />
      <Combo label="Trainees" testId="pick-trainees" find="Find a pilot" options={o.pilots} value={d.trainees} onChange={(trainees) => set({ trainees })} />
      <OnSchedule d={d} o={o} />
      {act.err && <div className="flash err">{act.err}</div>}
      <div className="qc-foot">
        <button className="btn primary" disabled={!ok} onClick={save} data-testid="qc-save">Book</button>
        <button className="btn" onClick={() => onMore({ ...d, titleTouched: !!typed.trim() })} data-testid="qc-more">More options</button>
      </div>
    </QuickShell>
  );
}

// ---------- The full form ----------

export function EventForm({ o, error, event, draft, onClose, onSaved }: { o: Options | null; error?: string | null; event?: CalEvent; draft?: Partial<Draft>; onClose: () => void; onSaved: Saved }) {
  return (
    <Modal title={event ? 'Edit booking' : 'Book training'} onClose={onClose} wide>
      {!o ? <Loading error={error} /> : <FormBody o={o} event={event} draft={draft} onSaved={onSaved} />}
    </Modal>
  );
}

/** Whoever or whatever is on a booking but can no longer be picked (archived, turned off) stays in its lists, marked,
 *  so it can be seen and taken off: otherwise saving is refused over a name that is not on the screen. */
function withBooked(o: Options, e?: CalEvent): Options {
  if (!e) return o;
  const t = e.trainer;
  return {
    ...o,
    trainers: t && !o.trainers.some((x) => x.id === t.id) ? [...o.trainers, { id: t.id, name: `${t.name} (no longer a trainer)`, role: '' }] : o.trainers,
    pilots: [...o.pilots, ...e.trainees.filter((p) => !o.pilots.some((x) => x.id === p.pilotId)).map((p) => ({ id: p.pilotId, name: `${p.name} (archived)` }))],
    items: [...o.items, ...e.items.filter((i) => !o.items.some((x) => x.id === i.id)).map((i) => ({ id: i.id, name: `${i.name} (not in use)`, section: '' }))],
  };
}

function FormBody({ o: all, event, draft, onSaved }: { o: Options; event?: CalEvent; draft?: Partial<Draft>; onSaved: Saved }) {
  const o = useMemo(() => withBooked(all, event), [all, event]);
  const [d, setD] = useState(() => newDraft(event, draft));
  // A tap outside closes the form only while nothing has been filled in, as in the quick box.
  const form = useRef<HTMLDivElement>(null);
  const [blank] = useState(() => {
    const { startsOn, endsOn = '', startTime = '', endTime = '' } = draft ?? {}; // the day and hours it was opened on
    return JSON.stringify(newDraft(event, startsOn ? { startsOn, endsOn, startTime, endTime } : {}));
  });
  const keep = JSON.stringify(d) !== blank;
  useEffect(() => {
    const back = form.current?.closest('.modal-back');
    if (!back || !keep) return;
    const stay = (e: Event) => { if (e.target === back) e.stopPropagation(); };
    back.addEventListener('mousedown', stay);
    return () => back.removeEventListener('mousedown', stay);
  }, [keep]);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const { act, save, ok } = useSave(d, o, event, onSaved);
  const who = d.trainees.length + (d.trainerId ? 1 : 0);
  // Moving the first day moves the last one with it.
  const setFirst = (v: string) => set({ startsOn: v, endsOn: v && d.endsOn && d.endsOn > d.startsOn ? addDays(v, daysBetween(d.startsOn, d.endsOn)) : '' });
  return (
    <div className="cal-form" data-testid="cal-form" ref={form}>
      <div className="cal-form-cols">
        <div className="col">
          <Combo label="Training items" testId="pick-items" find="Find an item" options={o.items.map((i) => ({ id: i.id, name: i.name, sub: i.section }))} value={d.items} onChange={(items) => set({ items })} />
          <label className="field"><span>Name</span>
            <input value={d.titleTouched ? d.title : autoTitle(d, o)} onChange={(x) => set({ title: x.target.value, titleTouched: true })} maxLength={120} /></label>
          <div className="cal-dates">
            <label className="field"><span>First day</span><input type="date" value={d.startsOn} onChange={(x) => setFirst(x.target.value)} required /></label>
            <label className="field"><span>Last day</span><input type="date" value={d.endsOn || d.startsOn} min={d.startsOn} onChange={(x) => set({ endsOn: x.target.value > d.startsOn ? x.target.value : '' })} /></label>
          </div>
          <When d={d} set={set} />
        </div>
        <div className="col">
          <Trainer o={o} d={d} set={set} />
          <Combo label="Trainees" testId="pick-trainees" find="Find a pilot" options={o.pilots} value={d.trainees} onChange={(trainees) => set({ trainees })} />
          <OnSchedule d={d} o={o} />
          <label className="field"><span>Location</span><input value={d.place} onChange={(x) => set({ place: x.target.value })} maxLength={120} /></label>
          <div className="field"><span>Reminders before the day</span>
            <div className="chips" role="group" aria-label="Reminders">
              {o.remindChoices.slice().sort((a, b) => b - a).map((n) => <button key={n} type="button" className={`chip ${d.remind.includes(n) ? 'on' : ''}`} aria-pressed={d.remind.includes(n)} onClick={() => set({ remind: d.remind.includes(n) ? d.remind.filter((x) => x !== n) : [...d.remind, n] })}>{n === 0 ? 'Same day' : `${n} day${n === 1 ? '' : 's'}`}</button>)}
            </div>
          </div>
          <label className="field"><span>Notes</span><textarea value={d.notes} onChange={(x) => set({ notes: x.target.value })} maxLength={1000} /></label>
        </div>
      </div>
      {act.err && <div className="flash err">{act.err}</div>}
      <div className="cal-save">
        <button className="btn primary" disabled={!ok} onClick={save} data-testid="cal-save">{event ? 'Save changes' : 'Book training'}</button>
        {who > 0 && <span className="small muted">{persons(who)} will be notified</span>}
      </div>
    </div>
  );
}
