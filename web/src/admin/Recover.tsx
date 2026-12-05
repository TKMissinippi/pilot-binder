import { useState } from 'react';
import { api } from '../api';
import { Flash, fmtTime, Loading, useAction, useLoad } from '../ui';

interface Snap { stamp: string; at: string; hourly: boolean }
interface Diff { kind: 'tag' | 'training' | 'pilotTags' | 'reminder' | 'setting'; id: string | number; label: string; change: 'deleted' | 'changed'; before: string; now: string; revert: { method: 'POST' | 'PUT' | 'PATCH'; url: string; body?: unknown } | null; note?: string }
const KIND: Record<Diff['kind'], string> = { tag: 'Tags', training: 'Training items', pilotTags: "Pilots' tags", reminder: 'Reminder rules', setting: 'Settings' };

/** Compare the live set-up with a backup and put back one thing, without restoring the whole system (server: lib/recover.ts). */
export function Recover() {
  const snaps = useLoad(() => api.get<Snap[]>('/recover'));
  const [stamp, setStamp] = useState('');
  const [diffs, setDiffs] = useState<Diff[] | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  const compare = async (s: string) => { setStamp(s); setDiffs(null); if (!s) return; const r = await run(() => api.get<{ differences: Diff[] }>(`/recover/${s}`)); if (r) setDiffs(r.differences); };
  async function putBack(d: Diff) {
    if (!d.revert) return;
    const { method, url, body } = d.revert;
    const ok = await run(() => (method === 'POST' ? api.post(url, body) : method === 'PUT' ? api.put(url, body) : api.patch(url, body)));
    if (ok) { setFlash(`${d.label} is back as it was in the backup. The change is in the audit log.`); await compare(stamp); }
  }
  if (!snaps.data) return <Loading error={snaps.error} />;
  const groups = diffs ? (Object.keys(KIND) as Diff['kind'][]).map((k) => [k, diffs.filter((d) => d.kind === k)] as const).filter(([, v]) => v.length) : [];
  return (
    <>
      <div><h1>Bring back from a backup</h1><div className="muted small">Pick a backup from before the mistake to see what is different now, and put back just that one thing. Nothing else changes. Pilot records and documents are never deleted, so they are not listed here: their old versions are in each binder's history.</div></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <section className="card row">
        <label className="field"><span className="small">Backup</span>
          <select aria-label="Backup" value={stamp} disabled={busy} onChange={(e) => compare(e.target.value)}>
            <option value="">Choose a backup…</option>
            {snaps.data.map((s) => <option key={s.stamp} value={s.stamp}>{fmtTime(s.at)}{s.hourly ? ' (hourly)' : ''}</option>)}
          </select></label>
        {!snaps.data.length && <span className="small muted">No backups on this server yet.</span>}
      </section>
      {stamp && !diffs && busy && <Loading />}
      {diffs && !diffs.length && <section className="card"><p className="small" style={{ margin: 0 }}>Nothing is different from that backup.</p></section>}
      {groups.map(([k, list]) => (
        <section key={k} className="card" style={{ overflowX: 'auto' }}>
          <h2>{KIND[k]}</h2>
          <table className="list"><thead><tr><th>What</th><th>In the backup</th><th>Now</th><th /></tr></thead>
            <tbody>{list.map((d) => (
              <tr key={`${d.kind}-${d.id}`}>
                <td className="small"><b style={{ fontWeight: 500 }}>{d.label}</b><div className="tiny muted">{d.change === 'deleted' ? 'Deleted since' : 'Changed since'}</div></td>
                <td className="small">{d.before}</td>
                <td className="small">{d.now}</td>
                <td className="small" style={{ whiteSpace: 'nowrap' }}>
                  {d.revert ? <button className="btn" disabled={busy} onClick={() => putBack(d)}>{d.change === 'deleted' ? 'Bring back' : 'Put back'}</button> : null}
                  {d.note && <div className="tiny muted" style={{ maxWidth: 260, whiteSpace: 'normal' }}>{d.note}</div>}
                </td>
              </tr>))}</tbody>
          </table>
        </section>
      ))}
    </>
  );
}
