import { DocLink } from '../DocViewer';
import { useEffect, useMemo, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import type { PilotRow, SyncChange, TagInfo } from '../types';
import { fmt, daysText, Loading, Modal, ProgressBar, StatusBadge, useAction, useLoad, Flash, flashNext } from '../ui';
import { TagPicker } from '../TagPicker';
import { ItemCheck } from './Reports';

// The library starts simple: a short list of pilots, most urgent first, with one line on what needs doing.
// Quick filters cover the everyday questions; "More filters" holds the rest; any view can be saved.
type Quick = 'all' | 'attention' | 'due30' | 'pending' | 'current';
interface Filters { q: string; quick: Quick; aircraft: string; seat: string; tag: string; section: string; show: 'active' | 'offboarded' | 'all'; sort: 'urgent' | 'name' }
const EMPTY: Filters = { q: '', quick: 'all', aircraft: '', seat: '', tag: '', section: '', show: 'active', sort: 'urgent' };
const QUICK: [Quick, string][] = [['all', 'Everyone'], ['attention', 'Needs attention'], ['due30', 'Due in 30 days'], ['pending', 'Waiting for approval'], ['current', 'All current']];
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
  const [onboarding, setOnboarding] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ name: string; f: Filters }[]>(() => { try { return JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]'); } catch { return []; } });
  const [saving, setSaving] = useState<string | null>(null);
  // Pilots: open a binder. Check items: pick items and see who is valid on them (Reports.tsx).
  const [view, setView] = useState<'pilots' | 'items'>(() => (new URLSearchParams(location.search).get('view') === 'items' ? 'items' : 'pilots'));
  useEffect(() => { if (view === 'pilots') writeUrl(f); else history.replaceState(null, '', '/library?view=items'); }, [f, view]);
  const set = (patch: Partial<Filters>) => setF((x) => ({ ...x, ...patch }));

  const t = tags.data ?? [];
  const aircraft = t.filter((x) => x.kind === 'independent' && x.category === 'Aircraft').map((x) => x.name);
  const seats = t.filter((x) => x.kind === 'independent' && x.category === 'Seat').map((x) => x.name);
  const others = t.filter((x) => x.kind === 'independent' && x.category !== 'Aircraft' && x.category !== 'Seat').map((x) => x.name);
  const positions = t.filter((x) => x.kind === 'combined').map((x) => x.name);
  const sections = useMemo(() => [...new Set((pilots.data ?? []).flatMap((p) => p.attention))].sort(), [pilots.data]);

  const list = useMemo(() => {
    const q = f.q.trim().toLowerCase();
    const has = (p: PilotRow, n: string) => p.effectiveTags.includes(n);
    return (pilots.data ?? []).filter((p) =>
      (!q || p.name.toLowerCase().includes(q)) &&
      (f.quick === 'all' || (f.quick === 'attention' ? p.counts.expired + p.counts.missing > 0 : f.quick === 'due30' ? p.counts.due > 0 : f.quick === 'pending' ? p.counts.pending > 0 : p.overall === 'current')) &&
      (!f.aircraft || has(p, f.aircraft)) &&
      (!f.seat || (f.aircraft ? positions.includes(`${f.aircraft} ${f.seat}`) ? has(p, `${f.aircraft} ${f.seat}`) : has(p, f.seat) : has(p, f.seat))) &&
      (!f.tag || has(p, f.tag)) &&
      (!f.section || p.attention.includes(f.section)))
      .sort((a, b) => f.sort === 'name' ? a.name.localeCompare(b.name) : URGENCY.indexOf(a.overall) - URGENCY.indexOf(b.overall) || (a.next?.daysLeft ?? 9999) - (b.next?.daysLeft ?? 9999) || a.name.localeCompare(b.name));
  }, [pilots.data, f, positions]);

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
        <div><h1>Library</h1><div className="muted small">{view === 'pilots' ? "Open a pilot's binder. Most urgent first." : 'Pick one or more items and see who is valid, who has expired and who has not done them.'}</div></div>
        {me.can.onboard && view === 'pilots' && <button className="btn primary" onClick={() => setOnboarding(true)}>Onboard pilot</button>}
      </div>
      <div className="chips no-print" role="group" aria-label="Library view" style={{ margin: '8px 0' }}>
        <button className={`chip ${view === 'pilots' ? 'on' : ''}`} aria-pressed={view === 'pilots'} onClick={() => setView('pilots')}>Pilots</button>
        <button className={`chip ${view === 'items' ? 'on' : ''}`} aria-pressed={view === 'items'} onClick={() => setView('items')}>Check items</button>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {view === 'items' ? <ItemCheck /> : <>

      <section className="card filterbar">
        <div className="row">
          <label className="field grow" style={{ minWidth: 200 }}><span className="sr">Search</span>
            <input type="search" placeholder="Search by name" value={f.q} onChange={(e) => set({ q: e.target.value })} aria-label="Search by name" />
          </label>
          <label className="field grow" style={{ minWidth: 200 }}><span className="sr">Search inside documents</span>
            <input type="search" placeholder="Search inside documents" value={docQ} onChange={(e) => setDocQ(e.target.value)} aria-label="Search inside documents" />
          </label>
          <button className="btn" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Fewer filters' : 'More filters'}{active.length > 0 && !more ? ` (${active.length})` : ''}</button>
          {saved.length > 0 && (
            <select className="btn" aria-label="Saved views" value="" onChange={(e) => { const s = saved.find((x) => x.name === e.target.value); if (s) { setF(s.f); setMore(!!(s.f.aircraft || s.f.seat || s.f.tag || s.f.section || s.f.show !== 'active')); } }}>
              <option value="">Saved views…</option>{saved.map((s) => <option key={s.name}>{s.name}</option>)}
            </select>
          )}
        </div>
        <div className="chips" role="group" aria-label="Quick filters">
          {QUICK.map(([k, label]) => <button key={k} className={`chip ${f.quick === k ? 'on' : ''}`} aria-pressed={f.quick === k} onClick={() => set({ quick: k })}>{label}</button>)}
        </div>
        {more && (
          <div className="filters-grid">
            <Select label="Aircraft" value={f.aircraft} onChange={(v) => set({ aircraft: v })} options={aircraft} any="Any aircraft" />
            <Select label="Seat" value={f.seat} onChange={(v) => set({ seat: v })} options={seats} any="Any seat" />
            <Select label="Other tag" value={f.tag} onChange={(v) => set({ tag: v })} options={[...others, ...positions]} any="Any tag" />
            <Select label="Something to do in" value={f.section} onChange={(v) => set({ section: v })} options={sections} any="Any section" />
            <label className="field"><span className="small">Show</span>
              <select value={f.show} onChange={(e) => set({ show: e.target.value as Filters['show'] })}><option value="active">Active pilots</option><option value="offboarded">Offboarded (archive)</option><option value="all">Both</option></select>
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
                <input autoFocus placeholder="Name, e.g. BE20 due soon" value={saving} onChange={(e) => setSaving(e.target.value)} style={{ minHeight: 36, padding: '0 10px', border: '1px solid #C9CFD8', borderRadius: 8 }} />
                <button className="btn small primary">Save</button><button type="button" className="btn small" onClick={() => setSaving(null)}>Cancel</button>
              </form>
            )}
          </div>
        )}
      </section>

      {docQ.trim().length >= 2 && <DocSearch q={docQ.trim()} onClear={() => setDocQ('')} />}

      <section className="card" style={{ padding: '8px 16px' }}>
        {!pilots.data ? <Loading error={pilots.error} /> : (
          <>
            <div className="small muted" style={{ padding: '8px 8px 10px' }} aria-live="polite">Showing {list.length} of {pilots.data.length} {f.show === 'offboarded' ? 'offboarded' : ''} pilots</div>
            {list.length === 0 && <p className="muted" style={{ padding: 8 }}>No pilots match. <button className="btn link" onClick={() => setF(EMPTY)}>Clear filters</button></p>}
            {list.map((p) => <PilotLine key={p.id} p={p} />)}
            {saved.length > 0 && (
              <div className="tiny muted" style={{ padding: 8 }}>Saved views on this device: {saved.map((s) => <span key={s.name}>{s.name} <button className="btn link tiny" onClick={() => removeView(s.name)}>remove</button>{' · '}</span>)}</div>
            )}
          </>
        )}
      </section>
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
              <div className="small">{d.filename} <span className="muted">· added {fmt(d.created_at.slice(0, 10))}</span></div>
              {d.snippet && <div className="small muted snippet">{d.snippet}</div>}
            </div>
          ))}
        </>
      )}
    </section>
  );
}

