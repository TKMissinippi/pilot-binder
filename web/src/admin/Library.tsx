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
// Everyone sits on one shelf, the first that fits them, most urgent first. A row of departments, a row of jobs and,
// for pilots, a row of positions narrow it; quick filters cover the everyday questions; "More filters" holds the rest;
// any view can be saved.
type Quick = 'all' | 'cantfly' | 'approve' | 'due30';
interface Filters { q: string; dept: string; job: string; pos: string; quick: Quick; aircraft: string; seat: string; tag: string; section: string; show: 'active' | 'offboarded' | 'all'; sort: 'urgent' | 'name' }
const EMPTY: Filters = { q: '', dept: '', job: '', pos: '', quick: 'all', aircraft: '', seat: '', tag: '', section: '', show: 'active', sort: 'urgent' };
interface DeptView { departments: { id: number; name: string; jobs: { id: number; name: string }[] }[] }
/** The position chip for pilots who hold the Pilot job but no aircraft yet. */
const UNRATED = '-';
// "Can't fly" when only pilots are shown; "Not ready" once other jobs are in the list.
const QUICK: [Quick, string][] = [['all', 'Everyone'], ['cantfly', 'Not ready'], ['approve', 'Has something to approve'], ['due30', 'Due in 30 days']];
/** Can't fly first (the same rule as Crew currency), then Ready with an essential item running out, then the rest. */
const rank = (p: PilotRow) => (p.status === 'offboarded' ? 3 : p.cantFly.length ? 0 : p.essentialSoon ? 1 : 2);
const quickTest: Record<Quick, (p: PilotRow) => boolean> = {
  all: () => true, cantfly: (p) => p.cantFly.length > 0, approve: (p) => p.counts.pending > 0, due30: (p) => p.counts.due > 0,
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
  // Pilots: open a binder. Check items: pick items and see who is valid on them (Reports.tsx).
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
  const deptJobs = f.dept ? jobs.filter((j) => deptOfJob.get(j.toLowerCase()) === f.dept) : jobs;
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
  if (f.show !== 'active') active.push(['show', f.show === 'offboarded' ? 'Offboarded only' : 'Active and offboarded']);
  const dirty = JSON.stringify({ ...f, sort: 'urgent' }) !== JSON.stringify(EMPTY);

  function saveView() {
    const name = (saving ?? '').trim();
    if (!name) return;
    const next = [...saved.filter((s) => s.name !== name), { name, f }];
    setSaved(next); localStorage.setItem(SAVED_KEY, JSON.stringify(next)); setSaving(null);
  }
  function removeView(name: string) { const next = saved.filter((s) => s.name !== name); setSaved(next); localStorage.setItem(SAVED_KEY, JSON.stringify(next)); }

  return (
    <>
      <div className="row between">
        <h1>Binders</h1>
        {me.can.onboard && view === 'pilots' && <button className="btn primary" onClick={() => setOnboarding(true)}>Onboard staff</button>}
      </div>
      <div className="tabs no-print" role="group" aria-label="Binders view">
        <button className={view === 'pilots' ? 'on' : ''} aria-pressed={view === 'pilots'} onClick={() => setView('pilots')}>Staff</button>
        <button className={view === 'items' ? 'on' : ''} aria-pressed={view === 'items'} onClick={() => setView('items')}>Check items</button>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {view === 'items' ? <ItemCheck /> : <>

      <div className="binders">
      <section className="card filterbar">
        <div className="row">
          <label className="field grow" style={{ minWidth: 200 }}><span className="sr">Search</span>
            <input type="search" placeholder="Search by name" value={f.q} onChange={(e) => set({ q: e.target.value })} aria-label="Search by name" />
          </label>
          <button className="btn" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Fewer filters' : 'More filters'}{active.length > 0 && !more ? ` (${active.length})` : ''}</button>
          {saved.length > 0 && (
            <select className="btn" aria-label="Saved views" value="" onChange={(e) => { const s = saved.find((x) => x.name === e.target.value); if (s) { setF({ ...EMPTY, ...s.f }); setMore(!!(s.f.aircraft || s.f.seat || s.f.tag || s.f.section || s.f.show !== 'active')); } }}>
              <option value="">Saved views…</option>{saved.map((s) => <option key={s.name}>{s.name}</option>)}
            </select>
          )}
        </div>
        {deptList.length > 0 && pilots.data && (
          // Only departments with someone in them: Flight Operations for now, the others as people join them.
          <div className="chips job-chips" role="group" aria-label="Department">
            <button className={`chip ${!f.dept ? 'on' : ''}`} aria-pressed={!f.dept} onClick={() => set({ dept: '', job: '', pos: '' })}>All departments</button>
            {deptList.map((d) => { const n = pilots.data!.filter((p) => deptTest(p, d.name)).length; return n || f.dept === d.name ? (
              <button key={d.id} className={`chip ${f.dept === d.name ? 'on' : ''}`} aria-pressed={f.dept === d.name} onClick={() => set({ dept: f.dept === d.name ? '' : d.name, job: '', pos: '' })}>{d.name} ({n})</button>) : null; })}
          </div>
        )}
        {jobs.length > 0 && pilots.data && (
          <div className="chips job-chips" role="group" aria-label="Job">
            <button className={`chip ${!f.job ? 'on' : ''}`} aria-pressed={!f.job} onClick={() => set({ job: '', pos: '' })}>{f.dept ? `All of ${f.dept}` : 'All staff'} ({pilots.data.filter((p) => !f.dept || deptTest(p, f.dept)).length})</button>
            {/* Jobs with someone in them (and Pilots, always): the others appear as people are given them. */}
            {deptJobs.map((j) => { const n = pilots.data!.filter((p) => jobTest(p, j)).length; return n || isPilotJob(j) || f.job === j ? (
              <button key={j} className={`chip ${f.job === j ? 'on' : ''}${n ? '' : ' empty'}`} aria-pressed={f.job === j} onClick={() => set({ job: f.job === j ? '' : j, pos: '' })}>{plural(j)} ({n})</button>) : null; })}
            {!f.dept && pilots.data.some((p) => jobTest(p, NONE)) && <button className={`chip ${f.job === NONE ? 'on' : ''}`} aria-pressed={f.job === NONE} onClick={() => set({ job: f.job === NONE ? '' : NONE, pos: '' })}>No job set ({pilots.data.filter((p) => jobTest(p, NONE)).length})</button>}
          </div>
        )}
        {pilotsOnly && pilots.data && (
          <div className="chips job-chips" role="group" aria-label="Position">
            {positions.map((x) => { const n = pilots.data!.filter((p) => p.positions.includes(x)).length; return (
              <button key={x} className={`chip ${f.pos === x ? 'on' : ''}${n ? '' : ' empty'}`} aria-pressed={f.pos === x} onClick={() => set({ pos: f.pos === x ? '' : x })}>{x} ({n})</button>); })}
            {(() => { const n = pilots.data!.filter((p) => jobTest(p, f.job) && posTest(p, UNRATED)).length; return n || f.pos === UNRATED ? (
              <button className={`chip ${f.pos === UNRATED ? 'on' : ''}`} aria-pressed={f.pos === UNRATED} onClick={() => set({ pos: f.pos === UNRATED ? '' : UNRATED })}>Not rated yet ({n})</button>) : null; })()}
          </div>
        )}
        <div className="chips" role="group" aria-label="Quick filters">
          {/* With the jobs row above, its All staff chip already means everyone: the quick chips switch off with a second tap. */}
          {QUICK.filter(([k]) => !(jobs.length && k === 'all')).map(([k, label]) => <button key={k} className={`chip ${f.quick === k ? 'on' : ''}`} aria-pressed={f.quick === k} onClick={() => set({ quick: f.quick === k ? 'all' : k })}>{k === 'cantfly' && pilotsOnly ? "Can't fly" : label}{pilots.data ? ` (${pilots.data.filter((p) => (!f.job || jobTest(p, f.job)) && quickTest[k](p)).length})` : ''}</button>)}
          <button className={`chip ${f.show === 'offboarded' ? 'on' : ''}`} aria-pressed={f.show === 'offboarded'} onClick={() => set({ show: f.show === 'offboarded' ? 'active' : 'offboarded' })}>Archived</button>
        </div>
        {more && (
          <div className="filters-grid">
            <label className="field" style={{ gridColumn: '1 / -1' }}><span className="small">Search inside documents</span>
              <input type="search" placeholder="Words in a scanned document" value={docQ} onChange={(e) => setDocQ(e.target.value)} aria-label="Search inside documents" />
            </label>
            <Select label="Aircraft" value={f.aircraft} onChange={(v) => set({ aircraft: v })} options={aircraft} any="Any aircraft" />
            <Select label="Seat" value={f.seat} onChange={(v) => set({ seat: v })} options={seats} any="Any seat" />
            <Select label="Other tag" value={f.tag} onChange={(v) => set({ tag: v })} options={[...others, ...positions, ...combos]} any="Any tag" />
            <Select label="Something to do in" value={f.section} onChange={(v) => set({ section: v })} options={sections} any="Any section" />
            <label className="field"><span className="small">Show</span>
              <select value={f.show} onChange={(e) => set({ show: e.target.value as Filters['show'] })}><option value="active">Active staff</option><option value="offboarded">Offboarded (archive)</option><option value="all">Both</option></select>
            </label>
            <label className="field"><span className="small">Sort</span>
              <select value={f.sort} onChange={(e) => set({ sort: e.target.value as Filters['sort'] })}><option value="urgent">Most urgent first</option><option value="name">Name</option></select>
            </label>
          </div>
        )}
        {(active.length > 0 || dirty) && (
          <div className="row" style={{ gap: 8 }}>
            {active.map(([k, label]) => <button key={k} className="chip" onClick={() => set({ [k]: EMPTY[k] } as Partial<Filters>)} aria-label={`Remove filter ${label}`}>{label} <span className="x" aria-hidden>×</span></button>)}
            <button className="btn link small" onClick={() => setF({ ...EMPTY, sort: f.sort })}>Clear all</button>
            {saving == null ? <button className="btn link small" onClick={() => setSaving('')}>Save this view</button> : (
              <form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); saveView(); }}>
                <input autoFocus placeholder="Name, e.g. BE20 due soon" value={saving} onChange={(e) => setSaving(e.target.value)} style={{ minHeight: 36, padding: '0 10px', border: '1px solid #CBCFDC', borderRadius: 8 }} />
                <button className="btn small primary">Save</button><button type="button" className="btn small" onClick={() => setSaving(null)}>Cancel</button>
              </form>
            )}
          </div>
        )}
      </section>

      <div className="col binders-list">
      {docQ.trim().length >= 2 && <DocSearch q={docQ.trim()} onClear={() => setDocQ('')} />}

      <section className="card" style={{ padding: '8px 16px' }}>
        {!pilots.data ? <Loading error={pilots.error} /> : (
          <>
            <div className="small muted" style={{ padding: '8px 8px 10px' }} aria-live="polite">Showing {list.length} of {pilots.data.length} {f.show === 'offboarded' ? 'offboarded ' : ''}{f.job && f.job !== NONE ? plural(f.job).toLowerCase() : 'staff'}</div>
            {list.length === 0 && <p className="muted" style={{ padding: 8 }}>Nobody matches. <button className="btn link" onClick={() => setF(EMPTY)}>Clear filters</button></p>}
            {shelves.map((sh, i) => (
              <div key={sh.key} className="shelf" role={sh.label ? 'region' : undefined} aria-label={sh.label ? `${sh.dept ? `${sh.dept}: ` : ''}${sh.label}` : undefined}>
                {showDeptHeads && sh.dept && sh.dept !== shelves[i - 1]?.dept && <h2 className="shelf-dept">{sh.dept}</h2>}
                {sh.label && <h3 className="shelf-head">{sh.label} <span className="muted">· {sh.people.length}</span></h3>}
                {sh.people.map((p) => <PilotLine key={p.id} p={p} jobs={jobsOf(p, jobs)} avionics={p.effectiveTags.filter((n) => avionicsTags.includes(n))} ticked={ticked.includes(p.id)} onTick={(on) => setTicked((t) => (on ? [...t, p.id] : t.filter((x) => x !== p.id)))} />)}
              </div>
            ))}
            {saved.length > 0 && (
              <div className="tiny muted" style={{ padding: 8 }}>Saved views on this device: {saved.map((s) => <span key={s.name}>{s.name} <button className="btn link tiny" onClick={() => removeView(s.name)}>remove</button>{' · '}</span>)}</div>
            )}
          </>
        )}
      </section>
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
    <section className="card" aria-label="Documents found" style={{ padding: '8px 16px' }}>
      <div className="row between" style={{ padding: '8px 8px 4px' }}>
        <strong>Documents containing “{debounced}”</strong>
        <button className="btn link small" onClick={onClear}>Close</button>
      </div>
      {!r.data ? <Loading error={r.error} /> : (
        <>
          <div className="small muted" style={{ padding: '0 8px 8px' }} aria-live="polite">
            {r.data.results.length === 0 ? 'No documents contain all of those words.' : `${r.data.results.length}${r.data.more ? '+' : ''} found.`}
            {r.data.waiting > 0 && ` ${r.data.waiting} newer document${r.data.waiting === 1 ? ' is' : 's are'} still being read and will show up shortly.`}
            {!r.data.reading && ' Reading new documents is turned off on this server.'}
          </div>
          {r.data.results.map((d) => (
            <div key={d.id} className="doc-hit">
              <div className="row between">
                <div><button className="btn link" onClick={() => navigate(`/pilots/${d.pilot_id}`)}>{d.pilot}</button>{d.pilot_status === 'offboarded' && <span className="muted small"> (offboarded)</span>}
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
  const c = p.counts;
  const on = p.progress ? `${p.progress.done} of ${p.progress.total} on file` : '';
  const flies = p.positions.length > 0 || jobs.some(isPilotJob);
  // A pilot's line names their positions (BE20 Captain); everyone else's names their jobs. A pilot with another job
  // as well shows both: "BE20 F/O · Ramp Attendant".
  const what = [p.positions.join(' and ') || (flies ? 'Pilot, not rated on an aircraft yet' : ''), ...avionics, ...jobs.filter((j) => !isPilotJob(j))].filter(Boolean).join(' · ') || 'No job yet';
  const sub = [what, on].filter(Boolean).join(' · ');
  const cantFly = p.cantFly ?? [];
  let end: ReactNode;
  if (p.status === 'offboarded') end = <span className="badge b-on_file">Archived</span>;
  else if (cantFly.length) end = <span className="fly-state"><span className="badge b-expired">{flies ? "Can't fly" : 'Not ready'}</span><span className="tiny muted">{cantFly[0]}{cantFly.length > 1 ? ` +${cantFly.length - 1}` : ''}</span></span>;
  else if (p.essentialSoon) end = <span className="badge b-due30">Ready · {p.essentialSoon.item} due {p.essentialSoon.on ? fmtShort(p.essentialSoon.on) : 'soon'}</span>;
  else end = <span className="badge b-current">Ready</span>;
  return (
    <div className={`pilot-line${ticked ? ' ticked' : ''}`}>
      <label className="tick"><input type="checkbox" checked={ticked} onChange={(e) => onTick(e.target.checked)} aria-label={`Select ${p.name}`} /></label>
      <button className="pilot-row" onClick={() => navigate(`/pilots/${p.id}`)}>
        <span className="avatar" aria-hidden>{p.name.split(' ').map((x) => x[0]).join('').slice(0, 2)}</span>
        <span style={{ minWidth: 0 }}>
          <span style={{ display: 'block', fontWeight: 600 }}>{p.name}{c.pending > 0 && <span className="pill-approve">{c.pending} to approve</span>}</span>
          <span className="small muted" style={{ display: 'block' }}>{sub}</span>
        </span>
        <span className="end">{end}</span>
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
      {jobs.length > 0 && <>
        <h3 style={{ marginTop: 0 }}>Job <span className="small muted" style={{ fontWeight: 400 }}>Pick one or more</span></h3>
        <div className={`chips${started && need.includes('job') ? ' bad' : ''}`} role="group" aria-label="Job">
          {jobs.map((j) => <button type="button" key={j.id} className={`chip ${jobIds.includes(j.id) ? 'on' : ''}`} aria-pressed={jobIds.includes(j.id)} onClick={() => toggleJob(j.id)}>{j.name}</button>)}
        </div>
      </>}
      <div className="split">
        <label className="field"><span>Full name</span><input className={started && need.includes('name') ? 'bad' : ''} aria-invalid={started && need.includes('name')} value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></label>
        <label className="field"><span>Email</span><input type="email" className={started && need.includes('email') ? 'bad' : ''} aria-invalid={started && need.includes('email')} value={b.email} onChange={(e) => setB({ ...b, email: e.target.value })} /></label>
        <label className="field"><span>Date of birth</span><input type="date" value={b.dob} onChange={(e) => setB({ ...b, dob: e.target.value })} /></label>
        {flies && <label className="field"><span>Licence</span><select value={b.licenceType} onChange={(e) => setB({ ...b, licenceType: e.target.value })}>{['ATPL', 'CPL', 'MPL', 'PPL'].map((x) => <option key={x}>{x}</option>)}</select></label>}
        <label className="field"><span>Start date</span><input type="date" value={b.onboardedAt} onChange={(e) => setB({ ...b, onboardedAt: e.target.value })} /></label>
        {flies && <label className="check" style={{ alignSelf: 'end' }}><input type="checkbox" checked={b.singlePilotPax} onChange={(e) => setB({ ...b, singlePilotPax: e.target.checked })} /> Flies single-pilot with passengers</label>}
      </div>
      <h3>{flies ? 'Aircraft, seat and other tags' : 'Other tags'}</h3>
      <TagPicker tags={tags} value={tagIds} onChange={setTagIds} hide={['Job']} flying={flies} />
      <div className="small muted">{preview ? `${preview.length} items to assign` : ''}</div>
      <div className="row"><button className="btn primary" disabled={busy || need.length > 0} onClick={save}>Create and invite</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}
