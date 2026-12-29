// One booking, in a panel at the side of the calendar (from the bottom on a phone): when, where and who, where each
// trainee stands on what it covers and, once its first day has come, a tick beside each to enter the results.
import { useEffect, useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { Loading, STATUS_LABEL, StatusBadge, fmt, useAction, useLoad } from '../ui';
import { ScheduleNotes, dayName, daysBetween, hours, notified, type CalEvent, type ResultLine, type ScheduleRun, type Standing } from './CalendarForm';

const initials = (n: string) => n.split(' ').map((x) => x[0]).join('').slice(0, 2).toUpperCase();
/** Up to three people as overlapping initials. */
export const Faces = ({ people }: { people: string[] }) => <span className="cal-faces" aria-hidden="true">{people.slice(0, 3).map((n) => <i key={n}>{initials(n)}</i>)}</span>;
const remindText = (d: number[]) => {
  if (!d.length) return 'None';
  const s = [...d].sort((a, b) => b - a).map((n) => (n === 0 ? 'the same day' : `${n} day${n === 1 ? '' : 's'}`));
  const days = d.some((n) => n > 0) && !d.includes(0) ? ' before' : '';
  return `${s.length > 1 ? `${s.slice(0, -1).join(', ')} and ${s[s.length - 1]}` : s[0]}${days}`.replace(/^t/, 'T');
};
const key = (l: { pilotId: number; itemId: number }) => `${l.pilotId}:${l.itemId}`;

const fullDay = (d: string) => `${dayName(d)}${d.slice(0, 4) === String(new Date().getFullYear()) ? '' : `, ${d.slice(0, 4)}`}`;

interface Loaded { event: CalEvent; standing: Standing[]; results: ResultLine[]; schedule: ScheduleRun[]; today: string }

export function EventDetail({ id, me, onClose, onEdit, onTap, onChanged }: { id: number; me: Me; onClose: () => void; onEdit: (e: CalEvent) => void; onTap: () => boolean; onChanged: (m: string) => void }) {
  const one = useLoad(() => api.get<Loaded>(`/calendar/${id}`), [id]);
  const act = useAction();
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const shut = useRef(onClose); shut.current = onClose;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const k = (e: KeyboardEvent) => e.key === 'Escape' && shut.current();
    window.addEventListener('keydown', k);
    return () => { window.removeEventListener('keydown', k); before?.focus?.({ preventScroll: true }); };
  }, []);
  const e = one.data?.event;
  async function cancel() {
    const r = await act.run(() => api.post<{ told: number }>(`/calendar/${id}/cancel`, { reason: reason.trim() || null }));
    if (r) { setCancelling(false); one.reload(); onChanged(`Training cancelled.${r.told ? ` ${notified(r.told)}` : ''}`); }
  }
  async function restore() {
    const r = await act.run(() => api.post<{ told: number }>(`/calendar/${id}/restore`));
    if (r) { one.reload(); onChanged(`Booked again.${r.told ? ` ${notified(r.told)}` : ''}`); }
  }
  const enter = !!one.data?.results.some((l) => l.state === 'can');
  return (
    <div className="cal-back" onMouseDownCapture={(x) => { if (onTap()) { x.preventDefault(); x.stopPropagation(); } }} onMouseDown={(x) => x.target === x.currentTarget && onClose()}>
      <div className="cal-panel" role="dialog" aria-modal="true" aria-label={e?.title ?? 'Training'} ref={panel} tabIndex={-1}>
        <div className="cal-panel-head">
          {e ? <h2>{e.title}</h2> : <span />}
          <button className="icon-btn" aria-label="Close" onClick={onClose}><svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" /></svg></button>
        </div>
        {!e ? <Loading error={one.error} /> : (
          <div className="cal-panel-body" data-testid="cal-detail">
            {e.status === 'cancelled' && <div className="flash err">This training is cancelled.</div>}
            <dl className="cal-facts">
              <dt>Date</dt><dd>{fullDay(e.startsOn)}{e.endsOn ? <> to {fullDay(e.endsOn)} <span className="muted">({daysBetween(e.startsOn, e.endsOn) + 1} days)</span></> : ''}</dd>
              <dt>Time</dt><dd>{hours(e) || 'All day'}</dd>
              {e.place && <><dt>Location</dt><dd>{e.place}</dd></>}
              <dt>Trainer</dt><dd>{e.trainer ? `${e.trainer.name}${e.trainer.id === me.id ? ' (you)' : ''}` : <span className="muted">Not assigned</span>}</dd>
              <dt>Reminders</dt><dd>{remindText(e.remindDays)}</dd>
              {e.notes && <><dt>Notes</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{e.notes}</dd></>}
            </dl>
            <ScheduleNotes runs={one.data!.schedule} names={new Map(e.trainees.map((t) => [t.pilotId, t.name]))} />
            <People d={one.data!} onDone={(m) => { one.reload(); onChanged(m); }} />
            <p className="tiny muted cal-by">Booked by {e.createdBy ?? 'unknown'}{e.updatedBy && e.updatedBy !== e.createdBy ? `, changed by ${e.updatedBy}` : ''}</p>
          </div>
        )}
        {e?.canEdit && (
          <div className="cal-panel-foot">
            {act.err && <div className="flash err">{act.err}</div>}
            {cancelling ? <>
              <label className="field"><span>Why is it cancelled? <span className="hint">Sent to the trainer and trainees</span></span>
                <input value={reason} onChange={(x) => setReason(x.target.value)} maxLength={300} autoFocus /></label>
              <div className="row"><button className="btn danger solid" disabled={act.busy} onClick={cancel}>Cancel the training</button><button className="btn" onClick={() => setCancelling(false)}>Keep it</button></div>
            </> : (
              <div className="row between">
                {e.status === 'booked' ? <>
                  <button className={`btn${enter ? '' : ' primary'}`} onClick={() => onEdit(e)}>Edit</button>
                  <button className="btn danger" onClick={() => setCancelling(true)}>Cancel training</button>
                </> : <button className="btn primary" disabled={act.busy} onClick={restore}>Book it again</button>}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const upTo = (s: Standing['items'][number] | undefined) => (s?.status ? (s.expiresOn && s.status !== 'na' ? `${s.status === 'expired' ? 'Expired' : 'Valid to'} ${fmt(s.expiresOn)}` : STATUS_LABEL[s.status]) : 'Not required');

/** Each trainee with what the training covers. Ticking who completed it makes a record for each, dated, in the approval
 *  queue, so it is not typed again in each binder. What is filed another way (a check form, a certificate with its own
 *  date) links to where that is done; what is already entered says so. */
function People({ d, onDone }: { d: Loaded; onDone: (m: string) => void }) {
  const { event: e, results, today } = d;
  const act = useAction();
  const last = e.endsOn ?? e.startsOn;
  const [on, setOn] = useState(last < today ? last : today);
  const [ticked, setTicked] = useState<string[]>([]);
  const lines = results.filter((l) => l.state !== 'no');
  const can = lines.filter((l) => l.state === 'can');
  const picked = can.filter((l) => ticked.includes(key(l)));
  async function enter() {
    const r = await act.run(() => api.post<{ entered: number }>(`/calendar/${e.id}/results`, { completedOn: on, entries: picked.map((l) => ({ pilotId: l.pilotId, itemId: l.itemId })) }));
    if (r) { setTicked([]); onDone(`${r.entered} record${r.entered === 1 ? '' : 's'} sent for approval.`); }
  }
  function result(l: ResultLine, label: string) {
    if (l.state === 'can') return <label className="check"><input type="checkbox" checked={ticked.includes(key(l))} aria-label={`Completed: ${label}`} onChange={(x) => setTicked(x.target.checked ? [...ticked, key(l)] : ticked.filter((k) => k !== key(l)))} /> Completed</label>;
    if (l.state === 'entered') return <span className={`badge ${l.recordStatus === 'pending' ? 'b-pending' : 'b-current'}`}>{l.recordStatus === 'pending' ? 'Waiting for approval' : 'On file'}</span>;
    if (l.state === 'form') return <button className="btn small" onClick={() => navigate(`/pilots/${l.pilotId}/check`)}>Sign check form</button>;
    return <button className="btn small" onClick={() => navigate(`/pilots/${l.pilotId}?item=${l.itemId}`)}>Add certificate</button>;
  }
  return (
    <section className="cal-people" data-testid={lines.length ? 'cal-results' : undefined}>
      <div className="row between"><h3>{lines.length ? 'Results' : 'Trainees'}{!lines.length && e.trainees.length > 1 && <span className="muted"> {e.trainees.length}</span>}</h3>
        {can.length > 1 && <button className="btn link small" onClick={() => setTicked(picked.length === can.length ? [] : can.map(key))}>{picked.length === can.length ? 'Clear all' : 'Select all'}</button>}</div>
      {!e.trainees.length && <p className="cal-none">No trainees yet</p>}
      {!e.trainees.length && e.items.length > 0 && <p className="small">{e.items.map((i) => i.name).join(', ')}</p>}
      {d.standing.map((s) => (
        <div key={s.pilotId} className="cal-person">
          <button className="cal-person-name" onClick={() => navigate(`/pilots/${s.pilotId}`)}><Faces people={[s.name]} /><b>{s.name}</b><span className="chev" aria-hidden="true">›</span></button>
          {e.items.map((i) => {
            const st = s.items.find((x) => x.itemId === i.id), l = lines.find((x) => x.pilotId === s.pilotId && x.itemId === i.id);
            return (
              <div key={i.id} className="cal-person-item">
                <span>{i.name}{l && <small>{upTo(st)}</small>}</span>
                {l ? result(l, `${s.name}, ${i.name}`) : st?.status ? <StatusBadge s={st.status} label={upTo(st)} /> : <span className="badge b-na">Not required</span>}
              </div>
            );
          })}
        </div>
      ))}
      {act.err && <div className="flash err">{act.err}</div>}
      {can.length > 0 && (
        <div className="cal-enter">
          <label className="field"><span>Completed on</span><input type="date" value={on} min={e.startsOn} max={today} onChange={(x) => setOn(x.target.value)} /></label>
          <button className="btn primary" disabled={!picked.length || !on || act.busy} onClick={enter} data-testid="cal-results-enter">{picked.length ? `Enter ${picked.length} record${picked.length === 1 ? '' : 's'}` : 'Enter records'}</button>
        </div>
      )}
    </section>
  );
}
