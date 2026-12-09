import { useEffect, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, fmtTime, Flash, Loading, useAction, useLoad } from '../ui';
import { AeroCourses, type Course, type Plan, type Suggestion } from './AeroCourses';

interface Setup { apiIdSet: boolean; clientPreset: boolean; baseUrl: string; redirectUri: string; found: Record<string, string>; shapes: Record<string, string>; said?: Record<string, string>; syncMinutes?: number }
interface Connection { id: number; status: 'registered' | 'connected' | 'needs_reauth'; autoApprove: boolean; autoAssign: boolean; created_at: string; connected_at: string | null; last_sync_at: string | null; last_sync_ok: number | null; last_error: string | null; last_event_at?: string | null; last_event_shape?: string | null; events_count?: number; tokens?: { kind: string; total: number; used: number; available: number }[] | null; tokens_at?: string | null }
interface Person { lms_user_id: string; email: string | null; name: string | null; pilot_id: number | null; pilot: string | null; matched_by: 'email' | 'manual' | null; waiting: number }
interface Completion { id: number; module_id: string; course: string | null; person: string | null; email: string | null; pilot_id: number | null; pilot: string | null; percent: number | null; completed_at: string | null; state: string; note: string | null; record_id: number | null; updated_at: string }
interface Enrolment { id: number; pilot_id: number; pilot: string; item_id: number; item: string; module_id: string; course: string | null; state: 'enrolled' | 'filed' | 'withdrawn' | 'failed'; percent: number; completed_at: string | null; note: string | null; record_id: number | null; created_at: string; checked_at: string | null }
interface Data { setup: Setup; connection: Connection | null; courses: Course[]; plans?: Plan[]; suggestions?: Suggestion[]; people: Person[]; completions: Completion[]; enrolments?: Enrolment[]; items: { id: number; name: string; section: string; rule: string; months: number | null }[]; pilots: { id: number; name: string }[] }

const ENROLLED: Record<Enrolment['state'], [string, string]> = {
  enrolled: ['Taking it', 'b-on_file'], filed: ['In the binder', 'b-current'], withdrawn: ['Withdrawn', 'b-on_file'], failed: ['Could not file', 'b-expired'],
};

const STATE: Record<string, [string, string]> = {
  in_progress: ['In progress', 'b-on_file'], waiting_course: ['Needs a training item', 'b-due30'], waiting_person: ['Needs a pilot', 'b-due30'],
  failed: ['Trying again', 'b-expired'], filed: ['In the binder', 'b-current'], skipped: ['Left out', 'b-on_file'],
};

