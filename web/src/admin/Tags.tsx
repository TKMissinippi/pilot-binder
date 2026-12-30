import { useState, type ReactNode } from 'react';
import { api } from '../api';
import type { TagInfo } from '../types';
import { categoryOrder } from '../tags';
import { Help, Loading, Modal, useAction, useLoad } from '../ui';
import { Ico, people, Said, Search } from './adminKit';

const CATS = ['Job', 'Aircraft', 'Seat', 'Avionics', 'Department', 'Qualification', 'Base', 'Other'];
const FLEETS = ['BE20', 'C550', 'C208B'];
interface Impact { pilot: string; changes: { itemName: string; change: string }[] }

/** Independent tags and combined tags (positions). A pilot who holds every part of a combined tag holds it too. */
export function Tags() {
  const t = useLoad(() => api.get<TagInfo[]>('/tags'));
  const [flash, setFlash] = useState<string | null>(null);
  const [edit, setEdit] = useState<TagInfo | 'new-independent' | 'new-combined' | null>(null);
  const [del, setDel] = useState<{ tag: TagInfo; impact: Impact[]; pilots: number; items: number } | null>(null);
  const [q, setQ] = useState('');
  const { busy, err, setErr, run } = useAction();
  if (!t.data) return <Loading error={t.error} />;
  const tags = t.data;
  const name = (id: number) => tags.find((x) => x.id === id)?.name ?? '?';
  const indep = tags.filter((x) => x.kind === 'independent').sort((a, b) => categoryOrder(a.category) - categoryOrder(b.category) || a.name.localeCompare(b.name));
  const combos = tags.filter((x) => x.kind === 'combined');

  async function askDelete(tag: TagInfo) {
    const r = await run(() => api.del<{ needsConfirm: boolean; pilots: number; items: number; impact: Impact[] }>(`/tags/${tag.id}`));
    if (r) setDel({ tag, impact: r.impact, pilots: r.pilots, items: r.items });
  }
  async function confirmDelete() {
    const r = await run(() => api.del<{ pilotsChanged: number }>(`/tags/${del!.tag.id}?confirm=1`));
    if (r) { setFlash(`"${del!.tag.name}" deleted. Training updated for ${people(r.pilotsChanged)}. Their records are kept.`); setDel(null); t.reload(); }
  }

  const hit = (x: TagInfo) => !q || x.name.toLowerCase().includes(q.toLowerCase());
  const cats = [...new Set(indep.map((x) => x.category ?? 'Other'))];
  const row = (x: TagInfo) => (
    <tr key={x.id}>
      <td><span className="adm-name"><i className="adm-swatch" style={{ background: x.color ?? '#969CB3' }} /><span><b>{x.name}</b>
        {(x.kind === 'combined' || !!x.single_pilot_pax) && <span className="sub">{[x.kind === 'combined' && x.components.map(name).join(' + '), x.single_pilot_pax && 'Single-pilot with passengers'].filter(Boolean).join(' · ')}</span>}</span></span></td>
      <td className="small muted">{x.pilots > 0 && people(x.pilots)}{x.kind === 'combined' && x.directly ? <span className="sub">{x.directly} set directly</span> : null}</td>
      <td className="small muted">{x.items > 0 && `${x.items} ${x.items === 1 ? 'item' : 'items'}`}</td>
      <td className="end"><button className="adm-quiet" onClick={() => setEdit(x)}>Edit</button><button className="adm-quiet icon bad" aria-label="Delete" title="Delete" disabled={busy} onClick={() => askDelete(x)}><Ico d="trash" /></button></td>
    </tr>
  );
  const card = (title: string, list: TagInfo[], help?: ReactNode) => list.length > 0 && (
    <section className="card adm-card" key={title} aria-label={title}><h2>{title}{help}</h2>
      <table className="adm-table adm-tags"><tbody>{list.map(row)}</tbody></table></section>
  );
  const none = !tags.some(hit);

  return (
    <>
      <div className="row between">
        <h1>Tags and positions</h1>
        <div className="row"><Search label="Search tags" value={q} onChange={setQ} /><button className="btn" onClick={() => setEdit('new-combined')}>Combine tags</button><button className="btn primary" onClick={() => setEdit('new-independent')}>New tag</button></div>
      </div>
      <Said msg={flash} onClose={() => setFlash(null)} err={err} onErr={() => setErr(null)} />
      {none && <section className="card adm-empty">No tag matches.</section>}
      <div className="adm-pair">
        {card('Positions and combined tags', combos.filter(hit), <Help>Anyone holding all the parts gets the combined tag. For someone who flies different seats on different aircraft, set their positions on their binder instead.</Help>)}
        {cats.map((c) => card(c, indep.filter((x) => (x.category ?? 'Other') === c && hit(x))))}
      </div>
      {edit && <TagEditor tags={tags} tag={typeof edit === 'string' ? null : edit} combined={edit === 'new-combined' || (typeof edit !== 'string' && edit.kind === 'combined')}
        onClose={() => setEdit(null)} onDone={(m) => { setEdit(null); setFlash(m); t.reload(); }} />}
      {del && (
        <Modal title={`Delete "${del.tag.name}"?`} onClose={() => setDel(null)}>
          <p className="small" style={{ margin: 0 }}>{people(del.pilots)} and {del.items} training {del.items === 1 ? 'item' : 'items'} will lose this tag.</p>
          {del.impact.length ? <ImpactList impact={del.impact} /> : <p className="small muted">Nobody's training changes.</p>}
          <div className="row"><button className="btn danger" disabled={busy} onClick={confirmDelete}>Delete tag</button><button className="btn" onClick={() => setDel(null)}>Cancel</button></div>
        </Modal>
      )}
    </>
  );
}

function ImpactList({ impact }: { impact: Impact[] }) {
  return (
    <div className="small" style={{ maxHeight: 260, overflow: 'auto' }}>
      {impact.map((i) => <div key={i.pilot} style={{ padding: '4px 0' }}><b>{i.pilot}</b>: {i.changes.map((c) => `${c.itemName} ${c.change}`).join('; ')}</div>)}
    </div>
  );
}

function TagEditor({ tags, tag, combined, onClose, onDone }: { tags: TagInfo[]; tag: TagInfo | null; combined: boolean; onClose: () => void; onDone: (m: string) => void }) {
  const [name, setName] = useState(tag?.name ?? '');
  const [parts, setParts] = useState<number[]>(tag?.components ?? []);
  const [picked, setCategory] = useState<string | null>(tag ? tag.category ?? 'Other' : combined ? null : 'Aircraft');
  // A new combination is a position (BE20 Captain) when it is made with an aircraft or seat; otherwise, such as
  // Pilot + Ramp Attendant, it is a group whose items only people holding every part need. Until a category is picked.
  const flying = parts.some((id) => ['Aircraft', 'Seat'].includes(tags.find((x) => x.id === id)?.category ?? ''));
  const category = picked ?? (flying || !parts.length ? 'Position' : 'Department');
  const [color, setColor] = useState(tag?.color ?? '#969CB3');
  const [fleet, setFleet] = useState(tag?.fleet ?? '');
  const [spp, setSpp] = useState<boolean>(!!tag?.single_pilot_pax);
  const [impact, setImpact] = useState<Impact[] | null>(null);
  const { busy, err, run } = useAction();
  // The tag's own category is always offered, even one that isn't in the usual list, so saving never changes it.
  const cats = combined ? ['Position', ...CATS] : CATS;
  const candidates = tags.filter((x) => x.id !== tag?.id);
  const autoName = parts.map((id) => tags.find((x) => x.id === id)?.name).join(' ');
  const body = () => ({ name: name.trim() || autoName, category: category || null, color, fleet: fleet || null, singlePilotPax: spp, ...(combined ? { kind: 'combined', components: parts } : tag ? {} : { kind: 'independent' }) });

  async function save() {
    if (tag && !impact) {
      const r = await run(() => api.patch<{ impact: Impact[] }>(`/tags/${tag.id}?preview=1`, body()));
      if (r) { if (r.impact.length) return setImpact(r.impact); }
      else return;
    }
    const r = await run(() => (tag ? api.patch<{ pilotsChanged: number }>(`/tags/${tag.id}`, body()) : api.post<{ pilotsChanged: number }>('/tags', body())));
    if (r) onDone(`Tag saved. Training updated for ${people(r.pilotsChanged)}.`);
  }
  return (
    <Modal title={tag ? `Edit ${tag.name}` : combined ? 'Combine tags' : 'New tag'} onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      {combined && (
        <div className="col" style={{ gap: 6 }}>
          <span className="small" style={{ fontWeight: 600 }}>Pick the tags to combine</span>
          <div className="chips">{candidates.map((x) => <button key={x.id} type="button" className={`chip ${parts.includes(x.id) ? 'on' : ''}`} aria-pressed={parts.includes(x.id)} onClick={() => { setImpact(null); setParts(parts.includes(x.id) ? parts.filter((p) => p !== x.id) : [...parts, x.id]); }}>{x.name}</button>)}</div>
        </div>
      )}
      <label className="field"><span>Name{combined && ' (optional)'}</span><input value={name} placeholder={combined ? autoName || undefined : undefined} onChange={(e) => { setImpact(null); setName(e.target.value); }} /></label>
      <div className="split">
        <label className="field"><span>Category</span><select value={category} onChange={(e) => { setImpact(null); setCategory(e.target.value); }}>{(tag?.category && !cats.includes(tag.category) ? [...cats, tag.category] : cats).map((c) => <option key={c}>{c}</option>)}</select></label>
        <label className="field"><span>Fleet</span><select value={fleet} onChange={(e) => { setImpact(null); setFleet(e.target.value); }}><option value="">{combined ? 'From its parts' : 'None'}</option>{FLEETS.map((f) => <option key={f}>{f}</option>)}</select></label>
        <label className="field"><span>Colour</span><input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></label>
      </div>
      <label className="check small"><input type="checkbox" checked={spp} onChange={(e) => { setImpact(null); setSpp(e.target.checked); }} /> Single-pilot with passengers</label>
      {impact && <><div className="small"><b>This changes training for {people(impact.length)}:</b></div><ImpactList impact={impact} /></>}
      <div className="row"><button className="btn primary" disabled={busy || (combined ? parts.length < 2 : !name.trim())} onClick={save}>Save</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}
