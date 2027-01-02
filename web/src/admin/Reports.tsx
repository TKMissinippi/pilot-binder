import { useEffect, useState } from 'react';
import { api } from '../api';
import { downloadCsv } from '../csv';
import { openDocument } from '../DocViewer';
import { navigate } from '../router';
import { fmt, Loading, useLoad } from '../ui';
import { idsFromUrl, jobGroups, keepInUrl, PickMany, plural, useReportOptions, Window, type Options } from './reportPick';
import { Seg, SkylineReport } from './SkylineReport';
import './reports.css';

export { ItemCheck } from './ItemCheck';

// Expiry reports: what runs out in the next 30, 60 or 90 days, on the screen and as a printed report. Worked out on the
// server (lib/reports.ts) from the same binders as the dashboard.

type Band = 'expired' | 'd30' | 'd60' | 'd90' | 'later';
interface Row { pilotId: number; pilot: string; itemId: number; item: string; sectionNum: string; section: string; expiresOn: string; days: number; band: Band; pending: boolean; essential: boolean }
interface MissingRow { pilotId: number; pilot: string; itemId: number; item: string; sectionNum: string; section: string; essential: boolean; pending: boolean; dueBy: string | null }
interface Expiry { on: string; days: number; pilots: { id: number; name: string }[]; rows: Row[]; missing: MissingRow[]; totals: Record<Band | 'missing', number> }

