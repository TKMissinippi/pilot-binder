import { useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, fmtTime, Loading, useAction, useLoad } from '../ui';
import { DueBadge, type Assigned } from './Courses';
import { SignInState, type User } from './Users';

// Tabs on a pilot's binder page that show one pilot's part of a page that otherwise lists everyone,
// so nobody has to leave the Library for one pilot.

/** Online courses: what this pilot has from AeroStudies, and a way to give them one. */
export function PilotCourses({ pilotId }: { pilotId: number }) {
  const d = useLoad(() => api.get<{ connected: boolean; assigned: Assigned[] }>('/integrations/aerostudies/assignments'));
  if (!d.data) return <Loading error={d.error} />;
  const mine = d.data.assigned.filter((a) => a.pilotId === pilotId);
  return (
    <section className="card" aria-label="Online courses">
      <div className="row between"><h2>Online courses</h2>
        {d.data.connected && <button className="btn" onClick={() => navigate(`/courses?assign=1&pilots=${pilotId}`)}>Assign an online course</button>}
      </div>
      {!d.data.connected && <p className="muted small">AeroStudies isn't connected</p>}
      {mine.length === 0 ? <p className="muted small">Nothing assigned</p> : (
        <table className="list"><thead><tr><th>Course</th><th>Done</th><th>Deadline</th><th /></tr></thead>
          <tbody>{mine.map((a) => (
            <tr key={a.id}><td><b>{a.course}</b>{a.course.toLowerCase().includes(a.item.toLowerCase()) ? null : <div className="tiny muted">{a.item}</div>}</td>
              <td>{a.status === 'finished' ? fmt(a.finishedOn) : `${a.percent}%`}</td><td>{a.dueOn ? fmt(a.dueOn) : ''}</td><td><DueBadge a={a} /></td></tr>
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
    if (r) { setMsg(r.link ? `${label} Not emailed (${r.why ?? 'email is off'}). Send this link yourself: ${r.link}` : r.emailed ? `${label} Emailed.` : label); users.reload(); }
  };
  return (
    <section className="card" aria-label="Sign-in and access">
      <h2>Sign-in and access</h2>
      <dl className="facts">
        <dt>Email</dt><dd>{u.email}</dd>
        <dt>Last sign-in</dt><dd><SignInState u={u} /></dd>
      </dl>
      {msg && <div className="flash ok" role="status" style={{ wordBreak: 'break-word' }}>{msg}</div>}
      {err && <div className="flash err">{err}</div>}
      <div className="row" style={{ gap: 8, marginTop: 8 }}>
        <button className="btn" disabled={busy} onClick={() => act(u.status === 'invited' ? 'New invite link sent.' : 'Password reset link sent.', () => api.post(`/users/${u.id}/reset-password`))}>{u.status === 'invited' ? 'Send invite again' : 'Reset password'}</button>
        <button className="btn" disabled={busy} onClick={() => act('Signed out of every device.', () => api.post(`/users/${u.id}/sign-out-everywhere`))}>Sign out everywhere</button>
        <button className="btn link" onClick={() => navigate('/users')}>More in Users and access</button>
      </div>
    </section>
  );
}

interface Entry { id: number; at: string; actor_label: string; action: string; text?: string; details?: string[] }

/** History: the audit log for this pilot only. */
export function PilotHistory({ pilotId }: { pilotId: number }) {
  const r = useLoad(() => api.get<Entry[]>(`/audit?pilotId=${pilotId}&limit=200`), [pilotId]);
  if (!r.data) return <Loading error={r.error} />;
  return (
    <section className="card" aria-label="History">
      <h2>History</h2>
      {r.data.length === 0 ? <p className="muted small">Nothing yet</p> : (
        <table className="list"><thead><tr><th>When</th><th>What happened</th></tr></thead>
          <tbody>{r.data.map((e) => (
            <tr key={e.id}><td className="small" style={{ whiteSpace: 'nowrap' }}>{fmtTime(e.at)}</td>
              <td>{e.text ?? `${e.actor_label}: ${e.action}`}{e.details?.length ? <details className="how"><summary>Details</summary><ul className="tiny muted" style={{ margin: '4px 0', paddingLeft: 18 }}>{e.details.map((l, i) => <li key={i}>{l}</li>)}</ul></details> : null}</td></tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}
