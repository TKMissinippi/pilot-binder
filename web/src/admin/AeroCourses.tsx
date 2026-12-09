import { useMemo, useState } from 'react';
import { api } from '../api';

export interface Course {
  module_id: string; name: string; status: string | null; number: string | null; created_on: string | null; active: number;
  item_ids: number[]; filed: number; waiting: number;
}
/** An item's course plan, in order: the first course, then what each leads to. next: the course after it (null: the
 *  same one again). given: pilots can be given it (false: a newer version is, or nothing leads to it). */
export interface Plan { itemId: number; noFirst: boolean; courses: { moduleId: string; name: string; active: boolean; createdOn: string | null; first: boolean; next: string | null; given: boolean }[] }
interface Place { moduleId: string; itemId: number; first: boolean; next?: string | null }
interface Check { pilots: { id: number; name: string; need: 'initial' | 'recurrent'; why: string; course: string | null }[] }
export interface Suggestion { moduleId: string; course: string; itemId: number; item: string; why: 'master' | 'version'; from: string }
interface Item { id: number; name: string; section: string }
interface MasterResult { suggestions: Suggestion[]; plan: Place[]; itemsNotFound: string[]; modulesNotFound: string[]; alreadyLinked: number; rows: number; warnings: string[] }

const key = (s: { moduleId: string; itemId: number }) => `${s.moduleId}|${s.itemId}`;

/** Admin > Integrations > AeroStudies: which binder items each course counts for, with suggested links (from the
 *  Training Master, or new versions of linked courses) to tick and accept in one go. */
