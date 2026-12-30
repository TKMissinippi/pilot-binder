import './binders.css';
import { DocLink } from '../DocViewer';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import type { PilotRow, SyncChange, TagInfo } from '../types';
import { fmt, fmtDay, fmtShort, Loading, Modal, useAction, useLoad, Flash, flashNext } from '../ui';
import { TagPicker } from '../TagPicker';
import { isPilotJob, jobsOf, jobTags, plural } from '../tags';
import { ItemCheck } from './Reports';

// The library is shelved like the company: each department (Flight Operations for now), then inside it the pilots by
// position (BE20 Captain, C550 F/O, pilots not rated yet) and each other job (Ramp Attendants, Flight Followers...).
// Everyone sits on one shelf, the first that fits them, most urgent first. The list down the left (a drop-down on an
// iPad or phone) opens a department, a job or a position; the tiles count who is ready and filter by it; "Filters"
// holds the rest; any view can be saved.
type Quick = 'all' | 'ready' | 'cantfly' | 'approve' | 'due30';
interface Filters { q: string; dept: string; job: string; pos: string; quick: Quick; aircraft: string; seat: string; tag: string; section: string; show: 'active' | 'offboarded' | 'all'; sort: 'urgent' | 'name' }
const EMPTY: Filters = { q: '', dept: '', job: '', pos: '', quick: 'all', aircraft: '', seat: '', tag: '', section: '', show: 'active', sort: 'urgent' };
interface DeptView { departments: { id: number; name: string; jobs: { id: number; name: string }[] }[] }
/** The position chip for pilots who hold the Pilot job but no aircraft yet. */
const UNRATED = '-';
/** Can't fly first (the same rule as Crew currency), then Ready with an essential item running out, then the rest. */
const rank = (p: PilotRow) => (p.status === 'offboarded' ? 3 : p.cantFly.length ? 0 : p.essentialSoon ? 1 : 2);
const works = (p: PilotRow) => p.status !== 'offboarded'; // someone archived is neither ready nor not ready
const quickTest: Record<Quick, (p: PilotRow) => boolean> = {
  all: () => true, ready: (p) => works(p) && p.cantFly.length === 0, cantfly: (p) => works(p) && p.cantFly.length > 0, approve: (p) => p.counts.pending > 0, due30: (p) => works(p) && p.counts.due > 0,
};
const SAVED_KEY = 'pb.library.views';
const URGENCY = ['expired', 'missing', 'due30', 'pending', 'due60', 'due90', 'confirm', 'current', 'on_file'];

function readUrl(): Filters {
  const p = new URLSearchParams(location.search);
  const f = { ...EMPTY };
  for (const k of Object.keys(EMPTY) as (keyof Filters)[]) { const v = p.get(k); if (v) (f as any)[k] = v; }
  return f;
}
function writeUrl(f: Filters) {
  const p = new URLSearchParams();
  for (const k of Object.keys(EMPTY) as (keyof Filters)[]) if (f[k] !== EMPTY[k]) p.set(k, String(f[k]));
  history.replaceState(null, '', `/library${p.size ? `?${p}` : ''}`);
}

/** Where "‹ Binders" on a binder goes: back to the list as it was filtered, when the binder was opened from it. */
const FROM_KEY = 'pb.library.from';
export function listFor(pilotId: number): string {
  const [id, search] = (sessionStorage.getItem(FROM_KEY) ?? '').split('|');
  return `/library${Number(id) === pilotId ? search ?? '' : ''}`;
}

