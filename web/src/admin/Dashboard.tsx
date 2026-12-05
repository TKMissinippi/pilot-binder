import { useState } from 'react';
import { api, type Me, type Status } from '../api';
import { navigate } from '../router';
import { fmt, fmtTime, daysText, Loading, ProgressBar, StatusBadge, useLoad } from '../ui';

interface Dash {
  on: string; counts: Record<string, number>;
  upcoming: { date: string; days: number; pilotId: number; pilot: string; itemId: number; item: string; section: string; status: Status; pending: boolean; essential: boolean }[];
  missing: { pilotId: number; pilot: string; itemId: number; item: string; section: string; essential: boolean }[];
  /** Binders with items still not done: one line per pilot instead of one per item. */
  progress: { pilotId: number; pilot: string; total: number; done: number; waiting: number; todo: number; expired: number; na: number }[];
  pendingProfile: number; pendingForYou: number; storage?: { issues: number; staged: number }; lastBackup?: { at: string; ok: boolean; verified?: boolean; error?: string };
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
    ['missing', 'Assigned, not done', c.missing, `${new Set(data.missing.map((m) => m.pilotId)).size} binders being filled`],
    ['due30', 'Due in 30 days', c.due30, ''],
    ['due90', 'Due in 31 to 90 days', c.due60 + c.due90, ''],
    ['all', 'Everything', data.upcoming.length + new Set(data.missing.map((m) => m.pilotId)).size, `Next ${days} days`],
  ];
  const rows = data.upcoming.map((u) => ({ ...u, kind: u.status as string }))
    .filter((r) => win === 'all' || (win === 'due90' ? r.kind === 'due60' || r.kind === 'due90' : r.kind === win))
    .sort((a, b) => a.days - b.days);
  // A new hire has dozens of items not done yet. They show as one line per pilot, below the dated items, so a real
  // expiry is never buried under them.
  const missingBy = new Map<number, Dash['missing']>();
  for (const m of data.missing) missingBy.set(m.pilotId, [...(missingBy.get(m.pilotId) ?? []), m]);
  const binders = (win === 'all' || win === 'missing') ? data.progress.filter((b) => missingBy.has(b.pilotId)).sort((a, b) => a.done / a.total - b.done / b.total) : [];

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
        {rows.length === 0 && binders.length === 0 ? <p className="muted">Nothing here.</p> : rows.length === 0 ? null : (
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
        {binders.length > 0 && (
          <div style={{ marginTop: rows.length ? 18 : 0 }}>
            <h3 style={{ marginBottom: 6 }}>Binders still being filled</h3>
            <table className="list" data-testid="binders-filling">
              <thead><tr><th>Pilot</th><th>On file</th><th>Not done</th></tr></thead>
              <tbody>
                {binders.map((b) => {
                  const m = missingBy.get(b.pilotId)!;
                  const essential = m.filter((x) => x.essential).length;
                  return (
                    <tr key={b.pilotId} className="click" onClick={() => navigate(`/pilots/${b.pilotId}?todo=1`)}>
                      <td>{b.pilot}</td>
                      <td style={{ minWidth: 200 }}><ProgressBar p={b} compact /><div className="tiny muted" style={{ marginTop: 4 }}>{b.done} of {b.total} on file{b.waiting ? ` · ${b.waiting} waiting for approval` : ''}</div></td>
                      <td><span className="badge b-missing">{m.length} not done</span>{essential > 0 && <div className="tiny muted" style={{ marginTop: 4 }}>{essential} essential</div>}</td>
                    </tr>
                  );
                })}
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
  // Matches the approval queue's badge: what this person can approve. The rest wait for someone else (for example
  // records this person entered), said separately so the two numbers never seem to disagree.
  const others = Math.max(0, d.counts.pending - d.pendingForYou);
  if (d.pendingForYou) notes.push(`${d.pendingForYou} record${d.pendingForYou === 1 ? '' : 's'} for you to approve${others ? ` (${others} more waiting for someone else)` : ''}.`);
  else if (others) notes.push(`${others} record${others === 1 ? ' is' : 's are'} waiting for someone else to approve.`);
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