export function AeroCourses({ courses, plans, suggestions, items, busy, run, done }: {
  courses: Course[]; plans: Plan[]; suggestions: Suggestion[]; items: Item[]; busy: boolean;
  run: <T>(f: () => Promise<T>) => Promise<T | undefined>; done: (msg: string) => void;
}) {
  const [tab, setTab] = useState<'linked' | 'unused'>(() => (courses.some((k) => k.item_ids.length) ? 'linked' : 'unused'));
  const [q, setQ] = useState('');
  const [master, setMaster] = useState<MasterResult | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const itemName = useMemo(() => new Map(items.map((i) => [i.id, `${i.section} · ${i.name}`])), [items]);

  // The new-version suggestions, then the Training Master's (each link once).
  const all = useMemo(() => {
    const seen = new Set<string>();
    return [...suggestions, ...(master?.suggestions ?? [])].filter((s) => !seen.has(key(s)) && !!seen.add(key(s)));
  }, [suggestions, master]);
  const picked = all.filter((s) => !off.has(key(s)));

  const unused = courses.filter((k) => !k.item_ids.length);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  // Items in binder order, each with its plan.
  const byItem = items.map((i) => ({ item: i, plan: plans.find((p) => p.itemId === i.id) })).filter((x): x is { item: Item; plan: Plan } => !!x.plan);
  const shownItems = byItem.filter(({ item, plan }) => has(`${item.section} ${item.name} ${plan.courses.map((k) => k.name).join(' ')}`));
  const shownUnused = unused.filter((k) => has(k.name));

  const setItems = async (k: Course, itemIds: number[]) => {
    const r = await run(() => api.put(`/integrations/aerostudies/courses/${encodeURIComponent(k.module_id)}`, { itemIds }));
    if (r !== undefined) done(k.waiting ? 'Saved. Sync now to file what was waiting.' : 'Saved.');
  };
  const setPlace = async (moduleId: string, itemId: number, body: { first?: true; next?: string | null }) => {
    const r = await run(() => api.put(`/integrations/aerostudies/courses/${encodeURIComponent(moduleId)}/items/${itemId}`, body));
    if (r !== undefined) { setCheck(null); done('Saved.'); }
  };
  const addTo = (itemId: number, moduleId: string) => { const k = courses.find((x) => x.module_id === moduleId); if (k) void setItems(k, [...k.item_ids, itemId]); };
  const removeFrom = (itemId: number, moduleId: string) => { const k = courses.find((x) => x.module_id === moduleId); if (k) void setItems(k, k.item_ids.filter((x) => x !== itemId)); };
  const [check, setCheck] = useState<{ itemId: number; pilots: Check['pilots'] } | null>(null);
  const runCheck = async (itemId: number) => {
    if (!itemId) { setCheck(null); return; }
    const r = await run(() => api.get<Check>(`/integrations/aerostudies/items/${itemId}/check`));
    if (r) setCheck({ itemId, pilots: r.pilots });
  };
  const readMaster = async (f: File) => {
    const form = new FormData();
    form.append('file', f);
    const r = await run(() => api.upload<MasterResult>('/integrations/aerostudies/courses/suggest', form));
    if (r) { setMaster(r); setOff(new Set()); }
  };
  const accept = async () => {
    const r = await run(() => api.post<{ added: number; placed: number }>('/integrations/aerostudies/courses/links', { add: picked.map((s) => ({ moduleId: s.moduleId, itemId: s.itemId })), plan: master?.plan ?? [] }));
    if (r) { setMaster(null); setOff(new Set()); setTab('linked'); done(`${r.added} link${r.added === 1 ? '' : 's'} added${r.placed ? ', and the course order set from the Training Master' : ''}. Sync now to file anything that was waiting.`); }
  };

  return (
    <section className="card col">
      <div className="row between" style={{ flexWrap: 'wrap' }}>
        <h2>Courses</h2>
        <label className="btn small" style={{ cursor: busy ? 'default' : 'pointer' }}>
          Suggest links from the Training Master
          <input type="file" accept=".xlsx" hidden disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void readMaster(f); e.target.value = ''; }} />
        </label>
      </div>
      <div className="small muted">Each licence or qualification has its own course plan, the way Auto Recurrent works in AeroStudies: one course to start with, and after each course either the same one again or another one. A pilot who has never held the item (or let it lapse past its validity rule) gets the first course; after that, Start the course gives whatever comes next. Everything files against the one item, and the expiry comes from the item's own rule.</div>

      {(all.length > 0 || master) && (
        <div className="col" style={{ gap: 8, border: '1px solid var(--soft)', borderRadius: 10, padding: 12 }}>
          <div className="row between" style={{ flexWrap: 'wrap' }}>
            <b style={{ fontWeight: 600 }}>Suggested links ({all.length})</b>
            {(all.length > 0 || (master?.plan.length ?? 0) > 0) && <div className="row">
              <button className="btn small link" disabled={busy} onClick={() => setOff(off.size ? new Set() : new Set(all.map(key)))}>{off.size ? 'Tick all' : 'Untick all'}</button>
              <button className="btn primary" disabled={busy || (picked.length === 0 && !master?.plan.length)} onClick={accept}>{picked.length ? `Accept ${picked.length} link${picked.length === 1 ? '' : 's'}` : 'Set the course order'}</button>
            </div>}
          </div>
          {master && <div className="tiny muted">
            From the Training Master: {master.rows} items with AeroStudies modules, {master.suggestions.length} new link{master.suggestions.length === 1 ? '' : 's'} found{master.alreadyLinked ? `, ${master.alreadyLinked} already made` : ''}.
            {master.plan.length > 0 && <div>Accepting also sets the course order from its Auto Recurrent sheet: which course comes first, and what follows each.</div>}
            {master.warnings.map((w) => <div key={w} className="warn-text">{w}</div>)}
            {master.modulesNotFound.length > 0 && <details><summary>{master.modulesNotFound.length} module{master.modulesNotFound.length === 1 ? '' : 's'} not published in AeroStudies</summary>{master.modulesNotFound.join(' · ')}</details>}
            {master.itemsNotFound.length > 0 && <details><summary>{master.itemsNotFound.length} item{master.itemsNotFound.length === 1 ? '' : 's'} not in the binder</summary>{master.itemsNotFound.join(' · ')}</details>}
          </div>}
          {all.length === 0 ? <div className="small muted">Nothing new to link.</div> : (
            <div className="col" style={{ gap: 4, maxHeight: 360, overflow: 'auto' }}>
              {all.map((s) => (
                <label key={key(s)} className="check small" style={{ alignItems: 'flex-start' }}>
                  <input type="checkbox" checked={!off.has(key(s))} onChange={(e) => { const n = new Set(off); if (e.target.checked) n.delete(key(s)); else n.add(key(s)); setOff(n); }} />
                  <span><b style={{ fontWeight: 500 }}>{s.course}</b> counts for <b style={{ fontWeight: 500 }}>{itemName.get(s.itemId) ?? s.item}</b>
                    <span className="tiny muted" style={{ display: 'block' }}>{s.why === 'version' ? `New version of "${s.from}"` : s.from === s.course ? 'Training Master' : `Training Master names "${s.from}"`}</span></span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="row" style={{ flexWrap: 'wrap' }}>
        <div className="seg" role="group" aria-label="Which courses">
          <button aria-pressed={tab === 'linked'} onClick={() => setTab('linked')}>By item ({byItem.length})</button>
          <button aria-pressed={tab === 'unused'} onClick={() => setTab('unused')}>Courses not used ({unused.length})</button>
        </div>
        <input type="search" aria-label="Find a course or item" placeholder="Find a course or item" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: '1 1 220px', minHeight: 36 }} />
      </div>

      {tab === 'linked' && (shownItems.length === 0 ? <div className="small muted">{q ? 'Nothing matches.' : 'No item has a course yet. Use the suggestions, or pick an item for a course under Courses not used.'}</div> : (
        <div className="col" style={{ gap: 10 }}>{shownItems.map(({ item, plan }) => (
          <div key={item.id} className="col" data-testid={`plan-${item.id}`} style={{ gap: 6, border: '1px solid var(--soft)', borderRadius: 10, padding: 12 }}>
            <b style={{ fontWeight: 600 }}>{item.section} · {item.name}</b>
            {plan.noFirst && <div className="tiny warn-text">No course to start with: a pilot who has never held this cannot start it from the binder. Press “Start here” on one.</div>}
            {plan.courses.map((k, n) => (
              <div key={k.moduleId} className="row" style={{ flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <span style={{ flex: '1 1 240px' }}>
                  <span className="tiny muted">{!k.given ? '' : k.first ? 'Starts with' : `${n + 1}.`}</span> {k.name}
                  {!k.active && <span className="tiny muted"> · not published in AeroStudies any more</span>}
                  {k.active && !k.given && <span className="tiny muted" title="A newer version of this course is given instead, or no course leads to it"> · not given out (a newer version is, or nothing leads to it)</span>}
                </span>
                <span className="row" style={{ gap: 6 }}>
                  <span className="tiny muted">then</span>
                  <select aria-label={`What comes after ${k.name}`} value={k.next ?? ''} disabled={busy} onChange={(e) => setPlace(k.moduleId, item.id, { next: e.target.value || null })} style={{ minHeight: 32, width: 260 }}>
                    <option value="">The same course again</option>
                    {plan.courses.filter((x) => x.moduleId !== k.moduleId).map((x) => <option key={x.moduleId} value={x.moduleId}>{x.name}</option>)}
                  </select>
                  <button className="btn small link" style={{ width: 70, visibility: k.first ? 'hidden' : 'visible' }} disabled={busy || k.first} onClick={() => setPlace(k.moduleId, item.id, { first: true })}>Start here</button>
                  <button className="btn link x" aria-label={`Remove ${k.name} from ${item.name}`} disabled={busy} onClick={() => removeFrom(item.id, k.moduleId)}>×</button>
                </span>
              </div>
            ))}
            <select aria-label={`Add a course for ${item.name}`} value="" disabled={busy} onChange={(e) => e.target.value && addTo(item.id, e.target.value)} style={{ minHeight: 32, maxWidth: 360 }}>
              <option value="">Add a course…</option>
              {courses.filter((x) => x.active && !x.item_ids.includes(item.id)).map((x) => <option key={x.module_id} value={x.module_id}>{x.name}</option>)}
            </select>
          </div>
        ))}</div>
      ))}

      {tab === 'unused' && (shownUnused.length === 0 ? <div className="small muted">{q ? 'No course matches.' : 'Every published course is used.'}</div> : (
        <table className="list">
          <thead><tr><th>AeroStudies course</th><th>Counts for</th></tr></thead>
          <tbody>{shownUnused.map((k) => (
            <tr key={k.module_id}>
              <td>{k.name}
                {k.created_on && <div className="tiny muted">made {k.created_on}</div>}
                {k.waiting > 0 && <div className="tiny warn-text">{k.waiting} finished, waiting for this choice</div>}</td>
              <td>
                <select aria-label={`Add a training item for ${k.name}`} value="" disabled={busy} onChange={(e) => e.target.value && setItems(k, [Number(e.target.value)])} style={{ minHeight: 36, maxWidth: 360 }}>
                  <option value="">Choose a training item…</option>
                  {items.map((i) => <option key={i.id} value={i.id}>{i.section} · {i.name}</option>)}
                </select>
              </td>
            </tr>
          ))}</tbody>
        </table>
      ))}

      {byItem.length > 0 && (
        <div className="col" style={{ gap: 8, borderTop: '1px solid var(--soft)', paddingTop: 12 }}>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <b style={{ fontWeight: 600 }}>Check an item</b>
            <select aria-label="Check which course each pilot gets" value={check?.itemId ?? ''} disabled={busy} onChange={(e) => void runCheck(Number(e.target.value))} style={{ minHeight: 36, maxWidth: 360 }}>
              <option value="">Which course does each pilot get for…</option>
              {byItem.map(({ item: i }) => <option key={i.id} value={i.id}>{i.section} · {i.name}</option>)}
            </select>
          </div>
          {check && (check.pilots.length === 0 ? <div className="small muted">No active pilot has this item on their requirements.</div> : (
            <table className="list" data-testid="course-check">
              <thead><tr><th>Pilot</th><th>On file</th><th>Start the course gives</th></tr></thead>
              <tbody>{check.pilots.map((p) => (
                <tr key={p.id}><td>{p.name}</td><td className="small">{p.why}</td>
                  <td className="small">{p.course ? <>{p.course} <span className="tiny muted">({p.need === 'initial' ? 'starting' : 'renewing'})</span></> : <span className="warn-text">Nothing: they need the first course, and none is set</span>}</td></tr>
              ))}</tbody>
            </table>
          ))}
        </div>
      )}
    </section>
  );
}
