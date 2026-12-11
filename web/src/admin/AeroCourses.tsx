import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { CoursePill } from './Courses';

export interface Course {
  module_id: string; name: string; status: string | null; number: string | null; created_on: string | null; active: number;
  item_ids: number[]; filed: number; waiting: number;
}
/** An item's course plan, in order: the first course, then what each leads to. next: the course after it (null: the
 *  same one again). given: pilots can be given it (false: a newer version is, or nothing leads to it). after: what
 *  follows the last course given (null: itself again). */
export interface Plan { itemId: number; noFirst: boolean; after?: string | null; courses: { moduleId: string; name: string; active: boolean; createdOn: string | null; first: boolean; next: string | null; given: boolean }[] }
interface Place { moduleId: string; itemId: number; first: boolean; next?: string | null }
interface Check { pilots: { id: number; name: string; need: 'initial' | 'recurrent'; why: string; course: string | null }[] }
export interface Suggestion { moduleId: string; course: string; itemId: number; item: string; why: 'master' | 'version'; from: string }
export interface AeroItem { id: number; name: string; section: string; rule: string; months: number | null }
interface MasterResult { suggestions: Suggestion[]; plan: Place[]; itemsNotFound: string[]; modulesNotFound: string[]; alreadyLinked: number; rows: number; warnings: string[] }
type Run = <T>(f: () => Promise<T>) => Promise<T | undefined>;

const key = (s: { moduleId: string; itemId: number }) => `${s.moduleId}|${s.itemId}`;
const ORDINAL = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th', '10th'];
const renewalLabel = (n: number) => `${ORDINAL[n - 1] ?? `${n}th`} renewal`;
const Arrow = () => <span className="plan-arrow" aria-hidden="true">→</span>;
const Lab = ({ children }: { children: React.ReactNode }) => <span className="plan-lab">{children}</span>;

/** "section 05 · renewed every 12 months" */
function itemMeta(i: AeroItem) {
  const renewed = i.rule === 'recurrent' && i.months ? `renewed every ${i.months} months` : i.rule === 'initial' ? 'done once' : null;
  return [`section ${i.section}`, renewed].filter(Boolean).join(' · ');
}

/** The courses a pilot is given, in order, and what comes after the last. */
function stepsOf(p: Plan) {
  const given = p.courses.filter((k) => k.given);
  return { steps: given, after: p.after ?? null, others: p.courses.filter((k) => !k.given) };
}

/** An item's plan as one line: "Every time X", "First time X → Renewals Y", or a longer chain. */
function PlanLine({ p }: { p: Plan }) {
  const { steps, after } = stepsOf(p);
  if (p.noFirst) {
    const active = p.courses.filter((k) => k.active);
    return <div className="plan-line"><span className="badge b-due30">No first-time course</span>{active.length > 0 && <><Lab>Renewals</Lab>{active.map((k) => <CoursePill key={k.moduleId} name={k.name} />)}</>}</div>;
  }
  if (steps.length === 1) return <div className="plan-line"><Lab>Every time</Lab><CoursePill name={steps[0].name} /></div>;
  if (steps.length === 2 && !after) return <div className="plan-line"><Lab>First time</Lab><CoursePill name={steps[0].name} /><Arrow /><Lab>Renewals</Lab><CoursePill name={steps[1].name} /></div>;
  const back = after ? steps.find((k) => k.moduleId === after) : null;
  return (
    <div className="plan-line"><Lab>First time</Lab><CoursePill name={steps[0].name} /><Arrow /><Lab>Renewals</Lab>
      {steps.slice(1).map((k, n) => <span key={k.moduleId} className="plan-line">{n > 0 && <Arrow />}<CoursePill name={k.name} /></span>)}
      {back ? <><Arrow /><span className="small muted">back to {back.name}</span></> : <span className="small muted">then {steps.at(-1)!.name} each time</span>}
    </div>
  );
}

/** Admin > AeroStudies training > Courses: which course renews which binder item. One card per item; Change opens an
 *  editor for the whole plan (first time, each renewal, what happens after), saved in one go. */
