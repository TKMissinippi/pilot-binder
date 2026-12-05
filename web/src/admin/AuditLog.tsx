import { useState } from 'react';
import { api } from '../api';
import { fmtTime, Loading, useAction, useLoad } from '../ui';

interface Entry { id: number; at: string; actor_label: string; action: string; entity: string | null; entity_id: string | null; detail: string | null; ip: string | null; text?: string }

/** The tamper-evident log: every sign-in, change, approval and document view, chained so edits show. */
export function AuditLog() {
  const [action, setAction] = useState('');
  const [rows, setRows] = useState<Entry[] | null>(null);
  const first = useLoad(() => api.get<Entry[]>(`/audit?limit=100${action ? `&action=${encodeURIComponent(action)}` : ''}`).then((r) => { setRows(r); return r; }), [action]);
  const [check, setCheck] = useState<{ ok: boolean; checked: number; brokenAt?: number } | null>(null);
  const { busy, run } = useAction();
  async function more() { const last = rows![rows!.length - 1]; const r = await run(() => api.get<Entry[]>(`/audit?limit=100&before=${last.id}${action ? `&action=${encodeURIComponent(action)}` : ''}`)); if (r) setRows([...rows!, ...r]); }
  return (
    <>
      <div className="row between"><div><h1>Audit log</h1><div className="muted small">Everything people did in the binder, newest first.</div></div>
        <button className="btn" disabled={busy} onClick={async () => setCheck((await run(() => api.get('/audit/verify'))) ?? null)}>Check the chain</button></div>
      {check && <div className={`flash ${check.ok ? 'ok' : 'err'}`}>{check.ok ? `All ${check.checked} entries check out. Nothing has been altered.` : `The chain breaks at entry ${check.brokenAt}. Tell your security team.`}</div>}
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
                  {/* The raw entry, for IT or an investigation. */}
                  <details className="how"><summary>Details</summary><div className="tiny muted" style={{ wordBreak: 'break-word' }}>Entry {r.id} · {r.action}{r.entity ? ` · ${r.entity} ${r.entity_id ?? ''}` : ''}{r.ip ? ` · from ${r.ip}` : ''}{r.detail ? ` · ${r.detail}` : ''}</div></details>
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
