import { useState } from 'react';
import { api, type Me, type Status } from '../api';
import { navigate } from '../router';
import { fmt, fmtTime, daysText, Loading, StatusBadge, useLoad } from '../ui';

interface Dash {
  on: string; counts: Record<string, number>;
  upcoming: { date: string; days: number; pilotId: number; pilot: string; itemId: number; item: string; section: string; status: Status; pending: boolean; essential: boolean }[];
  missing: { pilotId: number; pilot: string; itemId: number; item: string; section: string; essential: boolean }[];
  pendingProfile: number; storage?: { issues: number; staged: number }; lastBackup?: { at: string; ok: boolean; verified?: boolean; error?: string };
  backup?: { ok: boolean; problems: { code: string; message: string }[] }; keyCopies?: string | null;
}
type Win = 'all' | 'expired' | 'missing' | 'due30' | 'due90';

export function Dashboard({ me }: { me: Me }) {
  const [days, setDays] = useState(90);
  const { data, error } = useLoad(() => api.get<Dash>(`/dashboard?days=${days}`), [days]);
  const [win, setWin] = useState<Win>('all');
  if (!data) return <Loading error={error} />;
  const c = data.counts;
  const kpis: [Win, string, number, string][] = [
    ['expired', 'Expired', c.expired, 'Cannot be rostered'],
    ['missing', 'Assigned, not done', c.missing, 'From tags and new training'],
    ['due30', 'Due in 30 days', c.due30, ''],
    ['due90', 'Due in 31 to 90 days', c.due60 + c.due90, ''],
    ['all', 'Everything', data.upcoming.length + data.missing.length, `Next ${days} days`],
  ];
  const rows = [
    ...data.upcoming.map((u) => ({ ...u, kind: u.status as string })),
    ...data.missing.map((m) => ({ ...m, date: '', days: -99999, status: 'missing' as Status, pending: false, kind: 'missing' })),
  ].filter((r) => win === 'all' || (win === 'due90' ? r.kind === 'due60' || r.kind === 'due90' : r.kind === win))
    .sort((a, b) => a.days - b.days);

  return (
    <>
      <div className="row between">
        <div><h1>Dashboard</h1><div className="muted small">Who and what expires, by day. Today is {fmt(data.on)}.</div></div>
        <label className="field" style={{ minWidth: 160 }}><span className="small">Look ahead</span>
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>{[30, 60, 90, 180, 365].map((d) => <option key={d} value={d}>{d} days</option>)}</select>
        </label>
      </div>
      {me.role === 'admin' && <AdminAlerts d={data} />}
      <div className="kpis">
        {kpis.map(([k, label, n, sub]) => (
          <button key={k} className={`kpi ${win === k ? 'sel' : ''}`} onClick={() => setWin(k)} aria-pressed={win === k}>
            <span className="small muted">{label}</span><b style={{ color: k === 'expired' || k === 'missing' ? 'var(--bad)' : k === 'due30' ? 'var(--warn)' : undefined }}>{n}</b>{sub && <span className="tiny muted">{sub}</span>}
          </button>
        ))}
      </div>
      <section className="card">
        <h2 style={{ marginBottom: 8 }}>{win === 'all' ? 'Everything coming up' : kpis.find((k) => k[0] === win)![1]}</h2>
        {rows.length === 0 ? <p className="muted">Nothing here.</p> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="list">
              <thead><tr><th>Date</th><th>Pilot</th><th>Item</th><th>Section</th><th>Status</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.pilotId}-${r.itemId}`} className="click" onClick={() => navigate(`/pilots/${r.pilotId}?item=${r.itemId}`)}>
                    <td style={{ whiteSpace: 'nowrap' }}>{r.date ? <>{fmt(r.date)}<div className="tiny muted">{daysText(r.days)}</div></> : <span className="muted">Not done</span>}</td>
                    <td>{r.pilot}</td><td>{r.item}{!r.essential && <div className="tiny muted">Not essential</div>}</td><td className="small muted">{r.section}</td>
                    <td><StatusBadge s={r.status} />{r.pending && <div className="tiny" style={{ marginTop: 4 }}>Renewal waiting for approval</div>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function AdminAlerts({ d }: { d: Dash }) {
  const notes: string[] = [];
  if (d.counts.pending) notes.push(`${d.counts.pending} record${d.counts.pending === 1 ? '' : 's'} waiting for approval.`);
  if (d.pendingProfile) notes.push(`${d.pendingProfile} personal detail change${d.pendingProfile === 1 ? '' : 's'} to approve.`);
  if (d.storage?.issues) notes.push(`${d.storage.issues} storage issue${d.storage.issues === 1 ? '' : 's'} to look at (Admin settings).`);
  if (d.storage?.staged) notes.push(`${d.storage.staged} document${d.storage.staged === 1 ? '' : 's'} not yet copied to SharePoint; they retry automatically.`);
  // Backup health (server side: lib/backupRun.ts backupHealth): failed, stale, or not copied off the server.
  if (d.backup) for (const p of d.backup.problems) notes.push(p.message);
  if (d.keyCopies) notes.push(d.keyCopies);
  else if (!d.lastBackup) notes.push('No nightly backup has run yet.');
  else if (d.lastBackup.ok === false || d.lastBackup.verified === false) notes.push(`Last backup (${fmtTime(d.lastBackup.at)}) failed: ${d.lastBackup.error ?? 'check the server log'}.`);
  if (!notes.length) return null;
  return <div className="card" style={{ borderColor: '#F4B5AE' }}><ul style={{ margin: 0, paddingLeft: 18 }}>{notes.map((n) => <li key={n} className="small">{n}</li>)}</ul></div>;
}