/** Admin > Integrations: the AeroStudies (Ascent) connection. Finished courses are read from AeroStudies and filed in binders. */
export function Integrations() {
  const d = useLoad(() => api.get<Data>('/integrations/aerostudies'));
  const [flash, setFlash] = useState<string | null>(null);
  const [back, setBack] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);
  const [enrolPilot, setEnrolPilot] = useState('');
  const [enrolCourse, setEnrolCourse] = useState('');
  const { busy, err, run } = useAction();

  // Coming back from AeroStudies after the approval.
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const s = q.get('aerostudies');
    if (!s) return;
    if (s === 'connected') setFlash('AeroStudies is connected. The first sync is running now.');
    else setBack(q.get('msg') ?? 'The approval did not finish.');
    navigate('/integrations');
  }, []);

  if (!d.data) return <Loading error={d.error} />;
  const { setup, connection: c, courses, plans = [], suggestions = [], people, completions, items, pilots, enrolments = [] } = d.data;
  const enrollable = courses.filter((k) => k.active && k.item_ids.length > 0);
  const itemNames = new Map(items.map((i) => [i.id, i.name]));
  const act = async (f: () => Promise<unknown>, msg?: string) => { const r = await run(f); if (r !== undefined) { if (msg) setFlash(msg); d.reload(); } return r; };
  const sync = async () => {
    const r = await run(() => api.post<{ ok: boolean; courses: number; seen: number; filed: number; waiting: number; error?: string; skipped?: string }>('/integrations/aerostudies/sync'));
    if (r) { setFlash(r.ok ? `Synced: ${r.courses} courses, ${r.seen} training entries read, ${r.filed} filed in binders${r.waiting ? `, ${r.waiting} waiting for you below` : ''}.` : `Sync did not run: ${r.error ?? r.skipped}`); d.reload(); }
  };
  const approve = async () => { const r = await run(() => api.post<{ url: string }>('/integrations/aerostudies/approve')); if (r) window.location.href = r.url; };

  const waitingCourses = courses.filter((k) => k.waiting > 0).length;
  const waitingPeople = people.filter((p) => p.waiting > 0).length;

  return (
    <>
      <div>
        <h1>AeroStudies training</h1>
        <div className="muted small">Training from AeroStudies (Ascent). When a pilot finishes a course there, the certificate comes into the approval queue with the expiry worked out from the matching training item, the same way as any other record.</div>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {back && <Flash kind="err" msg={back} onClose={() => setBack(null)} />}
      {err && <div className="flash err">{err}</div>}

      {(!c || c.status !== 'connected') && (
        <section className="card col">
          <div className="row between"><h2>{c?.status === 'needs_reauth' ? 'AeroStudies needs to be approved again' : 'Connect AeroStudies'}</h2>{c && <StatusPill c={c} />}</div>
          {c?.status === 'needs_reauth' && <div className="flash err">{c.last_error ?? 'AeroStudies no longer accepts the connection.'} Finished courses are not being filed until it is approved again.</div>}
          <div className="col">
            <div className="col" style={{ gap: 6 }}>
              <b>1. Give the server your AeroStudies API Access ID</b>
              {setup.apiIdSet || setup.clientPreset
                ? <span className="ok-text small">Done: the server has it. (It stays on the server: this page never shows it.)</span>
                : <div className="small col" style={{ gap: 4 }}>
                    <span>In Ascent, go to Utilities, then API Management. Turn on "Enable API access" and copy the API Access ID.</span>
                    <span>Then give it to IT to add to the server's secret settings. Don't paste it here or in an email.</span>
                    <details className="how"><summary>For IT</summary><span className="tiny muted">Set <code>PB_AEROSTUDIES_API_ID</code> in the server's environment, then restart the service.</span></details>
                  </div>}
            </div>
            <div className="col" style={{ gap: 6 }}>
              <b>2. Register the binder with AeroStudies</b>
              {c?.status === 'registered' || c?.status === 'needs_reauth'
                ? <span className="ok-text small">Done.</span>
                : <><span className="small muted">The server introduces itself to AeroStudies with that ID. AeroStudies will send people back to <code>{setup.redirectUri}</code>.</span>
                    <div><button className="btn primary" disabled={busy || !(setup.apiIdSet || setup.clientPreset)} onClick={() => act(() => api.post('/integrations/aerostudies/register'), 'Registered with AeroStudies. Now approve it.')}>Register</button></div></>}
            </div>
            <div className="col" style={{ gap: 6 }}>
              <b>3. Approve it in AeroStudies</b>
              <span className="small muted">You sign in to AeroStudies as a Registrar and allow PTR to read training. You come back here when it is done.</span>
              <div><button className="btn primary" disabled={busy || !c} onClick={approve}>Approve in AeroStudies</button></div>
            </div>
          </div>
          <div className="tiny muted">The binder reads training from AeroStudies. It assigns a course only when a pilot presses Start the course or an admin enrols them, and a course already started is reused. It never creates people in AeroStudies.</div>
        </section>
      )}

      {c?.status === 'connected' && (
        <section className="card col">
          <div className="row between">
            <h2>AeroStudies</h2>
            <div className="row"><StatusPill c={c} /><button className="btn" disabled={busy} onClick={sync}>Sync now</button></div>
          </div>
          <div className="small">Connected since {fmtTime(c.connected_at)} · checks for new training every {setup.syncMinutes && setup.syncMinutes > 1 ? `${setup.syncMinutes} minutes` : 'minute'}, and at once when AeroStudies calls back · last check: {c.last_sync_at ? <>{fmtTime(c.last_sync_at)} {c.last_sync_ok ? <span className="ok-text">worked</span> : <span style={{ color: 'var(--bad)' }}>failed: {c.last_error}</span>}</> : 'not yet'}</div>
          {(waitingCourses > 0 || waitingPeople > 0) && <div className="flash err">Finished courses are waiting for you: {[waitingCourses && `${waitingCourses} course${waitingCourses === 1 ? '' : 's'} to match to a training item`, waitingPeople && `${waitingPeople} ${waitingPeople === 1 ? 'person' : 'people'} to match to a pilot`].filter(Boolean).join(' and ')}.</div>}
          <label className="check" style={{ justifyContent: 'space-between', borderTop: '1px solid var(--soft)', paddingTop: 10 }}>
            <span><b style={{ fontWeight: 500 }}>File finished courses as approved</b>
              <span className="tiny muted" style={{ display: 'block' }}>Off (the usual): each certificate waits in the approval queue, sent in the pilot's name, until someone checks it. On: the AeroStudies certificate is the evidence, so the record goes straight into the binder.</span></span>
            <input type="checkbox" role="switch" checked={c.autoApprove} disabled={busy} onChange={(e) => act(() => api.patch('/integrations/aerostudies/settings', { autoApprove: e.target.checked }), 'Saved.')} />
          </label>
          <label className="check" style={{ justifyContent: 'space-between', borderTop: '1px solid var(--soft)', paddingTop: 10 }}>
            <span><b style={{ fontWeight: 500 }}>Assign the next course automatically</b>
              <span className="tiny muted" style={{ display: 'block' }}>On: when something a pilot holds comes within the renewal window (Admin settings, 90 days) or has expired, the next course in its plan is assigned to them in AeroStudies by itself, once, and shows in their app as started. Each assignment can use an AeroStudies token. A first course is always started by a person. If AeroStudies' own Auto Recurrent has already assigned the course, that one is used.</span></span>
            <input type="checkbox" role="switch" checked={c.autoAssign} disabled={busy} onChange={(e) => act(() => api.patch('/integrations/aerostudies/settings', { autoAssign: e.target.checked }), 'Saved.')} />
          </label>
          {c.tokens && c.tokens.length > 0 && (
            <div className="small" style={{ borderTop: '1px solid var(--soft)', paddingTop: 10 }} data-testid="aero-tokens">
              <b style={{ fontWeight: 500 }}>AeroStudies tokens left</b>{' '}
              {c.tokens.filter((k) => k.total > 0).map((k) => `${k.kind}: ${k.available} of ${k.total}`).join(' · ') || 'none listed'}
              <span className="tiny muted" style={{ display: 'block' }}>As AeroStudies last reported{c.tokens_at ? ` (${fmtTime(c.tokens_at)})` : ''}. Compare before and after an assignment to see what one uses.</span>
            </div>
          )}
          <div className="small" style={{ borderTop: '1px solid var(--soft)', paddingTop: 10 }}>
            <b style={{ fontWeight: 500 }}>Instant updates from AeroStudies</b>{' '}
            {c.last_event_at
              ? <span className="ok-text">working: last call {fmtTime(c.last_event_at)} ({c.events_count} so far)</span>
              : <span className="muted">no call from AeroStudies yet, so new training is picked up at the next check</span>}
            {c.last_event_shape && <details className="how"><summary>What AeroStudies sent</summary>
              <span className="tiny muted">The field names of the last call, never the values. The binder uses nothing from the call: it only checks AeroStudies straight away.</span>
              <code className="tiny" style={{ display: 'block', wordBreak: 'break-all', marginTop: 4 }}>{c.last_event_shape}</code>
            </details>}
          </div>
        </section>
      )}

      {c && courses.length > 0 && <AeroCourses courses={courses} plans={plans} suggestions={suggestions} items={items} busy={busy} run={run} done={(m) => { setFlash(m); d.reload(); }} />}

      {c && people.length > 0 && (
        <section className="card col">
          <h2>People</h2>
          <div className="small muted">Everyone in your AeroStudies account. They are matched to pilots by e-mail (their sign-in or the one in their profile), and the binder reads training only for people matched to a pilot. Choose the pilot for anyone the e-mail did not match. Only people with a binder are in the list: to give an admin or other staff member their own training, use Onboard pilot in the Library with the email they sign in with. They keep their access and get a binder too.</div>
          <table className="list">
            <thead><tr><th>In AeroStudies</th><th>Pilot</th></tr></thead>
            <tbody>{people.map((p) => (
              <tr key={p.lms_user_id}>
                <td>{p.name ?? `User ${p.lms_user_id}`}<div className="tiny muted">{p.email ?? 'no e-mail sent'}</div>{p.waiting > 0 && <div className="tiny warn-text">{p.waiting} finished, waiting for this choice</div>}</td>
                <td><select aria-label={`Pilot for ${p.name ?? p.lms_user_id}`} value={p.pilot_id ?? ''} disabled={busy} onChange={(e) => act(() => api.put(`/integrations/aerostudies/people/${encodeURIComponent(p.lms_user_id)}`, { pilotId: e.target.value ? Number(e.target.value) : null }), 'Saved. Sync now to file anything that was waiting.')} style={{ minHeight: 38 }}>
                  <option value="">{p.pilot_id ? 'Match by e-mail' : 'Not matched'}</option>
                  {pilots.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>{p.matched_by && <div className="tiny muted">{p.matched_by === 'email' ? 'matched by e-mail' : 'chosen by hand'}</div>}</td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      )}

      {c?.status === 'connected' && (
        <section className="card col">
          <h2>Enrolments</h2>
          <div className="small muted">Pilots can start a course themselves from the item in their phone app, for any course matched to a training item above. You can also enrol a pilot here. When they finish, the certificate and exam report come into the approval queue by themselves. A course a pilot has already started is reused, never assigned twice. The pilot must already be in AeroStudies, with the same e-mail or matched to them under People.</div>
          {enrollable.length === 0 ? <div className="small muted">Match a course to a training item above first.</div> : (
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <select aria-label="Pilot to enrol" value={enrolPilot} onChange={(e) => setEnrolPilot(e.target.value)} style={{ minHeight: 38 }}>
                <option value="">Choose a pilot</option>
                {pilots.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
              <select aria-label="Course to enrol in" value={enrolCourse} onChange={(e) => setEnrolCourse(e.target.value)} style={{ minHeight: 38, maxWidth: 360 }}>
                <option value="">Choose a course</option>
                {enrollable.map((k) => <option key={k.module_id} value={k.module_id}>{k.name} ({k.item_ids.map((i) => itemNames.get(i)).join(', ')})</option>)}
              </select>
              <button className="btn primary" disabled={busy || !enrolPilot || !enrolCourse} onClick={async () => {
                const r = await run(() => api.post<{ reused: boolean }>('/integrations/aerostudies/enrolments', { pilotId: Number(enrolPilot), moduleId: enrolCourse }));
                if (r) { d.reload(); setFlash(r.reused ? 'That pilot already has this course open. Nothing new was assigned.' : 'Enrolled. The pilot can start it from the item in their phone app.'); setEnrolPilot(''); setEnrolCourse(''); }
              }}>Enrol</button>
            </div>
          )}
          {enrolments.length > 0 && (
            <table className="list">
              <thead><tr><th>Pilot</th><th>Course</th><th>Progress</th><th>What happened</th><th /></tr></thead>
              <tbody>{enrolments.map((x) => (
                <tr key={x.id}>
                  <td className="small"><button className="btn link small" onClick={() => navigate(`/pilots/${x.pilot_id}`)}>{x.pilot}</button></td>
                  <td className="small">{x.course ?? x.module_id}<div className="tiny muted">{x.item}</div></td>
                  <td className="small">{x.completed_at ? `Finished ${fmt(x.completed_at.slice(0, 10))}` : `${x.percent}%`}{x.checked_at && <div className="tiny muted">checked {fmtTime(x.checked_at)}</div>}</td>
                  <td className="small"><span className={`badge ${ENROLLED[x.state][1]}`}>{ENROLLED[x.state][0]}</span>{x.note && <div className="tiny muted">{x.note}</div>}</td>
                  <td>{x.state === 'enrolled' && <button className="btn small" disabled={busy} onClick={() => act(() => api.del(`/integrations/aerostudies/enrolments/${x.id}`), 'Withdrawn.')}>Withdraw</button>}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </section>
      )}

      {c && (
        <section className="card col">
          <h2>Training from AeroStudies</h2>
          {completions.length === 0 ? <div className="small muted">Nothing yet. Finished and in-progress courses appear here after a sync.</div> : (
            <table className="list">
              <thead><tr><th>Course</th><th>Person</th><th>Progress</th><th>What happened</th><th /></tr></thead>
              <tbody>{completions.map((x) => (
                <tr key={x.id}>
                  <td className="small">{x.course ?? x.module_id}</td>
                  <td className="small">{x.pilot_id ? <button className="btn link small" onClick={() => navigate(`/pilots/${x.pilot_id}`)}>{x.pilot}</button> : x.person ?? x.email ?? '—'}{x.pilot && x.person && x.person !== x.pilot && <div className="tiny muted">{x.person}</div>}</td>
                  <td className="small">{x.completed_at ? `Finished ${fmt(x.completed_at.slice(0, 10))}` : `${x.percent ?? 0}%`}</td>
                  <td className="small"><span className={`badge ${STATE[x.state]?.[1] ?? ''}`}>{STATE[x.state]?.[0] ?? x.state}</span>{x.note && <div className="tiny muted">{x.note}</div>}</td>
                  <td>{['waiting_course', 'waiting_person', 'failed'].includes(x.state) && <button className="btn small" disabled={busy} onClick={() => act(() => api.post(`/integrations/aerostudies/completions/${x.id}/skip`, { skip: true }), 'Left out.')}>Leave out</button>}
                    {x.state === 'skipped' && <button className="btn small" disabled={busy} onClick={() => act(() => api.post(`/integrations/aerostudies/completions/${x.id}/skip`, { skip: false }), 'Put back. Sync now to file it.')}>Put back</button>}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </section>
      )}

      {c && (
        <section className="card col">
          <details>
            <summary className="small">Technical details (for IT or AeroStudies support)</summary>
            <div className="small col" style={{ gap: 6, marginTop: 8 }}>
              <div>AeroStudies address: <code>{setup.baseUrl}</code></div>
              <div>Return address registered with AeroStudies: <code>{setup.redirectUri}</code></div>
              {Object.keys(setup.found).length === 0 ? <div className="muted">No API calls answered yet since the server started.</div>
                : Object.entries(setup.found).map(([k, v]) => <div key={k}>{k}: <code>{v}</code>{setup.said?.[k] && <div className="tiny muted" style={{ overflowWrap: 'anywhere' }}>AeroStudies said: {setup.said[k]}</div>}{setup.shapes[k] && <div className="tiny muted" style={{ overflowWrap: 'anywhere' }}>Answer fields: {setup.shapes[k]}</div>}</div>)}
              {Object.entries(setup.said ?? {}).filter(([k]) => !setup.found[k]).map(([k, v]) => <div key={k}>{k}: <span className="tiny muted" style={{ overflowWrap: 'anywhere' }}>AeroStudies said: {v}</span></div>)}
            </div>
          </details>
          <div className="row between" style={{ borderTop: '1px solid var(--soft)', paddingTop: 12 }}>
            <span className="small muted">Disconnecting forgets the keys. Everything already filed stays in the binders.</span>
            {!confirmOff ? <button className="btn danger" disabled={busy} onClick={() => setConfirmOff(true)}>Disconnect AeroStudies</button>
              : <div className="row"><button className="btn danger" disabled={busy} onClick={async () => { await act(() => api.del('/integrations/aerostudies'), 'AeroStudies is disconnected.'); setConfirmOff(false); }}>Yes, disconnect</button><button className="btn" onClick={() => setConfirmOff(false)}>Cancel</button></div>}
          </div>
        </section>
      )}
    </>
  );
}

function StatusPill({ c }: { c: Connection }) {
  const [label, cls] = c.status === 'connected' ? ['Connected', 'b-current'] : c.status === 'registered' ? ['Waiting for approval', 'b-pending'] : ['Needs approval again', 'b-expired'];
  return <span className={`badge ${cls}`}>{label}</span>;
}
