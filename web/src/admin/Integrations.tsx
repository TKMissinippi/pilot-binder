import { useEffect, useState } from 'react';
import { api } from '../api';
import { navigate, usePath } from '../router';
import { fmt, fmtTime, Flash, Loading, useAction, useLoad } from '../ui';
import { AeroCourses, type AeroItem, type Course, type Plan, type Suggestion } from './AeroCourses';
import { CoursePill } from './Courses';
import { KeepInStep } from './KeepInStep';

interface Setup { apiIdSet: boolean; clientPreset: boolean; baseUrl: string; redirectUri: string; found: Record<string, string>; shapes: Record<string, string>; said?: Record<string, string>; syncMinutes?: number }
interface Connection { id: number; status: 'registered' | 'connected' | 'needs_reauth'; autoApprove: boolean; autoAssign: boolean; keepInStep?: boolean; created_at: string; connected_at: string | null; last_sync_at: string | null; last_sync_ok: number | null; last_error: string | null; last_event_at?: string | null; last_event_shape?: string | null; events_count?: number; tokens?: { kind: string; total: number; used: number; available: number }[] | null; tokens_at?: string | null }
interface Person { lms_user_id: string; email: string | null; name: string | null; pilot_id: number | null; pilot: string | null; matched_by: 'email' | 'manual' | null; waiting: number }
interface Completion { id: number; module_id: string; course: string | null; person: string | null; email: string | null; pilot_id: number | null; pilot: string | null; percent: number | null; completed_at: string | null; state: string; note: string | null; record_id: number | null; updated_at: string }
interface Data { setup: Setup; connection: Connection | null; courses: Course[]; plans?: Plan[]; suggestions?: Suggestion[]; people: Person[]; completions: Completion[]; items: AeroItem[]; pilots: { id: number; name: string }[]; renewalWindowDays?: number }
type Tone = 'bad' | 'warn';
type Run = <T>(f: () => Promise<T>) => Promise<T | undefined>;
type Act = (f: () => Promise<unknown>, msg?: string | ((r: unknown) => string)) => Promise<unknown>;

