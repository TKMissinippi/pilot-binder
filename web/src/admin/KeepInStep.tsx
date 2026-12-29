import { useEffect, useState } from 'react';
import { api } from '../api';
import { Loading, useAction, useLoad } from '../ui';

type Kind = 'create' | 'suspend' | 'unsuspend' | 'email' | 'name' | 'doc_add' | 'doc_update' | 'doc_in';
export interface Change { id: string; kind: Kind; pilotId: number; pilot: string; itemId?: number; item?: string; what: string; from?: string | null; to?: string | null; ticked: boolean; why?: string }
interface DocType { id: string; name: string }
interface StepItem { id: number; name: string; kind: string; documentId: string | null; documentName: string | null; suggested: DocType | null }
export interface StepData { changes: Change[]; notes: { pilotId?: number; pilot?: string; text: string }[]; docTypes: DocType[]; items: StepItem[]; checkedAt: string; keepInStep: boolean; stepAt: string | null; stepNote: string | null }
interface Applied { id: string; ok: boolean; text: string }

const ACCOUNT: Kind[] = ['create', 'suspend', 'unsuspend', 'email', 'name'];
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** AeroStudies training > Accounts and documents: pilots' AeroStudies accounts and their licence, medical and passport
 *  dates. A preview first: nothing is sent to AeroStudies until the admin ticks it and presses Apply. */
