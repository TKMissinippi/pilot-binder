import { useState } from 'react';
import { api } from '../api';
import type { TagInfo } from '../types';
import { categoryOrder } from '../tags';
import { navigate } from '../router';
import { Flash, Loading, Modal, useAction, useLoad } from '../ui';

const CATS = ['Aircraft', 'Seat', 'Department', 'Qualification', 'Base', 'Other'];
const FLEETS = ['BE20', 'C550', 'C208B'];
interface Impact { pilot: string; changes: { itemName: string; change: string }[] }

/** Independent tags and combined tags (positions). A pilot who holds every part of a combined tag holds it too. */
export function Tags() {
  const t = useLoad(() => api.get<TagInfo[]>('/tags'));
  const [flash, setFlash] = useState<string | null>(null);
  const [edit, setEdit] = useState<TagInfo | 'new-independent' | 'new-combined' | null>(null);
  const [del, setDel] = useState<{ tag: TagInfo; impact: Impact[]; pilots: number; items: number } | null>(null);
  const { busy, err, run } = useAction();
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
    if (r) { setFlash(`"${del!.tag.name}" deleted. ${r.pilotsChanged} pilots' training re-synced; archived items keep their records.`); setDel(null); t.reload(); }
  }

  const Row = ({ x }: { x: TagInfo }) => (
    <tr>
      <td><span className="tag"><i style={{ background: x.color ?? '#98A2B3' }} />{x.name}</span></td>
      <td className="small">{x.kind === 'combined' ? `= ${x.components.map(name).join(' + ')}` : x.category ?? '—'}{x.fleet ? ` · fleet ${x.fleet}` : ''}{x.single_pilot_pax ? ' · single-pilot with passengers' : ''}{x.kind === 'independent' && x.category !== 'Aircraft' && x.category !== 'Seat' ? (x.adds === false ? ' · items only for pilots who hold it' : ' · items add its holders') : ''}</td>
      <td className="small">{x.pilots} pilots{x.kind === 'combined' && x.directly ? ` (${x.directly} set directly)` : ''}</td>
      <td className="small">{x.items} training items</td>
      <td className="row" style={{ gap: 6, justifyContent: 'flex-end' }}><button className="btn small" onClick={() => setEdit(x)}>Edit</button><button className="btn small danger" disabled={busy} onClick={() => askDelete(x)}>Delete</button></td>
    </tr>
  );

  return (
    <>
      <div className="row between">
        <div><h1>Tags and positions</h1><div className="muted small">Tags decide what each pilot needs. BE20 + Captain makes BE20 Captain automatically.</div></div>
        <div className="row"><button className="btn" onClick={() => navigate('/requirements')}>What each tag requires</button><button className="btn" onClick={() => setEdit('new-independent')}>New tag</button><button className="btn primary" onClick={() => setEdit('new-combined')}>Combine tags</button></div>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <section className="card"><h2>Independent tags</h2><table className="list"><tbody>{indep.map((x) => <Row key={x.id} x={x} />)}</tbody></table></section>
      <section className="card">
        <h2>Combined tags (positions)</h2>
        <p className="small muted" style={{ marginTop: 4 }}>A pilot holding all the parts gets the combined tag. For pilots who fly different seats on different aircraft, set their positions directly on their binder instead, so they don't pick up a mix they don't fly.</p>
        <table className="list"><tbody>{combos.map((x) => <Row key={x.id} x={x} />)}</tbody></table>
      </section>
      {edit && <TagEditor tags={tags} tag={typeof edit === 'string' ? null : edit} combined={edit === 'new-combined' || (typeof edit !== 'string' && edit.kind === 'combined')}
        onClose={() => setEdit(null)} onDone={(m) => { setEdit(null); setFlash(m); t.reload(); }} />}
      {del && (
        <Modal title={`Delete "${del.tag.name}"?`} onClose={() => setDel(null)}>
          <p className="small" style={{ margin: 0 }}>Given to {del.pilots} pilots and used by {del.items} training items.</p>
          {del.impact.length ? <ImpactList impact={del.impact} /> : <p className="small muted">No pilot's training would change.</p>}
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
  const [category, setCategory] = useState(tag?.category ?? (combined ? 'Position' : 'Aircraft'));
  const [color, setColor] = useState(tag?.color ?? '#98A2B3');
  const [fleet, setFleet] = useState(tag?.fleet ?? '');
  const [parts, setParts] = useState<number[]>(tag?.components ?? []);
  const [spp, setSpp] = useState<boolean>(!!tag?.single_pilot_pax);
  const [requires, setRequires] = useState<'adds' | 'narrows'>(tag ? (tag.adds === false ? 'narrows' : 'adds') : 'adds');
  const carries = !combined && category !== 'Aircraft' && category !== 'Seat';
  const [impact, setImpact] = useState<Impact[] | null>(null);
  const { busy, err, run } = useAction();
  const candidates = tags.filter((x) => x.id !== tag?.id);
  const autoName = parts.map((id) => tags.find((x) => x.id === id)?.name).join(' ');
  const body = () => ({ name: name.trim() || autoName, category: category || null, color, fleet: fleet || null, singlePilotPax: spp, ...(carries && (!tag || requires !== (tag.adds === false ? 'narrows' : 'adds')) ? { requires } : {}), ...(combined ? { kind: 'combined', components: parts } : tag ? {} : { kind: 'independent' }) });

  async function save() {
    if (tag && !impact) {
      const r = await run(() => api.patch<{ impact: Impact[] }>(`/tags/${tag.id}?preview=1`, body()));
      if (r) { if (r.impact.length) return setImpact(r.impact); }
      else return;
    }
    const r = await run(() => (tag ? api.patch<{ pilotsChanged: number }>(`/tags/${tag.id}`, body()) : api.post<{ pilotsChanged: number }>('/tags', body())));
    if (r) onDone(`Tag saved. ${r.pilotsChanged} pilots' training re-synced.`);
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
      <label className="field"><span>Name {combined && <span className="hint">leave blank for "{autoName || 'the parts'}"</span>}</span><input value={name} onChange={(e) => { setImpact(null); setName(e.target.value); }} /></label>
      <div className="split">
        <label className="field"><span>Category</span><select value={category} onChange={(e) => setCategory(e.target.value)}>{(combined ? ['Position', ...CATS] : CATS).map((c) => <option key={c}>{c}</option>)}</select></label>
        <label className="field"><span>Fleet <span className="hint">for training captains' access</span></span><select value={fleet} onChange={(e) => setFleet(e.target.value)}><option value="">{combined ? 'From its parts' : 'None'}</option>{FLEETS.map((f) => <option key={f}>{f}</option>)}</select></label>
        <label className="field"><span>Colour</span><input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></label>
      </div>
      {carries && (
        <fieldset className="col" style={{ gap: 4, border: 0, padding: 0, margin: 0 }} data-testid="tag-requires">
          <legend className="small" style={{ fontWeight: 600, marginBottom: 4 }}>When you tick items for this tag under What each tag requires</legend>
          <label className="check small"><input type="radio" name="requires" checked={requires === 'adds'} onChange={() => setRequires('adds')} /> <span><b>Add its holders</b>: anyone with this tag needs the items too. Nobody else loses them. For a group of people, such as Ramp Attendant or a department.</span></label>
          <label className="check small"><input type="radio" name="requires" checked={requires === 'narrows'} onChange={() => setRequires('narrows')} /> <span><b>Only pilots who also hold it</b>: the items are extra training just for pilots in a position who have this tag, such as Medevac.</span></label>
        </fieldset>
      )}
      <label className="check small"><input type="checkbox" checked={spp} onChange={(e) => { setImpact(null); setSpp(e.target.checked); }} /> Pilots with this tag fly single-pilot with passengers (6-month medical from age 40)</label>
      {impact && <><div className="small"><b>This changes training for {impact.length} pilots:</b></div><ImpactList impact={impact} /></>}
      <div className="row"><button className="btn primary" disabled={busy || (combined && parts.length < 2)} onClick={save}>{impact ? 'Save and re-sync' : 'Save'}</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}