export function Library({ me }: { me: Me }) {
  const [f, setF] = useState<Filters>(readUrl);
  const [docQ, setDocQ] = useState('');
  const [more, setMore] = useState(() => !!(readUrl().aircraft || readUrl().seat || readUrl().tag || readUrl().section || readUrl().show !== 'active'));
  const pilots = useLoad(() => api.get<PilotRow[]>(`/pilots?status=${f.show}`), [f.show]);
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  // Departments are made of jobs (Admin tools > Departments). Without them (no access) the shelves are just the jobs.
  const depts = useLoad(() => api.get<DeptView>('/departments').catch(() => ({ departments: [] })));
  const [onboarding, setOnboarding] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ name: string; f: Filters }[]>(() => { try { return JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]'); } catch { return []; } });
  const [saving, setSaving] = useState<string | null>(null);
  // Staff: open a binder. Check items: pick items and see who is valid on them (Reports.tsx).
  const [view, setView] = useState<'pilots' | 'items'>(() => (new URLSearchParams(location.search).get('view') === 'items' ? 'items' : 'pilots'));
  useEffect(() => { if (view === 'pilots') writeUrl(f); else history.replaceState(null, '', `/library?view=items${location.search.match(/[?&](pilots=[\d,]+)/) ? `&${location.search.match(/[?&](pilots=[\d,]+)/)![1]}` : ''}`); }, [f, view]);
  // Pilots ticked in the list, for the bar of things to do for just them.
  const [ticked, setTicked] = useState<number[]>([]);
  const set = (patch: Partial<Filters>) => setF((x) => ({ ...x, ...patch }));

  const t = tags.data ?? [];
  const aircraft = t.filter((x) => x.kind === 'independent' && x.category === 'Aircraft').map((x) => x.name);
  const seats = t.filter((x) => x.kind === 'independent' && x.category === 'Seat').map((x) => x.name);
  const others = t.filter((x) => x.kind === 'independent' && x.category !== 'Aircraft' && x.category !== 'Seat').map((x) => x.name);
  const positions = t.filter((x) => x.kind === 'combined' && x.category === 'Position').map((x) => x.name);
  // Add-ons shown beside a pilot's position: Garmin or Pro Line on the C550.
  const avionicsTags = t.filter((x) => x.kind === 'independent' && x.category === 'Avionics').map((x) => x.name);
  const combos = t.filter((x) => x.kind === 'combined' && x.category !== 'Position').map((x) => x.name);
  const jobs = jobTags(t).map((x) => x.name);
  const pilotsOnly = !!f.job && isPilotJob(f.job);
  // Someone with no job and no position yet (set before jobs existed): shown as a chip so they can be sorted out.
  const NONE = '-';
  const jobTest = (p: PilotRow, j: string) => { const held = jobsOf(p, jobs); return j === NONE ? held.length === 0 : held.includes(j); };
  // Departments, in their own order, and the department of each job.
  const deptList = depts.data?.departments ?? [];
  const deptOfJob = new Map(deptList.flatMap((d) => d.jobs.map((j) => [j.name.toLowerCase(), d.name] as const)));
  const deptTest = (p: PilotRow, d: string) => jobsOf(p, jobs).some((j) => deptOfJob.get(j.toLowerCase()) === d);
  const posTest = (p: PilotRow, pos: string) => (pos === UNRATED ? p.positions.length === 0 : p.positions.includes(pos));
  const sections = useMemo(() => [...new Set((pilots.data ?? []).flatMap((p) => p.attention))].sort(), [pilots.data]);

  const list = useMemo(() => {
    const q = f.q.trim().toLowerCase();
    const has = (p: PilotRow, n: string) => p.effectiveTags.includes(n);
    return (pilots.data ?? []).filter((p) =>
      (!q || p.name.toLowerCase().includes(q)) &&
      (!f.dept || deptTest(p, f.dept)) &&
      (!f.job || jobTest(p, f.job)) &&
      (!f.pos || !pilotsOnly || posTest(p, f.pos)) &&
      (quickTest[f.quick] ?? quickTest.all)(p) &&
      (!f.aircraft || has(p, f.aircraft)) &&
      (!f.seat || (f.aircraft ? positions.includes(`${f.aircraft} ${f.seat}`) ? has(p, `${f.aircraft} ${f.seat}`) : has(p, f.seat) : has(p, f.seat))) &&
      (!f.tag || has(p, f.tag)) &&
      (!f.section || p.attention.includes(f.section)))
      .sort((a, b) => f.sort === 'name' ? a.name.localeCompare(b.name) : rank(a) - rank(b) || URGENCY.indexOf(a.overall) - URGENCY.indexOf(b.overall) || (a.next?.daysLeft ?? 9999) - (b.next?.daysLeft ?? 9999) || a.name.localeCompare(b.name));
  }, [pilots.data, f, positions, jobs, deptList]);

  // The shelves. Each person sits on the first that fits: their first department (in its order), then Pilot before
  // other jobs, and a pilot on their first position. Narrowed to one job other than Pilot, or one position, there is
  // one shelf and no heading.
  const shelves = useMemo(() => {
    const out: { key: string; dept: string | null; label: string; people: PilotRow[] }[] = [];
    const add = (key: string, dept: string | null, label: string, p: PilotRow) => {
      let s = out.find((x) => x.key === key);
      if (!s) out.push((s = { key, dept, label, people: [] }));
      s.people.push(p);
    };
    const flat = (f.job && !pilotsOnly) || (pilotsOnly && f.pos);
    const deptRank = (d: string | null) => (d == null ? 999 : deptList.findIndex((x) => x.name === d));
    for (const p of list) {
      if (flat) { add('all', null, '', p); continue; }
      const held = jobsOf(p, jobs).filter((j) => !f.dept || deptOfJob.get(j.toLowerCase()) === f.dept);
      // First department, then Pilot first, then A to Z (jobsOf keeps the jobs' order: Pilot first).
      const job = [...held].sort((a, b) => deptRank(deptOfJob.get(a.toLowerCase()) ?? null) - deptRank(deptOfJob.get(b.toLowerCase()) ?? null))[0];
      if (!job) { add('none', null, 'No job set', p); continue; }
      const dept = deptOfJob.get(job.toLowerCase()) ?? (deptList.length ? 'Other jobs' : null);
      if (isPilotJob(job) || pilotsOnly) {
        const pos = positions.find((x) => p.positions.includes(x)) ?? p.positions[0];
        add(`pos:${pos ?? UNRATED}`, dept, pos ?? 'Pilots not rated yet', p);
      } else add(`job:${job}`, dept, plural(job), p);
    }
    const order = (k: string) => k === 'none' ? 1e6 : k.startsWith('pos:') ? (k === `pos:${UNRATED}` ? 500 : positions.indexOf(k.slice(4)) + (positions.includes(k.slice(4)) ? 0 : 400)) : 1000 + jobs.indexOf(k.slice(4));
    return out.sort((a, b) => deptRank(a.dept) - deptRank(b.dept) || order(a.key) - order(b.key) || a.label.localeCompare(b.label));
  }, [list, f.job, f.pos, f.dept, pilotsOnly, jobs, positions, deptList]);
  const showDeptHeads = !f.dept && new Set(shelves.map((s) => s.dept)).size > 1;

  const active: [keyof Filters, string][] = [];
  if (f.aircraft) active.push(['aircraft', f.aircraft]);
  if (f.seat) active.push(['seat', f.seat]);
  if (f.tag) active.push(['tag', f.tag]);
  if (f.section) active.push(['section', `Section ${f.section}`]);
  if (f.show !== 'active') active.push(['show', f.show === 'offboarded' ? 'Archived' : 'Active and archived']);
  const dirty = JSON.stringify({ ...f, sort: 'urgent' }) !== JSON.stringify(EMPTY);

  function saveView() {
    const name = (saving ?? '').trim();
    if (!name) return;
    const next = [...saved.filter((s) => s.name !== name), { name, f }];
    setSaved(next); localStorage.setItem(SAVED_KEY, JSON.stringify(next)); setSaving(null);
  }
  function removeView(name: string) { const next = saved.filter((s) => s.name !== name); setSaved(next); localStorage.setItem(SAVED_KEY, JSON.stringify(next)); }

  const people = pilots.data ?? [];
  // Who the tiles count: everyone in the department, job or position that is open.
  const open = people.filter((p) => (!f.dept || deptTest(p, f.dept)) && (!f.job || jobTest(p, f.job)) && (!f.pos || !pilotsOnly || posTest(p, f.pos)));
  const readyCount = open.filter(quickTest.ready).length;
  const working = open.filter(works).length;
  const TILES: [Quick, string, string][] = [['ready', 'Ready', 'ok'], ['cantfly', pilotsOnly ? "Can't fly" : 'Not ready', 'bad'], ['due30', 'Due in 30 days', 'warn'], ['approve', 'To approve', 'info']];
  const archived = f.show === 'offboarded';

  // Departments, the jobs in each, and the pilots' positions, as one list. Jobs nobody holds yet are left out.
  const count = (t: (p: PilotRow) => boolean) => people.filter(t).length;
  interface Place { key: string; label: string; n: number; level: 0 | 1 | 2; on: boolean; go: Partial<Filters> }
  const places: Place[] = [{ key: 'all', label: 'All staff', n: people.length, level: 0, on: !f.dept && !f.job, go: { dept: '', job: '', pos: '' } }];
  const addJob = (j: string) => {
    const n = count((p) => jobTest(p, j));
    if (!n && !isPilotJob(j) && f.job !== j) return;
    places.push({ key: `job:${j}`, label: plural(j), n, level: 1, on: f.job === j && !(pilotsOnly && f.pos), go: { dept: '', job: j, pos: '' } });
    if (!isPilotJob(j)) return;
    for (const x of positions) { const k = count((p) => p.positions.includes(x)); if (k || f.pos === x) places.push({ key: `pos:${x}`, label: x, n: k, level: 2, on: pilotsOnly && f.pos === x, go: { dept: '', job: j, pos: x } }); }
    const un = count((p) => jobTest(p, j) && posTest(p, UNRATED));
    if (un || f.pos === UNRATED) places.push({ key: 'pos:none', label: 'Not rated yet', n: un, level: 2, on: pilotsOnly && f.pos === UNRATED, go: { dept: '', job: j, pos: UNRATED } });
  };
  for (const d of deptList) {
    const n = count((p) => deptTest(p, d.name));
    if (!n && f.dept !== d.name) continue;
    places.push({ key: `dept:${d.name}`, label: d.name, n, level: 0, on: f.dept === d.name && !f.job, go: { dept: d.name, job: '', pos: '' } });
    jobs.filter((j) => deptOfJob.get(j.toLowerCase()) === d.name).forEach(addJob);
  }
  jobs.filter((j) => !deptOfJob.has(j.toLowerCase())).forEach(addJob);
  const noJob = count((p) => jobTest(p, NONE));
  if (jobs.length && (noJob || f.job === NONE)) places.push({ key: 'none', label: 'No job set', n: noJob, level: 0, on: f.job === NONE, go: { dept: '', job: NONE, pos: '' } });

  return (
    <>
      <div className="bd-top">
        <h1>Binders</h1>
        {view === 'pilots' && (
          <input type="search" placeholder="Search by name" value={f.q} aria-label="Search by name"
            onChange={(e) => { set({ q: e.target.value }); if (docQ) setDocQ(e.target.value.trim()); }} />
        )}
        {me.can.onboard && view === 'pilots' && <button className="btn primary" onClick={() => setOnboarding(true)}>Onboard staff</button>}
      </div>
      <div className="tabs no-print" role="group" aria-label="Binders view">
        <button className={view === 'pilots' ? 'on' : ''} aria-pressed={view === 'pilots'} onClick={() => setView('pilots')}>Staff</button>
        <button className={view === 'items' ? 'on' : ''} aria-pressed={view === 'items'} onClick={() => setView('items')}>Check items</button>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {view === 'items' ? <ItemCheck /> : !pilots.data ? <Loading error={pilots.error} /> : <>

      {!archived && (
        <div className="kpis bd-kpis" role="group" aria-label="Quick filters">
          {TILES.map(([k, label, tone]) => { const n = open.filter(quickTest[k]).length; const on = f.quick === k; return (
            <button key={k} className={`kpi ${on ? 'sel' : ''}`} aria-pressed={on} onClick={() => set({ quick: on ? 'all' : k })}>
              <span className="small">{label}</span>
              <b className={n ? tone : 'none'}>{n}{k === 'ready' && <small> of {working}</small>}</b>
              {k === 'ready' && <span className="progress-bar" aria-hidden><i className="p-done" style={{ width: `${working ? (100 * readyCount) / working : 0}%` }} /></span>}
            </button>); })}
        </div>
      )}

      <div className="bd-layout">
      <nav className="card bd-places" aria-label="Browse">
        {places.map((x) => (
          <button key={x.key} className={`l${x.level}`} aria-current={!archived && x.on ? 'true' : undefined} aria-label={`${x.label} (${x.n})`} onClick={() => set({ ...x.go, ...(archived ? { show: 'active' } : {}) })}>
            <span>{x.label}</span><span className="n">{archived ? '' : x.n}</span>
          </button>
        ))}
        <button className="l0 bd-archived" aria-current={archived ? 'true' : undefined} onClick={() => set({ dept: '', job: '', pos: '', quick: 'all', show: archived ? 'active' : 'offboarded' })}><span>Archived</span></button>
      </nav>

      <div className="col bd-list">
        <div className="bd-tools">
          <select className="btn bd-jump" aria-label="Browse staff" value={archived ? 'archived' : places.find((x) => x.on)?.key ?? 'all'}
            onChange={(e) => { const x = places.find((y) => y.key === e.target.value); set(x ? { ...x.go, ...(archived ? { show: 'active' } : {}) } : { dept: '', job: '', pos: '', quick: 'all', show: 'offboarded' }); }}>
            {places.map((x) => <option key={x.key} value={x.key}>{'\u2003'.repeat(x.level)}{x.label}{archived ? '' : ` (${x.n})`}</option>)}
            <option value="archived">Archived</option>
          </select>
          <span className="small muted" aria-live="polite">Showing {list.length} of {open.length} {archived ? 'archived ' : ''}{f.job && f.job !== NONE ? plural(f.job).toLowerCase() : 'staff'}</span>
          <span className="grow" />
          <select className="btn" aria-label="Sort" value={f.sort} onChange={(e) => set({ sort: e.target.value as Filters['sort'] })}><option value="urgent">Most urgent first</option><option value="name">A to Z</option></select>
          <button className="btn" aria-expanded={more} onClick={() => setMore(!more)}>Filters{active.length > 0 ? ` (${active.length})` : ''}</button>
        </div>
        {more && (
          <section className="card filters-grid bd-filters" aria-label="Filters">
            <Select label="Aircraft" value={f.aircraft} onChange={(v) => set({ aircraft: v })} options={aircraft} any="Any aircraft" />
            <Select label="Seat" value={f.seat} onChange={(v) => set({ seat: v })} options={seats} any="Any seat" />
            <Select label="Other tag" value={f.tag} onChange={(v) => set({ tag: v })} options={[...others, ...positions, ...combos]} any="Any tag" />
            <Select label="Something to do in" value={f.section} onChange={(v) => set({ section: v })} options={sections} any="Any section" />
            <label className="field"><span className="small">Show</span>
              <select value={f.show} onChange={(e) => set({ show: e.target.value as Filters['show'] })}><option value="active">Active</option><option value="offboarded">Archived</option><option value="all">Both</option></select>
            </label>
          </section>
        )}
        {(active.length > 0 || dirty || saved.length > 0) && (
          <div className="bd-chosen">
            {active.map(([k, label]) => <button key={k} className="chip" onClick={() => set({ [k]: EMPTY[k] } as Partial<Filters>)} aria-label={`Remove filter ${label}`}>{label} <span className="x" aria-hidden>×</span></button>)}
            {dirty && <button className="btn link small" onClick={() => setF({ ...EMPTY, sort: f.sort })}>Clear all</button>}
            {dirty && (saving == null ? <button className="btn link small" onClick={() => setSaving('')}>Save this view</button> : (
              <form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); saveView(); }}>
                <input className="bd-save" autoFocus placeholder="Name, e.g. BE20 due soon" aria-label="Name of the view" value={saving} onChange={(e) => setSaving(e.target.value)} />
                <button className="btn small primary">Save</button><button type="button" className="btn small" onClick={() => setSaving(null)}>Cancel</button>
              </form>
            ))}
            {saved.length > 0 && <span className="bd-saved" role="group" aria-label="Saved views">
              {saved.map((x) => <span key={x.name} className="bd-saved-one">
                <button className="chip" onClick={() => setF({ ...EMPTY, ...x.f })}>{x.name}</button>
                <button className="icon-btn" aria-label={`Delete saved view ${x.name}`} onClick={() => removeView(x.name)}>×</button>
              </span>)}
            </span>}
          </div>
        )}
        {f.q.trim().length >= 2 && docQ.length < 2 && <button className="btn bd-docs" onClick={() => setDocQ(f.q.trim())}>Search inside documents for “{f.q.trim()}”</button>}
        {docQ.length >= 2 && <DocSearch q={docQ} onClear={() => setDocQ('')} />}

        {list.length === 0 && docQ.length < 2 && <section className="card bd-none">{people.length ? <>Nobody matches. <button className="btn link" onClick={() => setF(EMPTY)}>Clear filters</button></> : archived ? 'Nobody archived.' : 'No staff yet.'}</section>}
        {shelves.map((sh, i) => {
          const ready = sh.people.filter(quickTest.ready).length, here = sh.people.filter(works).length;
          return (
            <section key={sh.key} className="shelf" aria-label={sh.label ? `${sh.dept ? `${sh.dept}: ` : ''}${sh.label}` : undefined}>
              {showDeptHeads && sh.dept && sh.dept !== shelves[i - 1]?.dept && <h2 className="shelf-dept">{sh.dept}</h2>}
              {sh.label && <div className="shelf-head"><h3>{sh.label} <span>{sh.people.length}</span></h3>
                {here > 0 && <span className="small muted">{ready} of {here} ready</span>}</div>}
              <div className="card shelf-card">
                {sh.people.map((p) => <PilotLine key={p.id} p={p} jobs={jobsOf(p, jobs)} avionics={p.effectiveTags.filter((n) => avionicsTags.includes(n))} ticked={ticked.includes(p.id)} onTick={(on) => setTicked((t) => (on ? [...t, p.id] : t.filter((x) => x !== p.id)))} />)}
              </div>
            </section>
          );
        })}
      </div>
      </div>
      {ticked.length > 0 && (
        <div className="bulk-bar" role="region" aria-label="Ticked staff">
          <b>{ticked.length} {ticked.length === 1 ? 'person' : 'people'} ticked</b>
          <span className="grow" />
          {me.roles.includes('admin') && <button className="btn" onClick={() => navigate(`/courses?assign=1&pilots=${ticked.join(',')}`)}>Assign an online course</button>}
          <button className="btn" onClick={() => navigate(`/reports?pilots=${ticked.join(',')}`)}>Expiry report</button>
          <button className="btn" onClick={() => { history.replaceState(null, '', `/library?view=items&pilots=${ticked.join(',')}`); setView('items'); }}>Check items</button>
          <button className="btn link" onClick={() => setTicked([])}>Clear</button>
        </div>
      )}
      </>}
      {onboarding && tags.data && <Onboard tags={tags.data} onClose={() => setOnboarding(false)} onDone={(msg, id) => { setOnboarding(false); if (id) { flashNext(msg); navigate(`/pilots/${id}`); } else { setFlash(msg); pilots.reload(); } }} />}
    </>
  );
}

