import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { navigate, usePath } from '../router';
import { CopyForIt, fmtDay, fmtShort, fmtTime, Flash, Loading, useAction, useLoad } from '../ui';
import { AeroCourses, type AeroItem, type Course, type Plan, type Suggestion } from './AeroCourses';
import { matcher, useErrorInView } from './Courses';
import { KeepInStep } from './KeepInStep';

interface Setup { apiIdSet: boolean; clientPreset: boolean; baseUrl: string; redirectUri: string; found: Record<string, string>; shapes: Record<string, string>; said?: Record<string, string>; syncMinutes?: number }
interface Connection { id: number; status: 'registered' | 'connected' | 'needs_reauth'; autoApprove: boolean; autoAssign: boolean; keepInStep?: boolean; created_at: string; connected_at: string | null; last_sync_at: string | null; last_sync_ok: number | null; last_error: string | null; last_event_at?: string | null; last_event_shape?: string | null; events_count?: number; tokens?: { kind: string; total: number; used: number; available: number }[] | null; tokens_at?: string | null }
interface Person { lms_user_id: string; email: string | null; name: string | null; pilot_id: number | null; pilot: string | null; matched_by: 'email' | 'manual' | null; waiting: number }
interface Completion { id: number; module_id: string; course: string | null; person: string | null; email: string | null; pilot_id: number | null; pilot: string | null; percent: number | null; completed_at: string | null; state: string; note: string | null; record_id: number | null; record_status?: 'pending' | 'approved' | 'rejected' | 'superseded' | null; updated_at: string }
interface Data { setup: Setup; connection: Connection | null; courses: Course[]; plans?: Plan[]; suggestions?: Suggestion[]; people: Person[]; completions: Completion[]; items: AeroItem[]; pilots: { id: number; name: string }[]; renewalWindowDays?: number }
type Tone = 'bad' | 'warn';
type Run = <T>(f: () => Promise<T>) => Promise<T | undefined>;
type Act = (f: () => Promise<unknown>, msg?: string | ((r: unknown) => string)) => Promise<unknown>;

