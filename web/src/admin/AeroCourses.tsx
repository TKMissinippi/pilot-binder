import { useMemo, useState } from 'react';
import { api } from '../api';

export interface Course {
  module_id: string; name: string; status: string | null; number: string | null; created_on: string | null; active: number;
  item_ids: number[]; links: Link[]; filed: number; waiting: number;
}
type CountsAs = 'both' | 'initial' | 'recurrent';
/** One item a course counts for. gives: which pilots are given this course for it (several: the item has more than
 *  one course). noInitial: nothing is linked for a pilot who needs the initial. */
interface Link { itemId: number; countsAs: CountsAs; gives: ('initial' | 'recurrent')[]; several: boolean; noInitial: boolean }
const USED_FOR: Record<CountsAs, string> = { both: 'Initial and recurrent', initial: 'Initial only', recurrent: 'Recurrent only' };
interface Check { pilots: { id: number; name: string; need: 'initial' | 'recurrent'; why: string; course: string | null }[] }
export interface Suggestion { moduleId: string; course: string; itemId: number; item: string; why: 'master' | 'version'; from: string; countsAs?: CountsAs }
interface Item { id: number; name: string; section: string }
interface MasterResult { suggestions: Suggestion[]; itemsNotFound: string[]; modulesNotFound: string[]; alreadyLinked: number; rows: number; warnings: string[] }

const key = (s: { moduleId: string; itemId: number }) => `${s.moduleId}|${s.itemId}`;

/** Admin > Integrations > AeroStudies: which binder items each course counts for, with suggested links (from the
 *  Training Master, or new versions of linked courses) to tick and accept in one go. */
