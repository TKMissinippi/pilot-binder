import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, Flash, Loading, Modal, todayIso, useAction, useLoad } from '../ui';

interface Assigned {
  id: number; pilotId: number; pilot: string; itemId: number; item: string; course: string; percent: number; assignedOn: string; byOffice: boolean;
  dueOn: string | null; daysLeft: number | null; status: 'finished' | 'nodate' | 'late' | 'soon' | 'ontime' | 'withdrawn' | 'failed'; finishedOn: string | null; inQueue: boolean;
  remindDays: number[]; lateEvery: number | null; remindersSent: number; remindedOn: string | null; nextReminder: string | null; note: string | null;
}
interface Item {
  id: number; name: string; section: string; renewed: string; pilots: number; courses: { moduleId: string; name: string }[];
  then: 'same' | 'repeat' | 'loop' | null; noFirst: boolean; alsoFor: string[]; open: number; late: number;
}
interface Defaults { remindDays: number[]; lateEvery: number; noExpiryDays: number; soonDays: number; renewalWindowDays: number }
interface Data { connected: boolean; status: string | null; tokens: { kind: string; total: number; available: number }[] | null; assigned: Assigned[]; items: Item[]; defaults: Defaults }
interface Candidate { id: number; name: string; held: boolean; expiresOn: string | null; daysLeft: number | null; need: 'initial' | 'recurrent'; course: string | null; blocked: string | null; status: string; dueIfExpiry: string }
interface Result { pilotId: number; pilot: string; ok: boolean; course?: string; dueOn?: string; already?: boolean; error?: string }

