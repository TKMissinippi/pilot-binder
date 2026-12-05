import { useEffect, useState } from 'react';
import { api } from '../api';
import type { Section, TagInfo, TrainingItem } from '../types';
import { Flash, Loading, Modal, useAction, useLoad } from '../ui';
import { carsEssential } from '../cars';

const RULES: [string, string][] = [['recurrent', 'Months from completion'], ['medical', 'Age-based medical (CAR 404.04)'], ['document', 'Date on document'], ['initial', 'Initial only'], ['evidence', 'Evidence only'], ['confirm', 'Rule to confirm']];

/** Training descriptors: what each item is, its expiry rule, and which tags make a pilot need it. */
export function Training() {
  const items = useLoad(() => api.get<TrainingItem[]>('/training'));
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const sections = useLoad(() => api.get<Section[]>('/sections'));
  const [q, setQ] = useState('');
  const [sec, setSec] = useState('');
  const [tagF, setTagF] = useState('');
  const [edit, setEdit] = useState<TrainingItem | 'new' | null>(null);
  const [picking, setPicking] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  if (!items.data || !tags.data || !sections.data) return <Loading error={items.error ?? tags.error ?? sections.error} />;
  const tn = (id: number) => tags.data!.find((t) => t.id === id)?.name ?? '?';
  const list = items.data.filter((i) => (!q || i.name.toLowerCase().includes(q.toLowerCase())) && (!sec || String(i.section_id) === sec) && (!tagF || [...i.anyTags, ...i.allTags].includes(Number(tagF))));
  return (
    <>
      <div className="row between">
        <div><h1>Training and qualifications</h1><div className="muted small">What each pilot needs, and how long it lasts. Click an item to change it.</div></div>
        <button className="btn primary" onClick={() => setEdit('new')}>New training item</button>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      <section className="card row between" style={{ padding: '14px 20px' }}>
        <div className="small"><b>{items.data.filter((i) => i.essential && i.active).length} of {items.data.filter((i) => i.active).length} items are essential certificates</b>: a pilot can't be rostered when one is expired or missing (Crew currency uses this).</div>
        <button className="btn" onClick={() => setPicking(true)}>Choose essential certificates</button>
      </section>
      <section className="card row">
        <label className="field grow"><span className="small">Search</span><input type="search" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <label className="field"><span className="small">Section</span><select value={sec} onChange={(e) => setSec(e.target.value)}><option value="">All sections</option>{sections.data.map((s) => <option key={s.id} value={s.id}>{s.num} {s.name}</option>)}</select></label>
        <label className="field"><span className="small">Tag</span><select value={tagF} onChange={(e) => setTagF(e.target.value)}><option value="">Any tag</option>{tags.data.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
      </section>
      <section className="card" style={{ overflowX: 'auto' }}>
        <div className="small muted">{list.length} of {items.data.length} items</div>
        <table className="list">
          <thead><tr><th>Item</th><th>Section</th><th>Rule</th><th>Who needs it</th><th>Essential certificate</th><th>Pilots</th></tr></thead>
          <tbody>{list.map((i) => (
            <tr key={i.id} className="click" onClick={() => setEdit(i)}>
              <td><b>{i.name}</b><div className="tiny muted">{(i.suppliedBy ?? i.suppliedByAuto) === 'pilot' ? 'Pilot sends it' : 'Office files it'}</div>{!i.active && <div className="tiny muted">Turned off</div>}{i.personal && <div className="tiny muted">Personal (hidden from training captains)</div>}</td>
              <td className="small">{i.section_num} {i.section_name}</td><td className="small">{i.ruleLabel}</td>
              <td className="small" title={i.anyTags.length > 2 ? `Any of ${i.anyTags.map(tn).join(', ')}` : undefined}>{i.anyTags.length + i.allTags.length === 0 ? <span className="muted">Nobody yet (no tags)</span> : whoNeeds(i, tags.data!)}</td>
              <td className="small">{i.essential ? 'Yes' : <span className="muted">No</span>}</td>
              <td>{i.assigned}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>
      {picking && <EssentialPicker items={items.data} onClose={() => setPicking(false)} onDone={(m) => { setPicking(false); setFlash(m); items.reload(); }} />}
      {edit && <ItemEditor item={edit === 'new' ? null : edit} all={items.data} tags={tags.data} sections={sections.data} onClose={() => setEdit(null)} onDone={(m) => { setEdit(null); setFlash(m); items.reload(); }} />}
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
  const any = i.anyTags.map((id) => byId.get(id)).filter((t): t is TagInfo => !!t);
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

function ItemEditor({ item, all, tags, sections, onClose, onDone }: { item: TrainingItem | null; all: TrainingItem[]; tags: TagInfo[]; sections: Section[]; onClose: () => void; onDone: (m: string) => void }) {
  const [b, setB] = useState({
    name: item?.name ?? '', sectionId: item?.section_id ?? sections[0]?.id, rule: item?.rule ?? 'recurrent', months: item?.months ?? 12, strict: item?.strict ?? false,
    essential: item?.essential ?? true, personal: item?.personal ?? false, active: item?.active ?? true, manualRef: item?.manual_ref ?? '', notes: item?.notes ?? '',
    anyTags: item?.anyTags ?? [] as number[], allTags: item?.allTags ?? [] as number[], alternates: item?.alternates ?? [] as number[],
    suppliedBy: item?.suppliedBy ?? null as 'pilot' | 'office' | null,
  });
  const [preview, setPreview] = useState<{ gain: string[]; lose: string[]; keep: number } | null>(null);
  const { busy, err, run } = useAction();
  useEffect(() => {
    const h = setTimeout(() => { api.post('/training/preview', { itemId: item?.id ?? null, anyTags: b.anyTags, allTags: b.allTags }).then(setPreview, () => {}); }, 250);
    return () => clearTimeout(h);
  }, [b.anyTags, b.allTags, item?.id]);
  const flip = (k: 'anyTags' | 'allTags' | 'alternates', id: number) => setB({ ...b, [k]: b[k].includes(id) ? b[k].filter((x) => x !== id) : [...b[k], id] });
  async function save() {
    const body = { ...b, months: b.rule === 'recurrent' ? Number(b.months) : null, manualRef: b.manualRef || null, notes: b.notes || null };
    const r = await run(() => (item ? api.put<{ pilotsChanged: number }>(`/training/${item.id}`, body) : api.post<{ pilotsChanged: number }>('/training', body)));
    if (r) onDone(`"${b.name}" saved. ${r.pilotsChanged} pilots' binders changed.`);
  }
  return (
    <Modal title={item ? item.name : 'New training item'} onClose={onClose} wide>
      {err && <div className="flash err">{err}</div>}
      <div className="split">
        <label className="field"><span>Name</span><input value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></label>
        <label className="field"><span>Binder section</span><select value={b.sectionId} onChange={(e) => setB({ ...b, sectionId: Number(e.target.value) })}>{sections.map((s) => <option key={s.id} value={s.id}>{s.num} {s.name}</option>)}</select></label>
        <label className="field"><span>Expiry rule</span><select value={b.rule} onChange={(e) => setB({ ...b, rule: e.target.value })}>{RULES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        {b.rule === 'recurrent' && <label className="field"><span>Months</span><input type="number" min={1} max={240} value={b.months} onChange={(e) => setB({ ...b, months: Number(e.target.value) })} /></label>}
        <label className="field"><span>Manual reference</span><input value={b.manualRef} onChange={(e) => setB({ ...b, manualRef: e.target.value })} placeholder="e.g. TPM 2.8.1" /></label>
      </div>
      {b.rule === 'recurrent' && <label className="check small"><input type="checkbox" checked={b.strict} onChange={(e) => setB({ ...b, strict: e.target.checked })} /> Strict: expires on the exact day (otherwise the 1st of the month after, with the 90-day renewal window)</label>}
      <label className="check small"><input type="checkbox" checked={b.essential} onChange={(e) => setB({ ...b, essential: e.target.checked })} /> Essential certificate: the pilot can't be rostered when it is expired or missing</label>
      <label className="check small"><input type="checkbox" checked={b.personal} onChange={(e) => setB({ ...b, personal: e.target.checked })} /> Personal (medical or identity): hidden from training captains</label>
      <label className="field"><span>Who files it <span className="hint">splits the pilot's list into "you send these" and "the office does these"</span></span>
        <select value={b.suppliedBy ?? ''} onChange={(e) => setB({ ...b, suppliedBy: (e.target.value || null) as 'pilot' | 'office' | null })}>
          <option value="">Automatic ({(item?.suppliedByAuto ?? 'office') === 'pilot' ? 'the pilot sends it' : 'the office or a training captain'}{item ? '' : ' unless personal, a medical or a dated document'})</option>
          <option value="pilot">The pilot sends it (licence, medical, outside course certificate)</option>
          <option value="office">The office or a training captain files it (checks, company training)</option>
        </select>
      </label>
      <label className="check small"><input type="checkbox" checked={b.active} onChange={(e) => setB({ ...b, active: e.target.checked })} /> In use</label>
      <h3>Who needs it</h3>
      <div className="small muted">Any of these tags. With no tags at all, nobody gets the item.</div>
      <div className="chips">{tags.map((t) => <button key={t.id} type="button" className={`chip ${b.anyTags.includes(t.id) ? 'on' : ''}`} aria-pressed={b.anyTags.includes(t.id)} onClick={() => flip('anyTags', t.id)}>{t.name}</button>)}</div>
      <div className="small muted">And all of these</div>
      <div className="chips">{tags.map((t) => <button key={t.id} type="button" className={`chip ${b.allTags.includes(t.id) ? 'on' : ''}`} aria-pressed={b.allTags.includes(t.id)} onClick={() => flip('allTags', t.id)}>{t.name}</button>)}</div>
      {preview && <div className="small">{preview.gain.length ? <>Will be assigned to <b>{preview.gain.join(', ')}</b>. </> : ''}{preview.lose.length ? <>Will be archived for <b>{preview.lose.join(', ')}</b>. </> : ''}{preview.keep} pilots keep it.</div>}
      <details><summary className="small">Either of these satisfies it (alternates)</summary>
        <select multiple value={b.alternates.map(String)} onChange={(e) => setB({ ...b, alternates: [...e.target.selectedOptions].map((o) => Number(o.value)) })} style={{ width: '100%', minHeight: 140, marginTop: 8 }}>
          {all.filter((i) => i.id !== item?.id).map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
        </select>
      </details>
      <label className="field"><span>Notes</span><textarea value={b.notes} onChange={(e) => setB({ ...b, notes: e.target.value })} /></label>
      <div className="row"><button className="btn primary" disabled={busy || !b.name} onClick={save}>Save and re-sync</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}