export function AeroCourses({ courses, plans, suggestions, items, busy, run, done, query }: {
  courses: Course[]; plans: Plan[]; suggestions: Suggestion[]; items: AeroItem[]; busy: boolean; run: Run; done: (msg: string, waiting?: boolean) => void;
  query: URLSearchParams;
}) {
  const needs = plans.filter((p) => p.noFirst);
  const unused = courses.filter((k) => !k.item_ids.length);
  const [tab, setTab] = useState<'needs' | 'linked' | 'unused'>(() => {
    const s = query.get('show');
    if (s === 'needs' || s === 'unused' || s === 'linked') return s;
    return plans.length ? 'linked' : 'unused';
  });
  const [q, setQ] = useState(query.get('q') ?? '');
  const [open, setOpen] = useState<number | null>(() => Number(query.get('item')) || null);
  const [adding, setAdding] = useState(false);
  const [master, setMaster] = useState<MasterResult | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const itemName = useMemo(() => new Map(items.map((i) => [i.id, `${i.section} · ${i.name}`])), [items]);
  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  useEffect(() => {
    const i = Number(query.get('item'));
    if (i) { setOpen(i); setTab(plans.some((p) => p.itemId === i && p.noFirst) ? 'needs' : 'linked'); setQ(''); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.get('item')]);

  // The new-version suggestions, then the Training Master's (each link once).
  const all = useMemo(() => {
    const seen = new Set<string>();
    return [...suggestions, ...(master?.suggestions ?? [])].filter((s) => !seen.has(key(s)) && !!seen.add(key(s)));
  }, [suggestions, master]);
  const picked = all.filter((s) => !off.has(key(s)));

  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  // Items in binder order, each with its plan. One that is being set up for the first time has no plan yet.
  const withPlan = items.map((i) => ({ item: i, plan: plans.find((p) => p.itemId === i.id) })).filter((x): x is { item: AeroItem; plan: Plan } => !!x.plan);
  const fresh = open && !plans.some((p) => p.itemId === open) && byId.get(open) ? { item: byId.get(open)!, plan: { itemId: open, noFirst: false, after: null, courses: [] } as Plan } : null;
  const listed = (tab === 'needs' ? withPlan.filter((x) => x.plan.noFirst) : withPlan).filter(({ item, plan }) => item.id === open || has(`${item.section} ${item.name} ${plan.courses.map((k) => k.name).join(' ')}`));
  const shownUnused = unused.filter((k) => has(k.name)).sort((a, b) => b.waiting - a.waiting);

  const setItems = async (k: Course, itemIds: number[]) => {
    const r = await run(() => api.put<{ waiting?: boolean }>(`/integrations/aerostudies/courses/${encodeURIComponent(k.module_id)}`, { itemIds }));
    if (r !== undefined) done(r?.waiting ? 'Saved. Filing what was waiting now.' : 'Saved.', r?.waiting);
  };
  const useFirst = async (p: Plan, moduleId: string) => {
    const r = await run(() => api.put(`/integrations/aerostudies/courses/${encodeURIComponent(moduleId)}/items/${p.itemId}`, { first: true }));
    if (r !== undefined) done('Saved. New pilots can be given this course now.');
  };
  const readMaster = async (f: File) => {
    const form = new FormData();
    form.append('file', f);
    const r = await run(() => api.upload<MasterResult>('/integrations/aerostudies/courses/suggest', form));
    if (r) { setMaster(r); setOff(new Set()); }
  };
  const accept = async () => {
    const r = await run(() => api.post<{ added: number; placed: number }>('/integrations/aerostudies/courses/links', { add: picked.map((s) => ({ moduleId: s.moduleId, itemId: s.itemId })), plan: master?.plan ?? [] }));
    if (r) { setMaster(null); setOff(new Set()); setTab('linked'); done(`${r.added} link${r.added === 1 ? '' : 's'} added${r.placed ? ', and the course order set from the Training Master' : ''}.`, true); }
  };
  const card = ({ item, plan }: { item: AeroItem; plan: Plan }) => {
    if (open === item.id) return <PlanEditor key={item.id} item={item} plan={plan} courses={courses} items={items} busy={busy} run={run} onClose={() => { setOpen(null); if (query.get('item')) navigate('/integrations/courses'); }} done={(m, w) => { setOpen(null); if (query.get('item')) navigate('/integrations/courses'); done(m, w); }} />;
    const active = plan.courses.filter((k) => k.active);
    const { steps, others } = stepsOf(plan);
    const also = [...new Set(steps.flatMap((k) => courses.find((c) => c.module_id === k.moduleId)?.item_ids ?? []))].filter((i) => i !== item.id).map((i) => byId.get(i)?.name).filter(Boolean);
    return (
      <div key={item.id} className={`plan-card${plan.noFirst ? ' warn' : ''}`} data-testid={`plan-${item.id}`}>
        <div className="row between" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
          <span><b style={{ fontWeight: 600 }}>{item.name}</b> <span className="tiny muted">· {itemMeta(item)}</span></span>
          <button className="btn small" disabled={busy} onClick={() => { setAdding(false); setOpen(item.id); }} aria-label={`Change the courses for ${item.name}`}>Change</button>
        </div>
        <PlanLine p={plan} />
        {plan.noFirst && <div className="row" style={{ flexWrap: 'wrap' }}><span className="small">A new pilot cannot be given a course for this.</span>
          {active.length === 1 ? <button className="btn small" disabled={busy} onClick={() => useFirst(plan, active[0].moduleId)}>Use {active[0].name} the first time too</button>
            : <button className="btn small" disabled={busy} onClick={() => setOpen(item.id)}>Choose the first course</button>}</div>}
        {also.length > 0 && <div className="tiny muted">This course also counts for {also.join(', ')}.</div>}
        {!plan.noFirst && others.length > 0 && <div className="tiny muted">{others.some((k) => k.active) ? 'Older version still counts if someone finishes it' : 'No longer published in AeroStudies, still counts if someone finishes it'}: {others.map((k) => k.name).join(', ')}.</div>}
      </div>
    );
  };
  const freeItems = items.filter((i) => !plans.some((p) => p.itemId === i.id));

  return (
    <>
      {(all.length > 0 || master) && (
        <section className="card col suggest-box">
          <div className="row between" style={{ flexWrap: 'wrap' }}>
            <h2>{all.length === 1 ? '1 suggestion' : `${all.length} suggestions`}</h2>
            {(all.length > 0 || (master?.plan.length ?? 0) > 0) && <div className="row">
              {all.length > 1 && <button className="btn small link" disabled={busy} onClick={() => setOff(off.size ? new Set() : new Set(all.map(key)))}>{off.size ? 'Tick all' : 'Untick all'}</button>}
              <button className="btn primary" disabled={busy || (picked.length === 0 && !master?.plan.length)} onClick={accept}>{picked.length ? (all.length === 1 ? 'Accept' : `Accept ${picked.length}`) : 'Set the course order'}</button>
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
            <div className="col" style={{ gap: 6, maxHeight: 360, overflow: 'auto' }}>
              {all.map((s) => (
                <label key={key(s)} className="check" style={{ alignItems: 'flex-start' }}>
                  <input type="checkbox" checked={!off.has(key(s))} onChange={(e) => { const n = new Set(off); if (e.target.checked) n.delete(key(s)); else n.add(key(s)); setOff(n); }} />
                  <span>{s.why === 'version'
                    ? <><b style={{ fontWeight: 600 }}>{s.course}</b> is a new version of {s.from}. Use it for <b style={{ fontWeight: 600 }}>{itemName.get(s.itemId) ?? s.item}</b> from now on.<span className="tiny muted" style={{ display: 'block' }}>Certificates already filed stay as they are.</span></>
                    : <><b style={{ fontWeight: 600 }}>{s.course}</b> counts for <b style={{ fontWeight: 600 }}>{itemName.get(s.itemId) ?? s.item}</b><span className="tiny muted" style={{ display: 'block' }}>{s.from === s.course ? 'Training Master' : `Training Master names "${s.from}"`}</span></>}</span>
                </label>
              ))}
            </div>
          )}
        </section>
      )}

      <section className="card col">
        <div className="row between" style={{ flexWrap: 'wrap' }}>
          <h2>Which course renews which item</h2>
          <div className="row">
            <label className="btn small" style={{ cursor: busy ? 'default' : 'pointer' }}>
              Read the Training Master
              <input type="file" accept=".xlsx" hidden disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void readMaster(f); e.target.value = ''; }} />
            </label>
            <button className="btn small primary" disabled={busy || !freeItems.length} onClick={() => { setOpen(null); setAdding(true); }}>+ Add a course to an item</button>
          </div>
        </div>
        <div className="small muted">Each binder item has a course for the first time and a course for renewals. Often they are the same one. A pilot who has never held the item, or let it lapse past its validity rule, gets the first-time course.</div>
        {adding && (
          <div className="plan-card open">
            <label className="col" style={{ gap: 6 }}><b style={{ fontWeight: 600 }}>Which binder item?</b>
              <select className="pick" aria-label="Binder item to add a course to" value="" onChange={(e) => { const i = Number(e.target.value); if (i) { setAdding(false); setTab('linked'); setQ(''); setOpen(i); } }}>
                <option value="">Choose an item…</option>
                {freeItems.map((i) => <option key={i.id} value={i.id}>{i.section} · {i.name}</option>)}
              </select></label>
            <div><button className="btn small" onClick={() => setAdding(false)}>Cancel</button></div>
          </div>
        )}
        <div className="row between" style={{ flexWrap: 'wrap' }}>
          <div className="chips" role="group" aria-label="Which courses">
            {needs.length > 0 && <button className={`chip${tab === 'needs' ? ' on' : ''}`} aria-pressed={tab === 'needs'} onClick={() => setTab('needs')}>Needs you ({needs.length})</button>}
            <button className={`chip${tab === 'linked' ? ' on' : ''}`} aria-pressed={tab === 'linked'} onClick={() => setTab('linked')}>Items with a course ({plans.length})</button>
            <button className={`chip${tab === 'unused' ? ' on' : ''}`} aria-pressed={tab === 'unused'} onClick={() => setTab('unused')}>Courses not used ({unused.length})</button>
          </div>
          <input type="search" className="inline-input" aria-label="Find a course or item" placeholder="Find a course or item" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220, maxWidth: '100%' }} />
        </div>

        {fresh && card(fresh)}
        {tab !== 'unused' && (listed.length === 0 && !fresh ? <div className="small muted">{q ? 'Nothing matches.' : tab === 'needs' ? 'Nothing needs you here.' : 'No item has a course yet. Use the suggestions, or press Add a course to an item.'}</div> : (
          tab === 'linked' && needs.length > 0 && !q ? <>
            <div className="sec-h">Needs you</div>
            {listed.filter((x) => x.plan.noFirst).map(card)}
            <div className="sec-h">Set up</div>
            {listed.filter((x) => !x.plan.noFirst).map(card)}
          </> : listed.map(card)
        ))}

        {tab === 'unused' && (shownUnused.length === 0 ? <div className="small muted">{q ? 'No course matches.' : 'Every published course is used.'}</div> : (
          <table className="list stack-narrow">
            <thead><tr><th>AeroStudies course</th><th>Counts for</th></tr></thead>
            <tbody>{shownUnused.map((k) => (
              <tr key={k.module_id}>
                <td><CoursePill name={k.name} />
                  {k.created_on && <div className="tiny muted">made {k.created_on}</div>}
                  {k.waiting > 0 && <div className="tiny warn-text">{k.waiting} finished, waiting for this choice</div>}</td>
                <td>
                  <select className="pick" aria-label={`Add a training item for ${k.name}`} value="" disabled={busy} onChange={(e) => e.target.value && setItems(k, [Number(e.target.value)])}>
                    <option value="">Choose a training item…</option>
                    {items.map((i) => <option key={i.id} value={i.id}>{i.section} · {i.name}</option>)}
                  </select>
                </td>
              </tr>
            ))}</tbody>
          </table>
        ))}
      </section>
    </>
  );
}