type Kind = Band | 'missing';
/** One thing to plan: a dated item in a band, or an item not done yet. */
interface Entry { pilotId: number; pilot: string; itemId: number; item: string; sectionNum: string; section: string; kind: Kind; date: string | null; days: number | null; pending: boolean; essential: boolean; dueBy: string | null }
const LABEL: Record<Kind, string> = { expired: 'Expired', missing: 'Not done', d30: 'Within 30 days', d60: '31 to 60 days', d90: '61 to 90 days', later: 'Later' };
const URGENT: Kind[] = ['expired', 'missing', 'd30', 'd60', 'd90', 'later'];
const byUrgency = (a: Entry, b: Entry) => URGENT.indexOf(a.kind) - URGENT.indexOf(b.kind) || (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.pilot.localeCompare(b.pilot);

function entriesOf(r: Expiry): Entry[] {
  return [
    ...r.rows.map((x) => ({ pilotId: x.pilotId, pilot: x.pilot, itemId: x.itemId, item: x.item, sectionNum: x.sectionNum, section: x.section, kind: x.band as Kind, date: x.expiresOn, days: x.days, pending: x.pending, essential: x.essential, dueBy: null })),
    ...r.missing.map((x) => ({ pilotId: x.pilotId, pilot: x.pilot, itemId: x.itemId, item: x.item, sectionNum: x.sectionNum, section: x.section, kind: 'missing' as Kind, date: x.dueBy, days: null, pending: x.pending, essential: x.essential, dueBy: x.dueBy })),
  ];
}
function groupsOf(es: Entry[], key: (e: Entry) => number | string) {
  const m = new Map<number | string, Entry[]>();
  for (const e of es) m.set(key(e), [...(m.get(key(e)) ?? []), e]);
  return [...m.values()].map((g) => g.sort(byUrgency)).sort((a, b) => byUrgency(a[0], b[0]));
}

/** Same rule as the server (lib/reports.ts isLeftOut): the same words in any order and case. */
const nameKey = (n: string) => n.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');

/** The people left out of the Practical training report, with a Change button for admins. Kept on the server, so
 *  a converted Skyline report leaves them out too. */
function LeftOut({ names, canEdit, onSaved }: { names: string[]; canEdit: boolean; onSaved: (n: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  async function save() {
    try {
      const r = await api.put<{ names: string[] }>('/reports/practical/left-out', { names: text.split('\n') });
      onSaved(r.names); setOpen(false);
    } catch (e) { setError((e as Error).message); }
  }
  return (
    <>
      <span><span data-testid="left-out">Left out: {names.length ? names.join(', ') : 'nobody'}</span>
        {canEdit && <button type="button" className="btn link small" onClick={() => { setText(names.join('\n')); setError(''); setOpen(true); }}>Change</button>}</span>
      {open && (
        <Window title="Left out of Practical training" onClose={() => setOpen(false)}>
          <label className="field"><span>Names, one per line</span>
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={6} aria-label="Names to leave out" />
            <span className="hint">Also left out when you convert a Skyline report.</span></label>
          {error && <div className="flash err" role="alert">{error}</div>}
          <div className="row rp-foot rp-foot-end"><button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button><button type="button" className="btn primary" onClick={save}>Save</button></div>
        </Window>
      )}
    </>
  );
}

/** The Practical training report: the items last chosen for it on this computer, or PTR's guess (aircraft and flight
 *  training, no online courses). */
const AIRCRAFT_KEY = 'ptr.reports.aircraftItems';
function aircraftItems(o: Options): number[] {
  try {
    const saved = JSON.parse(localStorage.getItem(AIRCRAFT_KEY) ?? 'null');
    if (Array.isArray(saved)) { const ids = o.items.map((i) => i.id); const kept = saved.filter((x: unknown) => typeof x === 'number' && ids.includes(x)); if (kept.length) return kept; }
  } catch { /* use the guess */ }
  return o.items.filter((i) => i.aircraft).map((i) => i.id);
}

type View = 'training' | 'person' | 'date';
const param = (k: string) => new URLSearchParams(location.search).get(k);

/** The filters are one row of buttons; the numbers and the list under them follow each choice at once (everything is
 *  loaded once and filtered here), and Preview and Download make the printed report from the same choices.
 *  In every list of choices, an empty list means all. */
export function Reports() {
  const opts = useReportOptions();
  // Everything in 90 days, every section and person this person may see, expired and not done included.
  const all = useLoad(() => api.get<Expiry>('/reports/expiry?days=90&expired=1&missing=1'));
  const [days, setDays] = useState(() => ([30, 60].includes(Number(param('days'))) ? Number(param('days')) : 90));
  const [expired, setExpired] = useState(() => param('expired') !== '0');
  const [missing, setMissing] = useState(() => param('missing') === '1');
  const [sections, setSections] = useState<string[]>(() => (param('sections') ?? '').split(',').filter((s) => /^\d{1,3}$/.test(s)));
  const [pilots, setPilots] = useState<number[]>(() => idsFromUrl('pilots')); // people ticked on the Binders page arrive here
  const [picked, setPicked] = useState<number[]>(() => idsFromUrl('items'));
  const [practical, setPractical] = useState(() => param('report') === 'practical'); // no online courses
  const [leftOut, setLeftOut] = useState<string[] | null>(null); // null: as loaded
  const [view, setView] = useState<View>(() => (['person', 'date'].includes(param('by') ?? '') ? param('by') as View : 'training'));
  useEffect(() => keepInUrl({
    pilots: pilots.join(','), sections: sections.join(','), items: practical ? '' : picked.join(','), report: practical ? 'practical' : '',
    days: days === 90 ? '' : String(days), expired: expired ? '' : '0', missing: missing ? '1' : '', by: view === 'training' ? '' : view,
  }), [pilots, sections, picked, practical, days, expired, missing, view]);
  if (!opts.data || !all.data) return <Loading error={opts.error ?? all.error} />;
  const o = opts.data;
  const items = practical ? aircraftItems(o) : picked;

  const everything = entriesOf(all.data);
  const inWindow = (e: Entry) => (e.kind === 'expired' ? expired : e.kind === 'missing' ? missing : (e.days ?? 0) <= days);
  const inSections = (e: Entry) => !sections.length || sections.includes(e.sectionNum);
  const inPilots = (e: Entry) => !pilots.length || pilots.includes(e.pilotId);
  const leftOutNames = leftOut ?? o.leftOut ?? [];
  const inItems = (e: Entry) => (!items.length || items.includes(e.itemId)) && !(practical && leftOutNames.some((n) => nameKey(n) === nameKey(e.pilot)));
  const shown = everything.filter((e) => inWindow(e) && inSections(e) && inPilots(e) && inItems(e));
  const count = (f: (e: Entry) => boolean) => everything.filter(f).length;

  const qs = `days=${days}&sections=${sections.join(',')}&pilots=${pilots.join(',')}&items=${items.join(',')}&preset=${practical ? 'practical' : ''}&expired=${expired ? 1 : 0}&missing=${missing ? 1 : 0}`;
  const pdf = `/api/reports/expiry.pdf?${qs}`;
  /** Practical training is the chief pilot's monthly report: 90 days, every section and person, aircraft training only. */
  const pickReport = (p: boolean) => { setPractical(p); setPicked([]); if (p) { setDays(90); setExpired(true); setMissing(false); setSections([]); setPilots([]); } };
  const pickItems = (v: number[]) => {
    // Changing the training on the Practical training report keeps it that report, and remembers the choice for next time.
    if (practical && v.length) { localStorage.setItem(AIRCRAFT_KEY, JSON.stringify(v)); setPicked(v); } else { setPractical(false); setPicked(v); }
  };
  const filtered = sections.length > 0 || pilots.length > 0 || (!practical && picked.length > 0);
  const clear = () => { setSections([]); setPilots([]); if (!practical) setPicked([]); };
  const nPeople = new Set(shown.map((e) => e.pilotId)).size;
  const kinds: Kind[] = [...(expired ? ['expired' as Kind] : []), ...(missing ? ['missing' as Kind] : []), 'd30', ...(days > 30 ? ['d60' as Kind] : []), ...(days > 60 ? ['d90' as Kind] : [])];
  const sectionOptions = o.sections.map((s) => ({ id: s.num, name: `${s.num} ${s.name}`, count: count((e) => e.sectionNum === s.num && inWindow(e) && inPilots(e) && inItems(e)) }));

  function csv() {
    downloadCsv(`${practical ? 'practical-' : ''}training-to-plan-${days}-days-${all.data!.on}.csv`, [
      ['Training', 'Section', 'Name', 'When', 'Date', 'Days left', 'Essential', 'Waiting for approval'],
      ...groupsOf(shown, (e) => e.itemId).flat().map((x) => [x.item, x.section, x.pilot, LABEL[x.kind], x.date ?? '', x.days == null ? '' : String(x.days), x.essential ? 'Yes' : 'No', x.pending ? 'Yes' : 'No']),
    ]);
  }

  return (
    <>
      <div className="rp-head">
        <h1>Expiry reports</h1>
        <div className="rp-actions">
          <SkylineReport days={days} practical={practical} />
          <button className="btn" onClick={csv} disabled={!shown.length}>Spreadsheet</button>
          <button className="btn" onClick={() => openDocument(pdf, 'Training to plan')} disabled={!shown.length}>Preview</button>
          {shown.length ? <a className="btn primary" href={pdf} download data-testid="report-pdf">Download PDF</a>
            : <button className="btn primary" disabled>Download PDF</button>}
        </div>
      </div>

      <section className="card rp-bar" aria-label="Report options">
        <div className="rp-bar-row">
          <Seg label="Report" value={practical} options={[[false, 'All training'], [true, 'Practical training']]} onChange={pickReport} />
          <Seg label="Period" value={days} options={[[30, '30 days'], [60, '60 days'], [90, '90 days']]} onChange={setDays} />
          <label className="check rp-check"><input type="checkbox" checked={expired} onChange={(e) => setExpired(e.target.checked)} /> Expired</label>
          <label className="check rp-check"><input type="checkbox" checked={missing} onChange={(e) => setMissing(e.target.checked)} /> Not done yet</label>
        </div>
        <div className="rp-bar-row">
          <PickMany label="People" all="Everyone" noun={['person', 'people']} value={pilots} onChange={setPilots} quick={jobGroups(o)} everyIsAll
            options={o.pilots.map((p) => ({ ...p, count: count((e) => e.pilotId === p.id && inWindow(e) && inSections(e) && inItems(e)) }))} />
          <PickMany label="Sections" all="All" noun={['section', 'sections']} value={sections} onChange={setSections} everyIsAll
            options={sectionOptions} quick={[{ label: 'With something due', ids: sectionOptions.filter((s) => s.count).map((s) => s.id) }]} />
          <PickMany label="Training" all="All" noun={['item', 'items']} value={items} onChange={pickItems} everyIsAll
            options={o.items.map((i) => ({ id: i.id, name: i.name, group: i.sectionNum }))} groups={Object.fromEntries(o.sections.map((s) => [s.num, `${s.num} ${s.name}`]))} />
          {filtered && <button type="button" className="btn link" onClick={clear}>Clear filters</button>}
        </div>
        {practical && <div className="rp-bar-row small muted rp-note"><span>Online courses are not included.</span><LeftOut names={leftOutNames} canEdit={!!o.canEditLeftOut} onSaved={setLeftOut} /></div>}
      </section>

      <section className="card rp-results">
        <div className="rp-results-head">
          <h2 aria-live="polite">{shown.length ? `${shown.length} to plan for ${plural(nPeople, 'person', 'people')}` : 'Nothing due'}</h2>
          <Seg label="Group by" value={view} options={[['training', 'By training'], ['person', 'By person'], ['date', 'By date']]} onChange={setView} />
        </div>
        <dl className="rp-sum">
          {kinds.map((k) => { const n = shown.filter((e) => e.kind === k).length; return <div key={k} className={`rp-k-${k} ${n ? '' : 'none'}`}><dt>{LABEL[k]}</dt><dd key={n}>{n}</dd></div>; })}
        </dl>
        {shown.length === 0 ? <p className="muted rp-none">Nothing in this period for these filters.</p>
          : <div className="rp-groups" key={view}>{groupsOf(shown, KEY[view]).map((g) => <Group key={KEY[view](g[0])} g={g} by={view} />)}</div>}
      </section>
    </>
  );
}

const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const KEY: Record<View, (e: Entry) => number | string> = {
  training: (e) => e.itemId, person: (e) => e.pilotId,
  date: (e) => (e.kind === 'expired' || e.kind === 'missing' ? e.kind : e.date!.slice(0, 7)),
};
/** How long is left, coloured by how soon. */
const left = (e: Entry) => (e.days == null ? 'Not done' : e.days === 0 ? 'Today' : e.days < 0 ? `${plural(-e.days, 'day')} ago` : plural(e.days, 'day'));

/** One training (who needs it), one person (what they need) or one month, with a line for each. */
function Group({ g, by }: { g: Entry[]; by: View }) {
  const head = g[0];
  const title = by === 'training' ? head.item : by === 'person' ? head.pilot
    : head.kind === 'expired' || head.kind === 'missing' ? LABEL[head.kind] : `${MONTH[Number(head.date!.slice(5, 7)) - 1]} ${head.date!.slice(0, 4)}`;
  return (
    <section className="rp-group" data-testid={`plan-${by}`}>
      <div className="rp-group-head">
        <h3>{by === 'person' ? <button type="button" className="rp-name" onClick={() => navigate(`/pilots/${head.pilotId}`)}>{title}</button> : title}</h3>
        <span className="small muted">{by === 'training' ? head.section : plural(g.length, 'item')}</span>
      </div>
      <ul>
        {g.map((e) => (
          <li key={`${e.pilotId}-${e.itemId}`}>
            <button type="button" className="rp-row" onClick={() => navigate(`/pilots/${e.pilotId}?item=${e.itemId}`)}>
              <span className="what">{by === 'person' ? e.item : e.pilot}{by === 'date' && <small>{e.item}</small>}{e.pending && <small className="wait">Waiting for approval</small>}</span>
              <span className="date">{e.kind === 'missing' ? (e.dueBy ? `Due ${fmt(e.dueBy)}` : '') : fmt(e.date)}</span>
              <span className={`rp-left rp-k-${e.kind}`}>{left(e)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
