import { useState, type ReactNode } from 'react';
import { api, type Me, type Role } from '../api';
import { navigate } from '../router';
import { fmt as fmtDate, fmtTime, Flash, Loading, ROLE_LABEL, useAction, useLoad } from '../ui';
import { RemoveModal } from './Remove';
import { Ico, initials, Panel, Search, useUnsaved } from './adminKit';

export interface User {
  id: number; email: string; name: string; role: Role; roles: Role[]; fleets: string[]; positions: string[]; status: string; totp_enabled: number;
  access_expires_at: string | null; last_login_at: string | null; invite_expires_at: string | null; has_password: number; microsoft: number; pilot_id: number | null; pilot_offboarded?: number;
}
type LinkResult = { emailed?: boolean; link?: string; why?: string };
/** Access that is given here, in the order it is offered. Staff (own binder) comes with a binder; auditors are invited. */
const STAFF: Role[] = ['training_captain', 'chief_pilot', 'admin'];
const FILTERS: Role[] = ['admin', 'chief_pilot', 'training_captain', 'auditor', 'pilot'];
const list = (x: string[]) => (x.length <= 1 ? x.join('') : `${x.slice(0, -1).join(', ')} or ${x[x.length - 1]}`);

/** The level a role has for an Access levels rule (security/levels.ts), as the Access levels page shows it. */
export type LevelOf = (role: Role, key: string) => string | undefined;

/** What someone holding this access can and cannot do, in plain words: the same rules the server enforces
 *  (server/src/security/permissions.ts and the Access levels page), shown before the change is saved. Until the
 *  Access levels have loaded, the defaults are assumed. */
export function accessSummary(roles: Role[], fleets: string[], levelOf: LevelOf = () => undefined): { can: string[]; cannot: string[] } {
  const has = (r: Role) => roles.includes(r);
  const can: string[] = []; const cannot: string[] = [];
  if (has('auditor')) return { can: ['Read every binder · Audit packs · Until the end date'], cannot: ['Change anything', 'Personal details'] };
  // Approving without a second person: admin access approves its own entries and records about the admin unless
  // the Access levels say otherwise; a chief pilot may be set to approve their own entries; nobody else may.
  const ownEntries = (has('admin') && (levelOf('admin', 'approveOwn') ?? 'yes') === 'yes') || (has('chief_pilot') && (levelOf('chief_pilot', 'approveOwn') ?? 'no') === 'yes');
  const aboutSelf = has('admin') && (levelOf('admin', 'approveSelf') ?? 'yes') === 'yes';
  if (has('admin')) can.push('Everything');
  else if (has('chief_pilot')) {
    can.push('Every binder, personal documents too', "Enter records · Approve other people's");
    cannot.push('Users, settings, tags, training rules');
  }
  if (has('training_captain')) {
    const on = fleets.length ? `the ${list(fleets)}` : 'the aircraft you choose';
    if (has('admin') || has('chief_pilot')) can.push(`Training captain reminders and check forms for ${on}`);
    else {
      can.push(`Training and checks for pilots flying ${on}`, "Sign their check forms · Approve other people's entries");
      cannot.push("Open anyone else's medical, passport or personal documents", 'Pilots on other aircraft');
    }
  }
  if (has('pilot')) {
    can.push('Own binder · Send documents');
    if (!has('admin') && !has('chief_pilot')) {
      if (!has('training_captain')) cannot.push('Other binders');
      cannot.push('Office-filed documents');
    }
  }
  if (ownEntries && aboutSelf) can.push('Approve what they entered or sent in themselves (marked in the audit pack)');
  else if (ownEntries) can.push('Approve own entries (marked in the audit pack)');
  if (!ownEntries && !aboutSelf) cannot.push('Approve own records or entries');
  else if (!ownEntries) cannot.push('Approve own entries');
  else if (!aboutSelf) cannot.push('Approve own records');
  return { can, cannot };
}

/** One chip per kind of access, with the aircraft on a training captain's. */
function AccessChips({ u }: { u: User }) {
  return (
    <div className="access-tags">
      {[...u.roles].sort((a, b) => Number(b === 'pilot') - Number(a === 'pilot')).map((r) => (r === 'training_captain' && u.fleets.length
        ? u.fleets.map((f) => <span key={r + f} className={`access-tag ${r}`}>{ROLE_LABEL[r]} · {f}</span>)
        : <span key={r} className={`access-tag ${r}`}>{ROLE_LABEL[r]}{r === 'auditor' && u.access_expires_at ? ` · until ${fmtDate(u.access_expires_at.slice(0, 10))}` : ''}</span>))}
      {u.positions.length > 0 && <span className="tiny muted">{u.positions.join(', ')}</span>}
    </div>
  );
}

