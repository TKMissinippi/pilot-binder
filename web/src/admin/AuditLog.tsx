import { useEffect, useState } from 'react';
import { api } from '../api';
import { fmtTime, Loading, useAction, useLoad } from '../ui';

interface Entry { id: number; at: string; actor_label: string; action: string; entity: string | null; entity_id: string | null; detail: string | null; ip: string | null; text?: string; details?: string[] }

interface Check {
  ok: boolean; checked: number; brokenAt?: number; reason?: string;
  sealsLost?: { upTo: number; count: number; signedOffAt: number };
  /** For an admin, when the only problem is a lost audit key: the entries it sealed. */
  lostKey?: { upTo: number; count: number; confirmWith: 'password' | 'code' | null };
}

/** The tamper-evident log: every sign-in, change, approval and document view, chained so edits show. */
export function AuditLog() {
  const [action, setAction] = useState('');
  const [rows, setRows] = useState<Entry[] | null>(null);
  const first = useLoad(() => api.get<Entry[]>(`/audit?limit=100${action ? `&action=${encodeURIComponent(action)}` : ''}`).then((r) => { setRows(r); return r; }), [action]);
  const [check, setCheck] = useState<Check | null>(null);
  const { busy, run } = useAction();
  // The chain is checked as the page opens, so a problem (and, for a lost audit key, the sign-off) is in front of the
  // admin at once instead of behind a button.
  const verify = async () => setCheck((await run(() => api.get<Check>('/audit/verify'))) ?? null);
  useEffect(() => { void verify(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  async function more() { const last = rows![rows!.length - 1]; const r = await run(() => api.get<Entry[]>(`/audit?limit=100&before=${last.id}${action ? `&action=${encodeURIComponent(action)}` : ''}`)); if (r) setRows([...rows!, ...r]); }
  return (
    <>
      <div className="row between"><div><h1>Audit log</h1><div className="muted small">Everything people did in the binder, newest first.</div></div>
        <button className="btn" disabled={busy} onClick={verify}>Check the chain</button></div>
      {check && <div className={`flash ${check.ok ? 'ok' : 'err'}`}>{check.ok
        ? `All ${check.checked} entries check out. Nothing has been altered.${check.sealsLost ? ` The seals of entries up to ${check.sealsLost.upTo} were made with an audit key that was lost (signed off in entry ${check.sealsLost.signedOffAt}); their hashes still check.` : ''}`
        : check.lostKey
          ? `The tamper check fails at entry ${check.brokenAt}, and backups fail with it, because the audit key that sealed the first ${check.lostKey.count === 1 ? 'entry' : `${check.lostKey.count} entries`} is lost. No entry has been changed. Sign it off below to clear it.`
          : `The chain breaks at entry ${check.brokenAt}${check.reason ? `: ${check.reason}` : '.'} Tell your security team.`}</div>}
      {check?.lostKey && <LostKey k={check.lostKey} done={verify} />}
      <section className="card row">
        <label className="field"><span className="small">Kind</span><select value={action} onChange={(e) => setAction(e.target.value)}>
          <option value="">Everything</option>{[['auth.', 'Sign-ins'], ['record.', 'Records'], ['document.', 'Documents'], ['pilot.', 'Pilots'], ['user.', 'Users'], ['tag.', 'Tags'], ['training.', 'Training'], ['settings.', 'Settings'], ['storage.', 'Storage'], ['backup.', 'Backups'], ['recover.', 'Brought back from backup']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select></label>
      </section>
      <section className="card" style={{ overflowX: 'auto' }}>
        {!rows ? <Loading error={first.error} /> : (
          <table className="list"><thead><tr><th>When</th><th>What happened</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <td className="small" style={{ whiteSpace: 'nowrap' }}>{fmtTime(r.at)}</td>
                <td>{r.text ?? `${r.actor_label}: ${r.action}`}
                  {/* The entry's details in plain words; the stored entry, for IT or an investigation, under them. */}
                  <details className="how"><summary>Details</summary><div className="tiny muted" style={{ wordBreak: 'break-word' }}>
                    {r.details?.length ? <ul style={{ margin: '4px 0', paddingLeft: 18 }}>{r.details.map((l, i) => <li key={i}>{l}</li>)}</ul> : null}
                    <div>Entry {r.id}{r.ip ? ` · from ${r.ip}` : ''}</div>
                    <details><summary>As stored</summary>{r.action}{r.entity ? ` · ${r.entity} ${r.entity_id ?? ''}` : ''}{r.detail ? ` · ${r.detail}` : ''}</details>
                  </div></details>
                </td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {rows && rows.length >= 100 && <button className="btn" disabled={busy} onClick={more}>Show older</button>}
      </section>
    </>
  );
}

/** Signing off a lost audit key. Only offered when every entry still matches its hash and only the oldest seals fail:
 *  the sign-off is a new, sealed entry that says what happened; nothing earlier is changed. */
function LostKey({ k, done }: { k: NonNullable<Check['lostKey']>; done: () => void }) {
  const [why, setWhy] = useState('');
  const [secret, setSecret] = useState('');
  const { busy, err: error, run } = useAction();
  async function signOff() {
    const r = await run(() => api.post('/audit/seals-lost', { why, ...(k.confirmWith === 'code' ? { code: secret } : { password: secret }) }));
    if (r) done();
  }
  return (
    <section className="card">
      <h2>Was the audit key lost?</h2>
      <p>Every entry still matches its hash, so none has been changed. Only the seals of the first {k.count === 1 ? 'entry' : `${k.count} entries`} (up to entry {k.upTo}) cannot be checked, and every newer entry is sealed with the current key. That is what a lost audit key looks like.</p>
      <p>If that is what happened, sign it off. Your sign-off is added to the log as a new entry with your reason, and the tamper check then reports those seals as lost instead of failing. Nothing earlier in the log is changed. Do not sign off if you do not know why the seals fail: follow the incident response plan instead.</p>
      <label className="field"><span>What happened to the key</span>
        <textarea rows={2} value={why} onChange={(e) => setWhy(e.target.value)} placeholder="For example: a reset deleted the stored audit key, and the server restarted before it was saved again." /></label>
      {k.confirmWith ? (
        <label className="field"><span>{k.confirmWith === 'password' ? 'Your admin password, to confirm' : 'The 6-digit code from your authenticator app, to confirm'}</span>
          <input type={k.confirmWith === 'password' ? 'password' : 'text'} inputMode={k.confirmWith === 'code' ? 'numeric' : undefined} autoComplete={k.confirmWith === 'password' ? 'current-password' : 'one-time-code'} value={secret} onChange={(e) => setSecret(e.target.value)} /></label>
      ) : <p className="muted">Your account has no password or authenticator code to confirm with. Set up two-step sign-in first.</p>}
      {error && <div className="flash err">{error}</div>}
      <button className="btn danger" disabled={busy || !k.confirmWith || why.trim().length < 10 || !secret} onClick={signOff}>Sign off the lost key</button>
    </section>
  );
}
