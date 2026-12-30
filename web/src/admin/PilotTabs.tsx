import { Fragment, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, fmtDay, fmtTime, Loading, useAction, useLoad } from '../ui';
import { DueBadge, type Assigned } from './Courses';
import { SignInState, type User } from './Users';

// Tabs on a pilot's binder page that show one pilot's part of a page that otherwise lists everyone,
// so nobody has to leave Binders for one pilot.

/** Online courses: what this pilot has from AeroStudies, and a way to give them one. */
export function PilotCourses({ pilotId }: { pilotId: number }) {
  const d = useLoad(() => api.get<{ connected: boolean; assigned: Assigned[] }>('/integrations/aerostudies/assignments'));
  if (!d.data) return <Loading error={d.error} />;
  const mine = d.data.assigned.filter((a) => a.pilotId === pilotId);
  return (
    <section className="card" aria-label="Online courses">
      <div className="bd-items-head"><h2>Online courses</h2>
        {d.data.connected && <button className="btn" onClick={() => navigate(`/courses?assign=1&pilots=${pilotId}`)}>Assign an online course</button>}
      </div>
      {mine.length === 0 ? <p className="muted">{d.data.connected ? 'None assigned.' : 'AeroStudies is not connected.'}</p> : (
        <table className="list bd-table bd-stack"><thead><tr><th>Course</th><th>Done</th><th>Deadline</th><th /></tr></thead>
          <tbody>{mine.map((a) => (
            <tr key={a.id}><td><b>{a.course}</b>{a.course.toLowerCase().includes(a.item.toLowerCase()) ? null : <div className="tiny muted">{a.item}</div>}</td>
              <td data-l="Done">{a.status === 'finished' ? fmt(a.finishedOn) : `${a.percent}%`}</td><td data-l="Deadline">{a.dueOn ? fmt(a.dueOn) : '—'}</td><td><DueBadge a={a} /></td></tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}

type LinkResult = { emailed?: boolean; link?: string; why?: string };

/** Sign-in and access: their account, without going to Users and access. */
export function SignInAccess({ pilotId, name }: { pilotId: number; name: string }) {
  const users = useLoad(() => api.get<User[]>('/users'));
  const [msg, setMsg] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  if (!users.data) return <Loading error={users.error} />;
  const u = users.data.find((x) => x.pilot_id === pilotId);
  if (!u) return <section className="card"><h2>Sign-in and access</h2><p className="muted small">{name} has no sign-in.</p></section>;
  const act = async (label: string, f: () => Promise<LinkResult>) => {
    const r = await run(f);
    if (r) { setMsg(r.link ? `${label} It was not emailed (${r.why ?? 'email is off'}), so send this link yourself: ${r.link}` : r.emailed ? `${label} It was emailed.` : label); users.reload(); }
  };
  return (
    <section className="card" aria-label="Sign-in and access">
      <div className="bd-items-head"><h2>Sign-in and access</h2></div>
      <dl className="facts">
        <dt>Email</dt><dd>{u.email}</dd>
        <dt>Last sign-in</dt><dd><SignInState u={u} /></dd>
      </dl>
      {msg && <div className="flash ok" role="status" style={{ wordBreak: 'break-word' }}>{msg}</div>}
      {err && <div className="flash err">{err}</div>}
      <div className="row" style={{ gap: 8, marginTop: 8 }}>
        {/* An account that is turned off (archived) has nothing to reset or sign out of. */}
        {u.status !== 'disabled' && <>
        <button className="btn" disabled={busy} onClick={() => act(u.status === 'invited' ? 'New invite link made.' : 'Password reset link made.', () => api.post(`/users/${u.id}/reset-password`))}>{u.status === 'invited' ? 'Send invite again' : 'Reset password'}</button>
        <button className="btn" disabled={busy} onClick={() => act('Signed out of every device.', () => api.post(`/users/${u.id}/sign-out-everywhere`))}>Sign out everywhere</button></>}
        <button className="btn link" onClick={() => navigate('/users')}>More in Users and access</button>
      </div>
    </section>
  );
}

interface Entry { id: number; at: string; actor_label: string; action: string; text?: string; details?: string[] }

const day = (at?: string) => (at ? fmtDay(at) : '');

/** History: the audit log for this pilot only. */
export function PilotHistory({ pilotId }: { pilotId: number }) {
  const r = useLoad(() => api.get<Entry[]>(`/audit?pilotId=${pilotId}&limit=200`), [pilotId]);
  if (!r.data) return <Loading error={r.error} />;
  return (
    <section className="card" aria-label="History">
      <div className="bd-items-head"><h2>History</h2></div>
      {r.data.length === 0 ? <p className="muted">Nothing yet.</p> : (
        <table className="list bd-table bd-log"><tbody>{r.data.map((e, i) => (
            <Fragment key={e.id}>
            {day(e.at) !== day(r.data![i - 1]?.at) && <tr className="bd-day"><th colSpan={2}>{day(e.at)}</th></tr>}
            <tr><td className="small muted" title={fmtTime(e.at)}>{new Date(e.at).toLocaleTimeString('en-CA', { timeStyle: 'short' })}</td>
              <td>{e.text ?? `${e.actor_label}: ${e.action}`}{e.details?.length ? <details className="how"><summary>Details</summary><ul className="tiny muted" style={{ margin: '4px 0', paddingLeft: 18 }}>{e.details.map((l, i) => <li key={i}>{l}</li>)}</ul></details> : null}</td></tr>
            </Fragment>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}
