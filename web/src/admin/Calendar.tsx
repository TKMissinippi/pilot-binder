// Training calendar: training booked by the office or a training captain, with its trainer, trainees and the
// training items it covers. A month to tap through (a day opens its bookings below), or the list of what is coming
// up. Booking, changing and cancelling tell the trainer and trainees (server: lib/calendar.ts).
import { useEffect, useMemo, useState } from 'react';
import { api, type Me, type Status } from '../api';
import { navigate, usePath } from '../router';
import { Flash, Help, Loading, Modal, StatusBadge, fmt, fmtShort, todayIso, useAction, useLoad } from '../ui';

interface CalEvent {
  id: number; title: string; startsOn: string; endsOn: string | null; startTime: string | null; endTime: string | null;
  place: string | null; notes: string | null; status: 'booked' | 'cancelled'; remindDays: number[];
  trainer: { id: number; name: string } | null; trainees: { pilotId: number; name: string }[]; items: { id: number; name: string }[];
  createdBy: string | null; updatedBy: string | null; updatedAt: string; canEdit: boolean;
}
interface Options { trainers: { id: number; name: string; role: string }[]; pilots: { id: number; name: string }[]; items: { id: number; name: string; section: string }[]; remindChoices: number[] }
interface Standing { pilotId: number; name: string; items: { itemId: number; status: Status | null; expiresOn: string | null }[] }

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const weekday = (d: string) => (new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday first
const dayName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-CA', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
const time = (t: string | null) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')}${h < 12 ? 'am' : 'pm'}`; };
const hours = (e: CalEvent) => (e.startTime ? `${time(e.startTime)}${e.endTime ? `–${time(e.endTime)}` : ''}` : '');
const onDay = (e: CalEvent, d: string) => e.startsOn <= d && (e.endsOn ?? e.startsOn) >= d;
const remindText = (d: number[]) => (d.length ? [...d].sort((a, b) => b - a).map((n) => (n === 0 ? 'on the day' : `${n} day${n === 1 ? '' : 's'} before`)).join(', ') : 'No reminders');
const people = (e: CalEvent) => (e.trainees.length ? e.trainees.map((t) => t.name).join(', ') : 'No trainee yet');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const told = (n: number) => (n === 1 ? '1 person told.' : `${n} people told.`);

export function Calendar({ me }: { me: Me }) {
  const path = usePath();
  const openId = Number(path.match(/^\/calendar\/(\d+)/)?.[1] ?? 0) || null;
  const today = todayIso();
  const [view, setView] = useState<'month' | 'list'>(() => (matchMedia('(max-width: 640px)').matches ? 'list' : 'month'));
  const [month, setMonth] = useState(today.slice(0, 7));
  const [picked, setPicked] = useState(today);
  const [mine, setMine] = useState(false);
  const [showCancelled, setShowCancelled] = useState(false);
  const [editing, setEditing] = useState<{ event?: CalEvent; date?: string } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [tick, setTick] = useState(0); // a saved change re-reads the booking that is open

  // The month grid runs Monday to Sunday, from the week the 1st falls in to the week the last day falls in.
  const first = `${month}-01`;
  const gridStart = addDays(first, -weekday(first));
  const last = addDays(`${nextMonth(month)}-01`, -1);
  const gridEnd = addDays(last, 6 - weekday(last));
  const [from, to] = view === 'month' ? [gridStart, gridEnd] : [today, addDays(today, 120)];
  const cal = useLoad(() => api.get<{ events: CalEvent[]; canBook: boolean }>(`/calendar?from=${from}&to=${to}`), [from, to]);

  const shown = useMemo(() => (cal.data?.events ?? []).filter((e) => (showCancelled || e.status === 'booked') && (!mine || e.trainer?.id === me.id || e.trainees.some((t) => t.pilotId === me.pilotId))), [cal.data, mine, showCancelled, me]);
  const canBook = !!cal.data?.canBook;
  const days: string[] = [];
  for (let d = gridStart; d <= gridEnd; d = addDays(d, 1)) days.push(d);

  function saved(msg: string) { setEditing(null); setFlash(msg); setTick((n) => n + 1); cal.reload(); }

  return (
    <>
      <div className="row between">
        <div className="row" style={{ gap: 8 }}><h1>Calendar</h1><Help label="About the calendar">
          Book training here: who trains, who is training, and the training items it covers. The trainer and trainees are told when it is booked, when anything about it changes, and again the days before you choose. They see it in the app and by email; pilots also see it on the Status screen of the PTR app.
        </Help></div>
        {canBook && <button className="btn primary" onClick={() => setEditing({ date: view === 'month' ? picked : today })} data-testid="book-training">Book training</button>}
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      <div className="row cal-bar">
        <div className="seg" role="group" aria-label="View">
          <button aria-pressed={view === 'month'} onClick={() => setView('month')}>Month</button>
          <button aria-pressed={view === 'list'} onClick={() => setView('list')}>Coming up</button>
        </div>
        {view === 'month' && (
          <div className="row cal-month-nav" style={{ gap: 6 }}>
            <button className="btn small" aria-label="Previous month" onClick={() => setMonth(prevMonth(month))}>‹</button>
            <b className="cal-month-name">{MONTHS[Number(month.slice(5)) - 1]} {month.slice(0, 4)}</b>
            <button className="btn small" aria-label="Next month" onClick={() => setMonth(nextMonth(month))}>›</button>
            {month !== today.slice(0, 7) && <button className="btn small" onClick={() => { setMonth(today.slice(0, 7)); setPicked(today); }}>Today</button>}
          </div>
        )}
        <div className="chips" style={{ marginLeft: 'auto' }}>
          <button className={`chip ${mine ? 'on' : ''}`} aria-pressed={mine} onClick={() => setMine(!mine)}>Only mine</button>
          <button className={`chip ${showCancelled ? 'on' : ''}`} aria-pressed={showCancelled} onClick={() => setShowCancelled(!showCancelled)}>Show cancelled</button>
        </div>
      </div>
      {!cal.data ? <Loading error={cal.error} /> : view === 'month' ? (
        <div className="cal-layout">
          <div className="cal-grid card" role="grid" aria-label={`${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`}>
            {DAYS.map((d) => <div key={d} className="cal-head" role="columnheader">{d}</div>)}
            {days.map((d) => {
              const evs = shown.filter((e) => onDay(e, d));
              return (
                <button key={d} role="gridcell" className={`cal-day${d.slice(0, 7) !== month ? ' other' : ''}${d === today ? ' today' : ''}${d === picked ? ' picked' : ''}`}
                  aria-label={`${dayName(d)}: ${evs.length ? plural(evs.length, 'booking') : 'nothing booked'}`} aria-pressed={d === picked} onClick={() => setPicked(d)} data-testid={`day-${d}`}>
                  <span className="cal-num">{Number(d.slice(8))}</span>
                  <span className="cal-evs">
                    {evs.slice(0, 3).map((e) => <span key={e.id} className={`cal-ev${e.status === 'cancelled' ? ' off' : ''}`}><b>{e.title}</b>{e.startsOn === d && e.startTime ? <i>{hours(e)}</i> : null}</span>)}
                    {evs.length > 3 && <span className="cal-more">+{evs.length - 3} more</span>}
                  </span>
                  {evs.length > 0 && <span className="cal-dots" aria-hidden="true">{evs.slice(0, 3).map((e) => <i key={e.id} className={e.status === 'cancelled' ? 'off' : ''} />)}</span>}
                </button>
              );
            })}
          </div>
          <section className="card cal-dayview" aria-label={dayName(picked)}>
            <div className="row between"><h2>{dayName(picked)}</h2>
              {canBook && <button className="btn small" onClick={() => setEditing({ date: picked })}>Book on this day</button>}</div>
            <EventList events={shown.filter((e) => onDay(e, picked))} empty="Nothing booked." />
          </section>
        </div>
      ) : (
        <ComingUp events={shown} today={today} />
      )}
      {openId && !editing && <EventDetail key={`${openId}-${tick}`} id={openId} me={me} onClose={() => navigate('/calendar')} onEdit={(e) => setEditing({ event: e })} onChanged={(m) => { setFlash(m); cal.reload(); }} />}
      {editing && <EventForm me={me} event={editing.event} date={editing.date} onClose={() => setEditing(null)} onSaved={(e, n, isNew) => {
        saved(`${isNew ? 'Booked' : 'Saved'}: ${e.title}, ${fmt(e.startsOn)}.${n ? ` ${told(n)}` : ''}`);
        if (!isNew) navigate(`/calendar/${e.id}`);
        else { setMonth(e.startsOn.slice(0, 7)); setPicked(e.startsOn); }
      }} />}
    </>
  );
}

const nextMonth = (m: string) => { const [y, n] = m.split('-').map(Number); return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, '0')}`; };
const prevMonth = (m: string) => { const [y, n] = m.split('-').map(Number); return n === 1 ? `${y - 1}-12` : `${y}-${String(n - 1).padStart(2, '0')}`; };

function EventList({ events, empty }: { events: CalEvent[]; empty: string }) {
  if (!events.length) return <p className="muted small">{empty}</p>;
  return (
    <ul className="cal-list">
      {events.map((e) => (
        <li key={e.id}>
          <button className={`cal-row${e.status === 'cancelled' ? ' off' : ''}`} onClick={() => navigate(`/calendar/${e.id}`)} data-testid="cal-row">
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

function ComingUp({ events, today }: { events: CalEvent[]; today: string }) {
  const byDay = new Map<string, CalEvent[]>();
  for (const e of events) { const d = e.startsOn < today ? today : e.startsOn; byDay.set(d, [...(byDay.get(d) ?? []), e]); }
  if (!byDay.size) return <div className="card"><p className="muted">Nothing booked in the next four months.</p></div>;
  return (
    <div className="col">
      {[...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([d, evs]) => (
        <section key={d} className="card cal-upcoming">
          <h2>{d === today ? 'Today' : d === addDays(today, 1) ? 'Tomorrow' : dayName(d)}</h2>
          <EventList events={evs} empty="" />
        </section>
      ))}
    </div>
  );
}

function EventDetail({ id, me, onClose, onEdit, onChanged }: { id: number; me: Me; onClose: () => void; onEdit: (e: CalEvent) => void; onChanged: (m: string) => void }) {
  const one = useLoad(() => api.get<{ event: CalEvent; standing: Standing[] }>(`/calendar/${id}`), [id]);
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

function EventForm({ event, date, onClose, onSaved }: { me: Me; event?: CalEvent; date?: string; onClose: () => void; onSaved: (e: CalEvent, told: number, isNew: boolean) => void }) {
  const opts = useLoad(() => api.get<Options>('/calendar/options'));
  const act = useAction();
  const [title, setTitle] = useState(event?.title ?? '');
  const [titleTouched, setTitleTouched] = useState(!!event);
  const [startsOn, setStartsOn] = useState(event?.startsOn ?? date ?? todayIso());
  const [several, setSeveral] = useState(!!event?.endsOn);
  const [endsOn, setEndsOn] = useState(event?.endsOn ?? '');
  const [startTime, setStartTime] = useState(event?.startTime ?? '');
  const [endTime, setEndTime] = useState(event?.endTime ?? '');
  const [place, setPlace] = useState(event?.place ?? '');
  const [trainerId, setTrainerId] = useState<number | null>(event?.trainer?.id ?? null);
  const [trainees, setTrainees] = useState<number[]>(event?.trainees.map((t) => t.pilotId) ?? []);
  const [items, setItems] = useState<number[]>(event?.items.map((i) => i.id) ?? []);
  const [remind, setRemind] = useState<number[]>(event?.remindDays ?? [7, 1]);
  const [notes, setNotes] = useState(event?.notes ?? '');

  // The name follows the items picked until it is typed in: "BE20 PPC" or "BE20 PPC and CRM recurrent".
  const o = opts.data;
  useEffect(() => {
    if (titleTouched || !o) return;
    const names = items.map((id) => o.items.find((i) => i.id === id)?.name).filter(Boolean) as string[];
    setTitle(names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} more`);
  }, [items, o, titleTouched]);

  async function save() {
    const body = { title, startsOn, endsOn: several && endsOn ? endsOn : null, startTime: startTime || null, endTime: startTime && endTime ? endTime : null, place: place || null, notes: notes || null, trainerId, traineeIds: trainees, itemIds: items, remindDays: remind };
    const r = await act.run(() => (event ? api.put<{ event: CalEvent; told: number }>(`/calendar/${event.id}`, body) : api.post<{ event: CalEvent; told: number }>('/calendar', body)));
    if (r) onSaved(r.event, r.told, !event);
  }
  const who = trainees.length + (trainerId ? 1 : 0);

  return (
    <Modal title={event ? 'Change training' : 'Book training'} onClose={onClose} wide>
      {!o ? <Loading error={opts.error} /> : (
        <div className="col cal-form" data-testid="cal-form">
          <Picker label="Training items" hint="What it covers. Optional." none="No items picked." options={o.items.map((i) => ({ id: i.id, name: i.name, sub: i.section }))} value={items} onChange={setItems} search="Find an item" />
          <label className="field"><span>Name</span>
            <input value={title} onChange={(x) => { setTitle(x.target.value); setTitleTouched(true); }} maxLength={120} placeholder="e.g. BE20 PPC, CRM recurrent" /></label>
          <div className="cal-when">
            <label className="field"><span>{several ? 'First day' : 'Date'}</span><input type="date" value={startsOn} onChange={(x) => setStartsOn(x.target.value)} required /></label>
            {several && <label className="field"><span>Last day</span><input type="date" value={endsOn} min={startsOn} onChange={(x) => setEndsOn(x.target.value)} /></label>}
            <label className="field"><span>Starts <span className="hint">optional</span></span><input type="time" value={startTime} onChange={(x) => setStartTime(x.target.value)} /></label>
            {startTime && <label className="field"><span>Ends</span><input type="time" value={endTime} onChange={(x) => setEndTime(x.target.value)} /></label>}
          </div>
          <label className="check"><input type="checkbox" checked={several} onChange={(x) => setSeveral(x.target.checked)} /> More than one day</label>
          <label className="field"><span>Where <span className="hint">optional</span></span><input value={place} onChange={(x) => setPlace(x.target.value)} maxLength={120} placeholder="e.g. YQD simulator, classroom" /></label>
          <div className="field"><span>Trainer</span>
            <div className="chips" role="group" aria-label="Trainer">
              {o.trainers.map((t) => <button key={t.id} type="button" className={`chip ${trainerId === t.id ? 'on' : ''}`} aria-pressed={trainerId === t.id} onClick={() => setTrainerId(trainerId === t.id ? null : t.id)}>{t.name}</button>)}
            </div>
          </div>
          <Picker label="Trainees" hint="Onboarded pilots." none="No trainee picked." options={o.pilots.map((p) => ({ id: p.id, name: p.name }))} value={trainees} onChange={setTrainees} search="Find a pilot" />
          <div className="field"><span>Remind the trainer and trainees</span>
            <div className="chips" role="group" aria-label="Reminders">
              {o.remindChoices.slice().sort((a, b) => b - a).map((d) => <button key={d} type="button" className={`chip ${remind.includes(d) ? 'on' : ''}`} aria-pressed={remind.includes(d)} onClick={() => setRemind(remind.includes(d) ? remind.filter((x) => x !== d) : [...remind, d])}>{d === 0 ? 'On the day' : `${d} day${d === 1 ? '' : 's'} before`}</button>)}
            </div>
          </div>
          <label className="field"><span>Notes <span className="hint">optional, sent with the notices</span></span><textarea value={notes} onChange={(x) => setNotes(x.target.value)} maxLength={1000} /></label>
          {act.err && <div className="flash err">{act.err}</div>}
          <div className="row cal-save">
            <button className="btn primary" disabled={act.busy || !title.trim() || !startsOn} onClick={save} data-testid="cal-save">{event ? 'Save changes' : 'Book it'}</button>
            <button className="btn" onClick={onClose}>Close</button>
            <span className="small muted">{who ? `${who === 1 ? '1 person' : `${who} people`} will be told${event ? ' what changed' : ''}, in the app and by email.` : 'Pick a trainer or trainee to tell them.'}</span>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Tap to pick from a list: what is picked shows as chips on top; a search narrows the list below. */
function Picker({ label, hint, none, options, value, onChange, search }: { label: string; hint: string; none: string; options: { id: number; name: string; sub?: string }[]; value: number[]; onChange: (v: number[]) => void; search: string }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const picked = value.map((id) => options.find((o) => o.id === id)).filter(Boolean) as typeof options;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = options.filter((o) => !value.includes(o.id) && words.every((w) => `${o.name} ${o.sub ?? ''}`.toLowerCase().includes(w)));
  return (
    <div className="field picker">
      <span>{label} <span className="hint">{hint}</span></span>
      <div className="chips">
        {picked.length ? picked.map((o) => <button key={o.id} type="button" className="chip on" onClick={() => onChange(value.filter((x) => x !== o.id))} aria-label={`Remove ${o.name}`}>{o.name} <span className="x" aria-hidden="true">✕</span></button>)
          : <span className="small muted">{none}</span>}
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