/** One line per pilot: who, which positions, and the single most useful next fact. */
function PilotLine({ p }: { p: PilotRow }) {
  const c = p.counts;
  const todo = [c.expired && `${c.expired} expired`, c.missing && `${c.missing} not done`, c.due && `${c.due} due within 30 days`, c.pending && `${c.pending} waiting for approval`].filter(Boolean).join(' · ');
  const line = p.status === 'offboarded' ? `Offboarded ${fmt(p.offboarded_at)} · binder kept read-only for audits`
    : todo || (p.next ? `Next: ${p.next.item}, ${fmt(p.next.on)} (${daysText(p.next.daysLeft)})` : 'Nothing due');
  return (
    <button className="pilot-row" onClick={() => navigate(`/pilots/${p.id}`)}>
      <span className="avatar" aria-hidden>{p.name.split(' ').map((x) => x[0]).join('').slice(0, 2)}</span>
      <span style={{ minWidth: 0 }}>
        <span style={{ display: 'block', fontWeight: 600 }}>{p.name}</span>
        <span className="small muted" style={{ display: 'block' }}>{p.positions.join(' and ') || 'No position yet'}</span>
        <span className="small" style={{ display: 'block', marginTop: 2 }}>{line}</span>
        {p.status === 'active' && p.progress && p.progress.done < p.progress.total && (
          <span className="row" style={{ gap: 8, marginTop: 6, flexWrap: 'nowrap' }}>
            <span style={{ flex: '0 1 160px' }}><ProgressBar p={p.progress} compact /></span>
            <span className="tiny muted" style={{ whiteSpace: 'nowrap' }}>{p.progress.done} of {p.progress.total} on file</span>
          </span>
        )}
      </span>
      {/* No red "Not done" on a binder still being filled: the bar and "3 not done" already say it. */}
      <span className="end">{p.status === 'offboarded' ? <span className="badge b-on_file">Archived</span> : p.overall === 'missing' ? null : <StatusBadge s={p.overall} label={p.overall === 'current' ? 'All current' : undefined} />}</span>
    </button>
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
  const [preview, setPreview] = useState<SyncChange[] | null>(null);
  const { busy, err, run } = useAction();
  const need = [!b.name.trim() && 'full name', !b.email.trim() && 'email for the sign-in invite'].filter(Boolean) as string[];
  useEffect(() => {
    // The count shown is always for the tags chosen now: the old count goes as soon as the tags change, and an
    // answer that comes back after a newer choice is dropped.
    let live = true;
    setPreview(null);
    const h = setTimeout(() => { api.post<SyncChange[]>('/pilots/onboard-preview', { tagIds }).then((r) => live && setPreview(r), () => live && setPreview(null)); }, 250);
    return () => { live = false; clearTimeout(h); };
  }, [tagIds]);
  async function save() {
    const r = await run(() => api.post<{ pilotId: number; assigned: number; emailed: boolean; link?: string; why?: string; existingAccount?: boolean }>('/pilots', { ...b, dob: b.dob || undefined, onboardedAt: b.onboardedAt || undefined, tagIds }));
    if (!r) return;
    if (r.existingAccount) return onDone(`${b.name} already signs in, so their binder was added to that account (${r.assigned} training items assigned). They keep their access and now see their own training too. No invite was needed.`, r.pilotId);
    onDone(`${b.name} onboarded with ${r.assigned} training items assigned. ${r.emailed ? 'The sign-in invite was emailed.' : `${r.why ?? 'It was not emailed'}, so send this invite link yourself: ${r.link}`}`, r.pilotId);
  }
  return (
    <Modal title="Onboard a pilot" onClose={onClose} wide>
      {err && <div className="flash err">{err}</div>}
      <div className="split">
        <label className="field"><span>Full name</span><input value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></label>
        <label className="field"><span>Email for the sign-in invite</span><input type="email" value={b.email} onChange={(e) => setB({ ...b, email: e.target.value })} /></label>
        <label className="field"><span>Date of birth <span className="hint">sets the medical validity</span></span><input type="date" value={b.dob} onChange={(e) => setB({ ...b, dob: e.target.value })} /></label>
        <label className="field"><span>Licence</span><select value={b.licenceType} onChange={(e) => setB({ ...b, licenceType: e.target.value })}>{['ATPL', 'CPL', 'MPL', 'PPL'].map((x) => <option key={x}>{x}</option>)}</select></label>
        <label className="field"><span>Start date</span><input type="date" value={b.onboardedAt} onChange={(e) => setB({ ...b, onboardedAt: e.target.value })} /></label>
        <label className="check" style={{ alignSelf: 'end' }}><input type="checkbox" checked={b.singlePilotPax} onChange={(e) => setB({ ...b, singlePilotPax: e.target.checked })} /> Flies single-pilot with passengers <span className="hint">C208B Captains are counted automatically</span></label>
      </div>
      <h3>Tags</h3>
      <TagPicker tags={tags} value={tagIds} onChange={setTagIds} />
      <div className="small muted">{preview ? `${preview.length} training items will be assigned and show as not done until certificates are approved.` : ''}</div>
      {need.length > 0 && <div className="small warn-text" data-testid="onboard-missing">To continue, fill in: {need.join(' and ')}.</div>}
      <div className="row"><button className="btn primary" disabled={busy || need.length > 0} onClick={save}>Create binder and send invite</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}
