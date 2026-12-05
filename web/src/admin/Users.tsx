import { useState } from 'react';
import { api, type Me } from '../api';
import { fmtTime, Flash, Loading, Modal, ROLE_LABEL, useAction, useLoad } from '../ui';

interface User { id: number; email: string; name: string; role: string; fleet: string | null; status: string; totp_enabled: number; access_expires_at: string | null; last_login_at: string | null; invite_expires_at: string | null; has_password: number; microsoft: number; pilot_id: number | null }
const ROLES = ['admin', 'chief_pilot', 'training_captain', 'pilot', 'auditor'];
const FLEETS = ['BE20', 'C550', 'C208B'];
const STATUS: Record<string, string> = { active: 'b-current', locked: 'b-expired', invited: 'b-pending', disabled: 'b-on_file' };

/** Who can sign in, with what role, and controls to lock, reset and sign people out. */
export function Users({ me }: { me: Me }) {
  const u = useLoad(() => api.get<User[]>('/users'));
  const [flash, setFlash] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [q, setQ] = useState('');
  const [role, setRole] = useState('');
  const { busy, err, run } = useAction();
  if (!u.data) return <Loading error={u.error} />;
  const act = async (label: string, f: () => Promise<any>) => { const r = await run(f); if (r) { setFlash(r.link ? `${label} ${r.why ?? 'It was not emailed'}, so send this link yourself: ${r.link}` : r.emailed ? `${label} Emailed to them.` : label); u.reload(); } };
  const list = u.data.filter((x) => (!q || `${x.name} ${x.email}`.toLowerCase().includes(q.toLowerCase())) && (!role || x.role === role));
  return (
    <>
      <div className="row between"><div><h1>Users and access</h1><div className="muted small">Pilots get accounts when onboarded. Changing someone's role or turning them off signs them out everywhere at once.</div></div>
        <button className="btn primary" onClick={() => setInviting(true)}>Invite staff or auditor</button></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <section className="card row">
        <label className="field grow"><span className="small">Search</span><input type="search" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <label className="field"><span className="small">Role</span><select value={role} onChange={(e) => setRole(e.target.value)}><option value="">All roles</option>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></label>
      </section>
      <section className="card" style={{ overflowX: 'auto' }}>
        <table className="list users">
          <thead><tr><th>Person</th><th>Role</th><th>Status</th><th>Two-step</th><th>Last sign-in</th><th /></tr></thead>
          <tbody>{list.map((x) => (
            <tr key={x.id}>
              <td><b>{x.name}</b><div className="tiny muted">{x.email}{x.microsoft ? ' · Microsoft account linked' : ''}</div></td>
              <td>
                <div className="cell-row">
                {x.id === me.id || x.role === 'pilot' ? <span>{ROLE_LABEL[x.role]}{x.role === 'training_captain' && x.fleet ? ` · ${x.fleet}` : ''}</span> : (
                <select className="cell-select" aria-label={`Role for ${x.name}`} value={x.role} disabled={busy} onChange={(e) => {
                  const r = e.target.value;
                  if (r === 'training_captain') return act(`${x.name} is now a training captain (BE20). Change the fleet if needed.`, () => api.patch(`/users/${x.id}`, { role: r, fleet: x.fleet ?? 'BE20' }));
                  if (r === 'auditor') return setFlash('Invite auditors with an end date instead.');
                  act(`${x.name} is now ${ROLE_LABEL[r]}.`, () => api.patch(`/users/${x.id}`, { role: r }));
                }}>{ROLES.map((r) => <option key={r} value={r} disabled={r === 'pilot'}>{ROLE_LABEL[r]}</option>)}</select>
                )}
                {x.role === 'training_captain' && x.id !== me.id && <select className="cell-select" aria-label="Fleet" value={x.fleet ?? ''} onChange={(e) => act('Fleet changed.', () => api.patch(`/users/${x.id}`, { fleet: e.target.value }))}>{FLEETS.map((f) => <option key={f}>{f}</option>)}</select>}
                </div>
                {x.access_expires_at && <div className="tiny muted">Access ends {fmtTime(x.access_expires_at)}</div>}
              </td>
              <td><span className={`badge ${STATUS[x.status] ?? ''}`}>{x.status}</span><InviteState u={x} /></td>
              <td className="small">{x.totp_enabled ? 'On' : 'Off'}</td>
              <td className="small">{fmtTime(x.last_login_at)}</td>
              <td className="actions"><div>
                {x.status === 'locked' && <button className="btn small" onClick={() => act(`${x.name} unlocked.`, () => api.post(`/users/${x.id}/unlock`))}>Unlock</button>}
                {x.id !== me.id && x.status !== 'disabled' && x.role !== 'pilot' && <button className="btn small" onClick={() => act(`${x.name} turned off and signed out.`, () => api.patch(`/users/${x.id}`, { status: 'disabled' }))}>Turn off</button>}
                {x.status === 'disabled' && x.role !== 'pilot' && <button className="btn small" onClick={() => act(`${x.name} turned back on.`, () => api.patch(`/users/${x.id}`, { status: 'active' }))}>Turn on</button>}
                <button className="btn small" onClick={() => act(x.status === 'invited' ? `New invite link issued for ${x.name}.` : `Password reset link issued for ${x.name}.`, () => api.post(`/users/${x.id}/reset-password`))}>{x.status === 'invited' ? 'Send invite again' : 'Reset password'}</button>
                {!!x.totp_enabled && <button className="btn small" onClick={() => act(`Two-step reset for ${x.name}. They set it up again at next sign-in.`, () => api.post(`/users/${x.id}/reset-two-step`))}>Reset two-step</button>}
                <button className="btn small" onClick={() => act(`${x.name} signed out of every device.`, () => api.post(`/users/${x.id}/sign-out-everywhere`))} title="Sign them out of every phone and computer">Sign out</button>
              </div></td>
            </tr>
          ))}</tbody>
        </table>
      </section>
      {inviting && <Invite onClose={() => setInviting(false)} onDone={(m) => { setInviting(false); setFlash(m); u.reload(); }} />}
    </>
  );
}

