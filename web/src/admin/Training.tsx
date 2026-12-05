import { useEffect, useState } from 'react';
import { api } from '../api';
import type { Section, TagInfo, TrainingItem } from '../types';
import { Flash, Loading, Modal, useAction, useLoad } from '../ui';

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
  const [flash, setFlash] = useState<string | null>(null);
  if (!items.data || !tags.data || !sections.data) return <Loading error={items.error ?? tags.error ?? sections.error} />;
  const tn = (id: number) => tags.data!.find((t) => t.id === id)?.name ?? '?';
  const list = items.data.filter((i) => (!q || i.name.toLowerCase().includes(q.toLowerCase())) && (!sec || String(i.section_id) === sec) && (!tagF || [...i.anyTags, ...i.allTags].includes(Number(tagF))));
  return (
    <>
      <div className="row between">
        <div><h1>Training and qualifications</h1><div className="muted small">A pilot needs an item when they hold any of its "any" tags and all of its "all" tags. Changes re-sync every pilot.</div></div>
        <button className="btn primary" onClick={() => setEdit('new')}>New training item</button>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      <section className="card row">
        <label className="field grow"><span className="small">Search</span><input type="search" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <label className="field"><span className="small">Section</span><select value={sec} onChange={(e) => setSec(e.target.value)}><option value="">All sections</option>{sections.data.map((s) => <option key={s.id} value={s.id}>{s.num} {s.name}</option>)}</select></label>
        <label className="field"><span className="small">Tag</span><select value={tagF} onChange={(e) => setTagF(e.target.value)}><option value="">Any tag</option>{tags.data.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
      </section>
      <section className="card" style={{ overflowX: 'auto' }}>
        <div className="small muted">{list.length} of {items.data.length} items</div>
        <table className="list">
          <thead><tr><th>Item</th><th>Section</th><th>Rule</th><th>Who needs it</th><th>Pilots</th></tr></thead>
          <tbody>{list.map((i) => (
            <tr key={i.id} className="click" onClick={() => setEdit(i)}>
              <td><b>{i.name}</b><div className="tiny muted">{(i.suppliedBy ?? i.suppliedByAuto) === 'pilot' ? 'Pilot sends it' : 'Office files it'}</div>{!i.active && <div className="tiny muted">Turned off</div>}{i.personal && <div className="tiny muted">Personal (hidden from training captains)</div>}</td>
              <td className="small">{i.section_num} {i.section_name}</td><td className="small">{i.ruleLabel}</td>
              <td className="small">{i.anyTags.length + i.allTags.length === 0 ? <span className="muted">Nobody yet (no tags)</span> : <>{i.anyTags.length ? `Any of ${i.anyTags.map(tn).join(', ')}` : 'Everyone'}{i.allTags.length ? ` with all of ${i.allTags.map(tn).join(', ')}` : ''}</>}</td>
              <td>{i.assigned}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>
      {edit && <ItemEditor item={edit === 'new' ? null : edit} all={items.data} tags={tags.data} sections={sections.data} onClose={() => setEdit(null)} onDone={(m) => { setEdit(null); setFlash(m); items.reload(); }} />}
    </>
  );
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
      <label className="check small"><input type="checkbox" checked={b.essential} onChange={(e) => setB({ ...b, essential: e.target.checked })} /> Essential: the pilot is not legal to fly when it is expired or missing</label>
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
