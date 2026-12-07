import { useState } from 'react';
import { api, type Me, type Profile } from '../api';
import { Header, Loading, errText, fmt, useLoad } from '../ui';

const LICENCES = ['ATPL', 'CPL', 'MPL', 'PPL'];
type Field = { key: keyof Profile; label: string; type?: string; approval?: boolean; masked?: boolean };
const FIELDS: Field[] = [
  { key: 'dob', label: 'Date of birth', type: 'date', approval: true },
  { key: 'licenceType', label: 'Licence type', approval: true },
  { key: 'licenceNumber', label: 'Licence number' },
  { key: 'passportNumber', label: 'Passport number' },
  { key: 'base', label: 'Base' },
  { key: 'phone', label: 'Phone', type: 'tel' },
  { key: 'email', label: 'Personal email', type: 'email' },
  { key: 'address', label: 'Home address' },
  { key: 'emergencyName', label: 'Emergency contact' },
  { key: 'emergencyPhone', label: 'Emergency contact phone', type: 'tel' },
];

export function ProfileScreen({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  return me.settings.currencyOnly ? <AccountOnly me={me} onSignOut={onSignOut} /> : <FullProfile me={me} onSignOut={onSignOut} />;
}

/** Pilots see only how current they are (Admin settings): their sign-in, and nothing kept in the binder. */
function AccountOnly({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  return (
    <div className="screen">
      <Header title="My information" />
      <section className="card">
        <h2>{me.name}</h2>
        <p className="muted small">{me.email}</p>
      </section>
      <p className="muted small" data-testid="details-at-office">Your personal details and documents are kept by the office. My Binder shows how current you are. To change your details, contact the office.</p>
      <button className="btn block danger" onClick={onSignOut}>Sign out</button>
    </div>
  );
}

function FullProfile({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const p = useLoad(() => api.get<Profile>('/my/profile'));
  const [edit, setEdit] = useState<Partial<Record<keyof Profile, string>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const canEdit = me.settings.pilotsCanEditProfile;

  if (!p.data) return <div className="screen"><Header title="My information" /><Loading error={p.error} onRetry={p.reload} /></div>;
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
      if (r.waitingForApproval.length) parts.push(`Your ${r.waitingForApproval.map(label).join(' and ')} change was sent to the office for approval, because it can change your expiry dates.`);
      setMsg({ kind: 'ok', text: parts.join(' ') || 'Nothing changed.' });
      setEdit(null); p.reload();
    } catch (e) { setMsg({ kind: 'err', text: errText(e) }); } finally { setBusy(false); }
  }

  const show = (f: Field) => {
    const v = prof[f.key];
    if (v == null || v === '') return <span className="muted">Not set</span>;
    return f.type === 'date' ? fmt(String(v)) : String(v);
  };

  return (
    <div className="screen">
      <Header title="My information" right={canEdit && !edit ? <button className="btn ghost small" onClick={() => { setMsg(null); setEdit(Object.fromEntries(FIELDS.map((f) => [f.key, String(prof[f.key] ?? '')]))); }}>Edit</button> : undefined} />
      <section className="card">
        <h2>{prof.name}</h2>
        <p className="muted small">{me.email}</p>
      </section>
      {msg && <div className={`flash ${msg.kind}`} role="status">{msg.text}</div>}
      {!edit ? (
        <dl className="facts">
          {FIELDS.map((f) => (
            <div key={f.key}>
              <dt>{f.label}</dt>
              <dd>{show(f)}{prof.pendingFields.includes(f.key) && <span className="badge t-info" style={{ marginLeft: 8 }}>Change waiting for approval</span>}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <form className="col" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {FIELDS.map((f) => (
            <label key={f.key} className="field">
              <span>{f.label}{f.approval && <em className="needs-ok"> needs approval</em>}</span>
              {f.key === 'licenceType' ? (
                <select value={edit[f.key] ?? ''} onChange={(e) => setEdit({ ...edit, [f.key]: e.target.value })}>{LICENCES.map((l) => <option key={l}>{l}</option>)}</select>
              ) : (
                <input type={f.type ?? 'text'} value={edit[f.key] ?? ''} onChange={(e) => setEdit({ ...edit, [f.key]: e.target.value })} autoComplete="off" />
              )}
            </label>
          ))}
          <p className="muted small">Date of birth and licence type affect your medical expiry, so the office approves those changes first.</p>
          <div className="row">
            <button className="btn primary grow" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
            <button type="button" className="btn" onClick={() => setEdit(null)} disabled={busy}>Cancel</button>
          </div>
        </form>
      )}
      {!canEdit && <p className="muted small">To change your details, contact the office.</p>}
      <button className="btn block danger" onClick={onSignOut}>Sign out</button>
    </div>
  );
}
