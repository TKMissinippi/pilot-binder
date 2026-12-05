import { useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, daysText, Loading, useLoad } from '../ui';

interface Row { pilotId: number; name: string; positions: string[]; fleets: { fleet: string; legal: boolean }[]; blockers: { item: string; status: string }[]; nextLapse: { item: string; on: string; daysLeft: number } | null }

/** Who is legal to fly which fleet today. Read-only, for crew scheduling. */
export function Currency() {
  const c = useLoad(() => api.get<Row[]>('/currency'));
  const [fleet, setFleet] = useState('');
  if (!c.data) return <Loading error={c.error} />;
  const fleets = [...new Set(c.data.flatMap((r) => r.fleets.map((f) => f.fleet)))].filter(Boolean).sort();
  const rows = c.data.filter((r) => !fleet || r.fleets.some((f) => f.fleet === fleet));
  const legal = rows.filter((r) => r.blockers.length === 0).length;
  return (
    <>
      <div className="row between">
        <div><h1>Crew currency</h1><div className="muted small">Ready means every item that grounds a pilot is current. {legal} of {rows.length} ready today.</div></div>
        <label className="field" style={{ minWidth: 180 }}><span className="small">Fleet</span><select value={fleet} onChange={(e) => setFleet(e.target.value)}><option value="">All fleets</option>{fleets.map((f) => <option key={f}>{f}</option>)}</select></label>
      </div>
      <section className="card" style={{ overflowX: 'auto' }}>
        <table className="list">
          <thead><tr><th>Pilot</th><th>Positions</th><th>Today</th><th>Next lapse</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.pilotId} className="click" onClick={() => navigate(`/pilots/${r.pilotId}`)}>
              <td><b>{r.name}</b></td><td className="small">{r.positions.join(', ') || '—'}</td>
              <td>{r.blockers.length === 0 ? <span className="badge b-current">Ready</span> : <><span className="badge b-due30">Not ready</span><div className="tiny" style={{ marginTop: 4 }}>Needs: {r.blockers.map((b) => b.status === 'hidden' ? `${b.item} (ask the Chief Pilot)` : `${b.item} (${b.status === 'missing' ? 'not done' : b.status})`).join(', ')}</div></>}</td>
              <td className="small">{r.nextLapse ? <>{r.nextLapse.item}<div className="tiny muted">{fmt(r.nextLapse.on)}, {daysText(r.nextLapse.daysLeft)}</div></> : '—'}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>
    </>
  );
}