interface DocHit { id: number; pilot_id: number; pilot: string; pilot_status: string; filename: string; created_at: string; item: string | null; section: string | null; completed_on: string | null; expires_on: string | null; record_status: string | null; snippet: string }

/** Documents whose text has every word searched for (read on the server from scans and PDFs). */
function DocSearch({ q, onClear }: { q: string; onClear: () => void }) {
  const [debounced, setDebounced] = useState(q);
  useEffect(() => { const h = setTimeout(() => setDebounced(q), 300); return () => clearTimeout(h); }, [q]);
  const r = useLoad(() => api.get<{ results: DocHit[]; more: boolean; waiting: number; reading: boolean }>(`/documents/search?q=${encodeURIComponent(debounced)}`), [debounced]);
  return (
    <section className="card bd-found" aria-label="Documents found">
      <div className="row between">
        <h2>Documents with “{debounced}”</h2>
        <button className="btn link small" onClick={onClear}>Close</button>
      </div>
      {!r.data ? <Loading error={r.error} /> : (
        <>
          <div className="small muted" aria-live="polite">
            {r.data.results.length === 0 ? 'No documents contain all of those words.' : `${r.data.results.length}${r.data.more ? '+' : ''} found.`}
            {r.data.waiting > 0 && ` ${r.data.waiting} newer document${r.data.waiting === 1 ? ' is' : 's are'} still being read and will show up shortly.`}
            {!r.data.reading && ' Reading new documents is turned off on this server.'}
          </div>
          {r.data.results.map((d) => (
            <div key={d.id} className="doc-hit">
              <div className="doc-hit-top">
                <div><button className="btn link" onClick={() => navigate(`/pilots/${d.pilot_id}`)}>{d.pilot}</button>{d.pilot_status === 'offboarded' && <span className="muted small"> (archived)</span>}
                  <span className="muted small"> · {d.item ?? d.section ?? 'Unsorted'}{d.expires_on ? ` · expires ${fmt(d.expires_on)}` : ''}</span></div>
                <DocLink className="btn small" href={`/api/documents/${d.id}`}>Open</DocLink>
              </div>
              <div className="small">{d.filename} <span className="muted">· added {fmtDay(d.created_at)}</span></div>
              {d.snippet && <div className="small muted snippet">{d.snippet}</div>}
            </div>
          ))}
        </>
      )}
    </section>
  );
}