/** The whole plan for one item: the first-time course, each renewal, and what happens after the last. Saved in one go. */
function PlanEditor({ item, plan, courses, items, busy, run, onClose, done }: {
  item: AeroItem; plan: Plan; courses: Course[]; items: AeroItem[]; busy: boolean; run: Run; onClose: () => void; done: (msg: string, waiting?: boolean) => void;
}) {
  const start = useMemo(() => {
    const { steps, after, others } = stepsOf(plan);
    // No first course yet: the item's courses become the renewals, with the first one to choose.
    if (plan.noFirst) return { steps: ['', ...plan.courses.filter((k) => k.active).map((k) => k.moduleId)], after: null as string | null, keep: plan.courses.filter((k) => !k.active).map((k) => k.moduleId) };
    return { steps: steps.length ? steps.map((k) => k.moduleId) : [''], after, keep: others.map((k) => k.moduleId) };
  }, [plan]);
  const [steps, setSteps] = useState<string[]>(start.steps);
  const [afterPick, setAfter] = useState<string | null>(start.after);
  // What follows the last step: only ever an earlier step (a removed or moved one means the last step repeats).
  const after = afterPick && steps.slice(0, -1).includes(afterPick) ? afterPick : null;
  const [keep, setKeep] = useState<string[]>(start.keep);
  const [check, setCheck] = useState<Check['pilots'] | null>(null);
  const [sure, setSure] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const dirty = JSON.stringify([steps, after, keep]) !== JSON.stringify([start.steps, start.after, start.keep]);
  const name = (m: string) => courses.find((k) => k.module_id === m)?.name ?? plan.courses.find((k) => k.moduleId === m)?.name ?? m;
  const choices = courses.filter((k) => k.active || plan.courses.some((x) => x.moduleId === k.module_id));
  const ready = steps.length > 0 && steps.every(Boolean) && new Set(steps).size === steps.length;
  const last = steps.at(-1);
  const otherItems = (m: string) => (courses.find((k) => k.module_id === m)?.item_ids ?? []).filter((i) => i !== item.id).map((i) => items.find((x) => x.id === i)?.name).filter(Boolean);

  const setStep = (n: number, m: string) => {
    const old = steps[n];
    setSteps(steps.map((x, i) => (i === n ? m : x)));
    if (after === old) setAfter(m || null);
    setKeep(keep.filter((k) => k !== m));
  };
  const removeStep = (n: number) => {
    const gone = steps[n];
    setSteps(steps.filter((_, i) => i !== n));
    if (after === gone) setAfter(null);
  };
  const save = async (body: { steps: string[]; after: string | null; keep: string[] }, msg: string) => {
    const r = await run(() => api.put<{ waiting?: boolean }>(`/integrations/aerostudies/items/${item.id}/plan`, body));
    if (r !== undefined) done(r?.waiting ? `${msg} Filing what was waiting now.` : msg, r?.waiting);
  };
  const loadCheck = async () => {
    if (check) { setCheck(null); return; }
    const r = await run(() => api.get<Check>(`/integrations/aerostudies/items/${item.id}/check`));
    if (r) setCheck(r.pilots);
  };

  return (
    <div ref={box} className="plan-card open" data-testid={`plan-${item.id}`}>
      <div className="row between" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
        <span><b style={{ fontWeight: 600 }}>{item.name}</b> <span className="tiny muted">· {itemMeta(item)}</span></span>
        <span className="tiny muted">Editing</span>
      </div>
      <div className="plan-steps">
        {steps.map((m, n) => (
          <PlanStep key={n} n={n} value={m} choices={choices} taken={steps} busy={busy} onChange={(v) => setStep(n, v)} onRemove={n > 0 ? () => removeStep(n) : undefined} />
        ))}
        {steps.length > 1 && last && (
          <>
            <span className="what"><b>After that</b></span>
            <select aria-label="After that" value={after ?? ''} disabled={busy} onChange={(e) => setAfter(e.target.value || null)}>
              <option value="">Keep repeating {name(last)}</option>
              {steps.slice(0, -1).filter(Boolean).map((m) => <option key={m} value={m}>Go back to {name(m)}</option>)}
            </select>
            <span />
          </>
        )}
      </div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <button className="btn small link" disabled={busy || !steps.every(Boolean)} onClick={() => setSteps([...steps, ''])}>{steps.length === 1 ? '+ Use a different course for renewals' : '+ Add a renewal course'}</button>
      </div>
      {steps.length === 1 && steps[0] && <div className="small muted">{name(steps[0])} is used the first time and for every renewal.</div>}
      {steps.some(Boolean) && steps.filter(Boolean).flatMap((m) => otherItems(m).map((o) => `${name(m)} also counts for ${o}.`)).map((t) => <div key={t} className="tiny muted">{t}</div>)}
      {keep.length > 0 && (
        <div className="col" style={{ gap: 4 }}>
          <span className="small">Still counts if someone finishes it, given to nobody:</span>
          <div className="plan-line">{keep.map((m) => <span key={m} className="row" style={{ gap: 2 }}><CoursePill name={name(m)} /><button className="btn link x" aria-label={`Stop counting ${name(m)} for ${item.name}`} disabled={busy} onClick={() => setKeep(keep.filter((k) => k !== m))}>×</button></span>)}</div>
        </div>
      )}
      <details className="how" onToggle={(e) => { if ((e.target as HTMLDetailsElement).open !== !!check) void loadCheck(); }}>
        <summary>Who gets which course today{dirty ? ' (as saved now, before your changes)' : ''}</summary>
        {check && (check.length === 0 ? <div className="small muted" style={{ marginTop: 6 }}>No active pilot has this item on their requirements.</div> : (
          <table className="list" data-testid="course-check" style={{ marginTop: 6 }}>
            <thead><tr><th>Pilot</th><th>On file</th><th>Gets next</th></tr></thead>
            <tbody>{check.map((p) => (
              <tr key={p.id}><td>{p.name}</td><td className="small">{p.why}</td>
                <td className="small">{p.course ? <><CoursePill name={p.course} /> {p.need === 'initial' && <span className="tiny muted">first time</span>}</> : <span className="warn-text">Nothing: they need the first-time course, and none is set</span>}</td></tr>
            ))}</tbody>
          </table>
        ))}
      </details>
      <div className="row between" style={{ borderTop: '1px solid var(--soft)', paddingTop: 12, flexWrap: 'wrap' }}>
        <div className="row">
          <button className="btn primary" disabled={busy || !ready} onClick={() => save({ steps, after: steps.length > 1 ? after : null, keep }, 'Saved.')}>Save</button>
          <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
        </div>
        {plan.courses.length > 0 && (!sure
          ? <button className="btn small link" style={{ color: 'var(--bad)' }} disabled={busy} onClick={() => setSure(true)}>Take all courses off this item</button>
          : <span className="row"><span className="small">Take every course off {item.name}?</span><button className="btn small danger" disabled={busy} onClick={() => save({ steps: [], after: null, keep: [] }, 'Courses taken off.')}>Yes, take them off</button><button className="btn small" onClick={() => setSure(false)}>No</button></span>)}
      </div>
      {!ready && steps.length > 0 && <div className="tiny warn-text">{steps.every(Boolean) ? 'The same course is in two places. Each step needs its own course.' : 'Choose a course for every step, or take the empty one away.'}</div>}
    </div>
  );
}

function PlanStep({ n, value, choices, taken, busy, onChange, onRemove }: {
  n: number; value: string; choices: Course[]; taken: string[]; busy: boolean; onChange: (m: string) => void; onRemove?: () => void;
}) {
  const label = n === 0 ? 'First time' : renewalLabel(n);
  return (
    <>
      <span className="what"><b>{label}</b>{n === 0 && <span className="tiny muted">Never held it, or lapsed</span>}</span>
      <select aria-label={label} value={value} disabled={busy} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a course…</option>
        {choices.filter((k) => k.module_id === value || !taken.includes(k.module_id)).map((k) => <option key={k.module_id} value={k.module_id}>{k.name}{k.active ? '' : ' (no longer published)'}</option>)}
      </select>
      {onRemove ? <button className="btn link x" aria-label={`Remove the ${label.toLowerCase()} step`} disabled={busy} onClick={onRemove}>×</button> : <span />}
    </>
  );
}
