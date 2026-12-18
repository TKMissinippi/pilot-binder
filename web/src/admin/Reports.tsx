import { useMemo, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, daysText, Help, Loading, Modal, useLoad } from '../ui';
import { isPilotJob, plural as jobPlural } from '../tags';

// Reports: the 30/60/90-day expiry report (Reports page) and the item check (Library, Check items).
// Both are worked out on the server (lib/reports.ts) from the same binders as the dashboard.

interface Options { sections: { num: string; name: string }[]; items: { id: number; name: string; sectionNum: string; aircraft?: boolean }[]; pilots: { id: number; name: string; jobs?: string[] }[]; leftOut?: string[]; canEditLeftOut?: boolean }
type Band = 'expired' | 'd30' | 'd60' | 'd90' | 'later';
interface Row { pilotId: number; pilot: string; itemId: number; item: string; sectionNum: string; section: string; expiresOn: string; days: number; band: Band; pending: boolean; essential: boolean }
interface MissingRow { pilotId: number; pilot: string; itemId: number; item: string; sectionNum: string; section: string; essential: boolean; pending: boolean; dueBy: string | null }
interface Expiry { on: string; days: number; pilots: { id: number; name: string }[]; rows: Row[]; missing: MissingRow[]; totals: Record<Band | 'missing', number> }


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

type Kind = Band | 'missing';
/** One thing to plan: a dated item in a band, or an item not done yet. */
interface Entry { pilotId: number; pilot: string; itemId: number; item: string; sectionNum: string; section: string; kind: Kind; date: string | null; days: number | null; pending: boolean; essential: boolean; dueBy: string | null }
const KIND: Record<Kind, { label: string; short: string; cls: string }> = {
  expired: { label: 'Expired', short: 'Expired', cls: 'k-expired' },
  missing: { label: 'Not done', short: 'Not done', cls: 'k-missing' },
  d30: { label: '30 days', short: '30 days', cls: 'k-d30' },
  d60: { label: '60 days', short: '60 days', cls: 'k-d60' },
  d90: { label: '90 days', short: '90 days', cls: 'k-d90' },
  later: { label: 'Later', short: 'Later', cls: 'k-later' },
};
const URGENT: Kind[] = ['expired', 'missing', 'd30', 'd60', 'd90', 'later'];
const byUrgency = (a: Entry, b: Entry) => URGENT.indexOf(a.kind) - URGENT.indexOf(b.kind) || (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.pilot.localeCompare(b.pilot);
const initials = (n: string) => n.split(' ').map((x) => x[0]).join('').slice(0, 2);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function entriesOf(r: Expiry): Entry[] {
  return [
    ...r.rows.map((x) => ({ pilotId: x.pilotId, pilot: x.pilot, itemId: x.itemId, item: x.item, sectionNum: x.sectionNum, section: x.section, kind: x.band as Kind, date: x.expiresOn, days: x.days, pending: x.pending, essential: x.essential, dueBy: null })),
    ...r.missing.map((x) => ({ pilotId: x.pilotId, pilot: x.pilot, itemId: x.itemId, item: x.item, sectionNum: x.sectionNum, section: x.section, kind: 'missing' as Kind, date: x.dueBy, days: null, pending: x.pending, essential: x.essential, dueBy: x.dueBy })),
  ];
}
function groupsOf(es: Entry[], key: (e: Entry) => number) {
  const m = new Map<number, Entry[]>();
  for (const e of es) m.set(key(e), [...(m.get(key(e)) ?? []), e]);
  return [...m.values()].map((g) => g.sort(byUrgency)).sort((a, b) => byUrgency(a[0], b[0]));
}

/** Pilots ticked in the Library arrive as ?pilots=1,2,3. */
function pilotsFromUrl(): number[] | null {
  const v = new URLSearchParams(location.search).get('pilots');
  const ids = (v ?? '').split(',').map(Number).filter((n) => n > 0);
  return ids.length ? ids : null;
}

/** Same rule as the server (lib/reports.ts isLeftOut): the same words in any order and case. */
const nameKey = (n: string) => n.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');

/** The people left out of the Practical training report, with a Change button for admins. Kept on the server, so
 *  the report from an Excel file leaves them out too. */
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
    <p className="small muted" style={{ margin: '0 0 8px' }} data-testid="left-out">
      Left out: {names.length ? names.join(', ') : 'nobody'}
      {canEdit && <button type="button" className="btn link small" style={{ marginLeft: 6 }} onClick={() => { setText(names.join('\n')); setError(''); setOpen(true); }}>Change</button>}
      {open && (
        <Modal title="Leave people out of Practical training" onClose={() => setOpen(false)}>
          <p className="small muted">One name per line. They are left out of this report and of reports made from a Skyline file.</p>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={6} style={{ width: '100%' }} aria-label="Names to leave out" />
          {error && <p className="small bad" role="alert">{error}</p>}
          <div className="row" style={{ marginTop: 12 }}><button type="button" className="btn primary" onClick={save}>Save</button><button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button></div>
        </Modal>
      )}
    </p>
  );
}

