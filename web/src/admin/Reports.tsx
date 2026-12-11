import { useMemo, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, daysText, Loading, Modal, useLoad } from '../ui';

// Reports: the 30/60/90-day expiry report (Reports page) and the item check (Library, Check items).
// Both are worked out on the server (lib/reports.ts) from the same binders as the dashboard.

interface Options { sections: { num: string; name: string }[]; items: { id: number; name: string; sectionNum: string }[]; pilots: { id: number; name: string }[] }
type Band = 'expired' | 'd30' | 'd60' | 'd90' | 'later';
interface Row { pilotId: number; pilot: string; itemId: number; item: string; sectionNum: string; section: string; expiresOn: string; days: number; band: Band; pending: boolean; essential: boolean }
interface MissingRow { pilotId: number; pilot: string; itemId: number; item: string; section: string; essential: boolean; pending: boolean; dueBy: string | null }
interface Expiry { on: string; days: number; pilots: { id: number; name: string }[]; rows: Row[]; missing: MissingRow[]; totals: Record<Band | 'missing', number> }

const BANDS: { key: Band; title: string; colour?: string }[] = [
  { key: 'expired', title: 'Already expired', colour: 'var(--bad)' },
  { key: 'd30', title: 'Expiring within 30 days', colour: 'var(--warn)' },
  { key: 'd60', title: 'Expiring in 31 to 60 days', colour: '#93370D' },
  { key: 'd90', title: 'Expiring in 61 to 90 days' },
];

export const useReportOptions = () => useLoad(() => api.get<Options>('/reports/options'));

