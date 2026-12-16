// Booking training: the quick box that opens on a double-tapped day or a dragged range (name or items, time, trainer,
// trainees), the full form behind "More options", and the time picker both share. One draft feeds both, so nothing
// typed in the quick box is lost when the full form opens.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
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
export const time = (t: string | null) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')}${h < 12 ? 'am' : 'pm'}`; };
export const hours = (e: { startTime: string | null; endTime: string | null }) => (e.startTime ? `${time(e.startTime)}${e.endTime ? `–${time(e.endTime)}` : ''}` : '');
const told = (n: number) => (n === 1 ? '1 person' : `${n} people`);
/** "Wed, Dec 16", or "Dec 16 – Dec 18 · 3 days". */
export const rangeText = (from: string, to: string | null) => (to && to > from ? `${fmtShort(from)} – ${fmtShort(to)} · ${daysBetween(from, to) + 1} days` : `${dayShort(from)}, ${fmtShort(from)}`);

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

// ---------- Time ----------

const STARTS = ['08:00', '09:00', '10:00', '13:00', '15:00'];
const LENGTHS = [60, 120, 180, 240, 480];
const chipTime = (t: string) => { const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`; };

/** A time with − and + beside it: 15 minutes a tap, or type the exact minute. */
function Stepper({ label, value, onChange, from, min }: { label: string; value: string; onChange: (v: string) => void; from: string; min?: number }) {
  const step = (by: number) => {
    if (!value) return onChange(from);
    const m = toMin(value);
    const next = by > 0 ? Math.floor(m / 15) * 15 + 15 : Math.ceil(m / 15) * 15 - 15; // off the quarter hour, the first tap lands on it
    onChange(fromMin(Math.max(min ?? 0, Math.min(23 * 60 + 45, next))));
  };
  return (
    <div className="tp-step"><span>{label}</span>
      <span className="stepper">
        <button type="button" aria-label={`${label} 15 minutes earlier`} onClick={() => step(-15)}>−</button>
        <input type="time" step={300} value={value} aria-label={label} onChange={(x) => onChange(x.target.value)} />
        <button type="button" aria-label={`${label} 15 minutes later`} onClick={() => step(15)}>+</button>
      </span>
    </div>
  );
}

/** Pin-point the time: tap a usual start, nudge it by 15 minutes or type it, then tap how long it runs. */
export function TimePick({ start, end, onChange }: { start: string; end: string; onChange: (start: string, end: string) => void }) {
  const length = start && end ? toMin(end) - toMin(start) : 0;
  // Moving the start keeps the length; the end never passes midnight.
  const setStart = (s: string) => onChange(s, s && length > 0 ? fromMin(Math.min(23 * 60 + 59, toMin(s) + length)) : s ? end : '');
  const lengthText = (n: number) => `${n / 60} h`;
  return (
    <div className="field timepick" role="group" aria-label="Time">
      <span>Time <span className="hint">{start ? hours({ startTime: start, endTime: end || null }) : 'optional'}</span></span>
      <div className="chips">
        <button type="button" className={`chip ${!start ? 'on' : ''}`} aria-pressed={!start} onClick={() => onChange('', '')}>All day</button>
        {STARTS.map((t) => <button key={t} type="button" className={`chip ${start === t ? 'on' : ''}`} aria-pressed={start === t} onClick={() => setStart(t)}>{chipTime(t)}</button>)}
      </div>
      <div className="tp-fine">
        <Stepper label="Starts" value={start} onChange={setStart} from="09:00" />
        {start && <Stepper label="Ends" value={end} onChange={(v) => onChange(start, v)} from={fromMin(toMin(start) + 60)} min={toMin(start) + 15} />}
      </div>
      {start && (
        <div className="chips" role="group" aria-label="Length">
          {LENGTHS.filter((n) => toMin(start) + n < 24 * 60).map((n) => <button key={n} type="button" className={`chip ${length === n ? 'on' : ''}`} aria-pressed={length === n} onClick={() => onChange(start, length === n ? '' : fromMin(toMin(start) + n))}>{lengthText(n)}</button>)}
        </div>
      )}
    </div>
  );
}

// ---------- Shared fields ----------

function Trainer({ o, d, set }: { o: Options; d: Draft; set: (p: Partial<Draft>) => void }) {
  return (
    <div className="field"><span>Trainer</span>
      <div className="chips" role="group" aria-label="Trainer">
        {o.trainers.map((t) => <button key={t.id} type="button" className={`chip ${d.trainerId === t.id ? 'on' : ''}`} aria-pressed={d.trainerId === t.id} onClick={() => set({ trainerId: d.trainerId === t.id ? null : t.id })}>{t.name}</button>)}
      </div>
    </div>
  );
}

/** Tap to pick from a list: what is picked shows as chips on top; a search narrows the list below. */
function Picker({ label, hint, none, options, value, onChange, search }: { label: string; hint?: string; none: string; options: { id: number; name: string; sub?: string }[]; value: number[]; onChange: (v: number[]) => void; search: string }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const picked = value.map((id) => options.find((o) => o.id === id)).filter(Boolean) as typeof options;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = options.filter((o) => !value.includes(o.id) && words.every((w) => `${o.name} ${o.sub ?? ''}`.toLowerCase().includes(w)));
  return (
    <div className="field picker">
      <span>{label} {hint && <span className="hint">{hint}</span>}</span>
      <div className="chips">
        {picked.length ? picked.map((o) => <button key={o.id} type="button" className="chip on" onClick={() => onChange(value.filter((x) => x !== o.id))} aria-label={`Remove ${o.name}`}>{o.name} <span className="x" aria-hidden="true">✕</span></button>)
          : <span className="small muted picker-none">{none}</span>}
        {!open && <button type="button" className="chip" onClick={() => setOpen(true)}>+ Add</button>}
      </div>
      {open && (
        <div className="picker-box">
          <div className="row" style={{ gap: 8 }}>
            <input className="grow" value={q} onChange={(x) => setQ(x.target.value)} placeholder={search} aria-label={search} autoFocus />
            <button type="button" className="btn small" onClick={() => { setOpen(false); setQ(''); }}>Done</button>
          </div>
          <ul className="picker-list">
            {list.slice(0, 60).map((o) => (
              <li key={o.id}><button type="button" onClick={() => onChange([...value, o.id])}><span className="grow">{o.name}{o.sub && <span className="small muted"> · {o.sub}</span>}</span><span aria-hidden="true">+</span></button></li>
            ))}
            {!list.length && <li className="small muted" style={{ padding: 10 }}>Nothing more to add.</li>}
          </ul>
        </div>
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
        <b>On the pilots’ schedule these days</b>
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
  const [pos, setPos] = useState<CSSProperties>({ visibility: 'hidden' });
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
    <div className="qc-back" onMouseDown={(e) => e.target === e.currentTarget && !keep && onClose()}>
      <div className="qc" ref={box} style={pos} role="dialog" aria-modal="true" aria-label={`Book training, ${title}`} data-testid="quick-create">
        <div className="qc-head"><h2>{title}</h2><button className="qc-x" aria-label="Close" onClick={onClose}>✕</button></div>
        {children}
      </div>
    </div>
  );
}

export function QuickCreate({ o, init, anchor, onClose, onMore, onSaved }: { o: Options; init: Partial<Draft>; anchor: DOMRect | null; onClose: () => void; onMore: (d: Draft) => void; onSaved: Saved }) {
  const [d, setD] = useState(() => newDraft(undefined, init));
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const { act, save, title, ok } = useSave(d, o, undefined, onSaved);
  const typed = d.titleTouched ? d.title : '';
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const found = words.length ? o.items.filter((i) => !d.items.includes(i.id) && words.every((w) => `${i.name} ${i.section}`.toLowerCase().includes(w))).slice(0, 5) : [];
  const picked = d.items.map((id) => o.items.find((i) => i.id === id)).filter(Boolean) as Options['items'];
  const who = d.trainees.length + (d.trainerId ? 1 : 0);
  const dirty = !!typed.trim() || d.items.length > 0 || d.trainees.length > 0 || d.trainerId != null;
  const touch = matchMedia('(pointer: coarse)').matches; // no keyboard popping up over the sheet until the name is tapped
  return (
    <QuickShell title={rangeText(d.startsOn, d.endsOn || null)} anchor={anchor} onClose={onClose} keep={dirty}>
      <div className="field qc-what">
        <span>Training</span>
        {picked.length > 0 && <div className="chips">{picked.map((i) => <button key={i.id} type="button" className="chip on" aria-label={`Remove ${i.name}`} onClick={() => set({ items: d.items.filter((x) => x !== i.id) })}>{i.name} <span className="x" aria-hidden="true">✕</span></button>)}</div>}
        <input value={typed} onChange={(x) => set({ title: x.target.value, titleTouched: true })} maxLength={120} autoFocus={!touch} aria-label="Name, or find a training item"
          placeholder={picked.length ? 'Add another item, or type a name' : 'Name, or find a training item'} onKeyDown={(x) => { if (x.key === 'Enter' && ok) void save(); }} />
        {found.length > 0 && (
          <ul className="picker-list qc-found" aria-label="Training items">
            {found.map((i) => <li key={i.id}><button type="button" onClick={() => set({ items: [...d.items, i.id], title: '', titleTouched: false })}><span className="grow">{i.name}<span className="small muted"> · {i.section}</span></span><span aria-hidden="true">+</span></button></li>)}
          </ul>
        )}
        {picked.length > 0 && typed.trim() && <span className="tiny muted">Books as “{title}”.</span>}
      </div>
      <TimePick start={d.startTime} end={d.endTime} onChange={(startTime, endTime) => set({ startTime, endTime })} />
      <Trainer o={o} d={d} set={set} />
      <Picker label="Trainees" none="None yet." options={o.pilots.map((p) => ({ id: p.id, name: p.name }))} value={d.trainees} onChange={(trainees) => set({ trainees })} search="Find a pilot" />
      <OnSchedule d={d} o={o} />
      {timesBad(d) && <div className="tiny" style={{ color: 'var(--bad)' }}>It ends before it starts.</div>}
      {act.err && <div className="flash err">{act.err}</div>}
      <div className="qc-foot">
        <button className="btn primary" disabled={!ok} onClick={save} data-testid="qc-save">Book it</button>
        <button className="btn" onClick={() => onMore({ ...d, titleTouched: !!typed.trim() })} data-testid="qc-more">More options</button>
        <span className="tiny muted">{who ? `Tells ${told(who)}` : 'Tells no one yet'}</span>
      </div>
    </QuickShell>
  );
}

// ---------- The full form ----------

export function EventForm({ o, error, event, draft, onClose, onSaved }: { o: Options | null; error?: string | null; event?: CalEvent; draft?: Partial<Draft>; onClose: () => void; onSaved: Saved }) {
  return (
    <Modal title={event ? 'Change training' : 'Book training'} onClose={onClose} wide>
      {!o ? <Loading error={error} /> : <FormBody o={o} event={event} draft={draft} onClose={onClose} onSaved={onSaved} />}
    </Modal>
  );
}

function FormBody({ o, event, draft, onClose, onSaved }: { o: Options; event?: CalEvent; draft?: Partial<Draft>; onClose: () => void; onSaved: Saved }) {
  const [d, setD] = useState(() => newDraft(event, draft));
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const { act, save, ok } = useSave(d, o, event, onSaved);
  const who = d.trainees.length + (d.trainerId ? 1 : 0);
  return (
    <div className="col cal-form" data-testid="cal-form">
      <Picker label="Training items" hint="What it covers. Optional." none="No items picked." options={o.items.map((i) => ({ id: i.id, name: i.name, sub: i.section }))} value={d.items} onChange={(items) => set({ items })} search="Find an item" />
      <label className="field"><span>Name</span>
        <input value={d.titleTouched ? d.title : autoTitle(d, o)} onChange={(x) => set({ title: x.target.value, titleTouched: true })} maxLength={120} placeholder="e.g. BE20 PPC, CRM recurrent" /></label>
      <div className="cal-when">
        <label className="field"><span>{d.endsOn ? 'First day' : 'Day'}</span><input type="date" value={d.startsOn} onChange={(x) => set({ startsOn: x.target.value })} required /></label>
        <label className="field"><span>Last day <span className="hint">if more than one</span></span><input type="date" value={d.endsOn} min={d.startsOn} onChange={(x) => set({ endsOn: x.target.value })} /></label>
      </div>
      <TimePick start={d.startTime} end={d.endTime} onChange={(startTime, endTime) => set({ startTime, endTime })} />
      {timesBad(d) && <div className="tiny" style={{ color: 'var(--bad)' }}>It ends before it starts.</div>}
      <label className="field"><span>Where <span className="hint">optional</span></span><input value={d.place} onChange={(x) => set({ place: x.target.value })} maxLength={120} placeholder="e.g. YQD simulator, classroom" /></label>
      <Trainer o={o} d={d} set={set} />
      <Picker label="Trainees" hint="Onboarded pilots." none="No trainee picked." options={o.pilots.map((p) => ({ id: p.id, name: p.name }))} value={d.trainees} onChange={(trainees) => set({ trainees })} search="Find a pilot" />
      <OnSchedule d={d} o={o} />
      <div className="field"><span>Remind the trainer and trainees</span>
        <div className="chips" role="group" aria-label="Reminders">
          {o.remindChoices.slice().sort((a, b) => b - a).map((n) => <button key={n} type="button" className={`chip ${d.remind.includes(n) ? 'on' : ''}`} aria-pressed={d.remind.includes(n)} onClick={() => set({ remind: d.remind.includes(n) ? d.remind.filter((x) => x !== n) : [...d.remind, n] })}>{n === 0 ? 'On the day' : `${n} day${n === 1 ? '' : 's'} before`}</button>)}
        </div>
      </div>
      <label className="field"><span>Notes <span className="hint">optional, sent with the notices</span></span><textarea value={d.notes} onChange={(x) => set({ notes: x.target.value })} maxLength={1000} /></label>
      {act.err && <div className="flash err">{act.err}</div>}
      <div className="row cal-save">
        <button className="btn primary" disabled={!ok} onClick={save} data-testid="cal-save">{event ? 'Save changes' : 'Book it'}</button>
        <button className="btn" onClick={onClose}>Close</button>
        <span className="small muted">{who ? `${told(who)} will be told${event ? ' what changed' : ''}, in the app and by email.` : 'Pick a trainer or trainee to tell them.'}</span>
      </div>
    </div>
  );
}