/** A training report from another system made into the same printed report, with the look-ahead and Report choice on
 *  the page: Skyline's Pilot Training Report as an Excel file, or a Skyline report as a PDF (scanned or not). A PDF is
 *  read on the server, which can take minutes for a long scan, so the page asks how far it has got until it is ready.
 *  The server keeps nothing from the file. */
function FromExport({ qs }: { qs: string }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const failed = async (res: Response) => { const d = await res.json().catch(() => null); return new Error(d?.error ?? `Could not make the report (${res.status}).`); };
  async function download(res: Response) {
    const name = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get('content-disposition') ?? '')?.[1];
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob()); a.download = name ? decodeURIComponent(name) : 'Training to plan.pdf'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  async function send(f: File) {
    setBusy('Making report…'); setError('');
    try {
      const fd = new FormData(); fd.append('file', f);
      const res = await fetch(`/api/reports/expiry/import.pdf?${qs}`, { method: 'POST', credentials: 'same-origin', headers: { 'x-pb-request': '1' }, body: fd });
      if (!res.ok) throw await failed(res);
      if (res.status !== 202) { await download(res); return; }
      const { job } = (await res.json()) as { job: string };
      setBusy('Reading the PDF…');
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        const p = await fetch(`/api/reports/expiry/import/${job}`, { credentials: 'same-origin', headers: { 'x-pb-request': '1' } });
        if (!p.ok) throw await failed(p);
        if ((p.headers.get('content-type') ?? '').includes('application/pdf')) { await download(p); return; }
        const { done, total } = (await p.json()) as { done: number; total: number };
        setBusy(total ? `Reading page ${Math.min(done + 1, total)} of ${total}…` : 'Reading the PDF…');
      }
    } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  }
  return (
    <span className="row" style={{ gap: 4 }}>
      <label className={`btn ${busy ? 'disabled' : ''}`} data-testid="from-export">
        {busy || 'Report from Skyline file'}
        <input type="file" accept=".xlsx,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden disabled={!!busy}
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void send(f); }} />
      </label>
      <Help label="About reports from a Skyline file">
        Works with Skyline&apos;s Pilot Training Report (Excel or PDF) and Crew License Report by Pilot (PDF). A PDF can be a paper
        copy scanned in: PTR reads it, which takes about a minute for every ten pages. Pick the file and the report downloads as a PDF,
        using the look-ahead and the Report choice (All training or Practical training) on this page. Anything Skyline marks other than
        Ok (Pending, Expired...) is always listed, by pilot. Nothing from the file is saved in PTR.
      </Help>
      {error && <span className="small bad" role="alert">{error}</span>}
    </span>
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

/** 30/60/90-day expiry report: pick the look-ahead, the sections and the pilots by tapping them; the report below
 *  (and the printed one) lists the training to plan. Everything is loaded once and filtered here, so each choice
 *  shows its count before it is made. */