const STATE: Record<string, [string, string]> = {
  in_progress: ['In progress', 'b-on_file'], waiting_course: ['No binder item', 'b-due30'], waiting_person: ['No pilot', 'b-due30'],
  failed: ['Not filed', 'b-expired'], filed: ['In binder', 'b-current'], skipped: ['Left out', 'b-on_file'],
  approval: ['Waiting for approval', 'b-due30'], rejected: ['Not approved', 'b-expired'], not_required: ['Not required', 'b-due30'],
};
const AERO_ID_FOR_IT = 'Please add our AeroStudies API Access ID to PTR. On the Windows server, in PowerShell as administrator, in D:\\PilotBinder\\app\\deploy\\windows, run .\\pb.cmd aerostudies-key and paste the ID when asked (it stays hidden). I will send you the ID separately, not by email.';
const SECTIONS = [
  { id: 'overview', label: 'Overview' }, { id: 'courses', label: 'Courses' }, { id: 'people', label: 'People' },
  { id: 'step', label: 'Accounts and documents' }, { id: 'history', label: 'Certificates' }, { id: 'settings', label: 'Settings' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];
/** Older addresses, still linked from elsewhere. */
const MOVED: Record<string, SectionId> = { automatic: 'settings', connection: 'settings' };
/** Where a finished course stands. A filed one follows its record: waiting for approval, in the binder, or refused. */
const stateOf = (x: Completion) => (x.state === 'filed' && x.record_status === 'pending' ? 'approval' : x.state === 'filed' && x.record_status === 'rejected' ? 'rejected' : x.state);
/** The server's note, without the "in the approval queue" of the day it was filed: the status says that now. */
const noteOf = (x: Completion) => (x.state === 'filed' ? x.note?.replace(/In the approval queue, (\w)/g, (_, c: string) => c.toUpperCase()) : x.note);
const NEEDS_YOU = ['waiting_course', 'waiting_person', 'failed'];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (names: string[], max = 3) => (names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} and ${names.length - max} more`);
/** "Checked 2 min ago", then the time, then the day. */
function ago(at: string) {
  const min = Math.floor((Date.now() - new Date(at).getTime()) / 60_000);
  return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : min < 60 * 24 ? `${Math.floor(min / 60)} h ago` : fmtShort(at);
}
interface Need { tone: Tone; title: string; detail: string; btn: string; to: string; testid: string }

/** Admin tools > AeroStudies training: the AeroStudies (Ascent) connection. Overview lists what needs doing, each with
 *  a button to the fix. Finished courses are read from AeroStudies and filed in binders. */
export function Integrations({ path }: { path: string }) {
  const full = usePath();
  const query = new URLSearchParams(full.includes('?') ? full.slice(full.indexOf('?')) : '');
  const d = useLoad(() => api.get<Data>('/integrations/aerostudies'));
  const [flash, setFlash] = useState<string | null>(null);
  const [back, setBack] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const { busy, err, run } = useAction();
  const errBox = useErrorInView(err);

  // Coming back from AeroStudies after the approval.
  useEffect(() => {
    const s = query.get('aerostudies');
    if (!s) return;
    if (s === 'connected') {
      setFlash('AeroStudies is connected.');
      // The server is making its first check: wait for it, so the page does not stay on what it knew before.
      setChecking(true);
      void api.post('/integrations/aerostudies/sync').catch(() => null).finally(() => { setChecking(false); d.reload(); });
    }
    else setBack(query.get('msg') ?? 'The approval did not finish.');
    navigate('/integrations');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!d.data) return <Loading error={d.error} />;
  const data = d.data;
  const { setup, connection: c, courses, plans = [], suggestions = [], people, completions } = data;
  // After a match that finished courses were waiting for: check AeroStudies now, so they are filed at once.
  const fileWaiting = async () => { await api.post('/integrations/aerostudies/sync').catch(() => null); d.reload(); };
  const act: Act = async (f, msg) => {
    const r = await run(f);
    if (r !== undefined) { const m = typeof msg === 'function' ? msg(r) : msg; if (m) setFlash(m); if ((r as { waiting?: boolean } | null)?.waiting && c?.status === 'connected') void fileWaiting(); else d.reload(); }
    return r;
  };
  const sync = async () => {
    const r = await run(() => api.post<{ ok: boolean; courses: number; seen: number; filed: number; waiting: number; error?: string; skipped?: string }>('/integrations/aerostudies/sync'));
    if (!r) return;
    if (r.ok) setFlash(r.filed || r.waiting ? [r.filed && `${plural(r.filed, 'certificate')} filed`, r.waiting && `${r.waiting} waiting for you`].filter(Boolean).join(', ') + '.' : 'Nothing new.');
    else setBack(`Check failed: ${r.error ?? r.skipped}`);
    d.reload();
  };

  // What needs a person, each with where to fix it.
  const waitingPeople = people.filter((p) => p.waiting > 0);
  const waitingCourses = courses.filter((k) => k.waiting > 0 && !k.item_ids.length);
  // The course has its items, and the pilot needs none of them: that is fixed in the binder, not in the course setup.
  const inUse = new Set(courses.filter((k) => k.item_ids.length).map((k) => k.module_id));
  const notRequired = completions.filter((x) => x.state === 'waiting_course' && inUse.has(x.module_id));
  const noFirst = plans.filter((p) => p.noFirst);
  const failed = completions.filter((x) => x.state === 'failed');
  const itemName = new Map(data.items.map((i) => [i.id, i.name]));
  const needs: Need[] = [];
  const down = c?.status === 'needs_reauth' || (c?.status === 'connected' && c.last_sync_ok === 0 && !checking);
  if (c?.status === 'needs_reauth') needs.push({ tone: 'bad', title: 'AeroStudies needs approving again', detail: c.last_error ?? 'Certificates are not being filed', btn: 'Approve again', to: '/integrations/settings', testid: 'reauth' });
  else if (down) needs.push({ tone: 'bad', title: 'Last check failed', detail: c!.last_error ?? 'No answer from AeroStudies', btn: 'See details', to: '/integrations/settings', testid: 'sync-failed' });
  if (waitingPeople.length) needs.push({ tone: 'bad', title: `${plural(waitingPeople.length, 'person', 'people')} not matched to a pilot`, detail: `${list(waitingPeople.map((p) => p.name ?? p.email ?? `User ${p.lms_user_id}`))} · ${plural(waitingPeople.reduce((n, p) => n + p.waiting, 0), 'certificate')} waiting`, btn: 'Match', to: '/integrations/people', testid: 'people' });
  if (waitingCourses.length) needs.push({ tone: 'bad', title: `${plural(waitingCourses.length, 'finished course')} with no binder item`, detail: list(waitingCourses.map((k) => k.name)), btn: 'Choose item', to: '/integrations/courses?show=unused', testid: 'courses' });
  if (notRequired.length) needs.push({ tone: 'bad', title: `${plural(notRequired.length, 'certificate')} for training the pilot does not need`, detail: list(notRequired.map((x) => `${pilotOf(x)}, ${x.course ?? x.module_id}`), 2), btn: 'See why', to: '/integrations/history', testid: 'not-required' });
  if (failed.length) needs.push({ tone: 'bad', title: `${plural(failed.length, 'certificate')} not filed`, detail: list(failed.map((x) => `${x.pilot ?? x.person ?? 'Unknown'}, ${x.course ?? x.module_id}`), 2), btn: 'See why', to: '/integrations/history', testid: 'failed' });
  if (noFirst.length) needs.push({ tone: 'warn', title: `${plural(noFirst.length, 'item')} with no course for new pilots`, detail: list(noFirst.map((p) => itemName.get(p.itemId) ?? '')), btn: 'Set course', to: '/integrations/courses?show=needs', testid: 'first' });
  if (suggestions.length) needs.push({ tone: 'warn', title: plural(suggestions.length, 'new course version'), detail: list([...new Set(suggestions.map((s) => s.course))]), btn: 'Review', to: '/integrations/courses', testid: 'versions' });

  const badge: Badges = {
    overview: { n: needs.length, bad: needs.some((n) => n.tone === 'bad') },
    courses: { n: noFirst.length + suggestions.length + waitingCourses.length, bad: waitingCourses.length > 0 },
    people: { n: waitingPeople.length, bad: true },
    history: { n: completions.filter((x) => NEEDS_YOU.includes(x.state)).length, bad: true },
    settings: { n: down ? '!' : 0, bad: true },
  };

  const asked = path.split('/')[2] ?? '';
  const picked = SECTIONS.find((x) => x.id === (MOVED[asked] ?? asked));
  const usable = (id: SectionId) => !!c || id === 'overview' || id === 'settings';
  const section = picked && usable(picked.id) ? picked : SECTIONS[0];

  return (
    <>
      <div className="row between">
        <h1>AeroStudies training</h1>
        <div className="row">
          <span className="oc-status" data-testid="aero-status"><span className={`dot ${!c || c.status === 'registered' ? 'warn' : down ? 'bad' : 'ok'}`} aria-hidden="true" />
            {!c ? 'Not connected' : c.status === 'registered' ? 'Waiting for approval' : c.status === 'needs_reauth' ? 'Needs approving again' : checking ? 'Checking…' : !c.last_sync_at ? 'Connected' : c.last_sync_ok ? `Checked ${ago(c.last_sync_at)}` : `Check failed ${ago(c.last_sync_at)}`}</span>
          {c?.status === 'connected' && <button className="btn" disabled={busy || checking} onClick={sync}>Check now</button>}
        </div>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {back && <Flash kind="err" msg={back} onClose={() => setBack(null)} />}
      {err && <div className="flash err" ref={errBox}>{err}</div>}
      <div className="oc-layout">
        <Sections at={section.id} usable={usable} badge={c ? badge : {}} onGo={() => { setFlash(null); setBack(null); }} />
        <div className="oc-panel">
          {section.id === 'overview' && (!c || c.status === 'registered'
            ? <SetupSteps setup={setup} c={c} busy={busy} act={act} run={run} />
            : <Overview data={data} needs={needs} />)}
          {section.id === 'courses' && c && <AeroCourses courses={courses} plans={plans} suggestions={suggestions} items={data.items} busy={busy} err={err} run={run} query={query} done={(m, w) => { setFlash(m); if (w && c.status === 'connected') void fileWaiting(); else d.reload(); }} />}
          {section.id === 'people' && c && <People people={people} pilots={data.pilots} busy={busy} act={act} q0={query.get('q') ?? ''} />}
          {section.id === 'step' && c && (c.status === 'connected' ? <KeepInStep /> : <div className="card oc-list"><div className="oc-empty">Approve AeroStudies first, under Settings</div></div>)}
          {section.id === 'history' && c && <Certificates completions={completions} inUse={inUse} busy={busy} act={act} />}
          {section.id === 'settings' && <SettingsPanel setup={setup} c={c} busy={busy} act={act} run={run} renewalWindowDays={data.renewalWindowDays ?? 90} />}
        </div>
      </div>
    </>
  );
}

type Badges = Partial<Record<SectionId, { n: number | string; bad?: boolean }>>;
function Sections({ at, usable, badge, onGo }: { onGo: () => void; at: SectionId; usable: (id: SectionId) => boolean; badge: Badges }) {
  const nav = useRef<HTMLElement>(null);
  // On a phone the sections are a row that scrolls: keep the open one in view.
  useEffect(() => { const el = nav.current?.querySelector<HTMLElement>('.on'); if (el) nav.current!.scrollLeft = el.offsetLeft - nav.current!.offsetLeft - 48; }, [at]);
  return (
    <nav className="oc-nav" aria-label="AeroStudies sections" ref={nav}>
      {SECTIONS.map((x) => {
        const b = badge[x.id];
        return <button key={x.id} className={x.id === at ? 'on' : ''} disabled={!usable(x.id)} aria-current={x.id === at ? 'page' : undefined} onClick={() => { onGo(); navigate(`/integrations/${x.id}`); }}>{x.label}{b?.n ? <span className={`n${b.bad ? ' bad' : ''}`}>{b.n}</span> : null}</button>;
      })}
    </nav>
  );
}

const pilotOf = (x: Completion) => x.pilot ?? x.person ?? x.email ?? 'Unknown';

function Overview({ data, needs }: { data: Data; needs: Need[] }) {
  const { connection: c, courses, people, completions } = data;
  const month = new Date().toISOString().slice(0, 7);
  const active = courses.filter((k) => k.active);
  const student = c?.tokens?.find((k) => /student/i.test(k.kind)) ?? c?.tokens?.find((k) => k.total > 0);
  const filed = completions.filter((x) => stateOf(x) === 'filed' || stateOf(x) === 'approval');
  const Stat = ({ to, n, of, label }: { to: string; n: number; of?: number; label: string }) => (
    <button className="kpi" onClick={() => navigate(to)}><b>{n}{of !== undefined && <span className="small muted" style={{ fontWeight: 400, letterSpacing: 0 }}> of {of}</span>}</b><span className="small">{label}</span></button>
  );
  return (
    <>
      <section className="card oc-list" aria-label="To do" data-testid="needs-you">
        <div className="oc-head"><h2>To do</h2></div>
        {needs.length === 0 ? <div className="oc-row need"><span className="dot ok" aria-hidden="true" /><span>All clear</span></div>
          : needs.map((n) => (
            <div key={n.testid} className="oc-row need" data-testid={`need-${n.testid}`}>
              <span className={`dot ${n.tone}`} aria-hidden="true" />
              <div><b style={{ fontWeight: 600 }}>{n.title}</b><span className="oc-sub">{n.detail}</span></div>
              <button className="btn small" onClick={() => navigate(n.to)}>{n.btn}</button>
            </div>
          ))}
      </section>
      <div className="kpis oc-stats" style={{ '--n': student ? 4 : 3 } as React.CSSProperties}>
        <Stat to="/integrations/history" n={filed.filter((x) => x.updated_at.slice(0, 7) === month).length} label="Filed this month" />
        <Stat to="/integrations/courses" n={active.filter((k) => k.item_ids.length).length} of={active.length} label="Courses in use" />
        <Stat to="/integrations/people" n={people.filter((p) => p.pilot_id).length} of={people.length} label="People matched" />
        {student && <Stat to="/integrations/settings" n={student.available} of={student.total} label={`${student.kind} tokens left`} />}
      </div>
      {filed.length > 0 && <section className="card oc-list" aria-label="Latest certificates">
        <div className="oc-head"><h2>Latest certificates</h2><button className="btn link small" onClick={() => navigate('/integrations/history')}>See all</button></div>
        {filed.slice(0, 5).map((x) => (
          <div key={x.id} className="oc-row finished">
            {x.pilot_id ? <button className="oc-who" onClick={() => navigate(`/pilots/${x.pilot_id}`)}>{x.pilot}</button> : <b style={{ fontWeight: 600 }}>{pilotOf(x)}</b>}
            <div>{x.course ?? x.module_id}</div><div className="small muted">{fmtDay(x.completed_at)}</div><div />
          </div>
        ))}
      </section>}
    </>
  );
}

/** Before AeroStudies is connected: the three steps, the one to do now highlighted. */
function SetupSteps({ setup, c, busy, act, run }: { setup: Setup; c: Connection | null; busy: boolean; act: Act; run: Run }) {
  const hasId = setup.apiIdSet || setup.clientPreset;
  const registered = !!c;
  const approve = async () => { const r = await run(() => api.post<{ url: string }>('/integrations/aerostudies/approve')); if (r) window.location.href = r.url; };
  const step = (n: number, done: boolean, now: boolean, title: string, body: React.ReactNode) => (
    <div className={`setup-step ${done || now ? '' : 'later'}`}>
      <span className={`setup-num ${done ? 'done' : now ? 'now' : 'later'}`}>{done ? '✓' : n}</span>
      <div className="col" style={{ gap: 8 }}><b style={{ fontWeight: 600, lineHeight: '30px' }}>{title}</b>{!done && body}</div>
    </div>
  );
  return (
    <section className="card oc-list" aria-label="Connect AeroStudies">
      <div className="oc-head"><h2>Connect AeroStudies</h2></div>
      {step(1, hasId, !hasId, 'IT adds the API Access ID', <>
        <span className="small muted">In Ascent: Utilities, API Management, Enable API access. Never paste the ID here or in an email.</span>
        <div><CopyForIt text={AERO_ID_FOR_IT} /></div>
        <details className="how"><summary>For IT</summary><div className="small muted">On the Windows server, in PowerShell as administrator, in <code>D:\PilotBinder\app\deploy\windows</code>, run <code>.\pb.cmd aerostudies-key</code> and paste the ID. PTR restarts by itself. Elsewhere, set <code>PB_AEROSTUDIES_API_ID</code> and restart.</div></details></>)}
      {step(2, registered, hasId && !registered, 'Register PTR with AeroStudies', <>
        <div><button className="btn primary" disabled={busy || !hasId} onClick={() => act(() => api.post('/integrations/aerostudies/register'), 'Registered.')}>Register</button></div>
        <details className="how"><summary>For IT</summary><div className="small muted">Return address: <code>{setup.redirectUri}</code></div></details></>)}
      {step(3, false, registered, 'A Registrar approves it in AeroStudies',
        <div><button className="btn primary" disabled={busy || !c} onClick={approve}>Approve in AeroStudies</button></div>)}
    </section>
  );
}

function People({ people, pilots, busy, act, q0 }: { people: Person[]; pilots: { id: number; name: string }[]; busy: boolean; act: Act; q0: string }) {
  const unmatched = people.filter((p) => !p.pilot_id);
  const matched = people.filter((p) => p.pilot_id);
  const [which, setWhich] = useState<'not' | 'matched'>(unmatched.length ? 'not' : 'matched');
  const [q, setQ] = useState(q0);
  const has = matcher(q);
  const rows = (which === 'not' ? unmatched : matched).filter((p) => has(`${p.name ?? ''} ${p.email ?? ''} ${p.pilot ?? ''}`)).sort((a, b) => b.waiting - a.waiting);
  return (
    <section className="card oc-list" aria-label="People">
      <div className="oc-head">
        <div className="chips" role="group" aria-label="Show">
          {([['not', 'Not matched', unmatched.length], ['matched', 'Matched', matched.length]] as const).map(([k, label, n]) => (
            <button key={k} className={`chip${which === k ? ' on' : ''}`} aria-pressed={which === k} onClick={() => setWhich(k)}>{label} {n}</button>
          ))}
        </div>
        <input type="search" className="oc-search" aria-label="Search people" placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {rows.length === 0 ? <div className="oc-empty">{q ? 'No matches' : which === 'not' ? 'Everyone is matched' : 'Nobody matched yet'}</div> : <>
        <div className="oc-row person oc-cols" aria-hidden="true"><span>In AeroStudies</span><span>Pilot in PTR</span></div>
        {rows.map((p) => (
          <div key={p.lms_user_id} className="oc-row person">
            <div><b style={{ fontWeight: 600 }}>{p.name ?? `User ${p.lms_user_id}`}</b><span className="oc-sub">{p.email ?? 'No e-mail'}{p.matched_by === 'manual' && ' · matched by hand'}</span>{p.waiting > 0 && <span className="oc-sub oc-warn">{plural(p.waiting, 'certificate')} waiting</span>}</div>
            <select className="oc-select" aria-label={`Pilot for ${p.name ?? p.lms_user_id}`} value={p.pilot_id ?? ''} disabled={busy} onChange={(e) => act(() => api.put(`/integrations/aerostudies/people/${encodeURIComponent(p.lms_user_id)}`, { pilotId: e.target.value ? Number(e.target.value) : null }), (r) => ((r as { waiting?: boolean } | null)?.waiting ? 'Saved. Filing the waiting certificates.' : 'Saved.'))}>
              <option value="">{p.pilot_id ? 'Match by e-mail' : 'Choose a pilot'}</option>
              {pilots.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </div>
        ))}
      </>}
    </section>
  );
}

/** Everything read from AeroStudies and what became of it: filed in a binder, or waiting for something. */
function Certificates({ completions, inUse, busy, act }: { completions: Completion[]; inUse: Set<string>; busy: boolean; act: Act }) {
  type F = 'needs' | 'approval' | 'filed' | 'progress' | 'skipped';
  const sets: Record<F, Completion[]> = {
    needs: completions.filter((x) => NEEDS_YOU.includes(x.state)), approval: completions.filter((x) => stateOf(x) === 'approval'), filed: completions.filter((x) => stateOf(x) === 'filed'),
    progress: completions.filter((x) => x.state === 'in_progress'), skipped: completions.filter((x) => x.state === 'skipped' || stateOf(x) === 'rejected'),
  };
  const [f, setF] = useState<F>(sets.needs.length ? 'needs' : sets.approval.length ? 'approval' : 'filed');
  const [q, setQ] = useState('');
  const has = matcher(q);
  const rows = sets[f].filter((x) => has(`${pilotOf(x)} ${x.person ?? ''} ${x.course ?? ''}`));
  return (
    <section className="card oc-list" aria-label="Certificates">
      <div className="oc-head">
        <div className="chips" role="group" aria-label="Show">
          {([['needs', 'Waiting'], ['approval', 'For approval'], ['filed', 'In binder'], ['progress', 'In progress'], ['skipped', 'Left out']] as [F, string][]).filter(([k]) => k !== 'approval' || sets.approval.length > 0 || f === k).map(([k, label]) => (
            <button key={k} className={`chip${f === k ? ' on' : ''}`} aria-pressed={f === k} onClick={() => setF(k)}>{label} {sets[k].length}</button>
          ))}
        </div>
        <input type="search" className="oc-search" aria-label="Search certificates" placeholder="Search pilot or course" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div data-testid="aero-history">
        {rows.length === 0 ? <div className="oc-empty">{q ? 'No matches' : f === 'needs' ? 'Nothing waiting' : 'None'}</div> : <>
          <div className="oc-row cert oc-cols" aria-hidden="true"><span>Pilot</span><span>Course</span><span>{f === 'progress' ? 'Progress' : 'Finished'}</span><span>Status</span><span /></div>
          {rows.map((x) => { const st = x.state === 'waiting_course' && inUse.has(x.module_id) ? 'not_required' : stateOf(x), note = noteOf(x); return (
            <div key={x.id} className="oc-row cert">
              <div>{x.pilot_id ? <button className="oc-who" onClick={() => navigate(`/pilots/${x.pilot_id}`)}>{x.pilot}</button> : <b style={{ fontWeight: 600 }}>{pilotOf(x)}</b>}{x.pilot && x.person && x.person !== x.pilot && <span className="oc-sub">{x.person} in AeroStudies</span>}</div>
              <div>{x.course ?? x.module_id}</div>
              <div className="small muted when">{x.completed_at ? fmtDay(x.completed_at) : `${x.percent ?? 0}%`}</div>
              <div className="state"><span className={`badge ${STATE[st]?.[1] ?? ''}`}>{STATE[st]?.[0] ?? st}</span></div>
              <div className="acts">
                {st === 'approval' && <button className="btn small" onClick={() => navigate('/approvals')}>Open Approvals</button>}
                {st === 'not_required' && x.pilot_id && <button className="btn small" onClick={() => navigate(`/pilots/${x.pilot_id}`)}>Open binder</button>}
                {st === 'waiting_course' && <button className="btn small" onClick={() => navigate(`/integrations/courses?show=unused&q=${encodeURIComponent(x.course ?? '')}`)}>Choose item</button>}
                {x.state === 'waiting_person' && <button className="btn small" onClick={() => navigate(`/integrations/people?q=${encodeURIComponent(x.person ?? x.email ?? '')}`)}>Match</button>}
                {NEEDS_YOU.includes(x.state) && <button className="btn small" disabled={busy} onClick={() => act(() => api.post(`/integrations/aerostudies/completions/${x.id}/skip`, { skip: true }), 'Left out.')}>Leave out</button>}
                {x.state === 'skipped' && <button className="btn small" disabled={busy} onClick={() => act(() => api.post(`/integrations/aerostudies/completions/${x.id}/skip`, { skip: false }).then(() => ({ waiting: true })), 'Put back.')}>Put back</button>}
              </div>
              {note && <span className="oc-sub note">{note}</span>}
            </div>
          ); })}
        </>}
      </div>
    </section>
  );
}

function SettingsPanel({ setup, c, busy, act, run, renewalWindowDays }: { setup: Setup; c: Connection | null; busy: boolean; act: Act; run: Run; renewalWindowDays: number }) {
  const [confirmOff, setConfirmOff] = useState(false);
  const approve = async () => { const r = await run(() => api.post<{ url: string }>('/integrations/aerostudies/approve')); if (r) window.location.href = r.url; };
  const save = (body: { autoApprove?: boolean; autoAssign?: boolean; keepInStep?: boolean }) => act(() => api.patch('/integrations/aerostudies/settings', body), 'Saved.');
  const Row = ({ title, sub, children }: { title: string; sub?: React.ReactNode; children?: React.ReactNode }) => <div className="oc-row set"><div>{title}{sub && <span className="oc-sub">{sub}</span>}</div>{children ?? <span />}</div>;
  const sw = (label: string, on: boolean, body: (v: boolean) => Parameters<typeof save>[0]) => <input type="checkbox" role="switch" className="switch" aria-label={label} checked={on} disabled={busy} onChange={(e) => save(body(e.target.checked))} />;
  const tokens = c?.tokens?.filter((k) => k.total > 0) ?? [];
  return (
    <>
      {c && <section className="card oc-list" aria-label="Automation">
        <div className="oc-head"><h2>Automation</h2></div>
        <Row title="File certificates without approval" sub={c.autoApprove ? 'Certificates skip Approvals' : undefined}>{sw('File certificates without approval', c.autoApprove, (autoApprove) => ({ autoApprove }))}</Row>
        <Row title="Assign renewals automatically" sub={<>{renewalWindowDays} days before expiry. Uses AeroStudies tokens. <button className="btn link small" onClick={() => navigate('/settings/training')}>Change days</button></>}>{sw('Assign renewals automatically', c.autoAssign, (autoAssign) => ({ autoAssign }))}</Row>
        <Row title="Update accounts and documents automatically" sub="Every 15 minutes. Adds and suspends accounts, updates licence and medical dates. Names and e-mails are never changed.">{sw('Update accounts and documents automatically', !!c.keepInStep, (keepInStep) => ({ keepInStep }))}</Row>
      </section>}
      <section className="card oc-list" aria-label="Connection">
        <div className="oc-head"><h2>Connection</h2></div>
        <Row title="Status" sub={!c ? undefined : c.status === 'connected' ? `Since ${fmtTime(c.connected_at)}` : c.status === 'needs_reauth' ? <span className="oc-bad">{c.last_error ?? 'AeroStudies no longer accepts the connection'}</span> : undefined}>
          {!c ? <button className="btn small" onClick={() => navigate('/integrations/overview')}>Connect</button> : c.status === 'connected' ? <span className="badge b-current">Connected</span> : <button className="btn primary" disabled={busy} onClick={approve}>Approve in AeroStudies</button>}</Row>
        {c?.status === 'connected' && <Row title="Last check" sub={c.last_sync_at ? <>{fmtTime(c.last_sync_at)}{!c.last_sync_ok && <span className="oc-bad"> · {c.last_error ?? 'failed'}</span>}</> : 'Not yet'}><span className="small muted">Every {setup.syncMinutes && setup.syncMinutes > 1 ? `${setup.syncMinutes} min` : 'minute'}</span></Row>}
        {c?.status === 'connected' && <Row title="Instant updates" sub={c.last_event_at ? `Last one ${fmtTime(c.last_event_at)}` : 'None received yet'}>{c.last_event_at ? <span className="badge b-current">Working</span> : undefined}</Row>}
        {tokens.length > 0 && <div data-testid="aero-tokens"><Row title="Tokens left" sub={c?.tokens_at ? `As of ${fmtTime(c.tokens_at)}` : undefined}><span className="small">{tokens.map((k) => `${k.kind}: ${k.available} of ${k.total}`).join(' · ')}</span></Row></div>}
        {c && <Row title={confirmOff ? 'Disconnect AeroStudies?' : 'Disconnect'} sub="Filed certificates stay in the binders">
          {!confirmOff ? <button className="btn small danger" disabled={busy} onClick={() => setConfirmOff(true)}>Disconnect</button>
            : <div className="row" style={{ gap: 8 }}><button className="btn small" onClick={() => setConfirmOff(false)}>Cancel</button><button className="btn small danger" disabled={busy} onClick={async () => { await act(() => api.del('/integrations/aerostudies'), 'AeroStudies is disconnected.'); setConfirmOff(false); navigate('/integrations'); }}>Yes, disconnect</button></div>}</Row>}
      </section>
      <details className="card oc-tech">
        <summary>Technical details</summary>
        <div>
          <span>AeroStudies address: <code>{setup.baseUrl}</code></span>
          <span>Return address: <code>{setup.redirectUri}</code></span>
          {Object.keys(setup.found).length === 0 && <span className="muted">No answers since the server started</span>}
          {Object.entries(setup.found).map(([k, v]) => <span key={k}>{k}: <code>{v}</code>{setup.said?.[k] && <span className="oc-sub">AeroStudies said: {setup.said[k]}</span>}{setup.shapes[k] && <span className="oc-sub">Answer fields: {setup.shapes[k]}</span>}</span>)}
          {Object.entries(setup.said ?? {}).filter(([k]) => !setup.found[k]).map(([k, v]) => <span key={k}>{k}<span className="oc-sub">AeroStudies said: {v}</span></span>)}
          {c?.last_event_shape && <span>Fields in the last instant update: <code>{c.last_event_shape}</code></span>}
        </div>
      </details>
    </>
  );
}