/** Who can sign in and what each person may see. Tap a person to change their access or manage their sign-in. */
export function Users({ me }: { me: Me }) {
  const u = useLoad(() => api.get<User[]>('/users'));
  const opts = useLoad(() => api.get<{ fleets: string[] }>('/users/access-options'));
  const [flash, setFlash] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  // Who can do what links here with ?person=<id> to open that person straight away.
  const [open, setOpen] = useState<number | null>(() => Number(new URLSearchParams(location.search).get('person')) || null);
  const [q, setQ] = useState('');
  const [role, setRole] = useState<Role | ''>('');
  if (!u.data || !opts.data) return <Loading error={u.error ?? opts.error} />;
  const shown = u.data.filter((x) => (!q || `${x.name} ${x.email}`.toLowerCase().includes(q.toLowerCase())) && (!role || x.roles.includes(role)));
  const editing = u.data.find((x) => x.id === open);
  return (
    <>
      <div className="row between"><h1>Users and access</h1>
        <button className="btn primary" onClick={() => setInviting(true)}>Invite staff or auditor</button></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      <section className="card adm-card">
        <div className="adm-bar">
          <Search label="Search people" value={q} onChange={setQ} />
          <div className="chips" role="group" aria-label="Show">
            <button type="button" className={`chip ${role === '' ? 'on' : ''}`} aria-pressed={role === ''} onClick={() => setRole('')}>Everyone · {u.data.length}</button>
            {FILTERS.map((r) => { const n = u.data!.filter((x) => x.roles.includes(r)).length; return n > 0 && (
              <button type="button" key={r} className={`chip ${role === r ? 'on' : ''}`} aria-pressed={role === r} onClick={() => setRole(role === r ? '' : r)}>{ROLE_LABEL[r]} · {n}</button>); })}
          </div>
        </div>
        <table className="adm-table adm-users">
          <thead><tr><th>Person</th><th>Access</th><th>Last sign-in</th><th /></tr></thead>
          <tbody>{shown.map((x) => (
            <tr key={x.id} className="click" onClick={() => setOpen(x.id)}>
              <td><div className="adm-who"><span className="avatar" aria-hidden="true">{initials(x.name)}</span><div><b>{x.name}</b>{x.id === me.id && <span className="muted"> (you)</span>}<span className="sub">{x.email}{x.microsoft ? ' · Microsoft' : ''}</span></div></div></td>
              <td><AccessChips u={x} /></td>
              <td className="small"><SignInState u={x} /></td>
              <td className="end"><button className="adm-quiet icon" aria-label={`Change ${x.name}`} onClick={(e) => { e.stopPropagation(); setOpen(x.id); }}><span className="adm-go"><Ico d="right" /></span></button></td>
            </tr>
          ))}</tbody>
        </table>
        {!shown.length && <div className="adm-empty">Nobody matches.</div>}
      </section>
      {inviting && <Invite fleets={opts.data.fleets} onClose={() => setInviting(false)} onDone={(m) => { setInviting(false); setFlash(m); u.reload(); }} />}
      {editing && <Person key={editing.id} u={editing} me={me} fleets={opts.data.fleets} onClose={() => setOpen(null)}
        onDone={(m) => { setFlash(m); u.reload(); setOpen(null); }} />}
    </>
  );
}

const ABOUT: Partial<Record<Role, string>> = {
  pilot: 'Comes with their binder', training_captain: 'Training and checks on their aircraft', chief_pilot: 'Every binder, approvals', admin: 'Everything, settings included',
};

function CanCannot({ can, cannot }: { can: string[]; cannot: string[] }) {
  // Several things said in one line are a line each here.
  const lines = (xs: string[]) => xs.flatMap((x) => x.split(' · '));
  return (
    <div className="adm-can">
      <div data-testid="access-can"><h3>Can</h3><ul>{lines(can).map((x) => <li key={x}><Ico d="check" size={16} /><span>{x}</span></li>)}</ul></div>
      {cannot.length > 0 && <div className="no" data-testid="access-cannot"><h3>Cannot</h3><ul>{lines(cannot).map((x) => <li key={x}><Ico d="cross" size={16} /><span>{x}</span></li>)}</ul></div>}
    </div>
  );
}