export function Reports() {
  const opts = useReportOptions();
  // Everything in 90 days, every section and pilot this person may see, expired and not done included.
  const all = useLoad(() => api.get<Expiry>('/reports/expiry?days=90&expired=1&missing=1'));
  const [days, setDays] = useState(90);
  const [expired, setExpired] = useState(true);
  const [missing, setMissing] = useState(false);
  const [sections, setSections] = useState<string[] | null>(null); // null: all
  const [pilots, setPilots] = useState<number[] | null>(pilotsFromUrl);
  const [items, setItems] = useState<number[] | null>(null); // null: all training
  const [chief, setChief] = useState(false); // the Practical training report: no online courses
  const [leftOut, setLeftOut] = useState<string[] | null>(null); // null: as loaded
  const [view, setView] = useState<'training' | 'pilot' | 'date'>('training');
  const [pilotQ, setPilotQ] = useState('');
  if (!opts.data || !all.data) return <Loading error={opts.error ?? all.error} />;
  const o = opts.data;

  const everything = entriesOf(all.data);
  const inWindow = (e: Entry) => (e.kind === 'expired' ? expired : e.kind === 'missing' ? missing : (e.days ?? 0) <= days);
  const inSections = (e: Entry) => !sections || sections.includes(e.sectionNum);
  const inPilots = (e: Entry) => !pilots || pilots.includes(e.pilotId);
  const leftOutNames = leftOut ?? o.leftOut ?? [];
  const inItems = (e: Entry) => (!items || items.includes(e.itemId)) && !(chief && leftOutNames.some((n) => nameKey(n) === nameKey(e.pilot)));
  const shown = everything.filter((e) => inWindow(e) && inSections(e) && inPilots(e) && inItems(e));
  const count = (f: (e: Entry) => boolean) => everything.filter(f).length;

  const toggle = <T,>(list: T[] | null, allIds: T[], id: T): T[] | null => {
    const cur = list ?? allIds;
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    return next.length === allIds.length ? null : next;
  };
  const sectionIds = o.sections.map((s) => s.num);
  const pilotIds = o.pilots.map((p) => p.id);
  const jobs = [...new Set(o.pilots.flatMap((p) => p.jobs ?? []))].sort((a, b) => +isPilotJob(b) - +isPilotJob(a) || a.localeCompare(b))
    .map((j) => [j, o.pilots.filter((p) => p.jobs?.includes(j)).map((p) => p.id)] as const);
  const qs = `days=${days}&sections=${(sections ?? []).join(',')}&pilots=${(pilots ?? []).join(',')}&items=${(items ?? []).join(',')}&preset=${chief ? 'practical' : ''}&expired=${expired ? 1 : 0}&missing=${missing ? 1 : 0}`;
  /** One tap for the chief pilot's monthly Practical training report: 90 days, every section and pilot, aircraft training only. */
  const chiefPilot = () => { setDays(90); setExpired(true); setMissing(false); setSections(null); setPilots(null); setItems(aircraftItems(o)); setChief(true); };
  const everythingReport = () => { setItems(null); setChief(false); };
  const pickItems = (v: number[]) => {
    const next = v.length ? v : null;
    setItems(next);
    // Changing the training while on the Practical training report keeps it that report, and remembers the choice for next time.
    if (chief && next) localStorage.setItem(AIRCRAFT_KEY, JSON.stringify(next));
    if (!next) setChief(false);
  };
  const stops: { d: number; label: string }[] = [{ d: 30, label: '30' }, { d: 60, label: '60' }, { d: 90, label: '90' }];
  const nPilots = new Set(shown.map((e) => e.pilotId)).size;
  const trainings = groupsOf(shown, (e) => e.itemId);
  const title = `${chief ? 'Practical training' : 'Training'} to plan: next ${days} days`;

  function csv() {
    downloadCsv(`${chief ? 'practical-' : ''}training-to-plan-${days}-days-${all.data!.on}.csv`, [
      ['Training', 'Section', 'Pilot', 'When', 'Date', 'Days left', 'Essential', 'Waiting for approval'],
      ...trainings.flat().map((x) => [x.item, x.section, x.pilot, KIND[x.kind].label, x.date ?? '', x.days == null ? '' : String(x.days), x.essential ? 'Yes' : 'No', x.pending ? 'Yes' : 'No']),
    ]);
  }

  return (
    <>
      <div className="row between">
        <h1>Expiry reports</h1>
        <div className="row">
          <FromExport qs={qs} />
          <button className="btn" onClick={csv} disabled={!shown.length}>CSV</button>
          {shown.length ? <a className="btn primary" href={`/api/reports/expiry.pdf?${qs}`} download data-testid="report-pdf">Download report (PDF)</a>
            : <button className="btn primary" disabled>Download report (PDF)</button>}
        </div>
      </div>

      <div className="rp-layout">
        <section className="card rp-filters" aria-label="What to check">
          <div className="rp-line">
            <span className="rp-label">Report</span>
            <div className="seg" role="group" aria-label="Report">
              <button type="button" aria-pressed={!chief} onClick={everythingReport}>All training</button>
              <button type="button" aria-pressed={chief} onClick={chiefPilot} data-testid="practical-report">Practical training</button>
            </div>
          </div>
          {chief && <p className="small muted" style={{ margin: '-4px 0 8px' }}>Checks, flight training, ground school, emergency procedures, practical and de-ice training. Online courses are left out. Change what counts under Training.</p>}
          {chief && <LeftOut names={leftOutNames} canEdit={!!o.canEditLeftOut} onSaved={setLeftOut} />}
          <div className="rp-line">
            <span className="rp-label">Look ahead</span>
            <div className="rp-timeline" role="group" aria-label="Look ahead">
              <button type="button" className={`rp-dot bad ${expired ? 'on' : ''}`} aria-pressed={expired} onClick={() => setExpired(!expired)} aria-label="Include expired">
                <i aria-hidden>{expired ? '✓' : ''}</i><b>Expired</b><small>{count((e) => e.kind === 'expired' && inSections(e) && inPilots(e) && inItems(e))}</small>
              </button>
              <span className="rp-gap" aria-hidden />
              {stops.map((s, i) => {
                const on = s.d <= days;
                const n = count((e) => e.days != null && e.kind !== 'expired' && e.days > (stops[i - 1]?.d ?? 0) && e.days <= s.d && inSections(e) && inPilots(e) && inItems(e));
                return (
                  <span key={s.d} className="rp-stop">
                    {i > 0 && <span className={`rp-bar ${on ? 'on' : ''}`} aria-hidden />}
                    <button type="button" className={`rp-dot ${on ? 'on' : ''}`} aria-pressed={days === s.d} onClick={() => setDays(s.d)} aria-label={`${s.label} days`}>
                      <i aria-hidden>{on ? '✓' : ''}</i><b>{s.label} days</b><small>{n}</small>
                    </button>
                  </span>
                );
              })}
            </div>
          </div>

          <div className="rp-line">
            <span className="rp-label">Sections</span>
            <div className="grow">
              <div className="rp-quick">
                <button type="button" className="btn link small" onClick={() => setSections(null)}>All</button>
                <button type="button" className="btn link small" onClick={() => setSections(sectionIds.filter((s) => everything.some((e) => e.sectionNum === s && inWindow(e) && inPilots(e) && inItems(e))))}>Only with something due</button>
                <button type="button" className="btn link small" onClick={() => setSections([])}>None</button>
              </div>
              <div className="rp-tiles" role="group" aria-label="Sections">
                {o.sections.map((s) => {
                  const on = !sections || sections.includes(s.num);
                  const n = count((e) => e.sectionNum === s.num && inWindow(e) && inPilots(e) && inItems(e));
                  return (
                    <button key={s.num} type="button" className={`rp-tile ${on ? 'on' : ''} ${n ? '' : 'none'}`} aria-pressed={on} onClick={() => setSections(toggle(sections, sectionIds, s.num))} title={`${s.num} ${s.name}`}>
                      <i aria-hidden>{on ? '✓' : ''}</i><span><b>{s.num}</b> {s.name}</span>{n > 0 && <em>{n}</em>}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="rp-line">
            <span className="rp-label">People</span>
            <div className="grow">
              {o.pilots.length > 12 && <input type="search" className="rp-search" placeholder="Find someone" value={pilotQ} onChange={(e) => setPilotQ(e.target.value)} aria-label="Find someone" />}
              {/* One tap picks everyone with that job (Pilots, Medics...); tap people below to fine-tune. */}
              {jobs.length > 1 && <div className="chips job-chips" role="group" aria-label="Job" style={{ marginBottom: 8 }}>
                {jobs.map(([j, ids]) => { const on = !!pilots && pilots.length === ids.length && ids.every((id) => pilots.includes(id)); return (
                  <button key={j} type="button" className={`chip ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => setPilots(on ? null : ids)}>{jobPlural(j)} ({ids.length})</button>); })}
              </div>}
              <div className="rp-people" role="group" aria-label="People">
                <button type="button" className={`rp-person every ${!pilots ? 'on' : ''}`} aria-pressed={!pilots} onClick={() => setPilots(pilots ? null : [])}>
                  <i aria-hidden>{!pilots ? '✓' : ''}</i>Everyone
                </button>
                {o.pilots.filter((p) => !pilotQ || p.name.toLowerCase().includes(pilotQ.toLowerCase())).map((p) => {
                  const on = !pilots || pilots.includes(p.id);
                  const n = count((e) => e.pilotId === p.id && inWindow(e) && inSections(e) && inItems(e));
                  return (
                    <button key={p.id} type="button" className={`rp-person ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => setPilots(toggle(pilots, pilotIds, p.id))}>
                      <span className="av" aria-hidden>{initials(p.name)}</span>{p.name}{n > 0 && <em>{n}</em>}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="rp-line">
            <span className="rp-label">Training</span>
            <PickMany label="Training" all="All training" noun={['item', 'items']} value={items ?? []} onChange={pickItems}
              options={o.items.map((i) => ({ id: i.id, name: i.name, group: i.sectionNum }))} groups={Object.fromEntries(o.sections.map((s) => [s.num, `${s.num} ${s.name}`]))} />
          </div>

          <div className="rp-line">
            <span className="rp-label">Also</span>
            <label className="check"><input type="checkbox" checked={missing} onChange={(e) => setMissing(e.target.checked)} /> Assigned, not done yet</label>
          </div>
        </section>

        <aside className="rp-preview" aria-label="In the report">
          <div className="rp-preview-label">In the report</div>
          <div className="rp-sheet">
            <b>{title}</b>
            <div className="tiny muted">{sections ? plural(sections.length, 'section') : 'All sections'} · {pilots ? plural(pilots.length, 'person', 'people') : 'Everyone'}</div>
            <div className="rp-mini">
              {(['expired', 'missing', 'd30', 'd60', 'd90'] as Kind[]).filter((k) => (k === 'expired' ? expired : k === 'missing' ? missing : k === 'd60' ? days > 30 : k === 'd90' ? days > 60 : true)).map((k) => (
                <span key={k} className={KIND[k].cls}><b>{shown.filter((e) => e.kind === k).length}</b>{KIND[k].label}</span>
              ))}
            </div>
            <div className="small" style={{ fontWeight: 600 }}>{shown.length ? `${plural(trainings.length, 'training')} for ${plural(nPilots, 'person', 'people')}` : 'Nothing to plan'}</div>
            {trainings.slice(0, 4).map((g) => (
              <div key={g[0].itemId} className="rp-mini-line"><span className={`rp-swatch ${KIND[g[0].kind].cls}`} />{g[0].item}<span className="muted"> · {g.length}</span></div>
            ))}
            {trainings.length > 4 && <div className="tiny muted">and {trainings.length - 4} more</div>}
          </div>
        </aside>
      </div>

      <div className="row between" style={{ margin: '20px 0 10px' }}>
        <h2>{shown.length ? `${plural(trainings.length, 'training')} to plan for ${plural(nPilots, 'person', 'people')}` : 'Nothing to plan'}</h2>
        <div className="seg" role="group" aria-label="List by">
          {([['training', 'By training'], ['pilot', 'By pilot'], ['date', 'By date']] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={view === k} onClick={() => setView(k)}>{l}</button>)}
        </div>
      </div>
      {shown.length === 0 ? <section className="card"><p className="muted">Nothing in the chosen sections and pilots.</p></section>
        : view === 'date' ? <DateList es={[...shown].sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.pilot.localeCompare(b.pilot))} />
        : <div className="rp-groups">{groupsOf(shown, view === 'training' ? (e) => e.itemId : (e) => e.pilotId).map((g) => <Group key={`${view}-${view === 'training' ? g[0].itemId : g[0].pilotId}`} g={g} by={view} />)}</div>}
    </>
  );
}

const when = (e: Entry) => (e.kind === 'missing' ? (e.dueBy ? `New, due ${fmt(e.dueBy)}` : 'Not done') : e.date ? fmt(e.date) : '');
const whenSub = (e: Entry) => (e.days == null ? '' : e.kind === 'expired' ? `expired ${daysText(e.days)}` : daysText(e.days));
const Pill = ({ k }: { k: Kind }) => <span className={`rp-pill ${KIND[k].cls}`}>{KIND[k].short}</span>;

/** One training (who needs it) or one pilot (what they need), as a card. */
function Group({ g, by }: { g: Entry[]; by: 'training' | 'pilot' }) {
  const head = g[0];
  return (
    <section className={`card rp-group ${KIND[head.kind].cls}`} data-testid={by === 'training' ? 'plan-training' : 'plan-pilot'}>
      <div className="row between" style={{ gap: 8, flexWrap: 'nowrap', alignItems: 'flex-start' }}>
        <div style={{ minWidth: 0 }}>
          <h3>{by === 'training' ? head.item : <button className="btn link" style={{ fontSize: 'inherit', fontWeight: 600, textAlign: 'left' }} onClick={() => navigate(`/pilots/${head.pilotId}`)}>{head.pilot}</button>}</h3>
          <div className="tiny muted">{by === 'training' ? head.section : plural(g.length, 'item')}</div>
        </div>
        <div className="rp-count">{by === 'training' ? <><b>{g.length}</b> {g.length === 1 ? 'person' : 'people'}</> : null}</div>
      </div>
      <ul className="rp-rows">
        {g.map((e) => (
          <li key={`${e.pilotId}-${e.itemId}`} className="click" onClick={() => navigate(`/pilots/${e.pilotId}?item=${e.itemId}`)}>
            <Pill k={e.kind} />
            <span className="who">{by === 'training' ? e.pilot : e.item}{e.pending && <span className="tiny" style={{ color: 'var(--info)' }}> · waiting for approval</span>}</span>
            <span className="when">{when(e)}<small>{whenSub(e)}</small></span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DateList({ es }: { es: Entry[] }) {
  return (
    <section className="card" style={{ padding: '8px 16px' }}>
      <table className="list">
        <thead><tr><th /><th>Date</th><th>Pilot</th><th>Training</th><th>Section</th></tr></thead>
        <tbody>{es.map((e) => (
          <tr key={`${e.pilotId}-${e.itemId}`} className="click" onClick={() => navigate(`/pilots/${e.pilotId}?item=${e.itemId}`)}>
            <td><Pill k={e.kind} /></td><td style={{ whiteSpace: 'nowrap' }}>{when(e)}<div className="tiny muted">{whenSub(e)}</div></td><td>{e.pilot}</td><td>{e.item}</td><td className="small muted">{e.section}</td>
          </tr>
        ))}</tbody>
      </table>
    </section>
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
  const [pilots, setPilots] = useState<number[]>(() => pilotsFromUrl() ?? []);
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
