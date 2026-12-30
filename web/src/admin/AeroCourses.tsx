import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { Modal } from '../ui';
import { CourseSequence, matcher } from './Courses';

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
const every = (i: AeroItem) => (i.rule === 'recurrent' && i.months ? `Every ${i.months} months` : i.rule === 'initial' ? 'Once' : `Section ${i.section}`);

/** The courses a pilot is given, in order, and what comes after the last. */
function stepsOf(p: Plan) {
  const given = p.courses.filter((k) => k.given);
  return { steps: given, after: p.after ?? null, others: p.courses.filter((k) => !k.given) };
}

/** AeroStudies training > Courses: for each binder item, the course a pilot takes first and the ones that renew it.
 *  Edit opens the whole plan in one dialog, saved in one go. */
export function AeroCourses({ courses, plans, suggestions, items, busy, err, run, done, query }: {
  courses: Course[]; plans: Plan[]; suggestions: Suggestion[]; items: AeroItem[]; busy: boolean; err: string | null; run: Run; done: (msg: string, waiting?: boolean) => void;
  query: URLSearchParams;
}) {
  const needs = plans.filter((p) => p.noFirst);
  const unused = courses.filter((k) => !k.item_ids.length);
  type Tab = 'linked' | 'needs' | 'unused';
  const [tab, setTab] = useState<Tab>(() => { const s = query.get('show'); return s === 'needs' || s === 'unused' || s === 'linked' ? s : plans.length ? 'linked' : 'unused'; });
  const [q, setQ] = useState(query.get('q') ?? '');
  const [open, setOpen] = useState<number | null>(() => Number(query.get('item')) || null);
  const [adding, setAdding] = useState(false);
  const [master, setMaster] = useState<MasterResult | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  useEffect(() => { const i = Number(query.get('item')); if (i) setOpen(i); }, [query.get('item')]);
  useEffect(() => { if (tab === 'needs' && !needs.length) setTab('linked'); }, [needs.length]);

  // The new-version suggestions, then the Training Master's (each link once).
  const all = useMemo(() => {
    const seen = new Set<string>();
    return [...suggestions, ...(master?.suggestions ?? [])].filter((s) => !seen.has(key(s)) && !!seen.add(key(s)));
  }, [suggestions, master]);
  const picked = all.filter((s) => !off.has(key(s)));

  const has = matcher(q);
  // Items in binder order, each with its plan.
  const listed = items.map((item) => ({ item, plan: plans.find((p) => p.itemId === item.id) })).filter((x): x is { item: AeroItem; plan: Plan } => !!x.plan)
    .filter(({ item, plan }) => (tab !== 'needs' || plan.noFirst) && has(`${item.section} ${item.name} ${plan.courses.map((k) => k.name).join(' ')}`));
  const shownUnused = unused.filter((k) => has(k.name)).sort((a, b) => b.waiting - a.waiting);
  const freeItems = items.filter((i) => !plans.some((p) => p.itemId === i.id));

  const setItems = async (k: Course, itemIds: number[]) => {
    const r = await run(() => api.put<{ waiting?: boolean }>(`/integrations/aerostudies/courses/${encodeURIComponent(k.module_id)}`, { itemIds }));
    if (r !== undefined) done(r?.waiting ? 'Saved. Filing the waiting certificates.' : 'Saved.', r?.waiting);
  };
  const useFirst = async (p: Plan, moduleId: string) => {
    const r = await run(() => api.put(`/integrations/aerostudies/courses/${encodeURIComponent(moduleId)}/items/${p.itemId}`, { first: true }));
    if (r !== undefined) done('Saved.');
  };
  const readMaster = async (f: File) => {
    const form = new FormData();
    form.append('file', f);
    const r = await run(() => api.upload<MasterResult>('/integrations/aerostudies/courses/suggest', form));
    if (r) { setMaster(r); setOff(new Set()); }
  };
  const accept = async () => {
    const r = await run(() => api.post<{ added: number; placed: number }>('/integrations/aerostudies/courses/links', { add: picked.map((s) => ({ moduleId: s.moduleId, itemId: s.itemId })), plan: master?.plan ?? [] }));
    if (r) { setMaster(null); setOff(new Set()); setTab('linked'); done(`${r.added} course${r.added === 1 ? '' : 's'} added${r.placed ? ' and the order set' : ''}.`, true); }
  };
  const close = () => { setOpen(null); if (query.get('item')) navigate('/integrations/courses'); };
  const editing = open ? byId.get(open) : undefined;

  return (
    <>
      {(all.length > 0 || master) && (
        <section className="card oc-list" aria-label="Suggestions">
          <div className="oc-head">
            <h2>{master ? 'From the Training Master' : all.length === 1 ? 'New version' : 'New versions'}</h2>
            <div className="row" style={{ gap: 8 }}>
              {all.length > 1 && <button className="btn small link" disabled={busy} onClick={() => setOff(off.size ? new Set() : new Set(all.map(key)))}>{off.size ? 'Select all' : 'Select none'}</button>}
              {master && <button className="btn small" disabled={busy} onClick={() => setMaster(null)}>Cancel</button>}
              {(all.length > 0 || (master?.plan.length ?? 0) > 0) && <button className="btn small primary" disabled={busy || (picked.length === 0 && !master?.plan.length)} onClick={accept}>{picked.length ? (all.length === 1 ? 'Accept' : `Accept ${picked.length}`) : 'Set the course order'}</button>}
            </div>
          </div>
          {all.length === 0 && <div className="oc-empty">Every course in it is already set up</div>}
          <div style={{ maxHeight: 360, overflow: 'auto' }}>
            {all.map((s) => (
              <label key={key(s)} className={`oc-row change${off.has(key(s)) ? '' : ' on'}`}>
                <input type="checkbox" checked={!off.has(key(s))} onChange={(e) => { const n = new Set(off); if (e.target.checked) n.delete(key(s)); else n.add(key(s)); setOff(n); }} />
                <b style={{ fontWeight: 600 }}>{s.course}</b>
                <span className="oc-fromto">{s.why === 'version' ? <span>Replaces {s.from} for {byId.get(s.itemId)?.name ?? s.item}</span> : <span>For {byId.get(s.itemId)?.name ?? s.item}{s.from !== s.course && <span className="muted"> · listed as {s.from}</span>}</span>}</span>
              </label>
            ))}
          </div>
          {master && (master.plan.length > 0 || master.warnings.length > 0 || master.modulesNotFound.length > 0 || master.itemsNotFound.length > 0) && <ul className="oc-notes">
            {master.plan.length > 0 && <li>Also sets the course order from the Auto Recurrent sheet</li>}
            {master.warnings.map((w) => <li key={w} className="oc-warn">{w}</li>)}
            {master.modulesNotFound.length > 0 && <li>Not in AeroStudies: {master.modulesNotFound.join(', ')}</li>}
            {master.itemsNotFound.length > 0 && <li>Not in the binder: {master.itemsNotFound.join(', ')}</li>}
          </ul>}
        </section>
      )}

      <section className="card oc-list">
        <div className="oc-head">
          <div className="chips" role="group" aria-label="Show">
            {([['linked', 'All', plans.length], ['needs', 'No first course', needs.length], ['unused', 'Unused courses', unused.length]] as [Tab, string, number][]).filter(([k, , n]) => k !== 'needs' || n > 0)
              .map(([k, label, n]) => <button key={k} className={`chip${tab === k ? ' on' : ''}`} aria-pressed={tab === k} onClick={() => setTab(k)}>{label} {n}</button>)}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <label className="btn small" style={{ cursor: busy ? 'default' : 'pointer' }}>
              Import Training Master
              <input type="file" accept=".xlsx" hidden disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void readMaster(f); e.target.value = ''; }} />
            </label>
            <button className="btn small primary" disabled={busy || !freeItems.length} onClick={() => setAdding(true)}>Add</button>
          </div>
          <input type="search" className="oc-search" style={{ flex: '1 1 100%', maxWidth: 'none' }} aria-label="Search courses" placeholder="Search courses" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>

        {tab !== 'unused' && (listed.length === 0 ? <div className="oc-empty">{q ? 'No matches' : 'No courses set up'}</div> : <>
          <div className="oc-row plan oc-cols" aria-hidden="true"><span>Binder item</span><span>First time</span><span>Renewals</span><span /></div>
          {listed.map(({ item, plan }) => {
            const { steps, after, others } = stepsOf(plan);
            const active = plan.courses.filter((k) => k.active);
            const renewals = plan.noFirst ? active : steps.slice(1);
            const back = after ? steps.find((k) => k.moduleId === after) : null;
            const also = [...new Set(steps.flatMap((k) => courses.find((c) => c.module_id === k.moduleId)?.item_ids ?? []))].filter((i) => i !== item.id).map((i) => byId.get(i)?.name).filter(Boolean);
            return (
              <div key={item.id} className="oc-row plan" data-testid={`plan-${item.id}`}>
                <div><b style={{ fontWeight: 600 }}>{item.name}</b><span className="oc-sub">{every(item)}</span></div>
                <div><span className="oc-cap">First time: </span>{!plan.noFirst ? steps[0]?.name : active.length === 1
                  ? <button className="btn small" disabled={busy} onClick={() => useFirst(plan, active[0].moduleId)}>Use {active[0].name}</button>
                  : <span className="oc-warn">Not set</span>}</div>
                <div><span className="oc-cap">Renewals: </span>{renewals.length ? <CourseSequence names={renewals.map((k) => k.name)} then={back ? `then ${back.name} again` : undefined} /> : <span className="muted">Same course</span>}
                  {also.length > 0 && <span className="oc-sub">Also counts for {also.join(', ')}</span>}
                  {!plan.noFirst && others.length > 0 && <span className="oc-sub">Still accepted: {others.map((k) => k.name).join(', ')}</span>}</div>
                <button className="btn small" disabled={busy} onClick={() => setOpen(item.id)} aria-label={`Edit ${item.name}`}>Edit</button>
              </div>
            );
          })}
        </>)}

        {tab === 'unused' && (shownUnused.length === 0 ? <div className="oc-empty">{q ? 'No matches' : 'Every course is in use'}</div> : <>
          <div className="oc-row unused oc-cols" aria-hidden="true"><span>AeroStudies course</span><span>Binder item</span></div>
          {shownUnused.map((k) => (
            <div key={k.module_id} className="oc-row unused">
              <div>{k.name}{k.waiting > 0 && <span className="oc-sub oc-warn">{k.waiting} certificate{k.waiting === 1 ? '' : 's'} waiting</span>}</div>
              <select className="oc-select" aria-label={`Binder item for ${k.name}`} value="" disabled={busy} onChange={(e) => e.target.value && setItems(k, [Number(e.target.value)])}>
                <option value="">Choose an item</option>
                {items.map((i) => <option key={i.id} value={i.id}>{i.section} · {i.name}</option>)}
              </select>
            </div>
          ))}
        </>)}
      </section>

      {adding && <Modal title="Add a course" onClose={() => setAdding(false)}>
        <label className="field"><span>Binder item</span>
          <select aria-label="Binder item" value="" onChange={(e) => { const i = Number(e.target.value); if (i) { setAdding(false); setOpen(i); } }}>
            <option value="">Choose an item</option>
            {freeItems.map((i) => <option key={i.id} value={i.id}>{i.section} · {i.name}</option>)}
          </select></label>
      </Modal>}
      {editing && <PlanEditor key={editing.id} item={editing} plan={plans.find((p) => p.itemId === editing.id) ?? { itemId: editing.id, noFirst: false, after: null, courses: [] }}
        courses={courses} items={items} busy={busy} err={err} run={run} onClose={close} done={(m, w) => { close(); done(m, w); }} />}
    </>
  );
}