/** The access given here, a line each, the aircraft for a training captain, and what it adds up to. */
function AccessPicker({ roles, fleets, allFleets, hasBinder, lockAdmin, onChange }: {
  roles: Role[]; fleets: string[]; allFleets: string[]; hasBinder: boolean; lockAdmin?: boolean; onChange: (roles: Role[], fleets: string[]) => void;
}) {
  const toggle = (r: Role) => onChange(roles.includes(r) ? roles.filter((x) => x !== r) : [...roles, r], fleets);
  const toggleFleet = (f: string) => onChange(roles, fleets.includes(f) ? fleets.filter((x) => x !== f) : [...fleets, f]);
  const tc = roles.includes('training_captain');
  // The Access levels decide whether this access approves its own entries and records about itself.
  const lv = useLoad(() => api.get<{ rules: { key: string; byRole: Record<Role, { value: string }> }[] }>('/access-levels'));
  const levelOf: LevelOf = (role, key) => lv.data?.rules.find((r) => r.key === key)?.byRole[role]?.value;
  const sum = accessSummary(hasBinder ? [...roles, 'pilot'] : roles, tc ? fleets : [], levelOf);
  const pick = (r: Role, on: boolean, off?: string) => (
    <button type="button" key={r} className="adm-pick" aria-label={ROLE_LABEL[r]} aria-pressed={on} disabled={!!off} title={off} onClick={() => toggle(r)}>
      <i aria-hidden="true"><Ico d="check" size={15} /></i><span><b>{ROLE_LABEL[r]}</b><small>{off ?? ABOUT[r]}</small></span></button>
  );
  return (
    <>
      <div className="adm-picks" role="group" aria-label="Access">
        {hasBinder && pick('pilot', true, ABOUT.pilot)}
        {STAFF.map((r) => (
          <div key={r}>
            {pick(r, roles.includes(r), r === 'admin' && lockAdmin ? "You can't remove your own" : undefined)}
            {r === 'training_captain' && tc && (
              <div className="adm-pick-more">
                <div className="chips" role="group" aria-label="Aircraft">
                  {allFleets.map((f) => <button type="button" key={f} className={`chip ${fleets.includes(f) ? 'on' : ''}`} aria-pressed={fleets.includes(f)} onClick={() => toggleFleet(f)}>{f}</button>)}
                </div>
                {!fleets.length && <div className="small warn-text">Choose at least one aircraft</div>}
              </div>
            )}
          </div>
        ))}
      </div>
      {(roles.length > 0 || hasBinder) && <CanCannot {...sum} />}
    </>
  );
}