export function KeepInStep() {
  const d = useLoad(() => api.get<StepData>('/integrations/aerostudies/step'));
  const { busy, err, run } = useAction();
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [done, setDone] = useState<Applied[]>([]);
  const [last, setLast] = useState<Change[]>([]);
  // The preview's own ticks, each time it is read again.
  useEffect(() => { if (d.data) setTicked(new Set(d.data.changes.filter((x) => x.ticked).map((x) => x.id))); }, [d.data]);
  if (!d.data) return <div className="card oc-list"><div className="oc-empty"><Loading error={d.error}>Checking AeroStudies…</Loading></div></div>;
  const { changes, items, docTypes, notes, keepInStep, stepNote } = d.data;
  const groups = [
    { title: 'Accounts', rows: changes.filter((x) => ACCOUNT.includes(x.kind)) },
    { title: 'Documents', rows: changes.filter((x) => !ACCOUNT.includes(x.kind)) },
  ].filter((g) => g.rows.length);
  const linkItem = async (itemId: number, documentId: string | null) => { if ((await run(() => api.put(`/integrations/aerostudies/step/items/${itemId}`, { documentId }))) !== undefined) d.reload(); };
  const makeType = async (itemId: number) => { if ((await run(() => api.post(`/integrations/aerostudies/step/items/${itemId}/create`))) !== undefined) d.reload(); };
  const toggle = (id: string) => setTicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const picked = changes.filter((x) => ticked.has(x.id));
  const apply = async () => {
    const r = await run(() => api.post<{ results: Applied[] }>('/integrations/aerostudies/step/apply', { ids: picked.map((x) => x.id) }));
    if (!r) return;
    setLast(picked); setDone(r.results); d.reload();
  };
  const failed = done.filter((x) => !x.ok);

  return (
    <>
      {err && <div className="flash err">{err}</div>}
      {done.length > 0 && (
        <section className="card oc-list" data-testid="step-results" aria-live="polite">
          <div className="oc-head"><h2>{failed.length ? `${done.length - failed.length} of ${plural(done.length, 'change')} made` : `${plural(done.length, 'change')} made`}</h2><button className="btn link small" onClick={() => setDone([])}>Dismiss</button></div>
          {done.map((x) => { const c = last.find((k) => k.id === x.id); return (
            <div key={x.id} className="oc-row need"><span className={`dot ${x.ok ? 'ok' : 'bad'}`} aria-hidden="true" /><div><b style={{ fontWeight: 600 }}>{c ? `${c.pilot}: ${c.what}` : x.id}</b><span className={`oc-sub${x.ok ? '' : ' oc-bad'}`}>{x.text}</span></div></div>
          ); })}
        </section>
      )}

      <section className="card oc-list" aria-label="Changes to make" data-testid="step-preview">
        <div className="oc-head"><h2>Changes to send</h2>
          <div className="row" style={{ gap: 8 }}>
            {changes.length > 1 && <button className="btn link small" disabled={busy} onClick={() => setTicked(picked.length === changes.length ? new Set() : new Set(changes.map((x) => x.id)))}>{picked.length === changes.length ? 'Select none' : 'Select all'}</button>}
            <button className="btn small" disabled={busy} onClick={() => { setDone([]); d.reload(); }}>Refresh</button></div></div>
        {changes.length === 0 && <div className="oc-row need"><span className="dot ok" aria-hidden="true" /><span>Everything matches</span></div>}
        {groups.map((g) => (
          <div key={g.title} className="oc-group" role="group" aria-label={g.title}>
            <h2>{g.title} <span className="n">{g.rows.length}</span></h2>
            {g.rows.map((x) => (
              <label key={x.id} className={`oc-row change${ticked.has(x.id) ? ' on' : ''}`}>
                <input type="checkbox" aria-label={`${x.pilot}: ${x.what}`} checked={ticked.has(x.id)} disabled={busy} onChange={() => toggle(x.id)} />
                <span><b style={{ fontWeight: 600 }}>{x.pilot}</b><span className="oc-sub">{x.what}</span></span>
                <span className="oc-fromto">{x.from && <s>{x.from}</s>}{x.from && x.to && <i aria-hidden="true">→</i>}{x.to && <span>{x.to}</span>}{x.why && <span className="oc-sub" style={{ flexBasis: '100%' }}>{x.why}</span>}</span>
              </label>
            ))}
          </div>
        ))}
        {notes.length > 0 && <div className="oc-group"><h2>Can't be sent yet <span className="n">{notes.length}</span></h2>
          <ul className="oc-notes">{notes.map((n, i) => <li key={i}>{n.pilot && <b>{n.pilot}: </b>}{n.text}</li>)}</ul></div>}
        {changes.length > 0 && <div className="oc-applybar">
          <span className="small muted">{keepInStep ? 'Selected changes also go out every 15 minutes' : 'Nothing is sent until you apply'}{stepNote && ` · Last time: ${stepNote}`}</span>
          <button className="btn primary" disabled={busy || !picked.length} onClick={apply} data-testid="step-apply">{busy ? 'Sending…' : picked.length ? `Apply ${plural(picked.length, 'change')}` : 'Apply'}</button>
        </div>}
      </section>

      <section className="card oc-list" aria-label="Which AeroStudies document each item is" data-testid="step-items">
        <div className="oc-head"><h2>Matching documents</h2></div>
        {items.length === 0 ? <div className="oc-empty">No licence, medical or identity items</div> : <>
          <div className="oc-row doc oc-cols" aria-hidden="true"><span>In PTR</span><span>In AeroStudies</span><span /></div>
          {items.map((i) => (
            <div key={i.id} className="oc-row doc">
              <span>{i.name}{!i.documentId && i.suggested && <span className="oc-sub">Looks like {i.suggested.name}</span>}</span>
              <select className="oc-select" aria-label={`AeroStudies document for ${i.name}`} value={i.documentId ?? ''} disabled={busy} onChange={(e) => linkItem(i.id, e.target.value || null)}>
                <option value="">Not matched</option>
                {docTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              {i.documentId ? <span /> : i.suggested ? <button className="btn small" disabled={busy} aria-label={`Match ${i.name} to ${i.suggested.name}`} onClick={() => linkItem(i.id, i.suggested!.id)}>Match</button>
                : <button className="btn small" disabled={busy} aria-label={`Create ${i.name} in AeroStudies`} onClick={() => makeType(i.id)}>Create in AeroStudies</button>}
            </div>
          ))}
        </>}
      </section>
    </>
  );
}