/** One line per person: tick box, who, their job, and whether they can fly (or work) today. */
function PilotLine({ p, jobs, avionics, ticked, onTick }: { p: PilotRow; jobs: string[]; avionics: string[]; ticked: boolean; onTick: (on: boolean) => void }) {
  const flies = p.positions.length > 0 || jobs.some(isPilotJob);
  // A pilot's line names their positions (BE20 Captain); everyone else's names their jobs. A pilot with another job
  // as well shows both: "BE20 F/O · Ramp Attendant".
  const what = [p.positions.join(' and ') || (flies ? 'Pilot, no aircraft yet' : ''), ...avionics, ...jobs.filter((j) => !isPilotJob(j))].filter(Boolean).join(' · ') || 'No job yet';
  const cantFly = p.cantFly ?? [];
  const pr = p.progress;
  let tone = 'ok', state = 'Ready', why: ReactNode = null;
  if (p.status === 'offboarded') { tone = 'gone'; state = 'Archived'; why = p.offboarded_at ? fmtDay(p.offboarded_at) : null; }
  else if (cantFly.length) { tone = 'bad'; state = flies ? "Can't fly" : 'Not ready'; why = <>{cantFly[0]}{cantFly.length > 1 && <b> +{cantFly.length - 1}</b>}</>; }
  else if (p.essentialSoon) { tone = 'warn'; why = `${p.essentialSoon.item}, ${p.essentialSoon.on ? fmtShort(p.essentialSoon.on) : 'due soon'}`; }
  return (
    <div className={`pilot-line${ticked ? ' ticked' : ''}`}>
      <label className="tick"><input type="checkbox" checked={ticked} onChange={(e) => onTick(e.target.checked)} aria-label={`Select ${p.name}`} /></label>
      <button className="pilot-row" onClick={() => { sessionStorage.setItem(FROM_KEY, `${p.id}|${location.search}`); navigate(`/pilots/${p.id}`); }}>
        <span className="avatar" aria-hidden>{p.name.split(' ').map((x) => x[0]).join('').slice(0, 2).toUpperCase()}</span>
        <span className="pr-who">
          <span className="pilot-name">{p.name}</span>{p.counts.pending > 0 && <span className="pill-approve">{p.counts.pending} to approve</span>}
          <span className="small muted">{what}</span>
        </span>
        <span className="pr-file small">
          {pr?.total ? <><span><b>{pr.done}</b> of {pr.total} on file</span><span className="progress-bar" aria-hidden><i className="p-done" style={{ width: `${(100 * pr.done) / pr.total}%` }} /></span></> : <span className="muted">Nothing required</span>}
        </span>
        <span className={`pr-state ${tone}`}><b>{state}</b>{why && <span className="small muted">{why}</span>}</span>
        <span className="chev" aria-hidden>›</span>
      </button>
    </div>
  );
}