const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
const plusDays = (n: number) => { const d = new Date(`${todayIso()}T12:00:00`); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** "14, 7 and 1" as numbers, biggest first. */
const readDays = (s: string) => [...new Set((s.match(/\d+/g) ?? []).map(Number).filter((n) => n <= 365))].sort((a, b) => b - a);
const dueWords = (a: Assigned) => (a.daysLeft == null ? '' : a.daysLeft < 0 ? `${days(-a.daysLeft)} late` : a.daysLeft === 0 ? 'today' : `in ${days(a.daysLeft)}`);
const STATUS: Record<Assigned['status'], [string, string]> = { late: ['Late', 'b-expired'], soon: ['Due soon', 'b-due30'], ontime: ['On time', 'b-on_file'], nodate: ['No deadline', 'b-on_file'], finished: ['Finished', 'b-current'], withdrawn: ['Withdrawn', 'b-on_file'], failed: ['Could not file', 'b-expired'] };
type Filter = 'open' | 'late' | 'soon' | 'notstarted' | 'finished' | 'stopped';
const closed = (a: Assigned) => a.status === 'finished' || a.status === 'withdrawn' || a.status === 'failed';

/** One AeroStudies course, as a blue pill: the same look wherever a course is named. */
export const CoursePill = ({ name }: { name: string }) => <span className="course-pill">{name}</span>;

/** An item's courses in the order a pilot is given them. */
function CoursePlan({ i }: { i: Item }) {
  if (!i.courses.length) return <span className="muted small">No AeroStudies course</span>;
  return (
    <span className="course-plan">
      {i.courses.map((k, n) => <span key={k.moduleId}>{n > 0 && <span className="muted small"> then </span>}<CoursePill name={k.name} /></span>)}
      {i.then === 'same' && <span className="muted small"> same course each time</span>}
      {i.then === 'repeat' && <span className="muted small"> every renewal</span>}
      {i.then === 'loop' && <span className="muted small"> then back to the start</span>}
      {i.alsoFor.length > 0 && <span className="muted tiny" style={{ display: 'block' }}>Also counts for {i.alsoFor.join(', ')}</span>}
      {i.noFirst && <span className="warn-text tiny" style={{ display: 'block' }}>No course is set as the one to start with, so a new pilot can't be given one.</span>}
    </span>
  );
}

/** Online courses: the AeroStudies courses the office has assigned, their deadlines and progress, and which binder
 *  items have a course at all. */
export function Courses({ path, onChange }: { path: string; onChange?: () => void }) {
  const d = useLoad(() => api.get<Data>('/integrations/aerostudies/assignments'));
  const tab = path.startsWith('/courses/qualifications') ? 'items' : 'assigned';
  const [flash, setFlash] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('open');
  const [q, setQ] = useState('');
  const [which, setWhich] = useState<'all' | 'with' | 'without'>('all');
  const [assign, setAssign] = useState<{ itemId: number | null } | null>(null);
  const [change, setChange] = useState<Assigned | null>(null);
  const { busy, err, run } = useAction();
  if (!d.data) return <Loading error={d.error} />;
  const { assigned, items, defaults, connected, tokens } = d.data;
  const reload = () => { d.reload(); onChange?.(); };
  const open = assigned.filter((a) => !closed(a));
  const sets: Record<Filter, Assigned[]> = {
    open, late: open.filter((a) => a.status === 'late'), soon: open.filter((a) => a.status === 'soon'),
    notstarted: open.filter((a) => a.percent === 0), finished: assigned.filter((a) => a.status === 'finished'),
    stopped: assigned.filter((a) => a.status === 'withdrawn' || a.status === 'failed'),
  };
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  const rows = sets[filter].filter((a) => has(`${a.pilot} ${a.course} ${a.item}`));
  const linked = items.filter((i) => i.courses.length > 0);
  const shownItems = (which === 'with' ? linked : which === 'without' ? items.filter((i) => !i.courses.length) : items).filter((i) => has(`${i.name} ${i.section} ${i.courses.map((k) => k.name).join(' ')}`));
  const remind = async (a: Assigned) => { const r = await run(() => api.post(`/integrations/aerostudies/enrolments/${a.id}/remind`)); if (r !== undefined) { setFlash(`${a.pilot} was reminded about ${a.course}.`); reload(); } };

  return (
    <>
      <div className="row between">
        <div><h1>Online courses</h1><div className="muted small">AeroStudies courses you have assigned: who has what, when it is due, and how far along they are.</div></div>
        <button className="btn primary" disabled={!connected || !linked.length} onClick={() => setAssign({ itemId: null })}>Assign a course</button>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      {!connected && <div className="flash warn"><span>{d.data.status === 'needs_reauth' ? 'AeroStudies needs to be approved again before courses can be assigned.' : 'AeroStudies is not connected yet, so courses cannot be assigned from here.'}</span><button className="btn small" onClick={() => navigate('/integrations')}>AeroStudies training</button></div>}
      {connected && !linked.length && <div className="flash warn"><span>No binder item has an AeroStudies course yet. Link the courses first.</span><button className="btn small" onClick={() => navigate('/integrations/courses')}>Link courses</button></div>}
      <div className="seg" style={{ alignSelf: 'flex-start' }} role="group" aria-label="View">
        <button aria-pressed={tab === 'assigned'} onClick={() => { setQ(''); navigate('/courses'); }}>Assigned courses</button>
        <button aria-pressed={tab === 'items'} onClick={() => { setQ(''); navigate('/courses/qualifications'); }}>Which qualifications have a course</button>
      </div>

      {tab === 'assigned' && <>
        <div className="kpis">
          <button className={`kpi${filter === 'late' ? ' sel' : ''}`} onClick={() => setFilter('late')}><b style={{ color: sets.late.length ? 'var(--bad)' : undefined }}>{sets.late.length}</b><span className="small">Late</span></button>
          <button className={`kpi${filter === 'soon' ? ' sel' : ''}`} onClick={() => setFilter('soon')}><b style={{ color: sets.soon.length ? 'var(--warn)' : undefined }}>{sets.soon.length}</b><span className="small">Due in the next {defaults.soonDays} days</span></button>
          <button className={`kpi${filter === 'open' ? ' sel' : ''}`} onClick={() => setFilter('open')}><b>{open.length}</b><span className="small">Open in all</span></button>
          <button className={`kpi${filter === 'finished' ? ' sel' : ''}`} onClick={() => setFilter('finished')}><b style={{ color: sets.finished.length ? 'var(--ok)' : undefined }}>{sets.finished.length}</b><span className="small">Finished in the last 30 days</span></button>
        </div>
        <section className="card col">
          <div className="row between">
            <div className="chips">
              {([['open', 'All open'], ['late', 'Late'], ['soon', 'Due soon'], ['notstarted', 'Not started'], ['finished', 'Finished'], ['stopped', 'Withdrawn or not filed']] as [Filter, string][]).map(([k, label]) => (
                <button key={k} className={`chip${filter === k ? ' on' : ''}`} aria-pressed={filter === k} onClick={() => setFilter(k)}>{label} ({sets[k].length})</button>
              ))}
            </div>
            <input type="search" className="inline-input" aria-label="Search pilot or course" placeholder="Search pilot or course" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220 }} />
          </div>
          {rows.length === 0 ? <div className="small muted">{assigned.length === 0 ? 'Nothing is assigned yet. Press Assign a course to give a course to one pilot or several, with a deadline.' : 'Nothing here.'}</div> : (
            <div style={{ overflowX: 'auto' }}>
              <table className="list stack-narrow" data-testid="assigned-courses">
                <thead><tr><th>Pilot</th><th>Course</th><th>Due by</th><th>Progress</th><th>Status</th><th /></tr></thead>
                <tbody>{rows.map((a) => (
                  <tr key={a.id}>
                    <td><button className="btn link" style={{ fontWeight: 600, textAlign: 'left' }} onClick={() => navigate(`/pilots/${a.pilotId}`)}>{a.pilot}</button></td>
                    <td>{a.course}<div className="tiny muted">For: {a.item}</div></td>
                    <td style={{ whiteSpace: 'nowrap' }}>{closed(a) && a.status !== 'finished' ? <span className="muted small">—</span> : a.status === 'finished' ? <>{fmt(a.finishedOn)}<div className="tiny muted">finished</div></> : a.dueOn ? <>{fmt(a.dueOn)}<div className={a.status === 'late' ? 'tiny late-text' : 'tiny muted'}>{dueWords(a)}</div></> : <span className="muted small">None set</span>}</td>
                    <td><div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}><div className="course-bar" role="img" aria-label={`${a.percent}% done`}><i style={{ width: `${a.percent}%` }} /></div><span className="small">{a.percent}%</span></div></td>
                    <td>
                      <span className={`badge ${STATUS[a.status][1]}`}>{STATUS[a.status][0]}{!closed(a) && a.percent === 0 ? ', not started' : ''}</span>
                      <div className="tiny muted" style={{ marginTop: 4 }}>
                        {a.status === 'finished' ? (a.inQueue ? 'The certificate is in the approval queue.' : 'The certificate is in the binder.') : a.status === 'withdrawn' ? 'Withdrawn: the pilot no longer has this course.' : a.status === 'failed' ? 'Finished, but the certificate could not be filed. See What came in on the AeroStudies training page.'
                          : <>{a.remindersSent > 0 && <>Reminded {a.remindersSent === 1 ? 'once' : `${a.remindersSent} times`}, last {fmt(a.remindedOn)}. </>}{a.nextReminder ? `Next reminder ${fmt(a.nextReminder)}.` : a.dueOn ? '' : a.byOffice ? '' : 'The pilot started it themselves.'}</>}
                        {a.note && a.status !== 'finished' && a.status !== 'withdrawn' && <div>{a.note}</div>}
                      </div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>{!closed(a) && <><button className="btn small" disabled={busy} onClick={() => remind(a)}>Remind now</button>{' '}<button className="btn small" disabled={busy} onClick={() => setChange(a)}>Change</button></>}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
          <div className="tiny muted">Change moves the deadline, changes the reminders or withdraws the course. A finished course goes to the approval queue by itself.</div>
        </section>
      </>}

      {tab === 'items' && (
        <section className="card col">
          <div className="row between">
            <div className="chips">
              {([['all', `All (${items.length})`], ['with', `Has an AeroStudies course (${linked.length})`], ['without', `No course (${items.length - linked.length})`]] as ['all' | 'with' | 'without', string][]).map(([k, label]) => (
                <button key={k} className={`chip${which === k ? ' on' : ''}`} aria-pressed={which === k} onClick={() => setWhich(k)}>{label}</button>
              ))}
            </div>
            <input type="search" className="inline-input" aria-label="Search" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220 }} />
          </div>
          <div className="small muted">Every licence, certificate and training item in the binder, and the AeroStudies course that renews it. A blue pill is an AeroStudies course. Finishing the course files the certificate against that item.</div>
          <div style={{ overflowX: 'auto' }}>
            <table className="list stack-narrow" data-testid="course-map">
              <thead><tr><th>Qualification</th><th>Renewed</th><th>AeroStudies course</th><th>Pilots</th><th>Assigned now</th><th /></tr></thead>
              <tbody>{shownItems.map((i, n) => (
                <FragmentRow key={i.id} head={n === 0 || shownItems[n - 1].section !== i.section ? i.section : null}>
                  <td><b style={{ fontWeight: 600 }}>{i.name}</b></td>
                  <td className="small">{i.renewed}</td>
                  <td><CoursePlan i={i} /></td>
                  <td><span className="narrow-label">Pilots who need it: </span>{i.pilots}</td>
                  <td className="small">{i.courses.length > 0 && <span className="narrow-label">Assigned now: </span>}{!i.courses.length ? '' : !i.open ? 'None' : <>{i.open}{i.late > 0 && <> · <span className="late-text">{i.late} late</span></>}</>}</td>
                  <td style={{ textAlign: 'right' }}>{i.courses.length
                    ? <button className="btn small" disabled={!connected || !i.pilots} onClick={() => setAssign({ itemId: i.id })}>Assign</button>
                    : <button className="btn small link" onClick={() => navigate(`/integrations/courses?item=${i.id}`)}>Link a course</button>}</td>
                </FragmentRow>
              ))}</tbody>
            </table>
          </div>
        </section>
      )}

      {assign && <AssignPanel items={linked} itemId={assign.itemId} defaults={defaults} tokens={tokens} onClose={() => setAssign(null)}
        onDone={(msg) => { setAssign(null); setFlash(msg); setFilter('open'); navigate('/courses'); reload(); }} onPartly={reload} />}
      {change && <ChangePanel a={change} defaults={defaults} onClose={() => setChange(null)} onDone={(msg) => { setChange(null); setFlash(msg); reload(); }} />}
    </>
  );
}

/** A table row with its section's heading above it when the section starts. */
function FragmentRow({ head, children }: { head: string | null; children: React.ReactNode }) {
  return <>{head && <tr className="section-row"><td colSpan={6}>{head}</td></tr>}<tr>{children}</tr></>;
}

/** The deadline and reminder choices, shared by Assign and Change. */
function RemindFields({ tellNow, setTellNow, before, setBefore, remindOn, setRemindOn, late, setLate, lateOn, setLateOn }: {
  tellNow?: boolean; setTellNow?: (v: boolean) => void; before: string; setBefore: (v: string) => void; remindOn: boolean; setRemindOn: (v: boolean) => void;
  late: string; setLate: (v: string) => void; lateOn: boolean; setLateOn: (v: boolean) => void;
}) {
  return (
    <div className="col" style={{ gap: 10 }}>
      {setTellNow && <label className="check"><input type="checkbox" checked={tellNow} onChange={(e) => setTellNow(e.target.checked)} /><span>Tell the pilot now <span className="muted small">(in their app, on their phone and by e-mail)</span></span></label>}
      <label className="check due-choice"><input type="checkbox" checked={remindOn} onChange={(e) => setRemindOn(e.target.checked)} /><span>Remind the pilot <input className="inline-input" aria-label="Days before the deadline" value={before} disabled={!remindOn} onChange={(e) => setBefore(e.target.value)} style={{ width: 110 }} /> days before the deadline, if not finished</span></label>
      <label className="check due-choice"><input type="checkbox" checked={lateOn} onChange={(e) => setLateOn(e.target.checked)} /><span>If it goes late: remind the pilot every <input className="inline-input" aria-label="Days between late reminders" inputMode="numeric" value={late} disabled={!lateOn} onChange={(e) => setLate(e.target.value)} style={{ width: 56 }} /> days and tell the chief pilot</span></label>
    </div>
  );
}

function AssignPanel({ items, itemId, defaults, tokens, onClose, onDone, onPartly }: {
  items: Item[]; itemId: number | null; defaults: Defaults; tokens: Data['tokens']; onClose: () => void; onDone: (msg: string) => void; onPartly: () => void;
}) {
  const [item, setItem] = useState<number | null>(itemId ?? (items.length === 1 ? items[0].id : null));
  const [who, setWho] = useState<Candidate[] | null>(null);
  const [ticked, setTicked] = useState<Set<number>>(new Set());
  const [kind, setKind] = useState<'expiry' | 'days' | 'date'>('expiry');
  const [inDays, setInDays] = useState('30');
  const [onDate, setOnDate] = useState(plusDays(30));
  const [tellNow, setTellNow] = useState(true);
  const [remindOn, setRemindOn] = useState(true);
  const [before, setBefore] = useState(defaults.remindDays.join(', '));
  const [lateOn, setLateOn] = useState(true);
  const [late, setLate] = useState(String(defaults.lateEvery));
  const [failed, setFailed] = useState<Result[] | null>(null);
  const { busy, err, run } = useAction();
  const it = items.find((i) => i.id === item);
  const win = defaults.renewalWindowDays;

  // The usual pick: everyone who can be assigned and is expired, expiring inside the renewal window, or has never done it.
  const can = useMemo(() => (who ?? []).filter((p) => !p.blocked), [who]);
  const groups = useMemo(() => ({
    expiring: can.filter((p) => p.held && p.daysLeft != null && p.daysLeft <= win).map((p) => p.id),
    never: can.filter((p) => !p.held).map((p) => p.id),
    all: can.map((p) => p.id),
  }), [can, win]);
  useEffect(() => {
    setWho(null); setTicked(new Set()); setFailed(null);
    if (item == null) return;
    let live = true;
    void run(() => api.get<{ pilots: Candidate[] }>(`/integrations/aerostudies/assignments/candidates/${item}`)).then((r) => {
      if (!live || !r) return;
      setWho(r.pilots);
      setTicked(new Set(r.pilots.filter((p) => !p.blocked && (!p.held || (p.daysLeft != null && p.daysLeft <= win))).map((p) => p.id)));
    });
    return () => { live = false; };
  }, [item]);
  const allOn = (ids: number[]) => ids.length > 0 && ids.every((i) => ticked.has(i));
  const toggle = (ids: number[]) => setTicked((t) => { const n = new Set(t); const on = allOn(ids); for (const i of ids) on ? n.delete(i) : n.add(i); return n; });
  const dueOf = (p: Candidate) => (kind === 'expiry' ? p.dueIfExpiry : kind === 'days' ? plusDays(Number(inDays) || 0) : onDate);
  const n = ticked.size;
  const dueOk = kind === 'expiry' || (kind === 'days' ? Number(inDays) >= 1 : onDate >= todayIso());
  const left = tokens?.filter((k) => k.total > 0).map((k) => `${k.kind}: ${k.available} left`).join(', ');

  const go = async () => {
    const r = await run(() => api.post<{ results: Result[] }>('/integrations/aerostudies/assignments', {
      itemId: item, pilotIds: [...ticked],
      due: kind === 'expiry' ? { kind } : kind === 'days' ? { kind, days: Number(inDays) } : { kind, date: onDate },
      tellNow, remindDays: remindOn ? readDays(before) : [], lateEvery: lateOn ? Math.max(1, Number(late) || defaults.lateEvery) : null,
    }));
    if (!r) return;
    const ok = r.results.filter((x) => x.ok && !x.already).length;
    const bad = r.results.filter((x) => !x.ok);
    if (!bad.length) { onDone(`${ok} course${ok === 1 ? '' : 's'} assigned.${r.results.some((x) => x.already) ? ' Anyone who had it already was left as they were.' : ''}`); return; }
    // Some were refused: stay here and say which, with the rest already done.
    setFailed(r.results); setTicked(new Set(bad.map((x) => x.pilotId))); onPartly();
  };

  return (
    <Modal title="Assign a course" onClose={onClose} wide>
      {err && <div className="flash err">{err}</div>}
      <div className="assign-step" style={{ borderTop: 0, paddingTop: 0 }}>
        <span className="step-n">1</span>
        <div>
          <b>Which qualification?</b>
          <select aria-label="Qualification" value={item ?? ''} onChange={(e) => setItem(e.target.value ? Number(e.target.value) : null)} style={{ minHeight: 44, fontSize: 16, padding: '0 10px', borderRadius: 8, border: '1px solid #C9CFD8' }}>
            <option value="">Choose a qualification</option>
            {items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
          </select>
          {it && <div className="small">Its AeroStudies course{it.courses.length === 1 ? '' : 's'}: <CoursePlan i={it} />
            {it.courses.length > 1 && <div className="tiny muted" style={{ marginTop: 4 }}>Each pilot gets the right one by themselves: the first course if they have never held it or it lapsed, otherwise the next one.</div>}</div>}
        </div>
      </div>
      {it && <div className="assign-step">
        <span className="step-n">2</span>
        <div>
          <b>Who?</b>
          {!who ? <div className="small muted">Loading…</div> : who.length === 0 ? <div className="small muted">No pilot has this on their requirements.</div> : <>
            <div className="chips">
              <button className={`chip${allOn(groups.expiring) ? ' on' : ''}`} disabled={!groups.expiring.length} aria-pressed={allOn(groups.expiring)} onClick={() => toggle(groups.expiring)}>Expired or expiring in the next {win} days ({groups.expiring.length})</button>
              <button className={`chip${allOn(groups.never) ? ' on' : ''}`} disabled={!groups.never.length} aria-pressed={allOn(groups.never)} onClick={() => toggle(groups.never)}>Never done it ({groups.never.length})</button>
              <button className={`chip${allOn(groups.all) ? ' on' : ''}`} disabled={!groups.all.length} aria-pressed={allOn(groups.all)} onClick={() => toggle(groups.all)}>Everyone who can be assigned ({groups.all.length})</button>
            </div>
            <div className="who-list" data-testid="assign-who">
              {who.map((p) => (
                <label key={p.id} className={p.blocked ? 'off' : ''}>
                  <input type="checkbox" disabled={!!p.blocked} checked={ticked.has(p.id)} onChange={() => toggle([p.id])} />
                  <b style={{ fontWeight: 600 }}>{p.name}</b>
                  <span className="small muted">{p.blocked ?? p.status}</span>
                  <span className="small">{!p.blocked && <>{p.course}{ticked.has(p.id) && dueOk && <div className="tiny muted">Due {fmt(dueOf(p))}</div>}</>}</span>
                </label>
              ))}
            </div>
            {failed && <div className="flash err" style={{ display: 'block' }}>
              {failed.filter((x) => x.ok && !x.already).length} assigned. These were not:
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontWeight: 400 }}>{failed.filter((x) => !x.ok).map((x) => <li key={x.pilotId}><b>{x.pilot}</b>: {x.error}</li>)}</ul>
            </div>}
          </>}
        </div>
      </div>}
      {it && who && who.length > 0 && <div className="assign-step">
        <span className="step-n">3</span>
        <div>
          <b>Due when, and who gets reminded?</b>
          <label className="check due-choice"><input type="radio" name="due" checked={kind === 'expiry'} onChange={() => setKind('expiry')} /><span>Before it expires <span className="muted small">(each pilot's own expiry date; {defaults.noExpiryDays} days from today for someone who has never done it or has expired)</span></span></label>
          <label className="check due-choice"><input type="radio" name="due" checked={kind === 'days'} onChange={() => setKind('days')} /><span>In <input className="inline-input" aria-label="Days from today" inputMode="numeric" value={inDays} onFocus={() => setKind('days')} onChange={(e) => setInDays(e.target.value)} style={{ width: 56 }} /> days</span></label>
          <label className="check due-choice"><input type="radio" name="due" checked={kind === 'date'} onChange={() => setKind('date')} /><span>On a date <input className="inline-input" type="date" aria-label="Deadline" min={todayIso()} style={{ width: 170 }} value={onDate} onFocus={() => setKind('date')} onChange={(e) => setOnDate(e.target.value)} /></span></label>
          <div style={{ borderTop: '1px solid var(--soft)', paddingTop: 10 }}>
            <RemindFields tellNow={tellNow} setTellNow={setTellNow} before={before} setBefore={setBefore} remindOn={remindOn} setRemindOn={setRemindOn} late={late} setLate={setLate} lateOn={lateOn} setLateOn={setLateOn} />
          </div>
        </div>
      </div>}
      <div className="row between" style={{ borderTop: '1px solid var(--line)', paddingTop: 14 }}>
        <div className="small">{n > 0 ? <><b>{n} pilot{n === 1 ? '' : 's'}, {n} course{n === 1 ? '' : 's'}.</b> <span className="muted">Each assignment can use an AeroStudies token{left ? ` (${left})` : ''}.</span></> : <span className="muted">Tick who gets the course.</span>}</div>
        <div className="row"><button className="btn" onClick={onClose}>{failed ? 'Close' : 'Cancel'}</button><button className="btn primary" disabled={busy || !n || !dueOk || item == null} onClick={go}>{busy ? 'Assigning…' : failed ? `Try ${n} again` : `Assign ${n || ''} course${n === 1 ? '' : 's'}`}</button></div>
      </div>
    </Modal>
  );
}

function ChangePanel({ a, defaults, onClose, onDone }: { a: Assigned; defaults: Defaults; onClose: () => void; onDone: (msg: string) => void }) {
  const [dueOn, setDueOn] = useState(a.dueOn ?? '');
  const [remindOn, setRemindOn] = useState(a.dueOn ? a.remindDays.length > 0 : true);
  const [before, setBefore] = useState((a.remindDays.length ? a.remindDays : defaults.remindDays).join(', '));
  const [lateOn, setLateOn] = useState(a.dueOn ? a.lateEvery != null : true);
  const [late, setLate] = useState(String(a.lateEvery ?? defaults.lateEvery));
  const [sure, setSure] = useState(false);
  const { busy, err, run } = useAction();
  const save = async () => {
    const r = await run(() => api.patch(`/integrations/aerostudies/enrolments/${a.id}`, { dueOn: dueOn || null, remindDays: remindOn ? readDays(before) : [], lateEvery: lateOn ? Math.max(1, Number(late) || defaults.lateEvery) : null }));
    if (r !== undefined) onDone('Saved.');
  };
  const withdraw = async () => { const r = await run(() => api.del(`/integrations/aerostudies/enrolments/${a.id}`)); if (r !== undefined) onDone(`${a.course} was withdrawn from ${a.pilot}.`); };
  return (
    <Modal title={`${a.pilot}: ${a.course}`} onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      <div className="small muted">For {a.item}. {a.byOffice ? 'Assigned' : 'Started by the pilot'} {fmt(a.assignedOn)}, {a.percent}% done.</div>
      <label className="field"><span>Due by</span><input type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} /><span className="hint">Leave empty for no deadline. Reminders need a deadline.</span></label>
      <RemindFields before={before} setBefore={setBefore} remindOn={remindOn} setRemindOn={setRemindOn} late={late} setLate={setLate} lateOn={lateOn} setLateOn={setLateOn} />
      <div className="row between" style={{ borderTop: '1px solid var(--line)', paddingTop: 14 }}>
        {!sure ? <button className="btn danger" disabled={busy} onClick={() => setSure(true)}>Withdraw the course</button>
          : <div className="row"><button className="btn danger" disabled={busy} onClick={withdraw}>Yes, withdraw</button><button className="btn" onClick={() => setSure(false)}>No</button></div>}
        <div className="row"><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={save}>Save</button></div>
      </div>
    </Modal>
  );
}
