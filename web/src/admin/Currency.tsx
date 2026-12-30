import { useEffect, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, daysText, Loading, useLoad } from '../ui';
import { keepInUrl, printedLine } from './reportPick';
import './reports.css';

interface Row { pilotId: number; name: string; positions: string[]; fleets: { fleet: string; legal: boolean }[]; blockers: { item: string; status: string }[]; nextLapse: { item: string; on: string; daysLeft: number } | null }
type Show = '' | 'notready' | 'ready';
const WHY: Record<string, string> = { missing: 'Not done', pending: 'Waiting for approval', expired: 'Expired', overdue: 'Overdue', hidden: 'Ask the Chief Pilot' };
const isReady = (r: Row) => r.blockers.length === 0;

/** Who is legal to fly which fleet today. Read-only, for crew scheduling. Those who can't fly come first, with why. */
export function Currency() {
  const c = useLoad(() => api.get<Row[]>('/currency'));
  const [fleet, setFleet] = useState(() => new URLSearchParams(location.search).get('fleet') ?? '');
  const [show, setShow] = useState<Show>(() => { const v = new URLSearchParams(location.search).get('show'); return v === 'ready' || v === 'notready' ? v : ''; });
  useEffect(() => keepInUrl({ fleet, show }), [fleet, show]);
  if (!c.data) return <Loading error={c.error} />;
  const fleets = [...new Set(c.data.flatMap((r) => r.fleets.map((f) => f.fleet)))].filter(Boolean).sort();
  const crew = c.data.filter((r) => !fleet || r.fleets.some((f) => f.fleet === fleet));
  const ready = crew.filter(isReady).length;
  const rows = crew.filter((r) => !show || isReady(r) === (show === 'ready')).sort((a, b) => +isReady(a) - +isReady(b) || a.name.localeCompare(b.name));
  return (
    <>
      <div className="rp-head">
        <div><h1>Crew currency</h1><div className="muted small">{ready} of {crew.length} ready</div></div>
        <div className="rp-actions no-print"><button className="btn" onClick={() => window.print()}>Print</button></div>
      </div>
      <div className="rp-chiprow no-print">
        <div className="chips" role="group" aria-label="Fleet">
          {['', ...fleets].map((f) => <button key={f} className={`chip ${fleet === f ? 'on' : ''}`} aria-pressed={fleet === f} onClick={() => setFleet(f)}>{f || 'All fleets'}</button>)}
        </div>
        <div className="chips" role="group" aria-label="Show">
          {([['', 'Everyone', crew.length], ['notready', 'Not ready', crew.length - ready], ['ready', 'Ready', ready]] as const).map(([k, l, n]) => <button key={k} className={`chip ${show === k ? 'on' : ''}`} aria-pressed={show === k} onClick={() => setShow(k)}>{l} ({n})</button>)}
        </div>
      </div>
      <section className="card rp-results">
        <table className="list rp-crew">
          <thead><tr><th>Pilot</th><th>Today</th><th>Why not</th><th>Next to expire</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.pilotId} className="click" onClick={() => navigate(`/pilots/${r.pilotId}`)}>
              <td><button type="button" className="rp-name" onClick={(e) => { e.stopPropagation(); navigate(`/pilots/${r.pilotId}`); }}>{r.name}</button><div className="small muted">{r.positions.join(', ') || 'No position'}</div></td>
              <td><span className={`badge ${isReady(r) ? 'b-current' : 'b-expired'}`}>{isReady(r) ? 'Ready' : 'Not ready'}</span></td>
              <td className={isReady(r) ? 'empty' : ''}>{r.blockers.map((b, i) => <div key={i} className="rp-why"><span>{b.item}</span><small>{WHY[b.status] ?? b.status}</small></div>)}</td>
              <td className={r.nextLapse ? '' : 'empty'}>{r.nextLapse && <><span className="rp-only-phone small muted">Next to expire: </span>{r.nextLapse.item}<div className="small muted">{fmt(r.nextLapse.on)}, {daysText(r.nextLapse.daysLeft)}</div></>}</td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={4} className="muted">Nobody here.</td></tr>}</tbody>
        </table>
        {printedLine(`${fleet ? `Fleet: ${fleet}.` : 'All fleets.'}${show === 'notready' ? ' Not ready only.' : show === 'ready' ? ' Ready only.' : ''}`)}
      </section>
    </>
  );
}
