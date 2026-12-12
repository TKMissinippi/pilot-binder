import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmtTime, Loading, useAction, useLoad } from '../ui';

type Kind = 'create' | 'suspend' | 'unsuspend' | 'email' | 'name' | 'doc_add' | 'doc_update' | 'doc_in';
export interface Change { id: string; kind: Kind; pilotId: number; pilot: string; itemId?: number; item?: string; what: string; from?: string | null; to?: string | null; ticked: boolean; why?: string }
interface DocType { id: string; name: string }
interface StepItem { id: number; name: string; kind: string; documentId: string | null; documentName: string | null; suggested: DocType | null }
export interface StepData { changes: Change[]; notes: { pilotId?: number; pilot?: string; text: string }[]; docTypes: DocType[]; items: StepItem[]; checkedAt: string; keepInStep: boolean; stepAt: string | null; stepNote: string | null }
interface Applied { id: string; ok: boolean; text: string }

const KIND_LABEL: Record<string, string> = { licence: 'Licence', medical: 'Medical', identity: 'Identity' };
const ACCOUNT: Kind[] = ['create', 'suspend', 'unsuspend', 'email', 'name'];
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** AeroStudies training > Keep in step: pilots' accounts and their licence, medical and passport dates. Everything is
 *  a preview first: nothing is sent to AeroStudies until the admin ticks it and presses Apply. */
