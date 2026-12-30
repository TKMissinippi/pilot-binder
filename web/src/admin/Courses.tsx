import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, fmtShort, Flash, Loading, Modal, todayIso, useAction, useLoad } from '../ui';
import './courses.css';

export interface Assigned {
  id: number; pilotId: number; pilot: string; itemId: number; item: string; course: string; percent: number; assignedOn: string; byOffice: boolean;
  dueOn: string | null; daysLeft: number | null; status: 'finished' | 'nodate' | 'late' | 'soon' | 'ontime' | 'withdrawn' | 'failed'; finishedOn: string | null; inQueue: boolean; rejected?: boolean;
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
/** A whole number within limits, or null. */
const whole = (s: string, min: number, max: number) => { const t = s.trim(); return /^\d+$/.test(t) && Number(t) >= min && Number(t) <= max ? Number(t) : null; };
const MAX_DAYS = 730, MAX_EVERY = 60;
const plusDays = (n: number) => { const d = new Date(`${todayIso()}T12:00:00`); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** "14, 7, 1" as numbers, biggest first. Null when it is anything but one to ten numbers up to 365. */
function readDays(s: string): number[] | null {
  const parts = s.split(/[\s,;]+/).filter(Boolean).map((p) => whole(p, 0, 365));
  return parts.length && !parts.includes(null) && new Set(parts).size <= 10 ? [...new Set(parts as number[])].sort((a, b) => b - a) : null;
}
/** Every word typed is somewhere in the text. */
export const matcher = (q: string) => { const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean); return (text: string) => words.every((w) => text.toLowerCase().includes(w)); };

const dueText = (a: Assigned) => (a.daysLeft == null ? 'No deadline' : a.daysLeft < 0 ? `${days(-a.daysLeft)} late` : a.daysLeft === 0 ? 'Due today' : `${days(a.daysLeft)} left`);

/** Brings an error at the top of the page into view: the button pressed can be far down a long list. */
export function useErrorInView(err: string | null) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (err) box.current?.scrollIntoView({ block: 'center' }); }, [err]);
  return box;
}

/** When a course is due, as one coloured label: "6 days late", "5 days left", "Finished". */
export function DueBadge({ a }: { a: Assigned }) {
  if (a.status === 'finished') return <span className="badge b-current">Finished</span>;
  if (a.status === 'withdrawn') return <span className="badge b-on_file">Withdrawn</span>;
  if (a.status === 'failed') return <span className="badge b-expired">Not filed</span>;
  return <span className={`badge ${a.status === 'late' ? 'b-expired' : a.status === 'soon' ? 'b-due30' : 'b-on_file'}`}>{dueText(a)}</span>;
}

/** Courses in the order they are taken: "CRM Initial → CRM 1st Year → CRM 2nd Year". */
export const CourseSequence = ({ names, then }: { names: string[]; then?: string }) => (
  <span className="oc-seq">{names.map((n, k) => <span key={n}>{k > 0 && <i aria-hidden="true">→ </i>}{n}</span>)}{then && <em>{then}</em>}</span>
);
const Progress = ({ percent }: { percent: number }) => (percent > 0
  ? <div className="oc-prog"><div className="oc-bar" role="img" aria-label={`${percent}% done`}><i style={{ width: `${percent}%` }} /></div><b>{percent}%</b></div>
  : <div className="oc-prog">Not started</div>);

type Tab = 'assigned' | 'finished' | 'courses';
const TABS: { id: Tab; to: string; label: string }[] = [
  { id: 'assigned', to: '/courses', label: 'Assigned' }, { id: 'finished', to: '/courses/finished', label: 'Finished' }, { id: 'courses', to: '/courses/qualifications', label: 'Courses' },
];

