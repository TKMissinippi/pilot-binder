// Removing a person: "Archive or permanently delete?" (server/src/lib/removal.ts).
// Archive is offboarding (a pilot) or turning the account off (staff): nothing is deleted and it can be undone.
// Permanent delete is for admins, needs their own password (or authenticator code), and the server decides when it
// is allowed: at once for someone with nothing on file, otherwise only after the records keeping period.
import { useState } from 'react';
import { api } from '../api';
import { Loading, Modal, todayIso, useAction, useLoad } from '../ui';

interface Check {
  name: string; userId: number | null; pilotId: number | null; archived: boolean;
  onFile: { records: number; documents: number; other: number };
  mode: 'delete' | 'erase' | 'wait' | 'refused'; availableOn: string | null; why: string; keepsName: boolean;
  confirmWith: 'password' | 'code' | null; keepMonths: number;
}

export function RemoveModal({ kind, id, name, archive, isAdmin, onClose, onArchived, onDeleted }: {
  /** Which record the delete is asked about: the account (Users) or the binder (Library). */
  kind: 'user' | 'pilot'; id: number; name: string;
  /** How to archive them, or null when they already are. */
  archive: { pilotId: number } | { userId: number } | null;
  isAdmin: boolean;
  onClose: () => void; onArchived: (msg: string) => void; onDeleted: (msg: string) => void;
}) {
  const [pick, setPick] = useState<'archive' | 'delete' | null>(archive ? null : 'delete');
  const title = archive ? `Remove ${name}` : `Permanently delete ${name}`;
  return (
    <Modal title={title} onClose={onClose}>
      {archive && (
        <>
          <p className="small" style={{ margin: 0 }}>Would you like {name} archived or permanently deleted?</p>
          <div className="col" role="radiogroup" aria-label="Archive or permanently delete" style={{ gap: 8 }}>
            <Choice on={pick === 'archive'} onPick={() => setPick('archive')} title="Archive (recommended)"
              text={'pilotId' in archive
                ? 'Turns off their sign-in and freezes their binder, kept read-only for Transport Canada audits. You can reinstate them later.'
                : 'Turns off their sign-in. Everything they entered or approved stays. You can turn them back on later.'} />
            <Choice on={pick === 'delete'} onPick={() => setPick('delete')} title="Permanently delete" danger
              text={isAdmin ? 'Deletes them for good. Needs your password, and is only allowed once nothing Transport Canada could ask for would be lost.' : 'Only an admin can permanently delete someone.'} />
          </div>
        </>
      )}
      {pick === 'archive' && archive && <Archive archive={archive} name={name} onDone={onArchived} onClose={onClose} />}
      {pick === 'delete' && (isAdmin ? <Delete kind={kind} id={id} name={name} onDone={onDeleted} onClose={onClose} />
        : <div className="small muted">Only an admin can permanently delete someone.</div>)}
      {pick === null && <div className="row"><button className="btn" onClick={onClose}>Cancel</button></div>}
    </Modal>
  );
}

function Choice({ on, onPick, title, text, danger }: { on: boolean; onPick: () => void; title: string; text: string; danger?: boolean }) {
  return (
    <button type="button" role="radio" aria-checked={on} className="card" onClick={onPick}
      style={{ textAlign: 'left', cursor: 'pointer', margin: 0, padding: '10px 12px', borderWidth: 2, borderColor: on ? (danger ? 'var(--red, #C0392B)' : 'var(--accent, #1F6FEB)') : 'var(--line)' }}>
      <div style={{ fontWeight: 600, color: danger ? 'var(--red, #C0392B)' : undefined }}>{on ? '● ' : '○ '}{title}</div>
      <div className="small muted">{text}</div>
    </button>
  );
}

function Archive({ archive, name, onDone, onClose }: { archive: { pilotId: number } | { userId: number }; name: string; onDone: (m: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(todayIso());
  const { busy, err, run } = useAction();
  const pilot = 'pilotId' in archive;
  async function go() {
    if ('pilotId' in archive) {
      const r = await run(() => api.post<{ foldersMoved: boolean }>(`/pilots/${archive.pilotId}/offboard`, { reason, date }));
      if (r) onDone(`${name} archived (offboarded). Their sign-in is off and the binder is read-only in the archive.${r.foldersMoved ? '' : ' The SharePoint folder move will be retried; see Admin settings.'}`);
    } else {
      const r = await run(() => api.patch(`/users/${archive.userId}`, { status: 'disabled' }));
      if (r) onDone(`${name} archived: their account is turned off and they were signed out.`);
    }
  }
  return (
    <>
      {err && <div className="flash err">{err}</div>}
      {pilot && <label className="field"><span>Last day</span><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>}
      {pilot && <label className="field"><span>Reason</span><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Resigned" /></label>}
      <div className="row"><button className="btn primary" disabled={busy || (pilot && !reason)} onClick={go}>Archive {name}</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </>
  );
}

function Delete({ kind, id, name, onDone, onClose }: { kind: 'user' | 'pilot'; id: number; name: string; onDone: (m: string) => void; onClose: () => void }) {
  const c = useLoad(() => api.get<Check>(`/${kind}s/${id}/removal`), [kind, id]);
  const [secret, setSecret] = useState('');
  const { busy, err, run } = useAction();
  if (!c.data) return <Loading error={c.error} />;
  const k = c.data;
  const allowed = k.mode === 'delete' || k.mode === 'erase';
  async function go() {
    const r = await run(() => api.post<{ mode: string; filesLeft: number }>(`/${kind}s/${id}/delete`, k.confirmWith === 'code' ? { code: secret } : { password: secret }));
    if (r) onDone(r.mode === 'delete'
      ? `${name} was permanently deleted. The audit log keeps a line saying you did it.`
      : `${name}'s sign-in, personal details and files were permanently deleted. Their training records stay under a stand-in name.${r.filesLeft ? ' Some files could not be removed yet; the nightly storage check tries again.' : ''}`);
  }
  if (!allowed) {
    return (
      <>
        <div className="flash" role="status" style={{ background: 'var(--grey-bg)', color: '#3A4250' }} data-testid="delete-not-yet">
          <div>{k.why}</div>
          {k.mode === 'wait' && k.availableOn && <div className="small" style={{ marginTop: 4 }}>Until then, archived is as far as it goes. The binder stays read-only.</div>}
        </div>
        <div className="row"><button className="btn" onClick={onClose}>Close</button></div>
      </>
    );
  }
  return (
    <>
      {err && <div className="flash err">{err}</div>}
      <div className="flash err" role="alert" data-testid="delete-warning" style={{ display: 'block' }}>
        <b>This cannot be undone.</b>
        <div className="small" style={{ marginTop: 4 }}>{k.why}</div>
      </div>
      {k.confirmWith ? (
        <label className="field"><span>{k.confirmWith === 'password' ? 'Your admin password, to confirm' : 'The 6-digit code from your authenticator app, to confirm'}</span>
          <input type={k.confirmWith === 'password' ? 'password' : 'text'} inputMode={k.confirmWith === 'code' ? 'numeric' : undefined}
            autoComplete={k.confirmWith === 'password' ? 'current-password' : 'one-time-code'} value={secret} onChange={(e) => setSecret(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && secret && !busy) go(); }} autoFocus />
        </label>
      ) : <div className="small warn-text">Your account has no password or authenticator code to confirm with. Set up two-step sign-in first.</div>}
      <div className="row"><button className="btn danger" disabled={busy || !secret || !k.confirmWith} onClick={go}>Permanently delete {name}</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </>
  );
}