const STATE: Record<string, [string, string]> = {
  in_progress: ['In progress', 'b-on_file'], waiting_course: ['Needs a training item', 'b-due30'], waiting_person: ['Needs a pilot', 'b-due30'],
  failed: ['Trying again', 'b-expired'], filed: ['In the binder', 'b-current'], skipped: ['Left out', 'b-on_file'],
};
const SECTIONS = [
  { id: 'overview', label: 'Overview', about: 'What is working and what needs you' },
  { id: 'courses', label: 'Courses', about: 'Which course renews which binder item' },
  { id: 'people', label: 'People', about: 'Who is who in AeroStudies' },
  { id: 'step', label: 'Sync with AeroStudies', about: 'Accounts and licence dates, entered once' },
  { id: 'automatic', label: 'Automatic actions', about: 'What the binder does by itself' },
  { id: 'history', label: 'What came in', about: 'Finished courses and what happened' },
  { id: 'connection', label: 'Connection', about: 'Status, tokens, technical details, disconnect' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];
const NEEDS_YOU = ['waiting_course', 'waiting_person', 'failed'];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (names: string[], max = 3) => (names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} and ${names.length - max} more`);

/** Admin > AeroStudies training: the AeroStudies (Ascent) connection, in sections like Admin settings. Overview says
 *  what needs doing, each with a button to the fix. Finished courses are read from AeroStudies and filed in binders. */
export function Integrations({ path }: { path: string }) {
  const full = usePath();
  const query = new URLSearchParams(full.includes('?') ? full.slice(full.indexOf('?')) : '');
  const d = useLoad(() => api.get<Data>('/integrations/aerostudies'));
  const [flash, setFlash] = useState<string | null>(null);
  const [back, setBack] = useState<string | null>(null);
  const { busy, err, run } = useAction();

  // Coming back from AeroStudies after the approval.
  useEffect(() => {
    const s = query.get('aerostudies');
    if (!s) return;
    if (s === 'connected') setFlash('AeroStudies is connected. The first sync is running now.');
    else setBack(query.get('msg') ?? 'The approval did not finish.');
    navigate('/integrations');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!d.data) return <Loading error={d.error} />;
  const data = d.data;
  const { setup, connection: c, courses, plans = [], suggestions = [], people, completions } = data;
  // After a match that finished courses were waiting for: check AeroStudies now, so they are filed without Sync now.
  const fileWaiting = async () => { await api.post('/integrations/aerostudies/sync').catch(() => null); d.reload(); };
  const act: Act = async (f, msg) => {
    const r = await run(f);
    if (r !== undefined) { const m = typeof msg === 'function' ? msg(r) : msg; if (m) setFlash(m); if ((r as { waiting?: boolean } | null)?.waiting && c?.status === 'connected') void fileWaiting(); else d.reload(); }
    return r;
  };
  const sync = async () => {
    const r = await run(() => api.post<{ ok: boolean; courses: number; seen: number; filed: number; waiting: number; error?: string; skipped?: string }>('/integrations/aerostudies/sync'));
    if (r) { setFlash(r.ok ? `Checked: ${r.courses} courses, ${r.seen} training entries read, ${r.filed} filed in binders${r.waiting ? `, ${r.waiting} waiting for you` : ''}.` : `The check did not run: ${r.error ?? r.skipped}`); d.reload(); }
  };

  // What needs a person, each with where to fix it.
  const waitingPeople = people.filter((p) => p.waiting > 0);
  const waitingCourses = courses.filter((k) => k.waiting > 0);
  const noFirst = plans.filter((p) => p.noFirst);
  const failed = completions.filter((x) => x.state === 'failed');
  const itemName = new Map(data.items.map((i) => [i.id, i.name]));
  const needs: { tone: Tone; title: string; detail: string; btn: string; to: string; testid: string }[] = [];
  if (c?.status === 'needs_reauth') needs.push({ tone: 'bad', title: 'AeroStudies needs to be approved again', detail: `${c.last_error ?? 'AeroStudies no longer accepts the connection.'} Finished courses are not being filed until it is approved again.`, btn: 'Approve again', to: '/integrations/connection', testid: 'reauth' });
  else if (c?.status === 'connected' && c.last_sync_ok === 0) needs.push({ tone: 'bad', title: 'The last check failed', detail: c.last_error ?? 'AeroStudies did not answer.', btn: 'See the connection', to: '/integrations/connection', testid: 'sync-failed' });
  if (waitingPeople.length) needs.push({ tone: 'bad', title: `${plural(waitingPeople.length, 'person', 'people')} in AeroStudies ${waitingPeople.length === 1 ? 'is' : 'are'} not matched to a pilot`, detail: `${list(waitingPeople.map((p) => p.name ?? p.email ?? `User ${p.lms_user_id}`))}. ${plural(waitingPeople.reduce((n, p) => n + p.waiting, 0), 'finished course is', 'finished courses are')} waiting for this.`, btn: 'Match people', to: '/integrations/people', testid: 'people' });
  if (waitingCourses.length) needs.push({ tone: 'bad', title: `${plural(waitingCourses.length, 'finished course has', 'finished courses have')} no binder item`, detail: `${list(waitingCourses.map((k) => k.name))}. Say which item ${waitingCourses.length === 1 ? 'it renews' : 'each renews'}.`, btn: 'Choose its item', to: '/integrations/courses?show=unused', testid: 'courses' });
  if (noFirst.length) needs.push({ tone: 'warn', title: `${plural(noFirst.length, 'item has', 'items have')} no first-time course`, detail: `${list(noFirst.map((p) => itemName.get(p.itemId) ?? ''))}. A new pilot cannot be given a course for ${noFirst.length === 1 ? 'it' : 'them'}.`, btn: 'Set first course', to: '/integrations/courses?show=needs', testid: 'first' });
  if (suggestions.length) needs.push({ tone: 'warn', title: suggestions.length === 1 ? '1 new course version' : `${suggestions.length} new course versions`, detail: suggestions.length === 1 ? `${suggestions[0].course} looks like the new ${suggestions[0].from}. Accept it so pilots get the new one.` : `${list([...new Set(suggestions.map((s) => s.course))])}. Accept them so pilots get the new ones.`, btn: 'Review', to: '/integrations/courses', testid: 'versions' });
  if (failed.length) needs.push({ tone: 'warn', title: `${plural(failed.length, 'certificate')} could not be filed`, detail: `${list(failed.map((x) => `${x.course ?? x.module_id} for ${x.pilot ?? x.person ?? 'someone'}`), 2)}. Trying again at the next check.`, btn: 'See it', to: '/integrations/history', testid: 'failed' });

  const notes: Partial<Record<SectionId, { text: string; tone: Tone }>> = {};
  const worst = (t: Tone[]): Tone => (t.includes('bad') ? 'bad' : 'warn');
  if (!c) notes.overview = { text: 'Not connected yet', tone: 'warn' };
  else if (needs.length) notes.overview = { text: needs.length === 1 ? '1 thing needs you' : `${needs.length} things need you`, tone: worst(needs.map((n) => n.tone)) };
  const courseNotes = [noFirst.length && `${plural(noFirst.length, 'item')} missing a first course`, suggestions.length && plural(suggestions.length, 'new version'), waitingCourses.length && `${plural(waitingCourses.length, 'course')} with no item`].filter(Boolean) as string[];
  if (courseNotes.length) notes.courses = { text: courseNotes.join(' · '), tone: waitingCourses.length ? 'bad' : 'warn' };
  if (waitingPeople.length) notes.people = { text: `${plural(waitingPeople.length, 'person', 'people')} to match to a pilot`, tone: 'bad' };
  const histNeeds = completions.filter((x) => NEEDS_YOU.includes(x.state)).length;
  if (histNeeds) notes.history = { text: `${plural(histNeeds, 'course')} waiting${failed.length ? ` · ${failed.length} trying again` : ''}`, tone: 'warn' };
  if (c?.status === 'needs_reauth' || (c?.status === 'connected' && c.last_sync_ok === 0)) notes.connection = { text: c.status === 'needs_reauth' ? 'Needs approving again' : 'Last check failed', tone: 'bad' };

  const picked = SECTIONS.find((x) => x.id === path.split('/')[2]);
  const usable = (id: SectionId) => !!c || id === 'overview' || id === 'connection';
  const section = picked && usable(picked.id) ? picked : SECTIONS[0];
  const go = (to: string) => navigate(to);

  return (
    <div className={`settings aero${picked ? ' in-section' : ''}`}>
      <div className="aero-head set-head">
        <div><h1>AeroStudies training</h1><div className="muted small">Courses pilots finish in AeroStudies come into their binders by themselves.</div></div>
        <HeadStatus c={c} busy={busy} sync={sync} />
      </div>
      <button className="btn link set-back" onClick={() => navigate('/integrations')}>‹ AeroStudies training</button>
      <div className="set-title"><h1>{section.label}</h1><HeadStatus c={c} busy={busy} sync={sync} /></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {back && <Flash kind="err" msg={back} onClose={() => setBack(null)} />}
      {err && <div className="flash err">{err}</div>}
      <div className="set-layout">
        <nav className="card set-nav" aria-label="AeroStudies sections">
          {SECTIONS.map((x) => {
            const n = notes[x.id];
            const off = !usable(x.id);
            return (
              <button key={x.id} className={x.id === section.id ? 'on' : ''} disabled={off} aria-current={x.id === section.id ? 'page' : undefined} onClick={() => navigate(`/integrations/${x.id}`)}>
                <span className="set-text"><b>{x.label}</b><span className={`small ${n ? `set-note ${n.tone}` : 'muted'}`}>{n ? n.text : off ? 'After AeroStudies is connected' : x.about}</span></span>
                {n && <span className={`dot ${n.tone}`} aria-hidden="true" />}
                <span className="chev" aria-hidden="true">›</span>
              </button>
            );
          })}
        </nav>
        <div className={`set-panel col${section.id === 'courses' || section.id === 'history' || section.id === 'step' ? ' wide' : ''}`} style={{ gap: 20 }}>
          {section.id === 'overview' && (!c || c.status === 'registered'
            ? <SetupSteps setup={setup} c={c} busy={busy} act={act} run={run} />
            : <Overview data={data} needs={needs} go={go} />)}
          {section.id === 'courses' && c && <AeroCourses courses={courses} plans={plans} suggestions={suggestions} items={data.items} busy={busy} run={run} query={query} done={(m, w) => { setFlash(m); if (w && c.status === 'connected') void fileWaiting(); else d.reload(); }} />}
          {section.id === 'people' && c && <People people={people} pilots={data.pilots} busy={busy} act={act} q0={query.get('q') ?? ''} />}
          {section.id === 'step' && c && (c.status === 'connected' ? <KeepInStep /> : <section className="card col"><div className="small muted">Approve AeroStudies again first (Connection).</div></section>)}
          {section.id === 'automatic' && c && <Automatic c={c} busy={busy} act={act} renewalWindowDays={data.renewalWindowDays} />}
          {section.id === 'history' && c && <History completions={completions} busy={busy} act={act} />}
          {section.id === 'connection' && <ConnectionPanel setup={setup} c={c} busy={busy} act={act} run={run} sync={sync} />}
        </div>
      </div>
      <div className="tiny muted">To give a pilot a course, with a deadline and reminders, use <button className="btn link tiny" onClick={() => navigate('/courses')}>Online courses</button>.</div>
    </div>
  );
}

function StatusPill({ c }: { c: Connection | null }) {
  if (!c) return <span className="badge b-on_file">Not connected</span>;
  const [label, cls] = c.status === 'connected' ? ['Connected', 'b-current'] : c.status === 'registered' ? ['Waiting for approval', 'b-pending'] : ['Needs approval again', 'b-expired'];
  return <span className={`badge ${cls}`}>{label}</span>;
}

function HeadStatus({ c, busy, sync }: { c: Connection | null; busy: boolean; sync: () => void }) {
  return (
    <div className="row aero-status">
      <StatusPill c={c} />
      {c?.status === 'connected' && <>
        <span className="small muted">{c.last_sync_at ? <>Last check {fmtTime(c.last_sync_at)}, {c.last_sync_ok ? 'worked' : <span style={{ color: 'var(--bad)' }}>failed</span>}</> : 'Not checked yet'}</span>
        <button className="btn" disabled={busy} onClick={sync}>Sync now</button>
      </>}
    </div>
  );
}

function Overview({ data, needs, go }: { data: Data; needs: { tone: Tone; title: string; detail: string; btn: string; to: string; testid: string }[]; go: (to: string) => void }) {
  const { connection: c, courses, people, completions } = data;
  const month = new Date().toISOString().slice(0, 7);
  const active = courses.filter((k) => k.active);
  const student = c?.tokens?.find((k) => /student/i.test(k.kind)) ?? c?.tokens?.find((k) => k.total > 0);
  return (
    <>
      <section className="card set-card" aria-label="Needs you" data-testid="needs-you">
        <h2>Needs you {needs.length > 0 && <span className="badge b-expired" style={{ marginLeft: 6 }}>{needs.length}</span>}</h2>
        {needs.length === 0 ? <div className="need-row none"><span className="dot ok" aria-hidden="true" /><span className="small">Nothing needs you. Finished courses are being filed by themselves.</span></div>
          : needs.map((n) => (
            <div key={n.testid} className="need-row" data-testid={`need-${n.testid}`}>
              <span className={`dot ${n.tone}`} aria-hidden="true" />
              <span className="set-text"><b>{n.title}</b><span className="small muted">{n.detail}</span></span>
              <button className="btn small" onClick={() => go(n.to)}>{n.btn}</button>
            </div>
          ))}
      </section>
      <div className="kpis">
        <button className="kpi" onClick={() => go('/integrations/courses')}><b>{active.filter((k) => k.item_ids.length).length} <span className="small muted" style={{ fontWeight: 400 }}>of {active.length}</span></b><span className="small">AeroStudies courses in use</span></button>
        <button className="kpi" onClick={() => go('/integrations/people')}><b>{people.filter((p) => p.pilot_id).length} <span className="small muted" style={{ fontWeight: 400 }}>of {people.length}</span></b><span className="small">People matched to a pilot</span></button>
        <button className="kpi" onClick={() => go('/integrations/history')}><b style={{ color: 'var(--ok)' }}>{completions.filter((x) => x.state === 'filed' && x.updated_at.slice(0, 7) === month).length}</b><span className="small">Certificates filed this month</span></button>
        {student && <button className="kpi" onClick={() => go('/integrations/connection')}><b>{student.available} <span className="small muted" style={{ fontWeight: 400 }}>of {student.total}</span></b><span className="small">{student.kind} tokens left</span></button>}
      </div>
      {c && (
        <section className="card col">
          <h2>Automatic actions</h2>
          <div className="small">Accounts and licence dates are {c.keepInStep ? <b>synced by themselves</b> : <b>sent when you press Apply</b>} on <button className="btn link small" onClick={() => go('/integrations/step')}>Sync with AeroStudies</button>.</div>
          <div className="small">Finished courses {c.autoApprove ? <b>go straight into the binder</b> : <b>wait in the approval queue</b>}{c.autoApprove ? '.' : ' until someone checks them.'} Renewal courses are {c.autoAssign ? <><b>assigned automatically</b> {data.renewalWindowDays ?? 90} days before expiry.</> : <><b>assigned by a person</b>, on Online courses or by the pilot.</>}</div>
          <div><button className="btn link" onClick={() => go('/integrations/automatic')}>Change automatic actions</button></div>
        </section>
      )}
    </>
  );
}

/** Before AeroStudies is connected: the steps, the one to do now highlighted. */
function SetupSteps({ setup, c, busy, act, run }: { setup: Setup; c: Connection | null; busy: boolean; act: Act; run: Run }) {
  const hasId = setup.apiIdSet || setup.clientPreset;
  const registered = !!c;
  const approve = async () => { const r = await run(() => api.post<{ url: string }>('/integrations/aerostudies/approve')); if (r) window.location.href = r.url; };
  const state = (done: boolean, now: boolean) => (done ? 'done' : now ? 'now' : 'later');
  const Step = ({ n, s, title, children }: { n: number; s: string; title: string; children?: React.ReactNode }) => (
    <div className={`setup-step ${s === 'later' ? 'later' : ''}`}>
      <span className={`setup-num ${s}`}>{s === 'done' ? '✓' : n}</span>
      <div className="col" style={{ gap: 6 }}><b style={{ fontWeight: 600 }}>{title}</b>{children}</div>
    </div>
  );
  return (
    <section className="card set-card" aria-label="Connect AeroStudies">
      <h2>Connect AeroStudies</h2>
      <Step n={1} s={state(hasId, !hasId)} title="Give the server your AeroStudies API Access ID">
        {hasId ? <span className="ok-text small">Done: the server has it. (It stays on the server: this page never shows it.)</span>
          : <div className="small col" style={{ gap: 4 }}>
              <span>In Ascent, go to Utilities, then API Management. Turn on "Enable API access" and copy the API Access ID.</span>
              <span>Then give it to IT to add to the server's secret settings. Don't paste it here or in an email.</span>
              <details className="how"><summary>For IT</summary><span className="tiny muted">On the Windows server, in PowerShell as administrator, in <code>D:\PilotBinder\app\deploy\windows</code>: <code>.\pb.cmd aerostudies-key</code>, paste the ID (it stays hidden), press Enter. It is kept encrypted and PTR restarts by itself. Elsewhere, set <code>PB_AEROSTUDIES_API_ID</code> in the server's environment and restart.</span></details>
            </div>}
      </Step>
      <Step n={2} s={state(registered, hasId && !registered)} title="Register the binder with AeroStudies">
        {registered ? <span className="ok-text small">Done.</span>
          : <><span className="small muted">The server introduces itself to AeroStudies with that ID. AeroStudies will send people back to <code>{setup.redirectUri}</code>.</span>
              <div><button className="btn primary" disabled={busy || !hasId} onClick={() => act(() => api.post('/integrations/aerostudies/register'), 'Registered with AeroStudies. Now approve it.')}>Register</button></div></>}
      </Step>
      <Step n={3} s={state(false, registered)} title="Approve it in AeroStudies">
        <span className="small muted">You sign in to AeroStudies as a Registrar and allow PTR to read training. You come back here when it is done.</span>
        <div><button className="btn primary" disabled={busy || !c} onClick={approve}>Approve in AeroStudies</button></div>
      </Step>
      <Step n={4} s="later" title="Choose which course renews which binder item">
        <span className="small muted">In Courses. The Training Master can fill most of it in for you.</span>
      </Step>
      <Step n={5} s="later" title="Match anyone whose e-mail is different in AeroStudies">
        <span className="small muted">In People. Everyone else is matched by e-mail.</span>
      </Step>
      <div className="tiny muted" style={{ padding: '12px 20px 4px' }}>The binder reads training from AeroStudies. It assigns a course only when a pilot presses Start the course or the office assigns one, and a course already started is reused. It changes people's accounts and documents in AeroStudies only from Sync with AeroStudies, after you have seen what will change.</div>
    </section>
  );
}

function People({ people, pilots, busy, act, q0 }: { people: Person[]; pilots: { id: number; name: string }[]; busy: boolean; act: Act; q0: string }) {
  const unmatched = people.filter((p) => !p.pilot_id);
  const matched = people.filter((p) => p.pilot_id);
  const [which, setWhich] = useState<'not' | 'matched' | 'all'>(unmatched.length ? 'not' : 'all');
  const [q, setQ] = useState(q0);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = (which === 'not' ? unmatched : which === 'matched' ? matched : people)
    .filter((p) => words.every((w) => `${p.name ?? ''} ${p.email ?? ''} ${p.pilot ?? ''}`.toLowerCase().includes(w)))
    .sort((a, b) => b.waiting - a.waiting);
  return (
    <section className="card col">
      <h2>People</h2>
      <div className="small muted">Everyone in your AeroStudies account. Most are matched to a pilot by e-mail. Choose the pilot for anyone the e-mail did not match: the binder reads training only for people matched to a pilot.</div>
      <div className="row between" style={{ flexWrap: 'wrap' }}>
        <div className="chips">
          {([['not', `Not matched (${unmatched.length})`], ['matched', `Matched (${matched.length})`], ['all', `Everyone (${people.length})`]] as ['not' | 'matched' | 'all', string][]).map(([k, label]) => (
            <button key={k} className={`chip${which === k ? ' on' : ''}`} aria-pressed={which === k} onClick={() => setWhich(k)}>{label}</button>
          ))}
        </div>
        <input type="search" className="inline-input" aria-label="Find a person" placeholder="Find a person" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220, maxWidth: '100%' }} />
      </div>
      {rows.length === 0 ? <div className="small muted">{q ? 'Nobody matches.' : which === 'not' ? 'Everyone is matched to a pilot.' : 'Nobody here yet. People appear after the first check.'}</div> : (
        <table className="list stack-narrow">
          <thead><tr><th>In AeroStudies</th><th>Pilot</th></tr></thead>
          <tbody>{rows.map((p) => (
            <tr key={p.lms_user_id}>
              <td>{p.name ?? `User ${p.lms_user_id}`}<div className="tiny muted">{p.email ?? 'no e-mail sent'}</div>{p.waiting > 0 && <div className="tiny warn-text">{plural(p.waiting, 'finished course')} waiting for this choice</div>}</td>
              <td><select className="pick" aria-label={`Pilot for ${p.name ?? p.lms_user_id}`} value={p.pilot_id ?? ''} disabled={busy} onChange={(e) => act(() => api.put(`/integrations/aerostudies/people/${encodeURIComponent(p.lms_user_id)}`, { pilotId: e.target.value ? Number(e.target.value) : null }), (r) => ((r as { waiting?: boolean } | null)?.waiting ? 'Saved. Filing what was waiting now.' : 'Saved.'))}>
                <option value="">{p.pilot_id ? 'Match by e-mail' : 'Not matched'}</option>
                {pilots.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>{p.matched_by && <div className="tiny muted">{p.matched_by === 'email' ? 'matched by e-mail' : 'chosen by hand'}</div>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <details className="how"><summary>Someone is missing from the pilot list</summary>
        <span className="small muted">Only people with a binder are in the list. To give an admin or other staff member their own training, use Onboard pilot in the Library with the e-mail they sign in with. They keep their access and get a binder too.</span></details>
    </section>
  );
}

function Automatic({ c, busy, act, renewalWindowDays }: { c: Connection; busy: boolean; act: Act; renewalWindowDays?: number }) {
  const save = (body: { autoApprove?: boolean; autoAssign?: boolean; keepInStep?: boolean }) => act(() => api.patch('/integrations/aerostudies/settings', body), 'Saved.');
  return (
    <>
      <section className="card set-card" aria-label="When a pilot finishes a course">
        <h2>When a pilot finishes a course</h2>
        <label className="set-row"><span className="set-text"><b>File the certificate without a check</b><span className="small muted">Off (the usual): each certificate waits in the approval queue, sent in the pilot's name, until someone checks it. On: the AeroStudies certificate is the evidence, so the record goes straight into the binder.</span></span>
          <input type="checkbox" role="switch" className="switch" aria-label="File the certificate without a check" checked={c.autoApprove} disabled={busy} onChange={(e) => save({ autoApprove: e.target.checked })} /></label>
      </section>
      <section className="card set-card" aria-label="When something is coming due">
        <h2>When something is coming due</h2>
        <label className="set-row"><span className="set-text"><b>Assign the renewal course automatically</b><span className="small muted">When something a pilot holds comes within the renewal window or has expired, the next course in its plan is assigned to them in AeroStudies by itself, once, and shows in their app as started. Each assignment can use an AeroStudies token. A first-time course is always started by a person. If AeroStudies' own Auto Recurrent has already assigned the course, that one is used.</span></span>
          <input type="checkbox" role="switch" className="switch" aria-label="Assign the renewal course automatically" checked={c.autoAssign} disabled={busy} onChange={(e) => save({ autoAssign: e.target.checked })} /></label>
        <div className="set-row" style={{ cursor: 'default' }}><span className="set-text"><b>Renewal window</b><span className="small muted">How early a renewal course is assigned. Set in Admin settings, Training and reminders.</span></span>
          <button className="btn small" onClick={() => navigate('/settings/training')}>{renewalWindowDays ?? 90} days</button></div>
        <div className="set-row" style={{ cursor: 'default' }}><span className="set-text"><b>Deadlines and reminders</b><span className="small muted">Set for each course you assign, on Online courses.</span></span>
          <button className="btn small" onClick={() => navigate('/courses')}>Online courses</button></div>
      </section>
      <section className="card set-card" aria-label="Syncing PTR and AeroStudies">
        <h2>Syncing PTR and AeroStudies</h2>
        <label className="set-row"><span className="set-text"><b>Sync by itself</b><span className="small muted">Off (the usual): changes are made only when you press Apply on Sync with AeroStudies, after seeing what will change. On: every 15 minutes PTR makes the changes the preview ticks for you. It creates accounts for new pilots, suspends offboarded pilots, and puts licence and medical dates in AeroStudies. It never changes anyone's e-mail or name by itself, and never archives or deletes anyone.</span></span>
          <input type="checkbox" role="switch" className="switch" aria-label="Sync by itself" checked={!!c.keepInStep} disabled={busy} onChange={(e) => save({ keepInStep: e.target.checked })} /></label>
        <div className="set-row" style={{ cursor: 'default' }}><span className="set-text"><b>See what would change</b><span className="small muted">The preview, and which AeroStudies document each licence, medical and passport is.</span></span>
          <button className="btn small" onClick={() => navigate('/integrations/step')}>Sync with AeroStudies</button></div>
      </section>
    </>
  );
}

function History({ completions, busy, act }: { completions: Completion[]; busy: boolean; act: Act }) {
  type F = 'needs' | 'filed' | 'progress' | 'skipped' | 'all';
  const sets: Record<F, Completion[]> = {
    needs: completions.filter((x) => NEEDS_YOU.includes(x.state)), filed: completions.filter((x) => x.state === 'filed'),
    progress: completions.filter((x) => x.state === 'in_progress'), skipped: completions.filter((x) => x.state === 'skipped'), all: completions,
  };
  const [f, setF] = useState<F>(sets.needs.length ? 'needs' : 'all');
  return (
    <section className="card col">
      <h2>What came in</h2>
      <div className="small muted">Courses read from AeroStudies, and what happened to each.</div>
      <div className="chips">
        {([['needs', 'Needs you'], ['filed', 'In the binder'], ['progress', 'In progress'], ['skipped', 'Left out'], ['all', 'All']] as [F, string][]).map(([k, label]) => (
          <button key={k} className={`chip${f === k ? ' on' : ''}`} aria-pressed={f === k} onClick={() => setF(k)}>{label} ({sets[k].length})</button>
        ))}
      </div>
      {sets[f].length === 0 ? <div className="small muted">{completions.length === 0 ? 'Nothing yet. Finished and in-progress courses appear here after a check.' : 'Nothing here.'}</div> : (
        <table className="list stack-narrow" data-testid="aero-history">
          <thead><tr><th>Course</th><th>Person</th><th>Progress</th><th>What happened</th><th /></tr></thead>
          <tbody>{sets[f].map((x) => (
            <tr key={x.id}>
              <td><CoursePill name={x.course ?? x.module_id} /></td>
              <td className="small">{x.pilot_id ? <button className="btn link small" onClick={() => navigate(`/pilots/${x.pilot_id}`)}>{x.pilot}</button> : x.person ?? x.email ?? '—'}{x.pilot && x.person && x.person !== x.pilot && <div className="tiny muted">{x.person}</div>}</td>
              <td className="small">{x.completed_at ? `Finished ${fmt(x.completed_at.slice(0, 10))}` : `${x.percent ?? 0}%`}</td>
              <td className="small"><span className={`badge ${STATE[x.state]?.[1] ?? ''}`}>{STATE[x.state]?.[0] ?? x.state}</span>{x.note && <div className="tiny muted">{x.note}</div>}</td>
              <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                {x.state === 'waiting_course' && <button className="btn small" onClick={() => navigate(`/integrations/courses?show=unused&q=${encodeURIComponent(x.course ?? '')}`)}>Choose its item</button>}
                {x.state === 'waiting_person' && <button className="btn small" onClick={() => navigate(`/integrations/people?q=${encodeURIComponent(x.person ?? x.email ?? '')}`)}>Match person</button>}
                {NEEDS_YOU.includes(x.state) && <> <button className="btn small" disabled={busy} onClick={() => act(() => api.post(`/integrations/aerostudies/completions/${x.id}/skip`, { skip: true }), 'Left out.')}>Leave out</button></>}
                {x.state === 'skipped' && <button className="btn small" disabled={busy} onClick={() => act(() => api.post(`/integrations/aerostudies/completions/${x.id}/skip`, { skip: false }).then(() => ({ waiting: true })), 'Put back. Filing it now.')}>Put back</button>}
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}

function ConnectionPanel({ setup, c, busy, act, run, sync }: { setup: Setup; c: Connection | null; busy: boolean; act: Act; run: Run; sync: () => void }) {
  const [confirmOff, setConfirmOff] = useState(false);
  const approve = async () => { const r = await run(() => api.post<{ url: string }>('/integrations/aerostudies/approve')); if (r) window.location.href = r.url; };
  return (
    <>
      <section className="card set-card" aria-label="Connection">
        <h2>Connection</h2>
        <div className="set-row" style={{ cursor: 'default' }}><span className="set-text"><b>Status</b>
          <span className="small muted">{!c ? 'Not connected. The steps are on Overview.' : c.status === 'connected' ? <>Connected since {fmtTime(c.connected_at)}. Checks for new training every {setup.syncMinutes && setup.syncMinutes > 1 ? `${setup.syncMinutes} minutes` : 'minute'}, and at once when AeroStudies calls back.</> : c.status === 'registered' ? 'Registered, waiting for the approval in AeroStudies.' : <span style={{ color: 'var(--bad)' }}>{c.last_error ?? 'AeroStudies no longer accepts the connection.'} Finished courses are not being filed until it is approved again.</span>}</span></span>
          <StatusPill c={c} /></div>
        {c && c.status !== 'connected' && <div className="set-row" style={{ cursor: 'default' }}><span className="set-text"><b>Approve in AeroStudies</b><span className="small muted">Sign in to AeroStudies as a Registrar and allow PTR to read training.</span></span>
          <button className="btn primary" disabled={busy} onClick={approve}>Approve in AeroStudies</button></div>}
        {c?.status === 'connected' && <div className="set-row" style={{ cursor: 'default' }}><span className="set-text"><b>Last check</b>
          <span className="small muted">{c.last_sync_at ? <>{fmtTime(c.last_sync_at)}, {c.last_sync_ok ? <span className="ok-text">worked</span> : <span style={{ color: 'var(--bad)' }}>failed: {c.last_error}</span>}</> : 'Not yet'}</span></span>
          <button className="btn" disabled={busy} onClick={sync}>Sync now</button></div>}
        {c?.tokens && c.tokens.length > 0 && (
          <div className="set-row" style={{ cursor: 'default' }} data-testid="aero-tokens"><span className="set-text"><b>AeroStudies tokens left</b>
            <span className="small muted">{c.tokens.filter((k) => k.total > 0).map((k) => `${k.kind}: ${k.available} of ${k.total}`).join(' · ') || 'none listed'}. As AeroStudies last reported{c.tokens_at ? ` (${fmtTime(c.tokens_at)})` : ''}. Compare before and after an assignment to see what one uses.</span></span><span /></div>
        )}
        {c?.status === 'connected' && (
          <div className="set-row" style={{ cursor: 'default' }}><span className="set-text"><b>Instant updates from AeroStudies</b>
            <span className="small">{c.last_event_at ? <span className="ok-text">Working: last call {fmtTime(c.last_event_at)} ({c.events_count} so far)</span> : <span className="muted">No call from AeroStudies yet, so new training is picked up at the next check.</span>}</span></span><span /></div>
        )}
      </section>
      <section className="card col">
        <details>
          <summary className="small">For IT or AeroStudies support</summary>
          <div className="small col" style={{ gap: 6, marginTop: 8 }}>
            <div>AeroStudies address: <code>{setup.baseUrl}</code></div>
            <div>Return address registered with AeroStudies: <code>{setup.redirectUri}</code></div>
            {Object.keys(setup.found).length === 0 ? <div className="muted">No API calls answered yet since the server started.</div>
              : Object.entries(setup.found).map(([k, v]) => <div key={k}>{k}: <code>{v}</code>{setup.said?.[k] && <div className="tiny muted" style={{ overflowWrap: 'anywhere' }}>AeroStudies said: {setup.said[k]}</div>}{setup.shapes[k] && <div className="tiny muted" style={{ overflowWrap: 'anywhere' }}>Answer fields: {setup.shapes[k]}</div>}</div>)}
            {Object.entries(setup.said ?? {}).filter(([k]) => !setup.found[k]).map(([k, v]) => <div key={k}>{k}: <span className="tiny muted" style={{ overflowWrap: 'anywhere' }}>AeroStudies said: {v}</span></div>)}
            {c?.last_event_shape && <div>What AeroStudies sent on its last call (field names only, never the values): <code className="tiny" style={{ display: 'block', wordBreak: 'break-all', marginTop: 4 }}>{c.last_event_shape}</code></div>}
          </div>
        </details>
      </section>
      {c && (
        <section className="card col">
          <div className="row between" style={{ flexWrap: 'wrap' }}>
            <span className="small muted">Disconnecting forgets the keys. Everything already filed stays in the binders.</span>
            {!confirmOff ? <button className="btn danger" disabled={busy} onClick={() => setConfirmOff(true)}>Disconnect AeroStudies</button>
              : <div className="row"><button className="btn danger" disabled={busy} onClick={async () => { await act(() => api.del('/integrations/aerostudies'), 'AeroStudies is disconnected.'); setConfirmOff(false); navigate('/integrations'); }}>Yes, disconnect</button><button className="btn" onClick={() => setConfirmOff(false)}>Cancel</button></div>}
          </div>
        </section>
      )}
    </>
  );
}