/** Online courses: who has an AeroStudies course to do and when it is due, what is finished, and what can be assigned. */
export function Courses({ path, onChange }: { path: string; onChange?: () => void }) {
  const d = useLoad(() => api.get<Data>('/integrations/aerostudies/assignments'));
  const tab: Tab = path.startsWith('/courses/qualifications') ? 'courses' : path.startsWith('/courses/finished') ? 'finished' : 'assigned';
  const [flash, setFlash] = useState<string | null>(null);
  const [q, setQ] = useState('');
  // From the Binders' ticked pilots: /courses?assign=1&pilots=1,2,3 opens Assign with only them ticked.
  const fromUrl = useMemo(() => { const u = new URLSearchParams(location.search); const ids = (u.get('pilots') ?? '').split(',').map(Number).filter((x) => x > 0); return u.get('assign') === '1' ? ids : null; }, []);
  const [assign, setAssign] = useState<{ itemId: number | null; only?: number[] } | null>(fromUrl ? { itemId: null, only: fromUrl.length ? fromUrl : undefined } : null);
  const [open, setOpen] = useState<Assigned | null>(null);
  const [reminded, setReminded] = useState<Set<number>>(new Set());
  const { busy, err, run } = useAction();
  const errBox = useErrorInView(err);
  if (!d.data) return <Loading error={d.error} />;
  const { assigned, items, defaults, connected, tokens } = d.data;
  const reload = () => { d.reload(); onChange?.(); };
  const has = matcher(q);
  const by = (...s: Assigned['status'][]) => assigned.filter((a) => s.includes(a.status));
  const linked = items.filter((i) => i.courses.length > 0);
  const count: Record<Tab, number> = { assigned: by('late', 'soon', 'ontime', 'nodate').length, finished: by('finished').length, courses: linked.length };
  const remind = async (a: Assigned) => {
    const r = await run(() => api.post(`/integrations/aerostudies/enrolments/${a.id}/remind`));
    if (r !== undefined) { setReminded((s) => new Set(s).add(a.id)); reload(); }
    return r !== undefined;
  };
  const find = (rows: Assigned[]) => rows.filter((a) => has(`${a.pilot} ${a.course} ${a.item}`));

  return (
    <>
      <div className="row between">
        <h1>Online courses</h1>
        <button className="btn primary" disabled={!connected || !linked.length} onClick={() => setAssign({ itemId: null })}>Assign a course</button>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && !assign && !open && <div className="flash err" ref={errBox}>{err}</div>}
      {!connected && <div className="flash warn"><span>{d.data.status === 'needs_reauth' ? 'AeroStudies needs approving again' : 'AeroStudies is not connected'}</span><button className="btn small" onClick={() => navigate('/integrations')}>Open AeroStudies training</button></div>}
      {connected && !linked.length && <div className="flash warn"><span>No binder item has a course yet</span><button className="btn small" onClick={() => navigate('/integrations/courses')}>Set up courses</button></div>}
      <div className="row between">
        <nav className="tabs oc-tabs" aria-label="Online courses">
          {TABS.map((t) => <button key={t.id} className={tab === t.id ? 'on' : ''} aria-current={tab === t.id ? 'page' : undefined} onClick={() => { setQ(''); setFlash(null); navigate(t.to); }}>{t.label} <span className="n">{count[t.id]}</span></button>)}
        </nav>
        <input type="search" className="oc-search" aria-label="Search" placeholder={tab === 'courses' ? 'Search courses' : 'Search pilot or course'} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

      {tab === 'assigned' && (() => {
        const groups = [
          { id: 'late', label: 'Late', rows: find(by('late')) }, { id: 'soon', label: `Due within ${defaults.soonDays} days`, rows: find(by('soon')) },
          { id: 'later', label: 'Due later', rows: find(by('ontime')) }, { id: 'none', label: 'No deadline', rows: find(by('nodate')) },
        ].filter((g) => g.rows.length);
        return (
          <div className="card oc-list" data-testid="assigned-courses">
            {groups.length === 0 && <div className="oc-empty">{q ? 'No matches' : 'No courses assigned'}</div>}
            {groups.map((g) => (
              <section key={g.id} className={`oc-group ${g.id}`} aria-label={g.label}>
                <h2>{g.label} <span className="n">{g.rows.length}</span></h2>
                <ul>{g.rows.map((a) => (
                  <li key={a.id} className="oc-row assigned open-row">
                    <button className="oc-who" onClick={() => setOpen(a)}>{a.pilot}</button>
                    <div>{a.course}{a.note && <span className="oc-sub oc-warn">{a.note}</span>}</div>
                    <Progress percent={a.percent} />
                    <div className={`oc-due ${a.status}`}>{a.dueOn && <><b>{dueText(a)}</b><span className="oc-sub">{fmtShort(a.dueOn)}</span></>}</div>
                    {reminded.has(a.id) ? <button className="btn small sent" disabled aria-live="polite">Reminded</button>
                      : <button className="btn small" disabled={busy} aria-label={`Remind ${a.pilot} about ${a.course}`} onClick={() => remind(a)}>Remind</button>}
                  </li>
                ))}</ul>
              </section>
            ))}
          </div>
        );
      })()}

      {tab === 'finished' && (() => {
        const groups = [
          { id: 'late', label: 'Not filed', rows: find(by('failed')) }, { id: 'done', label: 'Last 30 days', rows: find(by('finished')) }, { id: 'gone', label: 'Withdrawn', rows: find(by('withdrawn')) },
        ].filter((g) => g.rows.length);
        return (
          <div className="card oc-list" data-testid="finished-courses">
            {groups.length === 0 && <div className="oc-empty">{q ? 'No matches' : 'Nothing finished in the last 30 days'}</div>}
            {groups.map((g) => (
              <section key={g.id} className={`oc-group ${g.id}`} aria-label={g.label}>
                <h2>{g.label} <span className="n">{g.rows.length}</span></h2>
                <ul>{g.rows.map((a) => (
                  <li key={a.id} className="oc-row finished">
                    <button className="oc-who" onClick={() => navigate(`/pilots/${a.pilotId}`)}>{a.pilot}</button>
                    <div>{a.course}{a.note && (a.status === 'failed' || (a.status === 'withdrawn' && a.note !== 'Withdrawn by an admin.')) && <span className="oc-sub oc-warn">{a.note}</span>}</div>
                    <div className="small muted">{a.finishedOn ? fmt(a.finishedOn) : ''}</div>
                    <div>{a.status === 'finished' ? (a.inQueue ? <button className="btn link small" onClick={() => navigate('/approvals')}>Waiting for approval</button> : a.rejected ? <span className="badge b-expired">Not approved</span> : <span className="badge b-current">In binder</span>)
                      : a.status === 'failed' ? <button className="btn link small" onClick={() => navigate('/integrations/history')}>See certificate</button> : <span className="small muted">{a.percent}% done</span>}</div>
                  </li>
                ))}</ul>
              </section>
            ))}
          </div>
        );
      })()}

      {tab === 'courses' && (() => {
        const rows = linked.filter((i) => has(`${i.name} ${i.section} ${i.courses.map((k) => k.name).join(' ')}`));
        return (
          <div className="card oc-list" data-testid="course-map">
            {rows.length === 0 ? <div className="oc-empty">{q ? 'No matches' : 'No courses set up'}</div> : <>
              <div className="oc-row course oc-cols" aria-hidden="true"><span>Training</span><span>AeroStudies course</span><span>Pilots</span><span>Assigned</span><span /></div>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>{rows.map((i) => (
                <li key={i.id} className="oc-row course">
                  <div><b style={{ fontWeight: 600 }}>{i.name}</b><span className="oc-sub">{i.renewed}</span></div>
                  <div><CourseSequence names={i.courses.map((k) => k.name)} then={i.then === 'loop' ? 'then repeats' : undefined} />{i.noFirst && <span className="oc-sub oc-warn">No course for new pilots</span>}</div>
                  <div><span className="oc-cap">Pilots: </span>{i.pilots}</div>
                  <div><span className="oc-cap">Assigned: </span>{i.open || <span className="muted">0</span>}{i.late > 0 && <span className="oc-bad"> · {i.late} late</span>}</div>
                  <button className="btn small" disabled={!connected || !i.pilots} aria-label={`Assign ${i.name}`} onClick={() => setAssign({ itemId: i.id })}>Assign</button>
                </li>
              ))}</ul></>}
          </div>
        );
      })()}
      {tab === 'courses' && <div className="oc-setup-link"><button className="btn link" onClick={() => navigate('/integrations/courses')}>Edit course setup</button></div>}

      {assign && <AssignPanel items={linked} itemId={assign.itemId} only={assign.only} defaults={defaults} tokens={tokens} onClose={() => { setAssign(null); if (fromUrl && location.search) navigate('/courses'); }}
        onDone={(msg) => { setAssign(null); setFlash(msg); navigate('/courses'); reload(); }} onPartly={reload} />}
      {open && <CoursePanel a={open} defaults={defaults} onClose={() => setOpen(null)} onDone={(msg) => { setOpen(null); setFlash(msg); reload(); }} />}
    </>
  );
}

