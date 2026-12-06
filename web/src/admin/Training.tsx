import { useEffect, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import type { ItemKind, Section, TagInfo, TrainingItem, ValidityRule } from '../types';
import { ReviewItems, type Review, type Scope } from './Requirements';
import { Flash, Loading, Modal, useAction, useLoad } from '../ui';
import { carsEssential } from '../cars';

const RULES: [string, string][] = [['recurrent', 'Months from completion'], ['medical', 'Age-based medical (CAR 404.04)'], ['document', 'Date on document'], ['initial', 'Initial only'], ['evidence', 'Evidence only'], ['confirm', 'Rule to confirm']];

/** Licences, certificates and training: what each item is, how long it lasts, and which tags make a pilot need it. */
export function Training() {
  const items = useLoad(() => api.get<TrainingItem[]>('/training'));
  const kinds = useLoad(() => api.get<ItemKind[]>('/item-kinds'));
  const rules = useLoad(() => api.get<ValidityRule[]>('/validity-rules'));
  const [kindF, setKindF] = useState('');
  const [kindsOpen, setKindsOpen] = useState(false);
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const sections = useLoad(() => api.get<Section[]>('/sections'));
  const [q, setQ] = useState('');
  const [sec, setSec] = useState('');
  const [tagF, setTagF] = useState('');
  const [edit, setEdit] = useState<TrainingItem | 'new' | null>(null);
  const [picking, setPicking] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  if (!items.data || !tags.data || !sections.data || !kinds.data || !rules.data) return <Loading error={items.error ?? tags.error ?? sections.error ?? kinds.error ?? rules.error} />;
  const tn = (id: number) => tags.data!.find((t) => t.id === id)?.name ?? '?';
  const list = items.data.filter((i) => (!q || i.name.toLowerCase().includes(q.toLowerCase())) && (!sec || String(i.section_id) === sec) && (!tagF || [...i.anyTags, ...i.allTags].includes(Number(tagF))) && (!kindF || String(i.kind_id ?? '') === kindF));
  return (
    <>
      <div className="row between">
        <div><h1>Licences, certificates and training</h1><div className="muted small">Licence and certificate types, training items, how long each lasts and who needs it. Click an item to change it.</div></div>
        <div className="row" style={{ gap: 8 }}><button className="btn" onClick={() => navigate('/binder-layout')}>Binder layout</button><button className="btn" onClick={() => setKindsOpen(true)}>Kinds</button><button className="btn primary" onClick={() => setEdit('new')}>New licence, certificate or training item</button></div>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      <section className="card row between" style={{ padding: '14px 20px' }}>
        <div className="small"><b>{items.data.filter((i) => i.essential && i.active).length} of {items.data.filter((i) => i.active).length} items are essential certificates</b>: a pilot can't be rostered when one is expired or missing (Crew currency uses this).</div>
        <button className="btn" onClick={() => setPicking(true)}>Choose essential certificates</button>
      </section>
      <section className="card row">
        <label className="field grow"><span className="small">Search</span><input type="search" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <label className="field"><span className="small">Kind</span><select value={kindF} onChange={(e) => setKindF(e.target.value)}><option value="">All kinds</option>{kinds.data.map((k) => <option key={k.id} value={k.id}>{k.name} ({items.data!.filter((i) => i.kind_id === k.id).length})</option>)}</select></label>
        <label className="field"><span className="small">Section</span><select value={sec} onChange={(e) => setSec(e.target.value)}><option value="">All sections</option>{sections.data.map((s) => <option key={s.id} value={s.id}>{s.num} {s.name}</option>)}</select></label>
        <label className="field"><span className="small">Tag</span><select value={tagF} onChange={(e) => setTagF(e.target.value)}><option value="">Any tag</option>{tags.data.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
      </section>
      <section className="card" style={{ overflowX: 'auto' }}>
        <div className="small muted">{list.length} of {items.data.length} items</div>
        <table className="list">
          <thead><tr><th>Item</th><th>Kind</th><th>Section</th><th>Rule</th><th>Who needs it</th><th>Essential certificate</th><th>Pilots</th></tr></thead>
          <tbody>{list.map((i) => (
            <tr key={i.id} className="click" onClick={() => setEdit(i)}>
              <td><b>{i.name}</b><div className="tiny muted">{(i.suppliedBy ?? i.suppliedByAuto) === 'pilot' ? 'Pilot sends it' : 'Office files it'}</div>{!i.active && <div className="tiny muted">Turned off</div>}{i.personal && <div className="tiny muted">Personal (hidden from training captains)</div>}</td>
              <td className="small">{i.kind_name ?? <span className="muted">Not set</span>}</td>
              <td className="small">{i.section_num} {i.section_name}</td><td className="small">{i.ruleLabel}</td>
              <td className="small" title={i.anyTags.length > 2 ? `Any of ${i.anyTags.map(tn).join(', ')}` : undefined}>{i.anyTags.length + i.allTags.length === 0 ? <span className="muted">Nobody yet (no tags)</span> : whoNeeds(i, tags.data!)}</td>
              <td className="small">{i.essential ? 'Yes' : <span className="muted">No</span>}</td>
              <td>{i.assigned}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>
      {picking && <EssentialPicker items={items.data} onClose={() => setPicking(false)} onDone={(m) => { setPicking(false); setFlash(m); items.reload(); }} />}
      {kindsOpen && <KindsEditor kinds={kinds.data} onClose={() => setKindsOpen(false)} onChanged={() => kinds.reload()} />}
      {edit && <ItemEditor item={edit === 'new' ? null : edit} all={items.data} tags={tags.data} sections={sections.data} kinds={kinds.data} rules={rules.data} onClose={() => setEdit(null)} onDone={(m) => { setEdit(null); setFlash(m); items.reload(); rules.reload(); }} />}
    </>
  );
}

/** Tick the essential certificates. Starts from the current choice; one button fills in what the CARs say. */
function EssentialPicker({ items, onClose, onDone }: { items: TrainingItem[]; onClose: () => void; onDone: (m: string) => void }) {
  const list = items.filter((i) => i.active);
  const [on, setOn] = useState(() => new Set(list.filter((i) => i.essential).map((i) => i.id)));
  const { busy, err, run } = useAction();
  const suggested = list.filter((i) => carsEssential(i.name));
  const flip = (id: number) => setOn((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const changed = list.filter((i) => i.essential !== on.has(i.id));
  async function save() {
    const r = await run(async () => {
      for (const i of changed) {
        await api.put(`/training/${i.id}`, { name: i.name, sectionId: i.section_id, rule: i.rule, months: i.rule === 'recurrent' ? i.months : null, strict: i.strict,
          essential: on.has(i.id), personal: i.personal, active: i.active, manualRef: i.manual_ref, notes: i.notes, anyTags: i.anyTags, allTags: i.allTags, alternates: i.alternates, suppliedBy: i.suppliedBy });
      }
      return true;
    });
    if (r) onDone(`Saved. ${on.size} items are now essential certificates.`);
  }
  return (
    <Modal title="Choose essential certificates" onClose={onClose} wide>
      {err && <div className="flash err">{err}</div>}
      <p className="small" style={{ margin: 0 }}>When an essential certificate is expired or missing, the pilot can't be rostered. Other items still show as due or expired and still get reminders, but don't stop anyone flying.</p>
      <div className="row" style={{ gap: 8 }}>
        <button className="btn" onClick={() => setOn(new Set(suggested.map((i) => i.id)))}>Tick what the CARs require ({suggested.length})</button>
        <span className="tiny muted">A suggestion from the item names. Check it against your Operations Manual before saving.</span>
      </div>
      <div style={{ maxHeight: '55vh', overflow: 'auto', border: '1px solid var(--line)', borderRadius: 8 }}>
        {list.map((i) => {
          const why = carsEssential(i.name);
          return (
            <label key={i.id} className="check" style={{ padding: '10px 12px', borderTop: '1px solid var(--soft)', alignItems: 'flex-start' }}>
              <input type="checkbox" checked={on.has(i.id)} onChange={() => flip(i.id)} />
              <span><b style={{ fontWeight: 500 }}>{i.name}</b> <span className="tiny muted">{i.section_num} {i.section_name}</span>
                {why && <span className="tiny" style={{ display: 'block', color: 'var(--info)' }}>CARs: {why.reason}</span>}</span>
            </label>
          );
        })}
      </div>
      <div className="row"><button className="btn primary" disabled={busy || changed.length === 0} onClick={save}>{busy ? 'Saving…' : `Save${changed.length ? ` (${changed.length} change${changed.length === 1 ? '' : 's'})` : ''}`}</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}

/** "All pilots", "BE20 only", "BE20 and C550 Captains": a short answer instead of every position listed. The full
 *  list is in the item's editor (and on hover). */
export function whoNeeds(i: Pick<TrainingItem, 'anyTags' | 'allTags'>, tags: TagInfo[]): string {
  const byId = new Map(tags.map((t) => [t.id, t]));
  // A group tag (Ramp Attendant, a department) in the "any" list adds its holders: "All pilots, and anyone with …".
  const isGroup = (t: TagInfo) => t.kind === 'independent' && !t.fleet && !['Aircraft', 'Seat', 'Position'].includes(t.category ?? '');
  const anyAll = i.anyTags.map((id) => byId.get(id)).filter((t): t is TagInfo => !!t);
  const groups = anyAll.filter(isGroup);
  if (groups.length) {
    const rest = whoNeeds({ anyTags: anyAll.filter((t) => !isGroup(t)).map((t) => t.id), allTags: i.allTags }, tags);
    const g = groups.map((t) => t.name).join(' or ');
    return anyAll.length === groups.length && !i.allTags.length ? `Anyone with ${g}` : `${rest}, and anyone with ${g}`;
  }
  const any = anyAll;
  const all = i.allTags.map((id) => byId.get(id)?.name).filter(Boolean) as string[];
  const withAll = all.length ? ` with ${all.join(' and ')}` : '';
  if (!any.length) return `All pilots${withAll}`;
  if (any.length === 1) return any[0].name + withAll;
  // Positions are fleet tags (BE20 Captain, BE20 F/O...). Group what is picked by fleet.
  const fleetTags = tags.filter((t) => t.fleet);
  const fleets = [...new Set(fleetTags.map((t) => t.fleet!))].sort();
  const picked = new Set(i.anyTags);
  const whole = (f: string) => fleetTags.some((t) => t.fleet === f && picked.has(t.id)) && fleetTags.filter((t) => t.fleet === f && t.kind === 'combined').every((t) => picked.has(t.id));
  const other = any.filter((t) => !t.fleet);
  const touched = fleets.filter((f) => fleetTags.some((t) => t.fleet === f && picked.has(t.id)));
  if (!touched.length) return `${any.slice(0, 2).map((t) => t.name).join(', ')} and ${any.length - 2} more${withAll}`;
  if (fleets.every(whole) && !other.length) return `All pilots${withAll}`;
  const parts = touched.map((f) => (whole(f) ? `${f} (all seats)` : `${f} (some seats)`));
  if (other.length) parts.push(other.length === 1 ? other[0].name : `${other.length} other tags`);
  const text = parts.length === 1 && touched.length === 1 && whole(touched[0]) ? `${touched[0]} only` : parts.join(', ');
  return text + withAll;
}

const RULE_SHORT = (k: ItemKind) => k.rule ? `${RULES.find(([r]) => r === k.rule)?.[1] ?? k.rule}${k.rule === 'recurrent' && k.months ? `, ${k.months} months` : ''}` : 'No default';

/** Kinds of item: add your own, rename, and set what a kind fills in for a new item. */
function KindsEditor({ kinds, onClose, onChanged }: { kinds: ItemKind[]; onClose: () => void; onChanged: () => void }) {
  const [edit, setEdit] = useState<ItemKind | 'new' | null>(null);
  const [k, setK] = useState({ name: '', personal: null as boolean | null, suppliedBy: null as 'pilot' | 'office' | null, rule: null as string | null, months: 12 as number | null });
  const { busy, err, run } = useAction();
  const open = (x: ItemKind | 'new') => { setEdit(x); setK(x === 'new' ? { name: '', personal: null, suppliedBy: null, rule: null, months: 12 } : { name: x.name, personal: x.personal, suppliedBy: x.suppliedBy, rule: x.rule, months: x.months ?? 12 }); };
  async function save() {
    const body = { ...k, months: k.rule === 'recurrent' ? Number(k.months) : null };
    const r = await run(() => (edit === 'new' ? api.post('/item-kinds', body) : api.put(`/item-kinds/${(edit as ItemKind).id}`, body)));
    if (r) { setEdit(null); onChanged(); }
  }
  async function remove(x: ItemKind) { if (await run(() => api.del(`/item-kinds/${x.id}`))) { setEdit(null); onChanged(); } }
  return (
    <Modal title="Kinds of item" onClose={onClose} wide>
      {err && <div className="flash err">{err}</div>}
      <p className="small" style={{ margin: 0 }}>A kind is a label and a filter, and fills in the defaults for a new item. Changing a kind never changes the items already made, who needs them or how long they last.</p>
      <table className="list"><thead><tr><th>Kind</th><th>Fills in</th><th>Items</th></tr></thead>
        <tbody>{kinds.map((x) => (
          <tr key={x.id} className="click" onClick={() => open(x)}><td><b>{x.name}</b></td>
            <td className="small">{RULE_SHORT(x)}{x.suppliedBy ? ` · ${x.suppliedBy === 'pilot' ? 'pilot sends it' : 'office files it'}` : ''}{x.personal ? ' · personal' : ''}</td><td>{x.items}</td></tr>
        ))}</tbody></table>
      {edit ? (
        <div className="card col" style={{ gap: 8 }} data-testid="kind-form">
          <label className="field"><span>Name of the kind</span><input value={k.name} onChange={(e) => setK({ ...k, name: e.target.value })} placeholder="e.g. Dangerous goods card" /></label>
          <div className="split">
            <label className="field"><span>How long it lasts, for a new item</span><select value={k.rule ?? ''} onChange={(e) => setK({ ...k, rule: e.target.value || null })}><option value="">No default</option>{RULES.map(([r, l]) => <option key={r} value={r}>{l}</option>)}</select></label>
            {k.rule === 'recurrent' && <label className="field"><span>Months</span><input type="number" min={1} max={240} value={k.months ?? 12} onChange={(e) => setK({ ...k, months: Number(e.target.value) })} /></label>}
            <label className="field"><span>Who files it</span><select value={k.suppliedBy ?? ''} onChange={(e) => setK({ ...k, suppliedBy: (e.target.value || null) as 'pilot' | 'office' | null })}><option value="">No default</option><option value="pilot">The pilot sends it</option><option value="office">The office files it</option></select></label>
          </div>
          <label className="check small"><input type="checkbox" checked={!!k.personal} onChange={(e) => setK({ ...k, personal: e.target.checked })} /> Personal (medical or identity) by default</label>
          <div className="row"><button className="btn primary" disabled={busy || !k.name.trim()} onClick={save}>{edit === 'new' ? 'Add kind' : 'Save kind'}</button><button className="btn" onClick={() => setEdit(null)}>Cancel</button>
            {edit !== 'new' && !edit.key && <button className="btn" disabled={busy || edit.items > 0} title={edit.items ? 'Move its items to another kind first' : undefined} onClick={() => remove(edit)}>Delete kind</button>}</div>
        </div>
      ) : <div className="row"><button className="btn" onClick={() => open('new')}>Add a kind</button><button className="btn" onClick={onClose}>Done</button></div>}
    </Modal>
  );
}

/** Who needs it, as the same scope chips as "What each tag requires": All pilots, each aircraft, extras such as
 *  Medevac. Single positions and other tags are under "Choose positions…". */
function WhoNeedsChips({ any, all, tags, onChange }: { any: number[]; all: number[]; tags: TagInfo[]; onChange: (v: { any: number[]; all: number[] }) => void }) {
  const v = useLoad(() => api.get<{ scopes: Scope[] }>('/tags/requirements'));
  const [more, setMore] = useState(all.length > 0);
  if (!v.data) return <Loading error={v.error} />;
  const scopes = v.data.scopes;
  const positions = scopes.find((s) => s.kind === 'all')?.positions ?? [];
  const has = (ps: number[]) => ps.length > 0 && ps.every((p) => any.includes(p));
  const some = (ps: number[]) => ps.some((p) => any.includes(p));
  const setPositions = (ps: number[], on: boolean) => onChange({ any: on ? [...new Set([...any, ...ps])] : any.filter((x) => !ps.includes(x)), all });
  const flipAll = (id: number) => onChange({ any, all: all.includes(id) ? all.filter((x) => x !== id) : [...all, id] });
  const flipAny = (id: number) => onChange({ any: any.includes(id) ? any.filter((x) => x !== id) : [...any, id], all });
  const chip = (key: string, label: string, on: boolean, partial: boolean, click: () => void, testid?: string) => (
    <button key={key} type="button" className={`chip ${on ? 'on' : ''}`} aria-pressed={on} data-testid={testid} onClick={click}>{label}{partial && !on ? ' (some seats)' : ''}</button>
  );
  const otherAny = any.filter((x) => !positions.includes(x) && !scopes.some((s) => s.kind === 'extra' && s.tagId === x));
  return (
    <div className="col" style={{ gap: 8 }} data-testid="who-needs">
      <div className="chips">
        {chip('all', 'All pilots', has(positions), false, () => setPositions(positions, !has(positions)))}
        {scopes.filter((s) => s.kind === 'aircraft').map((s) => chip(s.key, s.label, has(s.positions), some(s.positions), () => setPositions(s.positions, !has(s.positions))))}
      </div>
      <div className="small muted">Also anyone with</div>
      <div className="chips" data-testid="group-chips">{scopes.filter((s) => s.kind === 'extra').map((s) => chip(s.key, s.label, any.includes(s.tagId!), false, () => flipAny(s.tagId!)))}</div>
      <button type="button" className="btn link small" style={{ alignSelf: 'flex-start' }} aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Hide positions' : 'Choose positions…'}</button>
      {more && (
        <div className="col" style={{ gap: 6 }}>
          <div className="chips" data-testid="position-chips">{scopes.filter((s) => s.kind === 'position').map((s) => chip(s.key, s.label, any.includes(s.tagId!), false, () => flipAny(s.tagId!)))}</div>
          <div className="small muted">Only for people who also hold (for example BE20 Captain with Right seat)</div>
          <div className="chips">{scopes.filter((s) => s.kind === 'extra').map((s) => chip(`all${s.key}`, s.label, all.includes(s.tagId!), false, () => flipAll(s.tagId!)))}</div>
          <div className="small muted">Other tags (any of these)</div>
          <div className="chips">{tags.filter((t) => !positions.includes(t.id) && !scopes.some((s) => s.kind === 'extra' && s.tagId === t.id)).map((t) => chip(`t${t.id}`, t.name, any.includes(t.id), false, () => flipAny(t.id)))}</div>
        </div>
      )}
      {otherAny.length > 0 && !more && <div className="tiny muted">Also any of: {otherAny.map((id) => tags.find((t) => t.id === id)?.name ?? '?').join(', ')}</div>}
    </div>
  );
}

function ItemEditor({ item, all, tags, sections, kinds, rules, onClose, onDone }: { item: TrainingItem | null; all: TrainingItem[]; tags: TagInfo[]; sections: Section[]; kinds: ItemKind[]; rules: ValidityRule[]; onClose: () => void; onDone: (m: string) => void }) {
  const [b, setB] = useState({
    name: item?.name ?? '', sectionId: item?.section_id ?? sections[0]?.id, rule: item?.rule ?? 'recurrent', months: item?.months ?? 12, strict: item?.strict ?? false,
    essential: item?.essential ?? true, personal: item?.personal ?? false, active: item?.active ?? true, manualRef: item?.manual_ref ?? '', notes: item?.notes ?? '',
    anyTags: item?.anyTags ?? [] as number[], allTags: item?.allTags ?? [] as number[], alternates: item?.alternates ?? [] as number[],
    suppliedBy: item?.suppliedBy ?? null as 'pilot' | 'office' | null,
    kindId: item?.kind_id ?? null as number | null, description: item?.description ?? '', requiredFrom: item?.required_from ?? '',
    validityRuleId: item?.validity_rule_id ?? (rules.find((r) => r.name === '12 months, to the end of the month') ?? rules.find((r) => !r.fixed) ?? rules[0])?.id ?? null as number | null,
  });
  /** The rule that matches an expiry rule and months, as a kind's defaults give them: a company rule with the
   *  Settings window and the 24-month lapse, or the fixed rule. */
  const ruleFor = (rule: string, months: number | null) => rules.find((r) => (rule === 'recurrent'
    ? !r.fixed && r.unit === 'months' && r.n === months && r.ends === 'end_of_month' && r.windowDays == null && r.lapseMonths === 24 : r.fixed === rule))?.id ?? null;
  const vr = rules.find((r) => r.id === b.validityRuleId) ?? null;
  const [preview, setPreview] = useState<{ gain: string[]; lose: string[]; keep: number } | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const { busy, err, run } = useAction();
  useEffect(() => {
    const h = setTimeout(() => { api.post('/training/preview', { itemId: item?.id ?? null, anyTags: b.anyTags, allTags: b.allTags }).then(setPreview, () => {}); }, 250);
    return () => clearTimeout(h);
  }, [b.anyTags, b.allTags, item?.id]);
  const sameSet = (x: number[], y: number[]) => x.length === y.length && x.every((v) => y.includes(v));
  const tagsChanged = !!item && (!sameSet(item.anyTags, b.anyTags) || !sameSet(item.allTags, b.allTags));
  /** A new item takes the kind's defaults; an existing one only changes its label. */
  function pickKind(id: number | null) {
    const k = kinds.find((x) => x.id === id);
    if (item || !k) return setB({ ...b, kindId: id });
    const r = k.rule ? ruleFor(k.rule, k.months) : null;
    setB({ ...b, kindId: id, ...(k.personal != null ? { personal: k.personal } : {}), ...(k.suppliedBy ? { suppliedBy: k.suppliedBy } : {}), ...(r ? { validityRuleId: r } : {}) });
  }
  async function save(reviewed = false) {
    // Changing who needs an existing item shows the same review as "What each tag requires" first.
    if (tagsChanged && !reviewed) {
      const r = await run(() => api.post<Review>('/tags/requirements/review', { changes: [{ itemId: item!.id, any: b.anyTags, all: b.allTags }] }));
      if (r) setReview(r);
      return;
    }
    const cols = vr ? vr.columns : { rule: b.rule, months: b.rule === 'recurrent' ? Number(b.months) : null, strict: b.strict };
    const body = { ...b, ...cols, validityRuleId: vr?.id, manualRef: b.manualRef || null, notes: b.notes || null, description: b.description.trim() || null, requiredFrom: b.requiredFrom || null };
    const r = await run(() => (item ? api.put<{ pilotsChanged: number }>(`/training/${item.id}`, body) : api.post<{ pilotsChanged: number }>('/training', body)));
    if (r) onDone(`"${b.name}" saved. ${r.pilotsChanged} pilots' binders changed.`);
  }
  const title = item ? item.name : 'New licence, certificate or training item';
  if (review) return (
    <Modal title="Review before saving" onClose={() => setReview(null)} wide>
      {err && <div className="flash err">{err}</div>}
      <ReviewItems r={review} />
      <div className="row"><button className="btn primary" disabled={busy} onClick={() => save(true)}>{busy ? 'Saving…' : 'Save and re-sync'}</button><button className="btn" onClick={() => setReview(null)}>Back to editing</button></div>
    </Modal>
  );
  return (
    <Modal title={title} onClose={onClose} wide>
      {err && <div className="flash err">{err}</div>}
      <h3 style={{ margin: 0 }}>Basic information</h3>
      <div className="split">
        <label className="field"><span>Name</span><input value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></label>
        <label className="field"><span>Kind</span><select value={b.kindId ?? ''} onChange={(e) => pickKind(e.target.value ? Number(e.target.value) : null)}><option value="">Not set</option>{kinds.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}</select></label>
        <label className="field"><span>Binder section</span><select value={b.sectionId} onChange={(e) => setB({ ...b, sectionId: Number(e.target.value) })}>{sections.map((s) => <option key={s.id} value={s.id}>{s.num} {s.name}</option>)}</select></label>
        <label className="field"><span>Manual reference</span><input value={b.manualRef} onChange={(e) => setB({ ...b, manualRef: e.target.value })} placeholder="e.g. TPM 2.8.1" /></label>
      </div>
      <label className="field"><span>Description <span className="hint">what it is and what to send. Pilots see it in the app; approvers see it beside the record.</span></span>
        <textarea maxLength={600} value={b.description} onChange={(e) => setB({ ...b, description: e.target.value })} placeholder="e.g. Your Transport Canada aeromedical licence. Send both sides of the card." />
        <span className="tiny muted">{b.description.length} / 600</span></label>
      <label className="check small"><input type="checkbox" checked={b.personal} onChange={(e) => setB({ ...b, personal: e.target.checked })} /> Personal (medical or identity): hidden from training captains</label>
      <label className="field"><span>Who files it <span className="hint">splits the pilot's list into "you send these" and "the office does these"</span></span>
        <select value={b.suppliedBy ?? ''} onChange={(e) => setB({ ...b, suppliedBy: (e.target.value || null) as 'pilot' | 'office' | null })}>
          <option value="">Automatic ({(item?.suppliedByAuto ?? 'office') === 'pilot' ? 'the pilot sends it' : 'the office or a training captain'}{item ? '' : ' unless personal, a medical or a dated document'})</option>
          <option value="pilot">The pilot sends it (licence, medical, outside course certificate)</option>
          <option value="office">The office or a training captain files it (checks, company training)</option>
        </select>
      </label>
      <label className="check small"><input type="checkbox" checked={b.active} onChange={(e) => setB({ ...b, active: e.target.checked })} /> In use</label>
      <h3 style={{ margin: 0 }}>How long it lasts</h3>
      <label className="field"><span>Validity rule <span className="hint">make or change rules in Admin tools, Validity rules</span></span>
        <select value={b.validityRuleId ?? ''} onChange={(e) => setB({ ...b, validityRuleId: Number(e.target.value) })}>
          <optgroup label="Fixed">{rules.filter((r) => r.fixed).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</optgroup>
          <optgroup label="Company rules">{rules.filter((r) => !r.fixed).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</optgroup>
        </select></label>
      {vr && <div className="small muted" data-testid="rule-sentence">{vr.sentence}</div>}
      <label className="check small"><input type="checkbox" checked={b.essential} onChange={(e) => setB({ ...b, essential: e.target.checked })} /> Essential certificate: the pilot can't be rostered when it is expired or missing</label>
      <h3 style={{ margin: 0 }}>Who needs it</h3>
      <label className="field" style={{ maxWidth: 360 }}><span>New from <span className="hint">optional</span></span>
        <input type="date" value={b.requiredFrom} onChange={(e) => setB({ ...b, requiredFrom: e.target.value })} />
        <span className="tiny muted">{b.requiredFrom ? `Until then, pilots who haven't done it see "New, due by" and are not made Not ready by it. Reminders still go out.` : 'Leave empty to require it as soon as it is saved.'}</span></label>
      <WhoNeedsChips any={b.anyTags} all={b.allTags} tags={tags} onChange={(v) => setB({ ...b, anyTags: v.any, allTags: v.all })} />
      {preview && <div className="small" data-testid="who-preview">{b.anyTags.length + b.allTags.length === 0 ? <>Nobody gets it until you pick who needs it. </> : ''}{preview.gain.length ? <>Will be assigned to <b>{preview.gain.join(', ')}</b>. </> : ''}{preview.lose.length ? <>Will be archived for <b>{preview.lose.join(', ')}</b>. </> : ''}{preview.keep} pilots keep it.</div>}
      <details><summary className="small">Either of these satisfies it (alternates)</summary>
        <select multiple value={b.alternates.map(String)} onChange={(e) => setB({ ...b, alternates: [...e.target.selectedOptions].map((o) => Number(o.value)) })} style={{ width: '100%', minHeight: 140, marginTop: 8 }}>
          {all.filter((i) => i.id !== item?.id).map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
        </select>
      </details>
      <label className="field"><span>Office notes <span className="hint">only the office sees these</span></span><textarea value={b.notes} onChange={(e) => setB({ ...b, notes: e.target.value })} /></label>
      <div className="row"><button className="btn primary" disabled={busy || !b.name} onClick={() => save()}>{tagsChanged ? 'Review and save' : 'Save and re-sync'}</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}
