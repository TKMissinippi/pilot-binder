import { useState } from 'react';
import { api, type Me, type Role } from '../api';
import { navigate } from '../router';
import { fmt as fmtDate, fmtTime, Flash, Loading, Modal, ROLE_LABEL, useAction, useLoad } from '../ui';
import { RemoveModal } from './Remove';

interface User {
  id: number; email: string; name: string; role: Role; roles: Role[]; fleets: string[]; positions: string[]; status: string; totp_enabled: number;
  access_expires_at: string | null; last_login_at: string | null; invite_expires_at: string | null; has_password: number; microsoft: number; pilot_id: number | null; pilot_offboarded?: number;
}
type LinkResult = { emailed?: boolean; link?: string; why?: string };
/** Access that is given here, in the order it is offered. Pilot comes with a binder; auditors are invited. */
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
  if (has('auditor')) return { can: ['Read every binder and its documents and export audit packs, until the end date.'], cannot: ['Change anything.', "See pilots' personal profile details."] };
  // Approving without a second person: admin access approves its own entries and records about the admin unless
  // the Access levels say otherwise; a chief pilot may be set to approve their own entries; nobody else may.
  const ownEntries = (has('admin') && (levelOf('admin', 'approveOwn') ?? 'yes') === 'yes') || (has('chief_pilot') && (levelOf('chief_pilot', 'approveOwn') ?? 'no') === 'yes');
  const aboutSelf = has('admin') && (levelOf('admin', 'approveSelf') ?? 'yes') === 'yes';
  if (has('admin')) can.push('Everything: every binder and document, users, settings, tags, training and reminders.');
  else if (has('chief_pilot')) {
    can.push("See every pilot's binder, medicals and passports included.", "Enter records and approve other people's.");
    cannot.push('Change users, settings, tags or training rules.');
  }
  if (has('training_captain')) {
    const on = fleets.length ? `the ${list(fleets)}` : 'the aircraft you choose';
    if (has('admin') || has('chief_pilot')) can.push(`Gets the training captain's reminders and check-form steps for ${on}.`);
    else {
      can.push(`See and enter training and checks for pilots flying ${on}.`, 'Fill and sign check forms for them, and approve records other people entered for them.');
      cannot.push("Open anyone else's medical, passport or other personal document.", 'See pilots who fly only other aircraft.');
    }
  }
  if (has('pilot')) {
    can.push('See their own binder and send in their own documents from the pilot app.');
    if (!has('admin') && !has('chief_pilot')) {
      if (!has('training_captain')) cannot.push("See anyone else's binder.");
      cannot.push('Open the documents the office files about them (checks and flight training): they see the status and dates.');
    }
  }
  if (ownEntries && aboutSelf) can.push('Approve what they entered or sent in themselves, their own records included. The audit log and audit pack mark each one.');
  else if (ownEntries) can.push('Approve records they entered themselves. The audit log and audit pack mark each one.');
  if (!ownEntries && !aboutSelf) cannot.push('Approve their own records, or anything they entered themselves.');
  else if (!ownEntries) cannot.push('Approve anything they entered themselves.');
  else if (!aboutSelf) cannot.push('Approve their own records (their medical, check rides and other documents in their binder).');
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
      <div className="row between"><div><h1>Users and access</h1><div className="muted small">Choose a person to change their access. A change signs them out at once and is kept in the audit log.</div></div>
        <button className="btn primary" onClick={() => setInviting(true)}>Invite staff or auditor</button></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      <section className="card row">
        <label className="field grow" style={{ maxWidth: 360 }}><span className="small">Search</span><input type="search" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <div className="chips" role="group" aria-label="Show">
          <button type="button" className={`chip ${role === '' ? 'on' : ''}`} aria-pressed={role === ''} onClick={() => setRole('')}>Everyone</button>
          {FILTERS.map((r) => { const n = u.data!.filter((x) => x.roles.includes(r)).length; return n > 0 && (
            <button type="button" key={r} className={`chip ${role === r ? 'on' : ''}`} aria-pressed={role === r} onClick={() => setRole(role === r ? '' : r)}>{ROLE_LABEL[r]} · {n}</button>); })}
        </div>
      </section>
      <section className="card" style={{ overflowX: 'auto' }}>
        <table className="list users">
          <thead><tr><th>Person</th><th>Access</th><th>Sign-in</th><th /></tr></thead>
          <tbody>{shown.map((x) => (
            <tr key={x.id} className="click" tabIndex={0} onClick={() => setOpen(x.id)} onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) setOpen(x.id); }}>
              <td><b>{x.name}</b>{x.id === me.id && <span className="tiny muted"> (you)</span>}<div className="tiny muted">{x.email}{x.microsoft ? ' · Microsoft account linked' : ''}</div></td>
              <td><AccessChips u={x} /></td>
              <td className="small"><SignInState u={x} /></td>
              <td className="actions"><div><button className="btn small" aria-label={`Change ${x.name}`} onClick={(e) => { e.stopPropagation(); setOpen(x.id); }}>Change</button></div></td>
            </tr>
          ))}</tbody>
        </table>
        {!shown.length && <div className="muted small" style={{ padding: 12 }}>Nobody matches.</div>}
      </section>
      {inviting && <Invite fleets={opts.data.fleets} onClose={() => setInviting(false)} onDone={(m) => { setInviting(false); setFlash(m); u.reload(); }} />}
      {editing && <Person key={editing.id} u={editing} me={me} fleets={opts.data.fleets} onClose={() => setOpen(null)}
        onDone={(m) => { setFlash(m); u.reload(); setOpen(null); }} />}
    </>
  );
}