/** The reminder choices, shared by Assign and an assigned course. */
interface Remind { tellNow?: boolean; beforeOn: boolean; before: string; lateOn: boolean; late: string }
const remindBody = (r: Remind) => ({ remindDays: r.beforeOn ? readDays(r.before) ?? [] : [], lateEvery: r.lateOn ? whole(r.late, 1, MAX_EVERY) : null });
const beforeBad = (r: Remind) => r.beforeOn && !readDays(r.before);
const lateBad = (r: Remind) => r.lateOn && whole(r.late, 1, MAX_EVERY) == null;
const Fix = ({ children }: { children: string }) => <span className="oc-fix" role="alert">{children}</span>;
const Switch = ({ label, on, change }: { label: string; on: boolean; change: (v: boolean) => void }) => <input type="checkbox" role="switch" className="switch" aria-label={label} checked={on} onChange={(e) => change(e.target.checked)} />;
function RemindFields({ r, set }: { r: Remind; set: (r: Remind) => void }) {
  return (
    <div className="oc-remind">
      {r.tellNow !== undefined && <div><span>When assigned</span><Switch label="Remind when assigned" on={r.tellNow} change={(tellNow) => set({ ...r, tellNow })} /></div>}
      <div><span>Before the deadline</span><Switch label="Remind before the deadline" on={r.beforeOn} change={(beforeOn) => set({ ...r, beforeOn })} />
        {r.beforeOn && <span className="oc-inline"><input aria-label="Days before the deadline" value={r.before} onChange={(e) => set({ ...r, before: e.target.value })} aria-invalid={beforeBad(r)} style={{ width: 92 }} /> days before{beforeBad(r) && <Fix>Numbers up to 365, like 14, 7, 1</Fix>}</span>}</div>
      <div><span>When late</span><Switch label="Remind when late" on={r.lateOn} change={(lateOn) => set({ ...r, lateOn })} />
        {r.lateOn && <span className="oc-inline">Every <input aria-label="Days between late reminders" inputMode="numeric" value={r.late} onChange={(e) => set({ ...r, late: e.target.value })} aria-invalid={lateBad(r)} style={{ width: 52 }} /> days. Chief pilot told once.{lateBad(r) && <Fix>{`1 to ${MAX_EVERY} days`}</Fix>}</span>}</div>
    </div>
  );
}

