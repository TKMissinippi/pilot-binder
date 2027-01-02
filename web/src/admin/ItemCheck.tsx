// Check items (Reports, and the Binders page's Check items): pick items and see who is valid on each. Worked out on the
// server (lib/reports.ts) from the same binders as the dashboard.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { downloadCsv } from '../csv';
import { navigate } from '../router';
import { fmt, Loading, useLoad } from '../ui';
import { idsFromUrl, jobGroups, keepInUrl, PickMany, plural, printedLine, useReportOptions } from './reportPick';
import './reports.css';

type Standing = 'valid' | 'expiring' | 'expired' | 'missing' | 'pending' | 'not_required';
interface Cell { standing: Standing; status: string | null; completedOn: string | null; expiresOn: string | null; daysLeft: number | null; na: boolean }
interface Check {
  on: string; items: { id: number; name: string; sectionNum: string; section: string }[];
  rows: { pilotId: number; pilot: string; cells: Record<number, Cell>; required: number; valid: number; complete: boolean }[];
  byItem: Record<number, Record<Standing, number>>;
}
const STANDING: Record<Standing, [string, string]> = {
  valid: ['b-current', 'Valid'], expiring: ['b-due30', 'Expires soon'], expired: ['b-expired', 'Expired'],
  missing: ['b-missing', 'Not done'], pending: ['b-pending', 'Waiting for approval'], not_required: ['', 'Not required'],
};
type Only = 'all' | 'incomplete' | 'complete';
const param = (k: string) => new URLSearchParams(location.search).get(k);
const cellText = (c: Cell) => (c.na ? 'Not applicable' : STANDING[c.standing][1]);