export function KeepInStep() {
  const d = useLoad(() => api.get<StepData>('/integrations/aerostudies/step'));
  const { busy, err, run } = useAction();
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [done, setDone] = useState<Map<string, Applied>>(new Map());
  const [last, setLast] = useState<Change[]>([]);
  // The preview's own ticks, each time it is read again.
  useEffect(() => { if (d.data) setTicked(new Set(d.data.changes.filter((x) => x.ticked).map((x) => x.id))); }, [d.data]);
  const changes = d.data?.changes ?? [];
  const groups = useMemo(() => [
    { title: 'Accounts', about: 'Pilots in PTR and their AeroStudies sign-in.', rows: changes.filter((x) => ACCOUNT.includes(x.kind)) },
    { title: 'Licences, medicals and passports', about: 'PTR\'s approved dates. A newer date in AeroStudies goes to your approval queue, never straight into a binder.', rows: changes.filter((x) => !ACCOUNT.includes(x.kind)) },
  ], [changes]);
  if (!d.data) return <Loading error={d.error}>Asking AeroStudies what it has now…</Loading>;
  const data = d.data;
  const linkItem = async (itemId: number, documentId: string | null) => { if ((await run(() => api.put(`/integrations/aerostudies/step/items/${itemId}`, { documentId }))) !== undefined) d.reload(); };
  const makeType = async (itemId: number) => { if ((await run(() => api.post(`/integrations/aerostudies/step/items/${itemId}/create`))) !== undefined) d.reload(); };
  const toggle = (id: string) => setTicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const apply = async () => {
    const ids = changes.filter((x) => ticked.has(x.id)).map((x) => x.id);
    const r = await run(() => api.post<{ results: Applied[] }>('/integrations/aerostudies/step/apply', { ids }));
    if (!r) return;
    setLast(changes.filter((x) => ids.includes(x.id)));
    setDone(new Map(r.results.map((x) => [x.id, x])));
    d.reload();
  };
  const results = [...done.values()];
  const failed = results.filter((x) => !x.ok);
  const unlinked = data.items.filter((i) => !i.documentId);

  return (
    <>
      {err && <div className="flash err">{err}</div>}
      {results.length > 0 && (
        <section className={`card col step-results ${failed.length ? 'has-bad' : ''}`} data-testid="step-results" aria-live="polite">
          <h2>{failed.length ? `${results.length - failed.length} of ${plural(results.length, 'change')} made` : `${plural(results.length, 'change')} made`}</h2>
          {results.map((x) => { const c = last.find((k) => k.id === x.id); return (
            <div key={x.id} className="small step-result"><span className={`dot ${x.ok ? 'ok' : 'bad'}`} aria-hidden="true" /> <b>{c ? `${c.pilot}: ${c.what}` : x.id}</b> <span className={x.ok ? 'muted' : 'step-bad'}>{x.text}</span></div>
          ); })}
          <div><button className="btn link small" onClick={() => setDone(new Map())}>Dismiss</button></div>
        </section>
      )}

      <section className="card col" aria-label="Changes to make" data-testid="step-preview">
        <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 style={{ margin: 0 }}>Changes to make</h2>
          <span className="small muted">Checked with AeroStudies {fmtTime(data.checkedAt)} <button className="btn link small" disabled={busy} onClick={() => { setDone(new Map()); d.reload(); }}>Check again</button></span>
        </div>
        <div className="small muted">This is a preview. Nothing is sent to AeroStudies until you press Apply. PTR wins when the two disagree, because it has the approvals Transport Canada looks at.</div>
        {changes.length === 0 ? <div className="need-row none" style={{ paddingLeft: 0 }}><span className="dot ok" aria-hidden="true" /><span className="small">PTR and AeroStudies agree. Nothing to change.</span></div> : <>
          {groups.filter((g) => g.rows.length).map((g) => (
            <div key={g.title} className="col" style={{ gap: 4 }}>
              <h3 className="step-group">{g.title} <span className="muted small" style={{ fontWeight: 400 }}>{g.about}</span></h3>
              <table className="list stack-narrow step-table">
                <thead><tr><th style={{ width: 36 }}><span className="sr-only">Send</span></th><th>Pilot</th><th>Change</th><th>Now</th><th>After</th></tr></thead>
                <tbody>{g.rows.map((x) => (
                  <tr key={x.id} className={ticked.has(x.id) ? 'on' : ''}>
                    <td><input type="checkbox" aria-label={`${x.pilot}: ${x.what}`} checked={ticked.has(x.id)} disabled={busy} onChange={() => toggle(x.id)} /></td>
                    <td><button className="btn link small" onClick={() => navigate(`/pilots/${x.pilotId}`)}>{x.pilot}</button></td>
                    <td className="small"><b style={{ fontWeight: 500 }}>{x.what}</b>{!x.ticked && <span className="badge b-due30" style={{ marginLeft: 6 }}>Your choice</span>}{x.why && <div className="tiny muted">{x.why}</div>}</td>
                    <td className="small muted">{x.from ?? '—'}</td>
                    <td className="small">{x.to ?? '—'}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          ))}
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <button className="btn primary" disabled={busy || ticked.size === 0} onClick={apply} data-testid="step-apply">{busy ? 'Sending…' : `Apply ${plural([...ticked].filter((id) => changes.some((x) => x.id === id)).length, 'ticked change')}`}</button>
            <button className="btn" disabled={busy} onClick={() => setTicked(new Set(changes.map((x) => x.id)))}>Tick all</button>
            <button className="btn" disabled={busy} onClick={() => setTicked(new Set())}>Untick all</button>
          </div>
        </>}
        {data.notes.length > 0 && (
          <details className="how" open={data.notes.length <= 3}>
            <summary className="small">{plural(data.notes.length, 'thing')} PTR can't send yet</summary>
            <ul className="small step-notes">{data.notes.map((n, i) => <li key={i}>{n.pilot && <b>{n.pilot}: </b>}{n.text}</li>)}</ul>
          </details>
        )}
      </section>

      <section className="card col" aria-label="Which AeroStudies document each item is" data-testid="step-items">
        <h2>Licences, medicals and passports</h2>
        <div className="small muted">Choose the document in AeroStudies that each PTR item is. Its issue and expiry dates are then kept the same in both. The file itself stays in PTR, because AeroStudies doesn't accept files through its connection.</div>
        {data.items.length === 0 ? <div className="small muted">No active licence, medical or identity items. Set an item's kind in Admin tools, Licences, certificates and training.</div> : (
          <table className="list stack-narrow">
            <thead><tr><th>In PTR</th><th>In AeroStudies</th></tr></thead>
            <tbody>{data.items.map((i) => (
              <tr key={i.id}>
                <td>{i.name}<div className="tiny muted">{KIND_LABEL[i.kind] ?? i.kind}</div></td>
                <td>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <select className="pick" aria-label={`AeroStudies document for ${i.name}`} value={i.documentId ?? ''} disabled={busy} onChange={(e) => linkItem(i.id, e.target.value || null)}>
                      <option value="">Not kept in step</option>
                      {data.docTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                    {!i.documentId && i.suggested && <button className="btn small" disabled={busy} onClick={() => linkItem(i.id, i.suggested!.id)}>Use “{i.suggested.name}”</button>}
                    {!i.documentId && !i.suggested && <button className="btn small" disabled={busy} onClick={() => makeType(i.id)}>Create “{i.name}” in AeroStudies</button>}
                  </div>
                </td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {unlinked.length > 0 && data.items.length > unlinked.length && <div className="tiny muted">{plural(unlinked.length, 'item is', 'items are')} not kept in step.</div>}
      </section>

      <section className="card col">
        <div className="small">{data.keepInStep ? <><b>Keep in step by itself is on.</b> Every 15 minutes PTR makes the changes this preview ticks for you, and never the ones marked "Your choice".</> : <><b>Keep in step by itself is off.</b> Changes are made only when you press Apply.</>}{data.stepNote && <span className="muted"> Last time: {data.stepNote}</span>}</div>
        <div><button className="btn link" onClick={() => navigate('/integrations/automatic')}>Change automatic actions</button></div>
      </section>
    </>
  );
}