function downloadCsv(name: string, lines: string[][]) {
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const blob = new Blob([lines.map((l) => l.map(esc).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const printedLine = (what: string) => <p className="tiny muted print-only">Printed from PTR, {new Date().toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })}. {what}</p>;

/** A button that says what is chosen ("All pilots", "3 pilots") and opens a list with a search box to tick them. */
export function PickMany<T extends string | number>({ label, all, noun, options, value, onChange, groups }: {
  label: string; all: string; noun: [string, string]; options: { id: T; name: string; group?: string }[]; value: T[]; onChange: (v: T[]) => void; groups?: Record<string, string>;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [draft, setDraft] = useState<T[]>(value);
  const shown = options.filter((o) => !q || o.name.toLowerCase().includes(q.toLowerCase()) || (o.group && groups?.[o.group]?.toLowerCase().includes(q.toLowerCase())));
  const byGroup = new Map<string, typeof shown>();
  for (const o of shown) byGroup.set(o.group ?? '', [...(byGroup.get(o.group ?? '') ?? []), o]);
  const toggle = (id: T) => setDraft((d) => (d.includes(id) ? d.filter((x) => x !== id) : [...d, id]));
  const text = value.length === 0 ? all : value.length === 1 ? options.find((o) => o.id === value[0])?.name ?? `1 ${noun[0]}` : `${value.length} ${noun[1]}`;
  return (
    <div className="field"><span className="small">{label}</span>
      <button type="button" className="btn" style={{ justifyContent: 'space-between', minWidth: 200 }} onClick={() => { setDraft(value); setQ(''); setOpen(true); }} aria-label={`${label}: ${text}`}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{text}</span><span aria-hidden>▾</span>
      </button>
      {open && (
        <Modal title={label} onClose={() => setOpen(false)}>
          <input type="search" autoFocus placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} aria-label={`Search ${noun[1]}`} style={{ width: '100%' }} />
          <div className="row" style={{ gap: 8, margin: '8px 0' }}>
            <button type="button" className="btn link small" onClick={() => setDraft([...new Set([...draft, ...shown.map((o) => o.id)])])}>Tick all shown</button>
            <button type="button" className="btn link small" onClick={() => setDraft([])}>Clear</button>
            <span className="small muted">{draft.length === 0 ? all : `${draft.length} chosen`}</span>
          </div>
          <div style={{ maxHeight: '50vh', overflowY: 'auto' }} data-testid="pick-list">
            {[...byGroup].map(([g, os]) => (
              <div key={g}>
                {g && <div className="small" style={{ fontWeight: 600, margin: '10px 0 4px' }}>{groups?.[g] ?? g}
                  <button type="button" className="btn link tiny" style={{ marginLeft: 8 }} onClick={() => { const ids = os.map((o) => o.id); const allOn = ids.every((i) => draft.includes(i)); setDraft(allOn ? draft.filter((d) => !ids.includes(d)) : [...new Set([...draft, ...ids])]); }}>{os.every((o) => draft.includes(o.id)) ? 'untick section' : 'tick section'}</button>
                </div>}
                {os.map((o) => <label key={String(o.id)} className="check" style={{ display: 'flex', padding: '4px 0' }}><input type="checkbox" checked={draft.includes(o.id)} onChange={() => toggle(o.id)} /> {o.name}</label>)}
              </div>
            ))}
            {shown.length === 0 && <p className="muted small">Nothing matches.</p>}
          </div>
          <div className="row" style={{ marginTop: 12 }}><button type="button" className="btn primary" onClick={() => { onChange(draft); setOpen(false); }}>Done</button><button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button></div>
        </Modal>
      )}
    </div>
  );
}

/** 30/60/90-day expiry report: what expires in the chosen sections, for the chosen pilots. Print or download. */
export function Reports() {
  const opts = useReportOptions();
  const [days, setDays] = useState(90);
  const [sections, setSections] = useState<string[]>([]);
  const [pilots, setPilots] = useState<number[]>([]);
  const [expired, setExpired] = useState(true);
  const [missing, setMissing] = useState(false);
  const [by, setBy] = useState<'date' | 'pilot'>('date');
  const qs = `days=${days}&sections=${sections.join(',')}&pilots=${pilots.join(',')}&expired=${expired ? 1 : 0}&missing=${missing ? 1 : 0}`;
  const r = useLoad(() => api.get<Expiry>(`/reports/expiry?${qs}`), [qs]);
  if (!opts.data) return <Loading error={opts.error} />;
  const o = opts.data;
  const secName = Object.fromEntries(o.sections.map((s) => [s.num, `${s.num} ${s.name}`]));
  const scope = `${sections.length ? sections.map((s) => secName[s] ?? s).join(', ') : 'All sections'} · ${pilots.length ? `${pilots.length === 1 ? o.pilots.find((p) => p.id === pilots[0])?.name : `${pilots.length} pilots`}` : 'All active pilots'}`;
  const bands = BANDS.filter((b) => (b.key !== 'expired' || expired) && (b.key === 'expired' || b.key === 'd30' || (b.key === 'd60' && days > 30) || (b.key === 'd90' && days > 60)));

  function csv() {
    if (!r.data) return;
    const label = Object.fromEntries(BANDS.map((b) => [b.key, b.title]));
    downloadCsv(`expiry-report-${days}-days-${r.data.on}.csv`, [
      ['Pilot', 'Section', 'Item', 'Expires', 'Days left', 'Group', 'Essential', 'Renewal waiting for approval'],
      ...r.data.rows.map((x) => [x.pilot, x.section, x.item, x.expiresOn, String(x.days), label[x.band] ?? '', x.essential ? 'Yes' : 'No', x.pending ? 'Yes' : 'No']),
      ...r.data.missing.map((x) => [x.pilot, x.section, x.item, '', '', x.dueBy ? `New, due by ${x.dueBy}` : 'Assigned, not done', x.essential ? 'Yes' : 'No', x.pending ? 'Yes' : 'No']),
    ]);
  }

  return (
    <>
      <div className="row between">
        <div><h1>Expiry reports</h1><div className="muted small">What runs out in the next 30, 60 or 90 days. Pick the sections and pilots to check.</div></div>
        <div className="row no-print"><button className="btn" onClick={csv} disabled={!r.data}>Download CSV</button><button className="btn" onClick={() => window.print()} disabled={!r.data}>Print</button></div>
      </div>
      <section className="card no-print" style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-end' }}>
        <div className="field"><span className="small">Look ahead</span>
          <div className="chips" role="group" aria-label="Look ahead">
            {[30, 60, 90].map((d) => <button key={d} type="button" className={`chip ${days === d ? 'on' : ''}`} aria-pressed={days === d} onClick={() => setDays(d)}>{d} days</button>)}
          </div>
        </div>
        <PickMany label="Sections to check" all="All sections" noun={['section', 'sections']} options={o.sections.map((s) => ({ id: s.num, name: `${s.num} ${s.name}` }))} value={sections} onChange={setSections} />
        <PickMany label="Pilots" all="All active pilots" noun={['pilot', 'pilots']} options={o.pilots} value={pilots} onChange={setPilots} />
        <label className="field"><span className="small">List by</span>
          <select value={by} onChange={(e) => setBy(e.target.value as 'date' | 'pilot')}><option value="date">Date</option><option value="pilot">Pilot</option></select>
        </label>
        <div className="col" style={{ gap: 4 }}>
          <label className="check"><input type="checkbox" checked={expired} onChange={(e) => setExpired(e.target.checked)} /> Include what has already expired</label>
          <label className="check"><input type="checkbox" checked={missing} onChange={(e) => setMissing(e.target.checked)} /> Include what is assigned but not done</label>
        </div>
      </section>
      <div className="print-only"><b>{days}-day expiry report</b> · {scope}</div>
      {!r.data ? <Loading error={r.error} /> : (
        <>
          <div className="small muted" style={{ margin: '4px 0 10px' }}>As of {fmt(r.data.on)} · {scope}</div>
          <div className="kpis">
            {bands.map((b) => <div key={b.key} className="kpi" style={{ cursor: 'default' }}><span className="small muted">{b.title}</span><b style={{ color: b.colour }}>{r.data!.totals[b.key]}</b></div>)}
            {missing && <div className="kpi" style={{ cursor: 'default' }}><span className="small muted">Assigned, not done</span><b style={{ color: 'var(--bad)' }}>{r.data.totals.missing}</b></div>}
          </div>
          {by === 'date' ? bands.map((b) => <BandTable key={b.key} title={b.title} colour={b.colour} rows={r.data!.rows.filter((x) => x.band === b.key)} />)
            : <ByPilot rows={r.data.rows} missing={r.data.missing} />}
          {by === 'date' && missing && <MissingTable rows={r.data.missing} />}
          {printedLine(`${r.data.rows.length} dated item${r.data.rows.length === 1 ? '' : 's'}${missing ? `, ${r.data.missing.length} not done` : ''}.`)}
        </>
      )}
    </>
  );
}

function BandTable({ title, colour, rows }: { title: string; colour?: string; rows: Row[] }) {
  return (
    <section className="card" style={{ marginTop: 16 }} data-testid="expiry-band">
      <h2 style={{ marginBottom: 8, color: colour }}>{title} <span className="muted small">({rows.length})</span></h2>
      {rows.length === 0 ? <p className="muted small">Nothing.</p> : (
        <div style={{ overflowX: 'auto' }}>
          <table className="list">
            <thead><tr><th>Expires</th><th>Pilot</th><th>Item</th><th>Section</th></tr></thead>
            <tbody>{rows.map((x) => (
              <tr key={`${x.pilotId}-${x.itemId}`} className="click" onClick={() => navigate(`/pilots/${x.pilotId}?item=${x.itemId}`)}>
                <td style={{ whiteSpace: 'nowrap' }}>{fmt(x.expiresOn)}<div className="tiny muted">{x.days <= 0 ? `Expired ${daysText(x.days)}` : daysText(x.days)}</div></td>
                <td>{x.pilot}</td>
                <td>{x.item}{!x.essential && <div className="tiny muted">Not essential</div>}{x.pending && <div className="tiny" style={{ color: 'var(--info)' }}>Renewal waiting for approval</div>}</td>
                <td className="small muted">{x.section}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function MissingTable({ rows }: { rows: MissingRow[] }) {
  return (
    <section className="card" style={{ marginTop: 16 }}>
      <h2 style={{ marginBottom: 8 }}>Assigned, not done <span className="muted small">({rows.length})</span></h2>
      {rows.length === 0 ? <p className="muted small">Nothing.</p> : (
        <table className="list">
          <thead><tr><th>Pilot</th><th>Item</th><th>Section</th></tr></thead>
          <tbody>{rows.map((x) => (
            <tr key={`${x.pilotId}-${x.itemId}`} className="click" onClick={() => navigate(`/pilots/${x.pilotId}?item=${x.itemId}`)}>
              <td>{x.pilot}</td><td>{x.item}{x.dueBy && <div className="tiny muted">New item, due by {fmt(x.dueBy)}</div>}{x.pending && <div className="tiny" style={{ color: 'var(--info)' }}>Waiting for approval</div>}</td><td className="small muted">{x.section}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}

const BAND_BADGE: Record<Band, [string, string]> = { expired: ['b-expired', 'Expired'], d30: ['b-due30', '30 days'], d60: ['b-due60', '60 days'], d90: ['b-due90', '90 days'], later: ['b-current', 'Later'] };
function ByPilot({ rows, missing }: { rows: Row[]; missing: MissingRow[] }) {
  const names = [...new Set([...rows, ...missing].map((x) => `${x.pilot}\u0000${x.pilotId}`))].sort();
  if (!names.length) return <section className="card" style={{ marginTop: 16 }}><p className="muted small">Nothing.</p></section>;
  return (
    <>
      {names.map((n) => {
        const [name, id] = n.split('\u0000');
        const mine = rows.filter((x) => String(x.pilotId) === id);
        const todo = missing.filter((x) => String(x.pilotId) === id);
        return (
          <section key={id} className="card" style={{ marginTop: 16, breakInside: 'avoid' }} data-testid="expiry-pilot">
            <h2 style={{ marginBottom: 8 }}><button className="btn link" style={{ fontSize: 'inherit', padding: 0 }} onClick={() => navigate(`/pilots/${id}`)}>{name}</button></h2>
            <table className="list">
              <thead><tr><th>Expires</th><th>Item</th><th>Section</th><th /></tr></thead>
              <tbody>
                {mine.map((x) => (
                  <tr key={x.itemId} className="click" onClick={() => navigate(`/pilots/${x.pilotId}?item=${x.itemId}`)}>
                    <td style={{ whiteSpace: 'nowrap' }}>{fmt(x.expiresOn)}<div className="tiny muted">{x.days <= 0 ? `Expired ${daysText(x.days)}` : daysText(x.days)}</div></td>
                    <td>{x.item}{x.pending && <div className="tiny" style={{ color: 'var(--info)' }}>Renewal waiting for approval</div>}</td><td className="small muted">{x.section}</td>
                    <td><span className={`badge ${BAND_BADGE[x.band][0]}`}>{BAND_BADGE[x.band][1]}</span></td>
                  </tr>
                ))}
                {todo.map((x) => (
                  <tr key={x.itemId} className="click" onClick={() => navigate(`/pilots/${x.pilotId}?item=${x.itemId}`)}>
                    <td><span className="muted">Not done</span></td><td>{x.item}{x.dueBy && <div className="tiny muted">New item, due by {fmt(x.dueBy)}</div>}</td><td className="small muted">{x.section}</td><td><span className="badge b-missing">Not done</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        );
      })}
    </>
  );
}

// ---- Item check (Library) ----

type Standing = 'valid' | 'expiring' | 'expired' | 'missing' | 'pending' | 'not_required';
interface Cell { standing: Standing; status: string | null; completedOn: string | null; expiresOn: string | null; daysLeft: number | null; na: boolean }
interface Check {
  on: string; items: { id: number; name: string; sectionNum: string; section: string }[];
  rows: { pilotId: number; pilot: string; cells: Record<number, Cell>; required: number; valid: number; complete: boolean }[];
  byItem: Record<number, Record<Standing, number>>;
}
const STANDING: Record<Standing, [string, string]> = {
  valid: ['b-current', 'Valid'], expiring: ['b-due30', 'Valid, expiring soon'], expired: ['b-expired', 'Expired'],
  missing: ['b-missing', 'Not done'], pending: ['b-pending', 'Waiting for approval'], not_required: ['', 'Not required'],
};
const cellText = (c: Cell) => (c.na ? 'Not applicable' : STANDING[c.standing][1]);

/** Pick one or more items and see, for each person, whether they are valid on each and complete on all. */
export function ItemCheck() {
  const opts = useReportOptions();
  const [items, setItems] = useState<number[]>([]);
  const [pilots, setPilots] = useState<number[]>([]);
  const [everyone, setEveryone] = useState(false);
  const [only, setOnly] = useState<'all' | 'incomplete' | 'complete'>('all');
  const qs = `items=${items.join(',')}&pilots=${pilots.join(',')}&everyone=${everyone ? 1 : 0}`;
  const r = useLoad(() => (items.length ? api.get<Check>(`/reports/items?${qs}`) : Promise.resolve(null)), [qs]);
  const sections = useMemo(() => Object.fromEntries((opts.data?.sections ?? []).map((s) => [s.num, `${s.num} ${s.name}`])), [opts.data]);
  if (!opts.data) return <Loading error={opts.error} />;
  const o = opts.data;
  const rows = (r.data?.rows ?? []).filter((x) => only === 'all' || (only === 'complete' ? x.complete : !x.complete));
  const complete = (r.data?.rows ?? []).filter((x) => x.complete).length;

  function csv() {
    if (!r.data) return;
    const d = r.data;
    downloadCsv(`item-check-${d.on}.csv`, [
      ['Pilot', ...d.items.flatMap((i) => [`${i.name}`, `${i.name} expires`]), 'Complete'],
      ...rows.map((x) => [x.pilot, ...d.items.flatMap((i) => [cellText(x.cells[i.id]), x.cells[i.id].expiresOn ?? '']), x.complete ? 'Yes' : `No (${x.valid} of ${x.required} valid)`]),
    ]);
  }

  return (
    <>
      <section className="card no-print" style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-end' }}>
        <PickMany label="Items to check" all="Choose items…" noun={['item', 'items']} options={o.items.map((i) => ({ id: i.id, name: i.name, group: i.sectionNum }))} groups={sections} value={items} onChange={setItems} />
        <PickMany label="People" all="All active pilots" noun={['pilot', 'pilots']} options={o.pilots} value={pilots} onChange={setPilots} />
        <label className="check"><input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} /> Also show people who don't need these items</label>
        {r.data && <div className="row" style={{ marginLeft: 'auto' }}><button className="btn" onClick={csv}>Download CSV</button><button className="btn" onClick={() => window.print()}>Print</button></div>}
      </section>
      {items.length === 0 ? <section className="card"><p className="muted">Choose one or more items (for example a PPC and the CRM course) to see who is valid, who has expired and who has not done them yet.</p></section>
        : !r.data ? <Loading error={r.error} /> : (
          <section className="card" style={{ padding: '8px 16px' }}>
            <div className="print-only"><b>Item check</b> · {r.data.items.map((i) => i.name).join(', ')}</div>
            <div className="row between" style={{ padding: '8px 0' }}>
              <div className="small" aria-live="polite"><b>{complete} of {r.data.rows.length}</b> {r.data.rows.length === 1 ? 'person is' : 'people are'} valid on {r.data.items.length === 1 ? 'this item' : `all ${r.data.items.length} items`}. As of {fmt(r.data.on)}.</div>
              <div className="chips no-print" role="group" aria-label="Show">
                {([['all', 'Everyone'], ['incomplete', 'Not complete'], ['complete', 'Complete']] as const).map(([k, l]) => <button key={k} className={`chip ${only === k ? 'on' : ''}`} aria-pressed={only === k} onClick={() => setOnly(k)}>{l}</button>)}
              </div>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table className="list" data-testid="item-check">
                <thead>
                  <tr><th>Pilot</th>{r.data.items.map((i) => {
                    const c = r.data!.byItem[i.id];
                    const need = c.valid + c.expiring + c.expired + c.missing + c.pending;
                    return <th key={i.id} style={{ minWidth: 150 }}>{i.name}<div className="tiny muted" style={{ fontWeight: 400 }}>{i.section} · {c.valid + c.expiring} of {need} valid</div></th>;
                  })}<th>Complete</th></tr>
                </thead>
                <tbody>
                  {rows.map((x) => (
                    <tr key={x.pilotId}>
                      <td><button className="btn link" style={{ padding: 0, textAlign: 'left' }} onClick={() => navigate(`/pilots/${x.pilotId}`)}>{x.pilot}</button></td>
                      {r.data!.items.map((i) => {
                        const c = x.cells[i.id];
                        return (
                          <td key={i.id} className={c.standing === 'not_required' ? '' : 'click'} onClick={c.standing === 'not_required' ? undefined : () => navigate(`/pilots/${x.pilotId}?item=${i.id}`)}>
                            {c.standing === 'not_required' ? <span className="tiny muted">Not required</span> : <span className={`badge ${STANDING[c.standing][0]}`}>{cellText(c)}</span>}
                            {c.expiresOn ? <div className="tiny muted" style={{ marginTop: 2 }}>{c.standing === 'expired' ? 'Expired' : 'Until'} {fmt(c.expiresOn)}</div>
                              : c.completedOn ? <div className="tiny muted" style={{ marginTop: 2 }}>Done {fmt(c.completedOn)}</div> : null}
                          </td>
                        );
                      })}
                      <td>{x.required === 0 ? <span className="tiny muted">Needs none</span> : x.complete ? <span className="badge b-current">Complete</span> : <span className="badge b-missing">{x.valid} of {x.required}</span>}</td>
                    </tr>
                  ))}
                  {rows.length === 0 && <tr><td colSpan={r.data.items.length + 2} className="muted">{r.data.rows.length ? 'Nobody in this filter.' : 'Nobody chosen needs these items.'}</td></tr>}
                </tbody>
              </table>
            </div>
            {printedLine(`${rows.length} ${rows.length === 1 ? 'person' : 'people'}.`)}
          </section>
        )}
    </>
  );
}