/** Chips for the access given here, the aircraft for a training captain, and what it adds up to. */
function AccessPicker({ roles, fleets, allFleets, hasBinder, lockAdmin, name, onChange }: {
  roles: Role[]; fleets: string[]; allFleets: string[]; hasBinder: boolean; lockAdmin?: boolean; name: string; onChange: (roles: Role[], fleets: string[]) => void;
}) {
  const toggle = (r: Role) => onChange(roles.includes(r) ? roles.filter((x) => x !== r) : [...roles, r], fleets);
  const toggleFleet = (f: string) => onChange(roles, fleets.includes(f) ? fleets.filter((x) => x !== f) : [...fleets, f]);
  const tc = roles.includes('training_captain');
  // The Access levels decide whether this access approves its own entries and records about itself.
  const lv = useLoad(() => api.get<{ rules: { key: string; byRole: Record<Role, { value: string }> }[] }>('/access-levels'));
  const levelOf: LevelOf = (role, key) => lv.data?.rules.find((r) => r.key === key)?.byRole[role]?.value;
  const sum = accessSummary(hasBinder ? [...roles, 'pilot'] : roles, tc ? fleets : [], levelOf);
  const first = name.trim().split(/\s+/)[0] || 'this person';
  return (
    <div className="col" style={{ gap: 10 }}>
      <span className="tiny muted" style={{ fontWeight: 600 }}>Access</span>
      <div className="chips" role="group" aria-label="Access">
        {hasBinder && <button type="button" className="chip on" aria-pressed disabled title="Comes with their binder">Pilot</button>}
        {STAFF.map((r) => (
          <button type="button" key={r} className={`chip ${roles.includes(r) ? 'on' : ''}`} aria-pressed={roles.includes(r)} disabled={r === 'admin' && lockAdmin}
            title={r === 'admin' && lockAdmin ? 'You cannot remove your own admin access' : undefined} onClick={() => toggle(r)}>{ROLE_LABEL[r]}</button>
        ))}
      </div>
      {hasBinder && <div className="tiny muted">Pilot comes with their binder and stays on.</div>}
      {tc && (
        <div className="access-sub">
          <div className="small" style={{ fontWeight: 600 }}>Training Captain on which aircraft?</div>
          <div className="chips" role="group" aria-label="Aircraft">
            {allFleets.map((f) => <button type="button" key={f} className={`chip ${fleets.includes(f) ? 'on' : ''}`} aria-pressed={fleets.includes(f)} onClick={() => toggleFleet(f)}>{f}</button>)}
          </div>
          {!fleets.length ? <div className="tiny warn-text">Choose at least one aircraft.</div> : <div className="tiny muted">These are the fleets set on your aircraft tags.</div>}
        </div>
      )}
      <span className="tiny muted" style={{ fontWeight: 600, marginTop: 6 }}>What this means for {first}</span>
      {roles.length === 0 && !hasBinder ? <div className="tiny warn-text">Choose at least one kind of access.</div> : (
        <>
          <div className="access-box can" data-testid="access-can"><b>Can</b>{sum.can.map((s) => <div key={s}>{s}</div>)}</div>
          {sum.cannot.length > 0 && <div className="access-box cannot" data-testid="access-cannot"><b>Cannot</b>{sum.cannot.map((s) => <div key={s}>{s}</div>)}</div>}
        </>
      )}
    </div>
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
  return (
    <Modal title={u.name} onClose={close}>
      <div className="muted small" style={{ marginTop: -8 }}>
        {u.email}
        {hasBinder && <> · {u.positions.length ? u.positions.join(', ') : 'has a binder'} · <button className="btn link" onClick={() => navigate(`/pilots/${u.pilot_id}`)}>Change position in their binder</button></>}
      </div>
      {err && <div className="flash err">{err}</div>}
      {leaving && (
        <div className="flash err" role="alert">
          <span>{first}'s access change is not saved, so nothing has changed yet.</span>
          <span className="row" style={{ gap: 6 }}>
            <button className="btn small" onClick={() => setLeaving(false)}>Keep editing</button>
            <button className="btn small" onClick={onClose}>Close without saving</button>
          </span>
        </div>
      )}
      {auditor ? (
        <>
          <div className="access-tags"><span className="access-tag auditor">Auditor</span></div>
          <div className="access-box can"><b>Can</b>{accessSummary(['auditor'], []).can.map((s) => <div key={s}>{s}</div>)}</div>
          <div className="access-box cannot"><b>Cannot</b>{accessSummary(['auditor'], []).cannot.map((s) => <div key={s}>{s}</div>)}</div>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <label className="field"><span>Access ends</span><input type="date" value={ends} onChange={(e) => setEnds(e.target.value)} /></label>
            <button className="btn primary" disabled={busy || !ends || ends === u.access_expires_at?.slice(0, 10)} onClick={() => act(`${u.name}'s access now ends ${fmtDate(ends)}.`, () => api.patch(`/users/${u.id}`, { accessExpiresAt: ends }))}>Save end date</button>
          </div>
          <div className="tiny muted">Auditor access only reads and always has an end date, so it is not combined with other access.</div>
        </>
      ) : (
        <>
          <AccessPicker roles={roles} fleets={picked} allFleets={fleets} hasBinder={hasBinder} lockAdmin={self} name={u.name} onChange={(r, f) => { setRoles(r); setPicked(f); }} />
          <div className="row">
            <button className="btn primary" disabled={busy || !changed || !valid}
              onClick={() => act(`${u.name}'s access changed.${self ? '' : ` ${first} was signed out and signs in again with the new access.`}`, () => api.patch(`/users/${u.id}`, { roles, fleets: tc ? picked : [] }))}>
              {self ? 'Save access' : `Save and sign ${first} out`}</button>
            <button className="btn" onClick={onClose}>Cancel</button>
          </div>
          {changed && <div className="tiny warn-text" data-testid="access-unsaved">Not saved yet: {first} keeps their current access until you press {self ? 'Save access' : `Save and sign ${first} out`}.</div>}
        </>
      )}
      <div className="col" style={{ gap: 8, borderTop: '1px solid var(--line)', paddingTop: 14 }}>
        <span className="tiny muted" style={{ fontWeight: 600 }}>Sign-in</span>
        <div className="small"><SignInState u={u} /></div>
        {newEmail === null ? (
          <div className="small">Signs in with {u.email} <button className="btn link small" disabled={busy || changed} onClick={() => setNewEmail(u.email)}>Change email</button></div>
        ) : (
          <div className="col" style={{ gap: 6 }}>
            <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <label className="field" style={{ flex: '1 1 240px' }}><span>New sign-in email</span><input type="email" autoFocus value={newEmail} onChange={(e) => setNewEmail(e.target.value)} /></label>
              <button className="btn primary" disabled={busy || !/^\S+@\S+\.\S+$/.test(newEmail.trim()) || newEmail.trim().toLowerCase() === u.email.toLowerCase()}
                onClick={() => act(`${u.name} now signs in with ${newEmail.trim().toLowerCase()}.${self ? '' : ` ${first} was signed out and signs in again with the new email.`}`, () => api.post(`/users/${u.id}/email`, { email: newEmail.trim() }))}>Save email</button>
              <button className="btn" onClick={() => setNewEmail(null)}>Cancel</button>
            </div>
            <div className="tiny muted">Their password, two-step, binder and history stay as they are. Both addresses get a notice. A Microsoft sign-in links again at the new address, and AeroStudies matches them by the new address at the next sync.</div>
          </div>
        )}
        <div className="row" style={{ gap: 6 }}>
          {u.status === 'locked' && <button className="btn small" disabled={busy || changed} onClick={() => act(`${u.name} unlocked.`, () => api.post(`/users/${u.id}/unlock`))}>Unlock</button>}
          <button className="btn small" disabled={busy || changed} onClick={() => act(u.status === 'invited' ? `New invite link issued for ${u.name}.` : `Password reset link issued for ${u.name}.`, () => api.post(`/users/${u.id}/reset-password`))}>{u.status === 'invited' ? 'Send invite again' : 'Reset password'}</button>
          {!!u.totp_enabled && <button className="btn small" disabled={busy || changed} onClick={() => act(`Two-step reset for ${u.name}. They set it up again at next sign-in.`, () => api.post(`/users/${u.id}/reset-two-step`))}>Reset two-step</button>}
          <button className="btn small" disabled={busy || changed} onClick={() => act(`${u.name} signed out of every device.`, () => api.post(`/users/${u.id}/sign-out-everywhere`))} title="Sign them out of every phone and computer">Sign out everywhere</button>
          {u.status === 'disabled' && !hasBinder && <button className="btn small" disabled={busy || changed} onClick={() => act(`${u.name} turned back on.`, () => api.patch(`/users/${u.id}`, { status: 'active' }))}>Turn on</button>}
          {!self && <button className="btn small danger" disabled={busy || changed} onClick={() => setRemoving(true)} data-testid="remove-person">{archived ? 'Permanently delete…' : 'Remove…'}</button>}
        </div>
        {changed && <div className="tiny muted">Save or cancel the access change first.</div>}
        {hasBinder && <div className="tiny muted">Archiving a pilot offboards them: their binder is kept read-only for audits.</div>}
      </div>
      {removing && <RemoveModal kind="user" id={u.id} name={u.name} isAdmin={me.roles.includes('admin')}
        archive={archived ? null : hasBinder ? { pilotId: u.pilot_id! } : { userId: u.id }}
        onClose={() => setRemoving(false)} onArchived={onDone} onDeleted={onDone} />}
    </Modal>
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
    <Modal title="Invite someone" onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      <label className="field"><span>Name</span><input value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></label>
      <label className="field"><span>Email</span><input type="email" value={b.email} onChange={(e) => setB({ ...b, email: e.target.value })} /></label>
      <div className="seg" role="group" aria-label="Kind of account" style={{ alignSelf: 'flex-start' }}>
        <button type="button" aria-pressed={kind === 'staff'} onClick={() => setKind('staff')}>Staff</button>
        <button type="button" aria-pressed={kind === 'auditor'} onClick={() => setKind('auditor')}>Auditor</button>
      </div>
      {kind === 'staff'
        ? <AccessPicker roles={roles} fleets={picked} allFleets={fleets} hasBinder={false} name={b.name} onChange={(r, f) => { setRoles(r); setPicked(f); }} />
        : (
          <>
            <label className="field"><span>Access ends</span><input type="date" value={b.accessExpiresAt} onChange={(e) => setB({ ...b, accessExpiresAt: e.target.value })} /></label>
            <div className="access-box can"><b>Can</b>{accessSummary(['auditor'], []).can.map((s) => <div key={s}>{s}</div>)}</div>
            <div className="access-box cannot"><b>Cannot</b>{accessSummary(['auditor'], []).cannot.map((s) => <div key={s}>{s}</div>)}</div>
          </>
        )}
      <p className="small muted" style={{ margin: 0 }}>Pilots are added from the Library with Onboard pilot, so their binder is made at the same time. A pilot who becomes a training captain or chief pilot is given that here afterwards.</p>
      <div className="row"><button className="btn primary" disabled={busy || !ready} onClick={go}>Send invite</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}

/** One plain line about signing in: last sign-in, or why they can't yet. A badge only when something is off. */
function SignInState({ u }: { u: User }) {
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