/** The whole plan for one item: the first-time course, each renewal, and what happens after the last. Saved in one go. */
function PlanEditor({ item, plan, courses, items, busy, err, run, onClose, done }: {
  item: AeroItem; plan: Plan; courses: Course[]; items: AeroItem[]; busy: boolean; err: string | null; run: Run; onClose: () => void; done: (msg: string, waiting?: boolean) => void;
}) {
  const start = useMemo(() => {
    const { steps, after, others } = stepsOf(plan);
    // No first course yet: the item's courses become the renewals, with the first one to choose.
    if (plan.noFirst) return { steps: ['', ...plan.courses.filter((k) => k.active).map((k) => k.moduleId)], after: null as string | null, keep: plan.courses.filter((k) => !k.active).map((k) => k.moduleId) };
    return { steps: steps.length ? steps.map((k) => k.moduleId) : [''], after, keep: others.map((k) => k.moduleId) };
  }, []);
  const [steps, setSteps] = useState<string[]>(start.steps);
  const [afterPick, setAfter] = useState<string | null>(start.after);
  // What follows the last step: only ever an earlier step (a removed or moved one means the last step repeats).
  const after = afterPick && steps.slice(0, -1).includes(afterPick) ? afterPick : null;
  const [keep, setKeep] = useState<string[]>(start.keep);
  const [check, setCheck] = useState<Check['pilots'] | null>(null);
  const [sure, setSure] = useState(false);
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
  const save = async (body: { steps: string[]; after: string | null; keep: string[] }, msg: string) => {
    const r = await run(() => api.put<{ waiting?: boolean }>(`/integrations/aerostudies/items/${item.id}/plan`, body));
    if (r !== undefined) done(r?.waiting ? `${msg} Filing the waiting certificates.` : msg, r?.waiting);
  };
  const toggleCheck = async () => {
    if (check) { setCheck(null); return; }
    const r = await run(() => api.get<Check>(`/integrations/aerostudies/items/${item.id}/check`));
    if (r) setCheck(r.pilots);
  };

  return (
    <Modal title={item.name} onClose={onClose}>
      <div data-testid={`edit-${item.id}`} className="col" style={{ gap: 16 }}>
        {err && <div className="flash err">{err}</div>}
        <div className="oc-steps">
          {steps.map((m, n) => {
            const label = n === 0 ? 'First time' : steps.length === 2 ? 'Renewals' : renewalLabel(n);
            return [
              <span key={`l${n}`} className="what">{label}</span>,
              <select key={`s${n}`} className="oc-select" aria-label={label} value={m} disabled={busy} onChange={(e) => setStep(n, e.target.value)}>
                <option value="">Choose a course</option>
                {choices.filter((k) => k.module_id === m || !steps.includes(k.module_id)).map((k) => <option key={k.module_id} value={k.module_id}>{k.name}{k.active ? '' : ' (no longer in AeroStudies)'}</option>)}
              </select>,
              n > 0 ? <button key={`x${n}`} type="button" className="icon-x" aria-label={`Remove ${label.toLowerCase()}`} disabled={busy} onClick={() => setSteps(steps.filter((_, i) => i !== n))}>×</button> : <span key={`x${n}`} />,
            ];
          })}
          {steps.length > 1 && last && <>
            <span className="what">After that</span>
            <select className="oc-select" aria-label="After that" value={after ?? ''} disabled={busy} onChange={(e) => setAfter(e.target.value || null)}>
              <option value="">Repeat {name(last)}</option>
              {steps.slice(0, -1).filter(Boolean).map((m) => <option key={m} value={m}>Go back to {name(m)}</option>)}
            </select><span />
          </>}
        </div>
        <div><button className="btn small" disabled={busy || !steps.every(Boolean)} onClick={() => setSteps([...steps, ''])}>{steps.length === 1 ? 'Use a different course for renewals' : 'Add a renewal'}</button></div>
        {[...new Set(steps.filter(Boolean).flatMap((m) => otherItems(m).map((o) => `${name(m)} also counts for ${o}`)))].map((t) => <div key={t} className="small muted">{t}</div>)}
        {keep.length > 0 && <div className="oc-field"><h3>Older courses still accepted</h3>
          <div className="chips">{keep.map((m) => <button key={m} className="chip" aria-label={`Stop accepting ${name(m)}`} disabled={busy} onClick={() => setKeep(keep.filter((k) => k !== m))}>{name(m)} <span className="x" aria-hidden="true">×</span></button>)}</div></div>}
        {plan.courses.length > 0 && <div className="oc-field">
          <div><button className="btn link small" aria-expanded={!!check} onClick={toggleCheck}>{check ? 'Hide pilots' : "See each pilot's next course"}</button></div>
          {check && (check.length === 0 ? <div className="small muted">No active pilot needs this item</div> : (
            <table className="list" data-testid="course-check">
              <thead><tr><th>Pilot</th><th>On file</th><th>Next course</th></tr></thead>
              <tbody>{check.map((p) => <tr key={p.id}><td>{p.name}</td><td className="small">{p.why}</td><td className="small">{p.course ?? <span className="oc-warn">No first course set</span>}</td></tr>)}</tbody>
            </table>))}
        </div>}
        <div className="oc-foot">
          {sure ? <span className="small"><b>Remove every course from {item.name}?</b></span> : plan.courses.length > 0 ? <button className="btn danger" disabled={busy} onClick={() => setSure(true)}>Remove all</button> : null}
          {sure ? <div className="row"><button className="btn" onClick={() => setSure(false)}>Keep them</button><button className="btn danger" disabled={busy} onClick={() => save({ steps: [], after: null, keep: [] }, 'Courses removed.')}>Yes, remove</button></div>
            : <div className="row"><button className="btn" disabled={busy} onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !ready} onClick={() => save({ steps, after: steps.length > 1 ? after : null, keep }, 'Saved.')}>Save</button></div>}
        </div>
      </div>
    </Modal>
  );
}
