import { useEffect, useRef, useState } from 'react';
import { api, type Me, type Profile } from '../api';
import { InstallCard } from '../../../web/src/install/InstallGuide';
import { navigate, toTop } from '../router';
import { Header, Loading, errText, fmt, useLoad } from '../ui';
import { Chev, Icon, Tile } from '../icons';

const LICENCES = ['ATPL', 'CPL', 'MPL', 'PPL'];
type Field = { group: string; key: keyof Profile; label: string; type?: string; approval?: boolean };
const FIELDS: Field[] = [
  { group: 'Licence and passport', key: 'dob', label: 'Date of birth', type: 'date', approval: true },
  { group: 'Licence and passport', key: 'licenceType', label: 'Licence type', approval: true },
  { group: 'Licence and passport', key: 'licenceNumber', label: 'Licence number' },
  { group: 'Licence and passport', key: 'passportNumber', label: 'Passport number' },
  { group: 'Contact', key: 'base', label: 'Base' },
  { group: 'Contact', key: 'phone', label: 'Phone', type: 'tel' },
  { group: 'Contact', key: 'email', label: 'Personal email', type: 'email' },
  { group: 'Contact', key: 'address', label: 'Home address' },
  { group: 'Emergency contact', key: 'emergencyName', label: 'Name' },
  { group: 'Emergency contact', key: 'emergencyPhone', label: 'Emergency phone', type: 'tel' },
];
const GROUPS = [...new Set(FIELDS.map((f) => f.group))];

export function ProfileScreen({ me, onSignOut, schedule }: { me: Me; onSignOut: () => void; schedule: boolean }) {
  const p = useLoad(() => api.get<Profile>('/my/profile'));
  const [edit, setEdit] = useState<Partial<Record<keyof Profile, string>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  // The form, and the message after saving, start at the top.
  const editing = !!edit;
  const first = useRef(true);
  useEffect(() => { if (first.current) first.current = false; else toTop(); }, [editing]);
  const canEdit = me.settings.pilotsCanEditProfile;

  if (!p.data) return <div className="screen"><Header title="My info" /><Loading error={p.error} onRetry={p.reload} /></div>;
  const prof = p.data;

  async function save() {
    if (!edit) return;
    const body: Record<string, string> = {};
    for (const f of FIELDS) {
      const v = edit[f.key];
      if (v === undefined || v === String(prof[f.key] ?? '')) continue;
      if (f.key === 'dob' && !v) continue; // a date of birth cannot be cleared
      body[f.key] = v.trim();
    }
    if (!Object.keys(body).length) { setEdit(null); return; }
    setBusy(true); setMsg(null);
    try {
      const r = await api.patch<{ saved: string[]; waitingForApproval: string[] }>('/my/profile', body);
      const label = (k: string) => FIELDS.find((f) => f.key === k)?.label.toLowerCase() ?? k;
      const parts = [];
      if (r.saved.length) parts.push('Saved.');
      if (r.waitingForApproval.length) parts.push(`Your ${r.waitingForApproval.map(label).join(' and ')} change was sent to the office for approval. It can move your expiry dates.`);
      setMsg({ kind: 'ok', text: parts.join(' ') || 'Nothing changed.' });
      setEdit(null); p.reload();
    } catch (e) { setMsg({ kind: 'err', text: errText(e) }); } finally { setBusy(false); }
  }

  const show = (f: Field) => {
    const v = prof[f.key];
    if (v == null || v === '') return <span className="muted">Not set</span>;
    return f.type === 'date' ? fmt(String(v)) : String(v);
  };

  const field = (f: Field) => (
    <label key={f.key} className="field">
      <span>{f.label}{f.approval && <em className="needs-ok"> needs approval</em>}</span>
      {f.key === 'licenceType' ? (
        <select value={edit![f.key] ?? ''} onChange={(e) => setEdit({ ...edit, [f.key]: e.target.value })}>{LICENCES.map((l) => <option key={l}>{l}</option>)}</select>
      ) : (
        <input type={f.type ?? 'text'} value={edit![f.key] ?? ''} onChange={(e) => setEdit({ ...edit, [f.key]: e.target.value })} autoComplete="off" />
      )}
    </label>
  );
  if (edit) {
    return (
      <div className="screen">
        <Header title="Edit my info" back={busy ? undefined : () => setEdit(null)} />
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {GROUPS.map((g) => <section key={g} className="card form"><h2>{g}</h2>{FIELDS.filter((f) => f.group === g).map(field)}</section>)}
          <div className="actions two">
            {msg && <div className={`flash ${msg.kind}`} role="alert">{msg.text}</div>}
            <button type="button" className="btn big" onClick={() => setEdit(null)} disabled={busy}>Cancel</button>
            <button className="btn primary big" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </form>
      </div>
    );
  }
  return (
    <div className="screen me">
      <Header title="My info" right={canEdit ? <button className="btn small" onClick={() => { setMsg(null); setEdit(Object.fromEntries(FIELDS.map((f) => [f.key, String(prof[f.key] ?? '')]))); }}>Edit</button> : undefined} />
      <div className="who">
        <span className="avatar big" aria-hidden="true">{prof.name.split(' ').map((x) => x[0]).slice(0, 2).join('')}</span>
        <div className="grow"><h2>{prof.name}</h2><p className="muted small">{me.email}</p></div>
      </div>
      {msg && <div className={`flash ${msg.kind}`} role="status">{msg.text}</div>}
      {/* Not training records: the staff portal on the company website can link to these same pages. */}
      <section className="group" data-testid="company">
        <h2>Company</h2>
        <ul className="list">
          {schedule && <li><button className="list-row" onClick={() => navigate('/schedule')}><Tile i="calendar" /><span className="grow row-title">Crew schedule</span><Chev /></button></li>}
          <li><button className="list-row" onClick={() => navigate('/my-reading')}><Tile i="read" /><span className="grow row-title">Memos and manuals</span><Chev /></button></li>
          {me.settings.staffPortalUrl && <li><a className="list-row" href={me.settings.staffPortalUrl} target="_blank" rel="noopener noreferrer"><Tile i="out" /><span className="grow row-title">Back to the staff portal</span><Chev /></a></li>}
        </ul>
      </section>
      {GROUPS.map((g) => (
        <section key={g} className="group">
          <h2>{g}</h2>
          <dl className="facts">
            {FIELDS.filter((f) => f.group === g).map((f) => (
              <div key={f.key}><dt>{f.label}</dt><dd>{show(f)}{prof.pendingFields.includes(f.key) && <span className="badge t-info">Change waiting for approval</span>}</dd></div>
            ))}
          </dl>
        </section>
      ))}
      {!canEdit && <p className="muted small">The office changes these details.</p>}
      <InstallCard app="My Binder" always />
      <button className="btn block big danger" onClick={onSignOut}><Icon i="leave" />Sign out</button>
    </div>
  );
}