/** Pick one or more items and see, for each person, whether they are valid on each and complete on all. */
export function ItemCheck() {
  const opts = useReportOptions();
  const [chosen, setItems] = useState<number[]>(() => idsFromUrl('items'));
  const [pilots, setPilots] = useState<number[]>(() => idsFromUrl('pilots'));
  const [everyone, setEveryone] = useState(() => param('everyone') === '1');
  const [only, setOnly] = useState<Only>(() => { const v = param('show'); return v === 'incomplete' || v === 'complete' ? v : 'all'; });
  // An item in a saved link that has since been removed, or that this person may not see, is not counted.
  const items = opts.data ? chosen.filter((id) => opts.data!.items.some((i) => i.id === id)) : chosen;
  const qs = `items=${items.join(',')}&pilots=${pilots.join(',')}&everyone=${everyone ? 1 : 0}`;
  const r = useLoad(() => (opts.data && items.length ? api.get<Check>(`/reports/items?${qs}`) : Promise.resolve(null)), [qs, !opts.data]);
  useEffect(() => keepInUrl({ pilots: pilots.join(','), items: chosen.join(','), everyone: everyone ? '1' : '', show: only === 'all' ? '' : only }), [chosen, pilots, everyone, only, !opts.data]); // again once loaded: the Binders page tidies the address as it opens
  const sections = useMemo(() => Object.fromEntries((opts.data?.sections ?? []).map((s) => [s.num, `${s.num} ${s.name}`])), [opts.data]);
  if (!opts.data) return <Loading error={opts.error} />;
  const o = opts.data;
  const all = r.data?.rows ?? [];
  const complete = all.filter((x) => x.complete).length;
  const rows = all.filter((x) => only === 'all' || (only === 'complete' ? x.complete : !x.complete));
  const pick = { label: 'Items to check', noun: ['item', 'items'] as [string, string], options: o.items.map((i) => ({ id: i.id, name: i.name, group: i.sectionNum })), groups: sections, value: items, onChange: setItems };

  function csv() {
    if (!r.data) return;
    const d = r.data;
    downloadCsv(`item-check-${d.on}.csv`, [
      ['Name', ...d.items.flatMap((i) => [`${i.name}`, `${i.name} expires`]), 'Complete'],
      ...rows.map((x) => [x.pilot, ...d.items.flatMap((i) => [cellText(x.cells[i.id]), x.cells[i.id].expiresOn ?? '']), x.complete ? 'Yes' : `No (${x.valid} of ${x.required} valid)`]),
    ]);
  }

  if (!items.length) return (
    <section className="card rp-empty">
      <p className="muted">No items chosen</p>
      <PickMany {...pick} all="Choose items" primary />
    </section>
  );
  return (
    <>
      <section className="card rp-bar no-print">
        <div className="rp-bar-row">
          <PickMany {...pick} all="Choose items" />
          <PickMany label="People" all="Everyone" noun={['person', 'people']} options={o.pilots} value={pilots} onChange={setPilots} quick={jobGroups(o)} everyIsAll />
          <label className="check rp-check"><input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} /> Include people who don't need them</label>
          <div className="rp-end"><button className="btn" onClick={csv} disabled={!r.data}>Spreadsheet</button><button className="btn" onClick={() => window.print()} disabled={!r.data}>Print</button></div>
        </div>
      </section>
      {!r.data ? <Loading error={r.error} /> : (
        <section className="card rp-results">
          <div className="rp-results-head">
            <h2 aria-live="polite"><b>{complete} of {all.length}</b> valid on {r.data.items.length === 1 ? r.data.items[0].name : `all ${r.data.items.length} items`}</h2>
            <div className="chips no-print" role="group" aria-label="Show">
              {([['all', 'Everyone', all.length], ['incomplete', 'Not complete', all.length - complete], ['complete', 'Complete', complete]] as const).map(([k, l, n]) => <button key={k} className={`chip ${only === k ? 'on' : ''}`} aria-pressed={only === k} onClick={() => setOnly(k)}>{l} ({n})</button>)}
            </div>
          </div>
          <div className="rp-scroll">
            <table className="list rp-matrix" data-testid="item-check">
              <thead>
                <tr><th className="who">Name</th>{r.data.items.map((i) => {
                  const c = r.data!.byItem[i.id];
                  const need = c.valid + c.expiring + c.expired + c.missing + c.pending;
                  return <th key={i.id}><b>{i.name}</b><span>{c.valid + c.expiring} of {need} valid</span></th>;
                })}{r.data.items.length > 1 && <th>All items</th>}</tr>
              </thead>
              <tbody>
                {rows.map((x) => (
                  <tr key={x.pilotId}>
                    <td className="who"><button className="rp-name" onClick={() => navigate(`/pilots/${x.pilotId}`)}>{x.pilot}</button></td>
                    {r.data!.items.map((i) => {
                      const c = x.cells[i.id];
                      if (c.standing === 'not_required') return <td key={i.id} className="small muted">Not required</td>;
                      return (
                        <td key={i.id}>
                          <button type="button" className="rp-cell" onClick={() => navigate(`/pilots/${x.pilotId}?item=${i.id}`)} aria-label={`${x.pilot}, ${i.name}: ${cellText(c)}`}>
                            <span className={`badge ${STANDING[c.standing][0]}`}>{cellText(c)}</span>
                            {c.expiresOn ? <small>{c.standing === 'expired' ? 'Expired' : 'Until'} {fmt(c.expiresOn)}</small> : c.completedOn ? <small>Done {fmt(c.completedOn)}</small> : null}
                          </button>
                        </td>
                      );
                    })}
                    {r.data!.items.length > 1 && <td className="small">{x.required === 0 ? <span className="muted">Not required</span> : x.complete ? <span className="badge b-current">Complete</span> : `${x.valid} of ${x.required}`}</td>}
                  </tr>
                ))}
                {rows.length === 0 && <tr><td colSpan={r.data.items.length + 2} className="muted">{all.length ? 'Nobody here.' : 'Nobody selected needs these items.'}</td></tr>}
              </tbody>
            </table>
          </div>
          {printedLine(`As of ${fmt(r.data.on)}. ${only === 'incomplete' ? 'Not complete only. ' : only === 'complete' ? 'Complete only. ' : ''}${plural(rows.length, 'person', 'people')}.`)}
        </section>
      )}
    </>
  );
}