function AssignPanel({ items, itemId, only, defaults, tokens, onClose, onDone, onPartly }: {
  items: Item[]; itemId: number | null; only?: number[]; defaults: Defaults; tokens: Data['tokens']; onClose: () => void; onDone: (msg: string) => void; onPartly: () => void;
}) {
  const [item, setItem] = useState<number | null>(itemId ?? (items.length === 1 ? items[0].id : null));
  const [who, setWho] = useState<Candidate[] | null>(null);
  const [ticked, setTicked] = useState<Set<number>>(new Set());
  const [kind, setKind] = useState<'expiry' | 'days' | 'date'>('expiry');
  const [inDays, setInDays] = useState('30');
  const [onDate, setOnDate] = useState(plusDays(30));
  const [remind, setRemind] = useState<Remind>({ tellNow: true, beforeOn: true, before: defaults.remindDays.join(', '), lateOn: true, late: String(defaults.lateEvery) });
  const [failed, setFailed] = useState<Result[] | null>(null);
  const { busy, err, run } = useAction();
  const it = items.find((i) => i.id === item);
  const win = defaults.renewalWindowDays;
  const isDue = (p: Candidate) => p.held && p.daysLeft != null && p.daysLeft <= win;

  const load = (id: number) => api.get<{ pilots: Candidate[] }>(`/integrations/aerostudies/assignments/candidates/${id}`);
  useEffect(() => {
    setWho(null); setTicked(new Set()); setFailed(null);
    if (item == null) return;
    let live = true;
    void run(() => load(item)).then((r) => {
      if (!live || !r) return;
      setWho(r.pilots);
      // Ticked to start with: anyone expired, due inside the renewal window, or who has never done it.
      setTicked(new Set(r.pilots.filter((p) => !p.blocked && (only ? only.includes(p.id) : !p.held || isDue(p))).map((p) => p.id)));
    });
    return () => { live = false; };
  }, [item]);
  const groups = useMemo(() => {
    const can = (who ?? []).filter((p) => !p.blocked);
    return [
      { id: 'due', label: `Expired or due within ${win} days`, rows: can.filter(isDue) }, { id: 'never', label: 'Never done', rows: can.filter((p) => !p.held) },
      { id: 'current', label: 'Current', rows: can.filter((p) => p.held && !isDue(p)) },
    ].filter((g) => g.rows.length);
  }, [who, win]);
  const blocked = (who ?? []).filter((p) => p.blocked);
  const toggle = (ids: number[]) => setTicked((t) => { const n = new Set(t); const on = ids.every((i) => t.has(i)); for (const i of ids) on ? n.delete(i) : n.add(i); return n; });
  const dueOf = (p: Candidate) => (kind === 'expiry' ? p.dueIfExpiry : kind === 'days' ? plusDays(whole(inDays, 1, MAX_DAYS) ?? 0) : onDate);
  const n = ticked.size;
  const dueOk = kind === 'expiry' || (kind === 'days' ? whole(inDays, 1, MAX_DAYS) != null : onDate >= todayIso());
  const left = tokens?.filter((k) => k.total > 0).map((k) => `${k.available} ${k.kind.toLowerCase()} tokens left`).join(', ');

  const go = async () => {
    const r = await run(() => api.post<{ results: Result[] }>('/integrations/aerostudies/assignments', {
      itemId: item, pilotIds: [...ticked],
      due: kind === 'expiry' ? { kind } : kind === 'days' ? { kind, days: Number(inDays) } : { kind, date: onDate },
      tellNow: !!remind.tellNow, ...remindBody(remind),
    }));
    if (!r) return;
    const ok = r.results.filter((x) => x.ok && !x.already).length, already = r.results.filter((x) => x.already).length;
    const bad = r.results.filter((x) => !x.ok);
    if (!bad.length) { onDone(`Assigned to ${ok} pilot${ok === 1 ? '' : 's'}.${already ? ` ${already} already had it.` : ''}`); return; }
    // Some were refused: stay here and say which, with the rest already done.
    setFailed(r.results); setTicked(new Set(bad.map((x) => x.pilotId))); onPartly();
    const now = await load(item!).catch(() => null); // those just assigned can't be ticked again
    if (now) setWho(now.pilots);
  };

  return (
    <Modal title="Assign a course" onClose={onClose} wide>
      {err && <div className="flash err">{err}</div>}
      {failed && <div className="flash err" style={{ display: 'block' }}>
        {failed.filter((x) => x.ok && !x.already).length} assigned, {failed.filter((x) => !x.ok).length} refused
        <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontWeight: 400 }}>{failed.filter((x) => !x.ok).map((x) => <li key={x.pilotId}><b>{x.pilot}</b>: {x.error}</li>)}</ul>
      </div>}
      <div className="oc-field">
        <select className="oc-select" aria-label="Course" value={item ?? ''} onChange={(e) => setItem(e.target.value ? Number(e.target.value) : null)}>
          <option value="">Choose a course</option>
          {items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
        </select>
        {it && it.courses.length > 1 && <span className="small muted"><CourseSequence names={it.courses.map((k) => k.name)} /></span>}
      </div>
      {it && <div className="oc-assign">
        <div className="oc-field">
          <h3>Pilots</h3>
          {!who ? !err && <div className="small muted">Loading…</div> : who.length === 0 ? <div className="small muted">No pilot needs this item</div> : (
            <div className="oc-people" data-testid="assign-who">
              {groups.map((g) => {
                const ids = g.rows.map((p) => p.id), on = ids.filter((i) => ticked.has(i)).length;
                return (
                  <section key={g.id} aria-label={g.label}>
                    <label className="oc-all"><input type="checkbox" checked={on === ids.length} ref={(el) => { if (el) el.indeterminate = on > 0 && on < ids.length; }} onChange={() => toggle(ids)} aria-label={`All: ${g.label}`} /><span>{g.label}</span><span>{ids.length}</span></label>
                    {g.rows.map((p) => (
                      <label key={p.id} className={ticked.has(p.id) ? 'on' : ''}>
                        <input type="checkbox" aria-label={p.name} checked={ticked.has(p.id)} onChange={() => toggle([p.id])} />
                        <span><b style={{ fontWeight: 600 }}>{p.name}</b>{p.held && <span className="oc-sub">{p.status}</span>}</span>
                        <span className="right">{it.courses.length > 1 && p.course}{ticked.has(p.id) && dueOk && <span className="oc-sub">Due {fmtShort(dueOf(p))}</span>}</span>
                      </label>
                    ))}
                  </section>
                );
              })}
              {blocked.length > 0 && <section aria-label="Not available"><div className="oc-all plain"><span>Not available</span></div>
                {blocked.map((p) => <label key={p.id} className="off"><span className="muted">{p.name}<span className="oc-sub">{p.blocked}</span></span></label>)}</section>}
            </div>
          )}
        </div>
        <div className="oc-field" style={{ gap: 20 }}>
          <div className="oc-field" role="group" aria-label="Deadline">
            <h3>Deadline</h3>
            <div className="oc-seg">
              {([['expiry', 'At expiry'], ['days', 'In days'], ['date', 'On a date']] as const).map(([k, label]) => <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>{label}</button>)}
            </div>
            {kind === 'expiry' && <span className="small muted">{defaults.noExpiryDays} days if expired or never done</span>}
            {kind === 'days' && <span className="oc-inline"><input aria-label="Days from today" inputMode="numeric" value={inDays} onChange={(e) => setInDays(e.target.value)} aria-invalid={!dueOk} style={{ width: 64 }} /> days from today{!dueOk && <Fix>{`1 to ${MAX_DAYS} days`}</Fix>}</span>}
            {kind === 'date' && <span className="oc-inline"><input type="date" aria-label="Deadline date" min={todayIso()} value={onDate} aria-invalid={!dueOk} onChange={(e) => setOnDate(e.target.value)} />{!dueOk && <Fix>Choose today or later</Fix>}</span>}
          </div>
          <div className="oc-field"><h3>Reminders</h3><RemindFields r={remind} set={setRemind} /></div>
        </div>
      </div>}
      <div className="oc-foot">
        {left && it && <span className="small muted">{left}</span>}
        <div className="row"><button className="btn" onClick={onClose}>{failed ? 'Close' : 'Cancel'}</button><button className="btn primary" disabled={busy || !n || !dueOk || beforeBad(remind) || lateBad(remind) || item == null} onClick={go}>{busy && n ? 'Assigning…' : failed ? `Try ${n} again` : n ? `Assign to ${n} pilot${n === 1 ? '' : 's'}` : 'Assign'}</button></div>
      </div>
    </Modal>
  );
}