/** One person: their access, and their sign-in (reset, unlock, turn off, sign out). */
function Person({ u, me, fleets, onClose, onDone }: { u: User; me: Me; fleets: string[]; onClose: () => void; onDone: (msg: string) => void }) {
  const hasBinder = u.pilot_id != null;
  const auditor = u.roles.includes('auditor');
  const self = u.id === me.id;
  const [removing, setRemoving] = useState(false);
  const archived = hasBinder ? !!u.pilot_offboarded : u.status === 'disabled';
  const held = u.roles.filter((r) => r !== 'pilot');
  const [roles, setRoles] = useState<Role[]>(held);
  const [picked, setPicked] = useState<string[]>(u.fleets);
  const [ends, setEnds] = useState(u.access_expires_at?.slice(0, 10) ?? '');
  const [newEmail, setNewEmail] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  const first = u.name.trim().split(/\s+/)[0];
  const tc = roles.includes('training_captain');
  const key = (r: Role[], f: string[]) => `${[...r].sort().join()}|${r.includes('training_captain') ? [...f].sort().join() : ''}`;
  const changed = key(roles, picked) !== key(held, u.fleets);
  const valid = (roles.length > 0 || hasBinder) && (!tc || picked.length > 0);
  // A chip change counts only once saved. Closing the panel, or using a sign-in button below (each closes it), with a
  // change not yet saved used to drop the change without a word: Admin looked taken off but was still there.
  const [leaving, setLeaving] = useState(false);
  const close = () => (changed ? setLeaving(true) : onClose());
  // Every action closes the panel, so what happened (and a link to pass on, if it was not emailed) is in plain view.
  const act = async (label: string, f: () => Promise<LinkResult>) => {
    const r = await run(f);
    if (r) onDone(r.link ? `${label} ${r.why ?? 'It was not emailed'}, so send this link yourself: ${r.link}` : r.emailed ? `${label} Emailed to them.` : label);
  };
  useUnsaved(changed);
  const line = (text: ReactNode, sub: ReactNode, button: ReactNode) => <div className="adm-line"><span>{text}{sub && <span className="sub">{sub}</span>}</span>{button}</div>;
  const off = busy || changed;
  const saveText = self ? 'Save access' : `Save and sign ${first} out`;
  return (
    <>
      <Panel title={u.name} onClose={close} lead={<span className="avatar" aria-hidden="true">{initials(u.name)}</span>}
        sub={<>{u.email}{u.positions.length > 0 && ` · ${u.positions.join(', ')}`}{hasBinder && <> · <button className="btn link small" onClick={() => navigate(`/pilots/${u.pilot_id}`)}>Open binder</button></>}</>}
        foot={auditor ? undefined : <>
          <button className="btn primary" disabled={busy || !changed || !valid}
            onClick={() => act(`${u.name}'s access changed.${self ? '' : ` ${first} was signed out and signs in again with the new access.`}`, () => api.patch(`/users/${u.id}`, { roles, fleets: tc ? picked : [] }))}>{saveText}</button>
          <button className="btn" onClick={onClose}>Cancel</button>
          {changed && <span className="small warn-text" data-testid="access-unsaved">Not saved</span>}
        </>}>
        {err && <div className="flash err">{err}</div>}
        {leaving && (
          <div className="flash warn" role="alert">
            <span>{first}'s access change is not saved.</span>
            <span className="row" style={{ gap: 6 }}>
              <button className="btn small" onClick={() => setLeaving(false)}>Keep editing</button>
              <button className="btn small" onClick={onClose}>Close without saving</button>
            </span>
          </div>
        )}
        <section className="adm-part">
          <h3>Access</h3>
          {auditor ? (
            <>
              <div className="row" style={{ alignItems: 'flex-end' }}>
                <label className="field"><span>Read-only until</span><input type="date" value={ends} onChange={(e) => setEnds(e.target.value)} /></label>
                <button className="btn primary" disabled={busy || !ends || ends === u.access_expires_at?.slice(0, 10)} onClick={() => act(`${u.name}'s access now ends ${fmtDate(ends)}.`, () => api.patch(`/users/${u.id}`, { accessExpiresAt: ends }))}>Save end date</button>
              </div>
              <CanCannot {...accessSummary(['auditor'], [])} />
            </>
          ) : <AccessPicker roles={roles} fleets={picked} allFleets={fleets} hasBinder={hasBinder} lockAdmin={self} onChange={(r, f) => { setRoles(r); setPicked(f); }} />}
        </section>
        <section className="adm-part">
          <h3>Sign-in</h3>
          <div className="adm-lines">
            {line(<SignInState u={u} />, null, u.status === 'locked' ? <button className="adm-quiet" disabled={off} onClick={() => act(`${u.name} unlocked.`, () => api.post(`/users/${u.id}/unlock`))}>Unlock</button>
              : u.status === 'disabled' && !hasBinder ? <button className="adm-quiet" disabled={off} onClick={() => act(`${u.name} turned back on.`, () => api.patch(`/users/${u.id}`, { status: 'active' }))}>Turn on</button> : null)}
            {newEmail === null ? line('Email', u.email, <button className="adm-quiet" disabled={off} onClick={() => setNewEmail(u.email)}>Change email</button>) : (
              <div className="adm-line">
                <label className="field"><span>New sign-in email</span><input type="email" autoFocus value={newEmail} onChange={(e) => setNewEmail(e.target.value)} /><span className="hint">Both addresses are told.</span></label>
                <div className="row" style={{ gap: 8 }}>
                  <button className="btn primary small" disabled={busy || !/^\S+@\S+\.\S+$/.test(newEmail.trim()) || newEmail.trim().toLowerCase() === u.email.toLowerCase()}
                    onClick={() => act(`${u.name} now signs in with ${newEmail.trim().toLowerCase()}.${self ? '' : ` ${first} was signed out and signs in again with the new email.`}`, () => api.post(`/users/${u.id}/email`, { email: newEmail.trim() }))}>Save email</button>
                  <button className="btn small" aria-label="Keep the current email" onClick={() => setNewEmail(null)}>Cancel</button>
                </div>
              </div>
            )}
            {line(u.status === 'invited' ? 'Invite' : 'Password', null, <button className="adm-quiet" disabled={off} onClick={() => act(u.status === 'invited' ? `New invite link issued for ${u.name}.` : `Password reset link issued for ${u.name}.`, () => api.post(`/users/${u.id}/reset-password`))}>{u.status === 'invited' ? 'Send invite again' : 'Reset password'}</button>)}
            {!!u.totp_enabled && line('Two-step sign-in', 'On', <button className="adm-quiet" disabled={off} onClick={() => act(`Two-step reset for ${u.name}. They set it up again at next sign-in.`, () => api.post(`/users/${u.id}/reset-two-step`))}>Reset two-step</button>)}
            {line('Phones and computers', null, <button className="adm-quiet" disabled={off} onClick={() => act(`${u.name} signed out of every device.`, () => api.post(`/users/${u.id}/sign-out-everywhere`))}>Sign out everywhere</button>)}
          </div>
          {!self && <div><button className="adm-quiet bad" disabled={off} onClick={() => setRemoving(true)} data-testid="remove-person"><Ico d="trash" size={16} />{archived ? 'Permanently delete…' : 'Remove…'}</button></div>}
        </section>
      </Panel>
      {removing && <RemoveModal kind="user" id={u.id} name={u.name} isAdmin={me.roles.includes('admin')}
        archive={archived ? null : hasBinder ? { pilotId: u.pilot_id! } : { userId: u.id }}
        onClose={() => setRemoving(false)} onArchived={onDone} onDeleted={onDone} />}
    </>
  );
}