export function AeroCourses({ courses, suggestions, items, busy, run, done }: {
  courses: Course[]; suggestions: Suggestion[]; items: Item[]; busy: boolean;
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

  const linked = courses.filter((k) => k.item_ids.length);
  const unused = courses.filter((k) => !k.item_ids.length);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (tab === 'linked' ? linked : unused).filter((k) => {
    const text = `${k.name} ${k.item_ids.map((i) => itemName.get(i) ?? '').join(' ')}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });

  const setItems = async (k: Course, itemIds: number[]) => {
    const r = await run(() => api.put(`/integrations/aerostudies/courses/${encodeURIComponent(k.module_id)}`, { itemIds }));
    if (r !== undefined) done(k.waiting ? 'Saved. Sync now to file what was waiting.' : 'Saved.');
  };
  const setUsedFor = async (k: Course, itemId: number, countsAs: CountsAs) => {
    const r = await run(() => api.put(`/integrations/aerostudies/courses/${encodeURIComponent(k.module_id)}/items/${itemId}`, { countsAs }));
    if (r !== undefined) { setCheck(null); done('Saved.'); }
  };
  const [check, setCheck] = useState<{ itemId: number; pilots: Check['pilots'] } | null>(null);
  const runCheck = async (itemId: number) => {
    if (!itemId) { setCheck(null); return; }
    const r = await run(() => api.get<Check>(`/integrations/aerostudies/items/${itemId}/check`));
    if (r) setCheck({ itemId, pilots: r.pilots });
  };
  const linkedItems = items.filter((i) => courses.some((k) => k.active && k.item_ids.includes(i.id)));
  const readMaster = async (f: File) => {
    const form = new FormData();
    form.append('file', f);
    const r = await run(() => api.upload<MasterResult>('/integrations/aerostudies/courses/suggest', form));
    if (r) { setMaster(r); setOff(new Set()); }
  };
  const accept = async () => {
    const r = await run(() => api.post<{ added: number }>('/integrations/aerostudies/courses/links', { add: picked.map((s) => ({ moduleId: s.moduleId, itemId: s.itemId })) }));
    if (r) { setMaster(null); setOff(new Set()); setTab('linked'); done(`${r.added} link${r.added === 1 ? '' : 's'} added. Sync now to file anything that was waiting.`); }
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
      <div className="small muted">Choose which binder training items each AeroStudies course counts for. A course can count for several (for example one MEL course for each aircraft): it is filed against the ones the pilot holds. The expiry comes from the item's own rule, not from AeroStudies. Only courses published in AeroStudies are listed. When an item has more than one course, a pilot who starts it gets the newest. If an item has one course for the first time and another to renew, link both and set what each is used for: a pilot who has never held the item, or whose item lapsed past its validity rule, gets the initial; everyone else gets the recurrent.</div>

      {(all.length > 0 || master) && (
        <div className="col" style={{ gap: 8, border: '1px solid var(--soft)', borderRadius: 10, padding: 12 }}>
          <div className="row between" style={{ flexWrap: 'wrap' }}>
            <b style={{ fontWeight: 600 }}>Suggested links ({all.length})</b>
            {all.length > 0 && <div className="row">
              <button className="btn small link" disabled={busy} onClick={() => setOff(off.size ? new Set() : new Set(all.map(key)))}>{off.size ? 'Tick all' : 'Untick all'}</button>
              <button className="btn primary" disabled={busy || picked.length === 0} onClick={accept}>Accept {picked.length} link{picked.length === 1 ? '' : 's'}</button>
            </div>}
          </div>
          {master && <div className="tiny muted">
            From the Training Master: {master.rows} items with AeroStudies modules, {master.suggestions.length} new link{master.suggestions.length === 1 ? '' : 's'} found{master.alreadyLinked ? `, ${master.alreadyLinked} already made` : ''}.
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
                    <span className="tiny muted" style={{ display: 'block' }}>{s.countsAs && s.countsAs !== 'both' ? `${USED_FOR[s.countsAs]} · ` : ''}{s.why === 'version' ? `New version of "${s.from}"` : s.from === s.course ? 'Training Master' : `Training Master names "${s.from}"`}</span></span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="row" style={{ flexWrap: 'wrap' }}>
        <div className="seg" role="group" aria-label="Which courses">
          <button aria-pressed={tab === 'linked'} onClick={() => setTab('linked')}>Linked ({linked.length})</button>
          <button aria-pressed={tab === 'unused'} onClick={() => setTab('unused')}>Not used ({unused.length})</button>
        </div>
        <input type="search" aria-label="Find a course" placeholder="Find a course or item" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: '1 1 220px', minHeight: 36 }} />
      </div>
      {shown.length === 0 ? <div className="small muted">{q ? 'No course matches.' : tab === 'linked' ? 'No course is linked yet. Use the suggestions, or link one under Not used.' : 'Every published course is linked.'}</div> : (
        <table className="list">
          <thead><tr><th>AeroStudies course</th><th>Counts for</th><th>Filed</th></tr></thead>
          <tbody>{shown.map((k) => (
            <tr key={k.module_id}>
              <td>{k.name}
                <div className="tiny muted">{[k.created_on && `made ${k.created_on}`, !k.active && 'not published in AeroStudies any more'].filter(Boolean).join(' · ')}</div>
                {k.waiting > 0 && <div className="tiny warn-text">{k.waiting} finished, waiting for this choice</div>}</td>
              <td>
                <div className="col" style={{ gap: 6, marginBottom: k.links.length ? 6 : 0 }}>{k.links.map((l) => {
                  const name = itemName.get(l.itemId) ?? `Item ${l.itemId}`;
                  const gives = l.gives.length === 2 ? 'pilots get this one' : l.gives[0] === 'initial' ? 'first time or lapsed' : l.gives[0] === 'recurrent' ? 'renewing' : null;
                  return (
                    <div key={l.itemId} className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                      <span className="chip" style={{ cursor: 'default' }}>
                        {name}
                        <button className="btn link x" aria-label={`Remove ${name}`} disabled={busy} onClick={() => setItems(k, k.item_ids.filter((x) => x !== l.itemId))}>×</button>
                      </span>
                      <select aria-label={`What ${k.name} is used for, for ${name}`} value={l.countsAs} disabled={busy} onChange={(e) => setUsedFor(k, l.itemId, e.target.value as CountsAs)} style={{ minHeight: 32 }}>
                        {(Object.keys(USED_FOR) as CountsAs[]).map((c) => <option key={c} value={c}>{USED_FOR[c]}</option>)}
                      </select>
                      {(l.several || l.countsAs !== 'both') && gives && <span className="tiny ok-text">{gives}</span>}
                      {!!k.active && l.several && !gives && <span className="tiny muted" title="A newer course is given for this item instead">not given out, a newer course is</span>}
                      {l.noInitial && <span className="tiny warn-text" title="A pilot who has never held this item, or let it lapse, cannot start a course for it from the binder">no initial course linked</span>}
                    </div>
                  );
                })}</div>
                <select aria-label={`Add a training item for ${k.name}`} value="" disabled={busy} onChange={(e) => e.target.value && setItems(k, [...k.item_ids, Number(e.target.value)])} style={{ minHeight: 36, maxWidth: 360 }}>
                  <option value="">{k.item_ids.length ? 'Also counts for…' : 'Choose a training item…'}</option>
                  {items.filter((i) => !k.item_ids.includes(i.id)).map((i) => <option key={i.id} value={i.id}>{i.section} · {i.name}</option>)}
                </select>
              </td>
              <td className="small">{k.filed}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {linkedItems.length > 0 && (
        <div className="col" style={{ gap: 8, borderTop: '1px solid var(--soft)', paddingTop: 12 }}>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <b style={{ fontWeight: 600 }}>Check an item</b>
            <select aria-label="Check which course each pilot gets" value={check?.itemId ?? ''} disabled={busy} onChange={(e) => void runCheck(Number(e.target.value))} style={{ minHeight: 36, maxWidth: 360 }}>
              <option value="">Which course does each pilot get for…</option>
              {linkedItems.map((i) => <option key={i.id} value={i.id}>{i.section} · {i.name}</option>)}
            </select>
          </div>
          {check && (check.pilots.length === 0 ? <div className="small muted">No active pilot has this item on their requirements.</div> : (
            <table className="list" data-testid="course-check">
              <thead><tr><th>Pilot</th><th>On file</th><th>Start the course gives</th></tr></thead>
              <tbody>{check.pilots.map((p) => (
                <tr key={p.id}><td>{p.name}</td><td className="small">{p.why}</td>
                  <td className="small">{p.course ? <>{p.course} <span className="tiny muted">({p.need})</span></> : <span className="warn-text">Nothing: they need the initial, and none is linked</span>}</td></tr>
              ))}</tbody>
            </table>
          ))}
        </div>
      )}
    </section>
  );
}