/** One pilot's course: how it stands, its deadline and reminders, and withdrawing it. */
function CoursePanel({ a, defaults, onClose, onDone }: { a: Assigned; defaults: Defaults; onClose: () => void; onDone: (msg: string) => void }) {
  const [dueOn, setDueOn] = useState(a.dueOn ?? '');
  const [remind, setRemind] = useState<Remind>({
    beforeOn: a.dueOn ? a.remindDays.length > 0 : true, before: (a.remindDays.length ? a.remindDays : defaults.remindDays).join(', '),
    lateOn: a.dueOn ? a.lateEvery != null : true, late: String(a.lateEvery ?? defaults.lateEvery),
  });
  const [sure, setSure] = useState(false);
  const { busy, err, run } = useAction();
  const save = async () => { const r = await run(() => api.patch(`/integrations/aerostudies/enrolments/${a.id}`, { dueOn: dueOn || null, ...(dueOn ? remindBody(remind) : {}) })); if (r !== undefined) onDone('Saved.'); };
  // A deadline already past is kept as it is; a new one is today or later.
  const past = !!dueOn && dueOn !== a.dueOn && dueOn < todayIso();
  const bad = past || (!!dueOn && (beforeBad(remind) || lateBad(remind)));
  const withdraw = async () => { const r = await run(() => api.del(`/integrations/aerostudies/enrolments/${a.id}`)); if (r !== undefined) onDone(`${a.course} withdrawn from ${a.pilot}.`); };
  return (
    <Modal title={a.course} onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      <div className="row between"><b style={{ fontWeight: 600 }}>{a.pilot}</b><button className="btn link small" onClick={() => navigate(`/pilots/${a.pilotId}`)}>Open binder</button></div>
      {a.note && <div className="small oc-warn">{a.note}</div>}
      <dl className="oc-facts">
        <div><dt>{a.byOffice ? 'Assigned' : 'Started by pilot'}</dt><dd>{fmtShort(a.assignedOn)}</dd></div>
        <div><dt>Progress</dt><dd>{a.percent > 0 ? `${a.percent}%` : 'Not started'}</dd></div>
        <div><dt>{a.nextReminder ? 'Next reminder' : 'Reminders sent'}</dt><dd>{a.nextReminder ? fmtShort(a.nextReminder) : a.remindersSent}</dd></div>
      </dl>
      <label className="field"><span>Deadline</span><input type="date" value={dueOn} min={todayIso()} aria-invalid={past} onChange={(e) => setDueOn(e.target.value)} /></label>
      {past && <Fix>Choose today or later</Fix>}
      {dueOn && <div className="oc-field"><h3>Reminders</h3><RemindFields r={remind} set={setRemind} /></div>}
      <div className="oc-foot">
        {!sure ? <><button className="btn danger" disabled={busy} onClick={() => setSure(true)}>Withdraw</button>
          <div className="row"><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || bad} onClick={save}>Save</button></div></>
          : <><span className="small"><b>Withdraw {a.course} from {a.pilot}?</b></span>
            <div className="row"><button className="btn" onClick={() => setSure(false)}>Keep it</button><button className="btn danger" disabled={busy} onClick={withdraw}>Yes, withdraw</button></div></>}
      </div>
    </Modal>
  );
}