function Invite({ fleets, onClose, onDone }: { fleets: string[]; onClose: () => void; onDone: (m: string) => void }) {
  const [b, setB] = useState({ name: '', email: '', accessExpiresAt: '' });
  const [kind, setKind] = useState<'staff' | 'auditor'>('staff');
  const [roles, setRoles] = useState<Role[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const { busy, err, run } = useAction();
  const tc = roles.includes('training_captain');
  const ready = !!b.name && !!b.email && (kind === 'auditor' ? !!b.accessExpiresAt : roles.length > 0 && (!tc || picked.length > 0));
  async function go() {
    const r = await run(() => api.post<LinkResult>('/users', kind === 'auditor'
      ? { name: b.name, email: b.email, roles: ['auditor'], accessExpiresAt: b.accessExpiresAt }
      : { name: b.name, email: b.email, roles, fleets: tc ? picked : [] }));
    if (r) onDone(r.emailed ? `Invite emailed to ${b.email}. The link works once and expires in 7 days.` : `Invite created. ${r.why ?? 'It was not emailed'}, so send this link yourself: ${r.link}`);
  }
  return (
    <Panel title="Invite someone" onClose={onClose} foot={<><button className="btn primary" disabled={busy || !ready} onClick={go}>Send invite</button><button className="btn" onClick={onClose}>Cancel</button></>}>
      {err && <div className="flash err">{err}</div>}
      <div className="row between">
        <div className="seg" role="group" aria-label="Kind of account">
          <button type="button" aria-pressed={kind === 'staff'} onClick={() => setKind('staff')}>Staff</button>
          <button type="button" aria-pressed={kind === 'auditor'} onClick={() => setKind('auditor')}>Auditor</button>
        </div>
        <button className="btn link small" onClick={() => navigate('/library')}>Someone with a binder? Onboard staff</button>
      </div>
      <label className="field"><span>Name</span><input value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></label>
      <label className="field"><span>Email</span><input type="email" value={b.email} onChange={(e) => setB({ ...b, email: e.target.value })} /></label>
      {kind === 'staff'
        ? <AccessPicker roles={roles} fleets={picked} allFleets={fleets} hasBinder={false} onChange={(r, f) => { setRoles(r); setPicked(f); }} />
        : (
          <>
            <label className="field"><span>Access ends</span><input type="date" value={b.accessExpiresAt} onChange={(e) => setB({ ...b, accessExpiresAt: e.target.value })} /></label>
            <CanCannot {...accessSummary(['auditor'], [])} />
          </>
        )}
    </Panel>
  );
}

/** One plain line about signing in: last sign-in, or why they can't yet. A badge only when something is off. */
export function SignInState({ u }: { u: User }) {
  const two = u.totp_enabled ? <div className="tiny muted">Two-step on</div> : null;
  if (u.status === 'locked') return <><span className="badge b-expired">Locked</span><div className="tiny muted">Too many wrong passwords; opens again by itself after 15 minutes</div></>;
  if (u.status === 'disabled') return <span className="badge b-on_file">Turned off</span>;
  if (u.status === 'invited') {
    const expired = !u.invite_expires_at || u.invite_expires_at < new Date().toISOString();
    return <div className={expired ? 'warn-text' : 'muted'} data-testid="invite-state">{expired ? 'Invite expired: send it again' : `Invite sent, link works until ${fmtTime(u.invite_expires_at)}`}</div>;
  }
  if (!u.last_login_at) return <><div className="muted" data-testid="invite-state">Not signed in yet</div>{two}</>;
  return <><div>{fmtTime(u.last_login_at)}</div>{two}</>;
}