function Invite({ onClose, onDone }: { onClose: () => void; onDone: (m: string) => void }) {
  const [b, setB] = useState({ name: '', email: '', role: 'chief_pilot', fleet: 'BE20', accessExpiresAt: '' });
  const { busy, err, run } = useAction();
  async function go() {
    const r = await run(() => api.post<{ emailed: boolean; link?: string; why?: string }>('/users', { name: b.name, email: b.email, role: b.role, fleet: b.role === 'training_captain' ? b.fleet : null, accessExpiresAt: b.role === 'auditor' ? b.accessExpiresAt : null }));
    if (r) onDone(r.emailed ? `Invite emailed to ${b.email}. The link works once and expires in 7 days.` : `Invite created. ${r.why ?? 'It was not emailed'}, so send this link yourself: ${r.link}`);
  }
  return (
    <Modal title="Invite someone" onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      <label className="field"><span>Name</span><input value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></label>
      <label className="field"><span>Email</span><input type="email" value={b.email} onChange={(e) => setB({ ...b, email: e.target.value })} /></label>
      <label className="field"><span>Role</span><select value={b.role} onChange={(e) => setB({ ...b, role: e.target.value })}>{ROLES.filter((r) => r !== 'pilot').map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></label>
      {b.role === 'training_captain' && <label className="field"><span>Fleet</span><select value={b.fleet} onChange={(e) => setB({ ...b, fleet: e.target.value })}>{FLEETS.map((f) => <option key={f}>{f}</option>)}</select></label>}
      {b.role === 'auditor' && <label className="field"><span>Access ends</span><input type="date" value={b.accessExpiresAt} onChange={(e) => setB({ ...b, accessExpiresAt: e.target.value })} /></label>}
      <p className="small muted" style={{ margin: 0 }}>Pilots are added from the Library with Onboard pilot, so their binder is made at the same time.</p>
      <div className="row"><button className="btn primary" disabled={busy || !b.name || !b.email || (b.role === 'auditor' && !b.accessExpiresAt)} onClick={go}>Send invite</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}

/** Whether the invite was taken up: waiting (until when), expired, or accepted and not yet signed in. */
function InviteState({ u }: { u: User }) {
  if (u.status === 'invited') {
    const expired = !u.invite_expires_at || u.invite_expires_at < new Date().toISOString();
    return <div className={`tiny ${expired ? 'warn-text' : 'muted'}`} data-testid="invite-state">{expired ? 'Invite expired: send it again' : `Invite not accepted yet · link works until ${fmtTime(u.invite_expires_at)}`}</div>;
  }
  if (u.status === 'active' && !u.last_login_at) return <div className="tiny muted" data-testid="invite-state">{u.has_password || u.microsoft ? 'Invite accepted · not signed in yet' : 'Not signed in yet'}</div>;
  if (u.status === 'active') return <div className="tiny muted" data-testid="invite-state">Invite accepted</div>;
  return null;
}