function Select({ label, value, onChange, options, any }: { label: string; value: string; onChange: (v: string) => void; options: string[]; any: string }) {
  return (
    <label className="field"><span className="small">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}><option value="">{any}</option>{options.map((o) => <option key={o}>{o}</option>)}</select>
    </label>
  );
}

function Onboard({ tags, onClose, onDone }: { tags: TagInfo[]; onClose: () => void; onDone: (msg: string, id?: number) => void }) {
  const [b, setB] = useState({ name: '', email: '', dob: '', licenceType: 'CPL', singlePilotPax: false, onboardedAt: '' });
  const [tagIds, setTagIds] = useState<number[]>([]);
  // Jobs are picked first, as their own row of chips; they are tags, sent with the rest.
  const jobs = jobTags(tags);
  const [jobIds, setJobIds] = useState<number[]>([]);
  const toggleJob = (id: number) => setJobIds((j) => (j.includes(id) ? j.filter((x) => x !== id) : [...j, id]));
  // With jobs set up, licence and aircraft only show for a pilot. Without any (an install whose jobs were all
  // deleted), the dialog works as it always did.
  const flies = !jobs.length || jobs.some((j) => isPilotJob(j.name) && jobIds.includes(j.id));
  const flying = new Set(tags.filter((t) => ['Aircraft', 'Seat', 'Avionics'].includes(t.category ?? '') || t.kind === 'combined' && t.category === 'Position').map((t) => t.id));
  const allTags = [...jobIds, ...tagIds.filter((id) => flies || !flying.has(id))];
  const [preview, setPreview] = useState<SyncChange[] | null>(null);
  const { busy, err, run } = useAction();
  const need = [!b.name.trim() && 'name', !b.email.trim() && 'email', jobs.length && !jobIds.length && 'job'].filter(Boolean) as string[];
  // Empty boxes get a red outline once something has been filled in (not on a fresh dialog).
  const started = !!(b.name.trim() || b.email.trim() || tagIds.length || jobIds.length);
  useEffect(() => {
    // The count shown is always for the tags chosen now: the old count goes as soon as the tags change, and an
    // answer that comes back after a newer choice is dropped.
    let live = true;
    setPreview(null);
    const h = setTimeout(() => { api.post<SyncChange[]>('/pilots/onboard-preview', { tagIds: allTags }).then((r) => live && setPreview(r), () => live && setPreview(null)); }, 250);
    return () => { live = false; clearTimeout(h); };
  }, [allTags.join()]);
  async function save() {
    const r = await run(() => api.post<{ pilotId: number; assigned: number; emailed: boolean; link?: string; why?: string; existingAccount?: boolean }>('/pilots', { ...b, singlePilotPax: flies && b.singlePilotPax, dob: b.dob || undefined, onboardedAt: b.onboardedAt || undefined, tagIds: allTags }));
    if (!r) return;
    if (r.existingAccount) return onDone(`${b.name} already signs in, so their binder was added to that account (${r.assigned} training items assigned). They keep their access and now see their own training too. No invite was needed.`, r.pilotId);
    onDone(`${b.name} onboarded with ${r.assigned} training items assigned. ${r.emailed ? 'The sign-in invite was emailed.' : `${r.why ?? 'It was not emailed'}, so send this invite link yourself: ${r.link}`}`, r.pilotId);
  }
  return (
    <Modal title="Onboard staff" onClose={onClose} wide>
      {err && <div className="flash err">{err}</div>}
      {jobs.length > 0 && (
        <div className="bd-group">
          <h3>Job</h3>
          <div className={`chips${started && need.includes('job') ? ' bad' : ''}`} role="group" aria-label="Job">
            {jobs.map((j) => <button type="button" key={j.id} className={`chip ${jobIds.includes(j.id) ? 'on' : ''}`} aria-pressed={jobIds.includes(j.id)} onClick={() => toggleJob(j.id)}>{j.name}</button>)}
          </div>
        </div>
      )}
      <div className="bd-group"><h3>Details</h3>
      <div className="split">
        <label className="field"><span>Full name</span><input className={started && need.includes('name') ? 'bad' : ''} aria-invalid={started && need.includes('name')} value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></label>
        <label className="field"><span>Email</span><input type="email" className={started && need.includes('email') ? 'bad' : ''} aria-invalid={started && need.includes('email')} value={b.email} onChange={(e) => setB({ ...b, email: e.target.value })} /></label>
        <label className="field"><span>Date of birth</span><input type="date" value={b.dob} onChange={(e) => setB({ ...b, dob: e.target.value })} /></label>
        {flies && <label className="field"><span>Licence</span><select value={b.licenceType} onChange={(e) => setB({ ...b, licenceType: e.target.value })}>{['ATPL', 'CPL', 'MPL', 'PPL'].map((x) => <option key={x}>{x}</option>)}</select></label>}
        <label className="field"><span>Start date</span><input type="date" value={b.onboardedAt} onChange={(e) => setB({ ...b, onboardedAt: e.target.value })} /></label>
        {flies && <label className="check" style={{ alignSelf: 'end' }}><input type="checkbox" checked={b.singlePilotPax} onChange={(e) => setB({ ...b, singlePilotPax: e.target.checked })} /> Flies single-pilot with passengers</label>}
      </div></div>
      <div className="bd-group"><h3>{flies ? 'Aircraft, seat and other tags' : 'Other tags'}</h3>
        <TagPicker tags={tags} value={tagIds} onChange={setTagIds} hide={['Job']} flying={flies} />
      </div>
      <div className="bd-foot"><button className="btn primary" disabled={busy || need.length > 0} onClick={save}>Create and invite</button><button className="btn" onClick={onClose}>Cancel</button>
        {preview && allTags.length > 0 && <span className="small muted">{preview.length} items to assign</span>}</div>
    </Modal>
  );
}
