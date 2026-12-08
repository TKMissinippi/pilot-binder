import { Fragment, useEffect, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, fmtTime, Flash, Loading, useAction, useLoad, todayIso } from '../ui';
import type { Section, TrainingItem } from '../types';

interface Batch {
  id: number; filename: string; size: number; pages: number | null; read_pages: number; state: 'reading' | 'ready' | 'failed' | 'done';
  pilot_id: number | null; pilot: string | null; last_error: string | null; created_at: string; read_at: string | null;
  uploaded_by?: string; documents?: number; to_confirm?: number; kept_until?: string | null;
}
interface Page { n: number; kind: 'pilot' | 'section' | 'break' | 'blank' | 'content'; pilot_id: number | null; section_id: number | null; words: number; confidence?: number | null; thumb: boolean }
interface DateHit { date: string; line: string }
interface Part {
  id: number; seq: number; pages: number[]; state: 'proposed' | 'filed' | 'skipped'; pilot_id: number | null; pilot: string | null; section_id: number | null; section: string | null;
  document_id: number | null; preview: string;
  suggest?: { item: { id: number; name: string; sure: boolean; noLongerRequired?: boolean } | null; sectionId: number | null; otherSection?: boolean; pilot?: { id: number; name: string } | null; expiry: DateHit | null; issued: DateHit | null };
}
interface Detail { batch: Batch; pages: Page[]; parts: Part[] }
interface PilotLite { id: number; name: string; status: string }

const mb = (b: number) => `${(b / 1024 / 1024).toFixed(b < 10 * 1024 * 1024 ? 1 : 0)} MB`;
const SEP_LABEL: Record<string, string> = { pilot: 'Pilot sheet', section: 'Section sheet', break: 'Break sheet', blank: 'Blank' };

/** Back-scanning the paper binders: print separator sheets, upload a scanned binder, then check and file each document. */
export function Backscan({ path }: { path: string }) {
  const m = path.match(/^\/backscan\/(\d+)/);
  return m ? <BatchPage id={Number(m[1])} /> : <BatchList />;
}

/** Which sections get a section sheet. Every section is picked to start with; the ones taken off are kept, so a
 *  section added later is picked too. */
function useSectionPick() {
  const sections = useLoad(() => api.get<Section[]>('/sections'));
  const [off, setOff] = useState<Set<number>>(() => new Set());
  const list = sections.data ?? [];
  const picked = list.filter((s) => !off.has(s.id));
  const param = picked.length === list.length ? 'all' : picked.length === 0 ? 'none' : picked.map((s) => s.id).join(',');
  const toggle = (id: number, on: boolean) => setOff((o) => { const n = new Set(o); if (on) n.delete(id); else n.add(id); return n; });
  return { list, picked, param, toggle, all: () => setOff(new Set()), none: () => setOff(new Set(list.map((s) => s.id))) };
}

/** The menu of sections to print a sheet for, with Select all and None. */
function SectionPick({ pick }: { pick: ReturnType<typeof useSectionPick> }) {
  const { list, picked } = pick;
  const summary = picked.length === list.length ? `all ${list.length}` : picked.length === 0 ? 'none' : `${picked.length} of ${list.length}`;
  return (
    <details className="section-pick">
      <summary className="small"><b>Section sheets:</b> {summary}</summary>
      <div className="row" style={{ gap: 8, margin: '8px 0' }}>
        <button type="button" className="btn small" disabled={picked.length === list.length} onClick={pick.all}>Select all</button>
        <button type="button" className="btn small" disabled={picked.length === 0} onClick={pick.none}>None</button>
      </div>
      <div className="section-pick-list" role="group" aria-label="Sections to print a sheet for">
        {list.map((s) => (
          <label key={s.id} className="check small">
            <input type="checkbox" checked={!!picked.find((x) => x.id === s.id)} onChange={(e) => pick.toggle(s.id, e.target.checked)} />
            <span>{s.num} {s.name}</span>
          </label>
        ))}
      </div>
      {picked.length === 0 && <div className="tiny muted" style={{ marginTop: 6 }}>Only the pilot sheet and any break sheets will print.</div>}
    </details>
  );
}

function stateText(b: Batch) {
  if (b.state === 'reading') return b.pages ? `Reading page ${b.read_pages} of ${b.pages}` : 'Waiting to be read';
  if (b.state === 'failed') return `Could not be read: ${b.last_error ?? 'unknown error'}`;
  if (b.state === 'done') return `Finished: everything filed or skipped${b.kept_until ? `. The upload is kept until ${fmt(b.kept_until.slice(0, 10))}, so a skip can still be undone` : ''}`;
  return b.to_confirm ? `${b.to_confirm} document${b.to_confirm === 1 ? '' : 's'} to check and file` : 'Ready';
}

function BatchList() {
  const list = useLoad(() => api.get<{ batches: Batch[]; reading: boolean }>('/backscan'));
  const pilots = useLoad(() => api.get<PilotLite[]>('/pilots'));
  const [sheetPilot, setSheetPilot] = useState('');
  const [breaks, setBreaks] = useState(5);
  const [uploadPilot, setUploadPilot] = useState('');
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  const reading = list.data?.batches.some((b) => b.state === 'reading');
  useEffect(() => {
    if (!reading) return;
    const t = setInterval(list.reload, 4000);
    return () => clearInterval(t);
  }, [reading]); // eslint-disable-line react-hooks/exhaustive-deps

  async function upload(f: File) {
    const fd = new FormData();
    if (uploadPilot) fd.append('pilotId', uploadPilot);
    fd.append('file', f);
    const r = await run(() => api.upload<{ id: number }>('/backscan', fd));
    if (r) { setFlash(`${f.name} uploaded. It is being read in the background; you can leave this page.`); list.reload(); }
  }
  // A scan that could not be read can't be opened, so it is thrown away from the list (then scanned again).
  async function discardFailed(b: Batch) {
    if (!confirm(`Throw away ${b.filename}? It could not be read, so nothing from it was filed.`)) return;
    const ok = await run(() => api.del(`/backscan/${b.id}`));
    if (ok) { setFlash(`${b.filename} thrown away.`); list.reload(); }
  }
  const active = (pilots.data ?? []).filter((p) => p.status === 'active');
  const sectionSheets = useSectionPick();
  const sheetsHref = `/api/backscan/sheets?${new URLSearchParams({ ...(sheetPilot ? { pilotId: sheetPilot } : {}), sections: sectionSheets.param, breaks: String(breaks) })}`;

  return (
    <>
      <div><h1>Back-scan paper binders</h1><div className="muted small">Scan a whole paper binder as one PDF, then check and file each document.</div></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <div className="row" style={{ alignItems: 'stretch', gap: 20, flexWrap: 'wrap' }}>
        <section className="card col" style={{ flex: 1, minWidth: 320 }}>
          <h2>1. Print separator sheets</h2>
          <p className="small muted" style={{ margin: 0 }}>A pilot sheet goes on top of the binder, a section sheet in front of each section, and a break sheet between two documents in the same section.</p>
          <label className="field"><span>Pilot</span>
            <select value={sheetPilot} onChange={(e) => setSheetPilot(e.target.value)} aria-label="Pilot for the sheets">
              <option value="">Break sheets only</option>
              {active.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {sheetPilot && <SectionPick pick={sectionSheets} />}
          <label className="field"><span>Break sheets</span><input type="number" min={0} max={50} value={breaks} onChange={(e) => setBreaks(Math.max(0, Math.min(50, Number(e.target.value) || 0)))} /></label>
          <div><a className={`btn ${!sheetPilot && breaks === 0 ? 'disabled' : ''}`} href={sheetsHref} download aria-disabled={!sheetPilot && breaks === 0}>Download sheets (PDF)</a></div>
        </section>
        <section className="card col" style={{ flex: 1, minWidth: 320 }}>
          <h2>2. Upload the scan</h2>
          <p className="small muted" style={{ margin: 0 }}>One PDF, up to 300 MB. 200 to 300 dpi, greyscale or black and white; double-sided is fine, blank backs are left out.</p>
          <label className="field"><span>Pilot, if the scan has no pilot sheet</span>
            <select value={uploadPilot} onChange={(e) => setUploadPilot(e.target.value)} aria-label="Pilot for the scan">
              <option value="">From the pilot sheet in the scan</option>
              {active.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <label className="field"><span>Scanned binder (PDF)</span><input type="file" accept="application/pdf,.pdf" disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }} /></label>
          {busy && <div className="small muted">Uploading and checking…</div>}
        </section>
      </div>
      <section className="card">
        <h2>Scans</h2>
        {!list.data ? <Loading error={list.error} /> : list.data.batches.length === 0 ? <p className="muted small">No scans yet.</p> : (
          <table className="list" aria-label="Scans">
            <thead><tr><th>File</th><th>Pilot</th><th>Pages</th><th>Status</th><th>Uploaded</th><th /></tr></thead>
            <tbody>{list.data.batches.map((b) => (
              <tr key={b.id}>
                <td>{b.filename}<div className="tiny muted">{mb(b.size)}</div></td>
                <td>{b.pilot ?? <span className="muted">From the sheets</span>}</td>
                <td>{b.pages ?? '—'}</td>
                <td className={b.state === 'failed' ? 'warn-text' : ''}>{stateText(b)}</td>
                <td className="small">{b.uploaded_by}<div className="tiny muted">{fmtTime(b.created_at)}</div></td>
                <td>{b.state === 'failed'
                  ? <button className="btn small" disabled={busy} onClick={() => discardFailed(b)}>Throw away</button>
                  : b.state !== 'reading' && <button className="btn small" onClick={() => navigate(`/backscan/${b.id}`)}>Open</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {list.data && !list.data.reading && <p className="small muted">Reading scans is not running on this server, so new scans wait until it is.</p>}
      </section>
    </>
  );
}

/** A scanned page whose text was read poorly (or not at all): shown so it is checked by eye, not filed on a guess. */
const HARD_TO_READ = 55;
const hardToRead = (p: Page) => p.kind === 'content' && p.thumb && p.confidence != null && p.confidence < HARD_TO_READ;

function Thumb({ batchId, page, children }: { batchId: number; page: Page; children?: React.ReactNode }) {
  return (
    <figure className={`thumb k-${page.kind}`}>
      {page.thumb ? <img src={`/api/backscan/${batchId}/pages/${page.n}/thumb`} alt={`Page ${page.n}`} loading="lazy" /> : <div className="thumb-none">{page.words ? 'Text page' : 'No picture'}</div>}
      <figcaption>p. {page.n}{SEP_LABEL[page.kind] ? ` · ${SEP_LABEL[page.kind]}` : ''}</figcaption>
      {hardToRead(page) && <span className="thumb-warn" title="The text on this page could not be read clearly. Check the picture, and open the PDF if it looks wrong.">Hard to read: check it</span>}
      {children}
    </figure>
  );
}

function BatchPage({ id }: { id: number }) {
  const d = useLoad(() => api.get<Detail>(`/backscan/${id}`), [id]);
  const pilots = useLoad(() => api.get<PilotLite[]>('/pilots'));
  const sections = useLoad(() => api.get<Section[]>('/sections'));
  const items = useLoad(() => api.get<TrainingItem[]>('/training'));
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  if (!d.data || !pilots.data || !sections.data || !items.data) return <Loading error={d.error ?? pilots.error ?? sections.error ?? items.error} />;
  const { batch, pages, parts } = d.data;
  const byN = new Map(pages.map((p) => [p.n, p]));
  const proposed = parts.filter((p) => p.state === 'proposed');
  const inPart = new Set(parts.flatMap((p) => p.pages));
  const leftOut = pages.filter((p) => (p.kind === 'blank' || p.kind === 'content') && !inPart.has(p.n));
  const separators = pages.filter((p) => p.kind === 'pilot' || p.kind === 'section' || p.kind === 'break');
  const canEdit = batch.state === 'ready';
  /** The section sheet this document's section came from: the last separator before its first page, if a section sheet. */
  const sheetFor = (p: Part) => {
    const before = separators.filter((x) => x.n < Math.min(...p.pages)).pop();
    return before && before.kind === 'section' && before.section_id === p.section_id ? before : null;
  };

  type Draft = { pages: number[]; pilotId: number | null; sectionId: number | null };
  const draft = (): Draft[] => proposed.map((p) => ({ pages: [...p.pages], pilotId: p.pilot_id, sectionId: p.section_id }));
  async function save(next: Draft[], msg: string) {
    const ok = await run(() => api.put(`/backscan/${id}/parts`, { parts: next.filter((p) => p.pages.length) }));
    if (ok) { setFlash(msg); d.reload(); }
  }
  const splitAt = (i: number, at: number) => { const x = draft(); const p = x[i]; x.splice(i, 1, { ...p, pages: p.pages.slice(0, at) }, { ...p, pages: p.pages.slice(at) }); void save(x, 'Split into two documents.'); };
  const joinNext = (i: number) => { const x = draft(); x[i].pages.push(...x[i + 1].pages); x.splice(i + 1, 1); void save(x, 'Joined into one document.'); };
  const leave = (i: number, n: number) => { const x = draft(); x[i].pages = x[i].pages.filter((p) => p !== n); void save(x, `Page ${n} left out.`); };
  const putBack = (n: number) => {
    const x = draft();
    // Into the document just before it in the scan, or a new one if there is none.
    let best = -1;
    x.forEach((p, i) => { if (Math.min(...p.pages) < n && (best < 0 || Math.min(...p.pages) > Math.min(...x[best].pages))) best = i; });
    if (best >= 0) x[best].pages = [...x[best].pages, n].sort((a, b) => a - b);
    else x.unshift({ pages: [n], pilotId: batch.pilot_id, sectionId: null });
    void save(x, `Page ${n} put back.`);
  };
  const setWho = (i: number, patch: Partial<Draft>) => { const x = draft(); x[i] = { ...x[i], ...patch }; void save(x, 'Saved.'); };
  async function skip(p: Part, yes: boolean) {
    // Skipping the last document finishes the scan: say so first, since its pages are then filed nowhere.
    if (yes && proposed.length === 1 && !confirm('This is the last document in this scan. Skipping it finishes the scan, and its pages are not filed anywhere. The upload is kept for 7 days (you can undo the skip until then), then deleted. Skip it?')) return;
    const r = await run(() => api.post<{ batchDone: boolean }>(`/backscan/parts/${p.id}/skip`, { skip: yes }));
    if (r) { setFlash(r.batchDone ? 'Everything in this scan is filed or skipped. The scan is finished.' : yes ? 'Skipped.' : 'Back in the list to file.'); d.reload(); }
  }
  async function discard() {
    if (!confirm(`Throw away ${batch.filename}? Nothing from it has been filed.`)) return;
    const ok = await run(() => api.del(`/backscan/${id}`));
    if (ok) navigate('/backscan');
  }

  return (
    <>
      <a className="small" href="/backscan" onClick={(e) => { e.preventDefault(); navigate('/backscan'); }}>‹ All scans</a>
      <div className="row between">
        <div><h1>{batch.filename}</h1><div className="muted small">{batch.pages} pages · {stateText({ ...batch, to_confirm: proposed.length })}{batch.pilot ? ` · uploaded for ${batch.pilot}` : ''}</div></div>
        {canEdit && !parts.some((p) => p.state === 'filed') && <button className="btn danger" disabled={busy} onClick={discard}>Throw away this scan</button>}
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      {canEdit && proposed.length > 0 && <p className="small muted">Check each document against the paper, correct the split if needed, then file it. Filed records wait in the approval queue with the dates filled in, and count once approved (by someone else, unless Access levels let you approve your own entries). They are marked as from the paper binder.</p>}
      <section aria-label="Documents to file" className="col" style={{ gap: 16 }}>
        {proposed.map((p, i) => (
          // Keyed by its pages (see below).
          <Fragment key={p.pages.join(',')}>
          {(i === 0 || proposed[i - 1].section_id !== p.section_id || proposed[i - 1].pilot_id !== p.pilot_id) && (
            /* The section sheets sort the scan: every document after one is in that section until the next sheet. */
            <h2 className="section-group" aria-label={`Section group: ${p.section ?? 'No section sheet'}`}>
              {p.section ? <>Section {p.section}</> : 'No section sheet'}
              <span className="small muted" style={{ fontWeight: 400 }}>
                {' '}· {p.pilot ?? 'pilot not known'} · {sheetFor(p) ? `from the section sheet on page ${sheetFor(p)!.n}` : p.section ? 'section chosen by hand' : 'choose a section for each document, or rescan with a section sheet in front'}
              </span>
            </h2>
          )}
          {/* Keyed by its pages, not its id: saving a split or a pilot gives every document a new id, and the item and
              dates chosen on one document must stay with its pages, never move to the document next to it. */}
          <PartCard batchId={id} part={p} index={i} last={i === proposed.length - 1} byN={byN} busy={busy || !canEdit}
            pilots={pilots.data!.filter((x) => x.status === 'active' || x.id === p.pilot_id)} sections={sections.data!} items={items.data!.filter((x) => x.active)}
            onSplit={(at) => splitAt(i, at)} onJoin={() => joinNext(i)} onLeave={(n) => leave(i, n)} onWho={(patch) => setWho(i, patch)}
            onSkip={() => skip(p, true)}
            onFile={async (f) => {
              const r = await run(() => api.post<{ status: string | null; batchDone: boolean }>(`/backscan/parts/${p.id}/file`, f));
              if (r) { setFlash(`Filed${r.status === 'pending' ? '. It waits in the approval queue' : ''}.${r.batchDone ? ' Everything in this scan is done.' : ''}`); d.reload(); }
            }} />
          </Fragment>
        ))}
      </section>
      {leftOut.length > 0 && (
        <section className="card">
          <h2>Left out</h2>
          <p className="small muted" style={{ marginTop: 4 }}>Pages taken for blank backs, or left out by hand. Put one back if it belongs to a document.</p>
          <div className="thumbs">{leftOut.map((pg) => (
            <Thumb key={pg.n} batchId={id} page={pg}>{canEdit && <button className="btn small" disabled={busy} onClick={() => putBack(pg.n)}>Put back</button>}</Thumb>
          ))}</div>
        </section>
      )}
      {parts.some((p) => p.state !== 'proposed') && (
        <section className="card">
          <h2>Done</h2>
          <table className="list" aria-label="Filed and skipped">
            <thead><tr><th>Pages</th><th>Pilot</th><th>Section</th><th>Result</th><th /></tr></thead>
            <tbody>{parts.filter((p) => p.state !== 'proposed').map((p) => (
              <tr key={p.id}>
                <td>{p.pages.join(', ')}</td><td>{p.pilot ?? '—'}</td><td>{p.section ?? '—'}</td>
                <td>{p.state === 'filed' ? 'Filed' : 'Skipped'}</td>
                <td>{p.state === 'filed' && p.document_id ? <a className="btn small" href={`/api/documents/${p.document_id}`} target="_blank" rel="noreferrer">Open</a>
                  : p.state === 'skipped' && (canEdit || batch.kept_until) ? <button className="btn small" disabled={busy} onClick={() => skip(p, false)}>Undo skip</button> : null}</td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      )}
      {separators.length > 0 && <details className="small"><summary>Separator sheets found ({separators.length})</summary><div className="thumbs">{separators.map((pg) => <Thumb key={pg.n} batchId={id} page={pg} />)}</div></details>}
    </>
  );
}

function PartCard(props: {
  batchId: number; part: Part; index: number; last: boolean; byN: Map<number, Page>; busy: boolean;
  pilots: PilotLite[]; sections: Section[]; items: TrainingItem[];
  onSplit: (at: number) => void; onJoin: () => void; onLeave: (n: number) => void; onWho: (p: { pilotId?: number | null; sectionId?: number | null }) => void;
  onSkip: () => void; onFile: (f: { pilotId: number; sectionId: number | null; itemId: number | null; completedOn: string | null; expiresOn: string | null }) => Promise<void>;
}) {
  const { part: p, busy } = props;
  const s = p.suggest;
  // What was read from the document is filled in, marked "Suggested" until it is changed, and nothing is filed until
  // File is pressed. A weak item guess (one word found anywhere on the page) is filled in too, but marked as a guess.
  // A pilot or section from a separator sheet is certain and shows unmarked; one read from the page is a suggestion.
  const [pilotSel, setPilotSel] = useState<string | null>(null);
  const [sectionSel, setSectionSel] = useState<string | null>(null);
  // An item kept in another section than the section sheet's is not filled in: the sheet is certain, and that item
  // would file the paper outside the section it was sorted into.
  const [itemId, setItemId] = useState<string>(s?.item && !s.otherSection ? String(s.item.id) : '');
  const [completedOn, setCompletedOn] = useState(s?.issued?.date ?? '');
  const [expiresOn, setExpiresOn] = useState(s?.expiry?.date ?? '');
  const pilotVal = pilotSel ?? String(p.pilot_id ?? s?.pilot?.id ?? '');
  const sectionVal = sectionSel ?? String(p.section_id ?? s?.sectionId ?? '');
  const pilotSuggested = pilotSel == null && p.pilot_id == null && !!s?.pilot;
  const sectionSuggested = sectionSel == null && p.section_id == null && s?.sectionId != null;
  const itemSuggested = !!s?.item && itemId === String(s.item.id);
  const completedSuggested = !!completedOn && completedOn === s?.issued?.date;
  const expiresSuggested = !!expiresOn && expiresOn === s?.expiry?.date;
  const item = props.items.find((x) => String(x.id) === itemId);
  // The items kept in this document's section (from its section sheet) come first in the list.
  const bySection = props.sections.map((sec) => ({ sec, items: props.items.filter((x) => x.section_id === sec.id) })).filter((g) => g.items.length)
    .sort((a, b) => Number(b.sec.id === p.section_id) - Number(a.sec.id === p.section_id));
  const itemSection = item ? props.sections.find((x) => x.id === item.section_id) : null;
  const title = item?.name ?? (s?.item?.sure ? s.item.name : null) ?? (p.preview ? p.preview.split(' ').slice(0, 8).join(' ') + '…' : `Pages ${p.pages.join(', ')}`);
  return (
    <article className="card col doc-part" aria-label={`Document ${props.index + 1}`}>
      <div className="row between"><h2 style={{ margin: 0 }}>{props.index + 1}. {title}</h2><span className="small muted">{p.pages.length} page{p.pages.length === 1 ? '' : 's'}</span></div>
      <div className="thumbs">
        {p.pages.map((n, k) => {
          const pg = props.byN.get(n) ?? { n, kind: 'content', pilot_id: null, section_id: null, words: 0, thumb: false } as Page;
          return (
            <Thumb key={n} batchId={props.batchId} page={pg}>
              <div className="row" style={{ gap: 4 }}>
                {k > 0 && <button className="btn small" disabled={busy} onClick={() => props.onSplit(k)} title="Start a new document at this page">Split here</button>}
                <button className="btn small" disabled={busy} onClick={() => props.onLeave(n)}>Leave out</button>
              </div>
            </Thumb>
          );
        })}
      </div>
      {s && (s.item || s.expiry || s.issued || s.pilot) && (
        <div className="read-from small">
          <div className="muted">Read from the document and filled in below, marked Suggested. Check them against the paper and change anything that is wrong.</div>
          {s.pilot && <div>Name on it: <b>{s.pilot.name}</b></div>}
          {s.item && <div>Looks like: <b>{s.item.name}</b>{!s.item.sure && <span className="muted">{s.otherSection ? ` (kept in another section than the section sheet's, so not picked for you)` : ' (a guess from one word on the page: check it)'}</span>}{s.item.noLongerRequired && <span className="muted"> (no longer required for this pilot: files as history, kept on file)</span>}</div>}
          {s.expiry && <div>Expiry printed: <b>{fmt(s.expiry.date)}</b> <span className="muted">from “{s.expiry.line}”</span></div>}
          {s.issued && <div>Issued / completed: <b>{fmt(s.issued.date)}</b> <span className="muted">from “{s.issued.line}”</span></div>}
        </div>
      )}
      <div className="grid2">
        <label className="field"><span>Pilot{pilotSuggested && <Suggested />}</span>
          <select className={pilotSuggested ? 'suggested' : undefined} value={pilotVal} disabled={busy} onChange={(e) => { setPilotSel(e.target.value); props.onWho({ pilotId: e.target.value ? Number(e.target.value) : null }); }} aria-label="Pilot">
            <option value="">Choose…</option>
            {props.pilots.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </label>
        <label className="field"><span>Training item{itemSuggested && <Suggested guess={!s!.item!.sure} />}</span>
          <select className={itemSuggested ? (s!.item!.sure ? 'suggested' : 'suggested guess') : undefined} value={itemId} disabled={busy} onChange={(e) => setItemId(e.target.value)} aria-label="Training item">
            <option value="">None: file the document only</option>
            {bySection.map((g) => <optgroup key={g.sec.id} label={`${g.sec.num} ${g.sec.name}`}>{g.items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>)}
          </select>
        </label>
        {item ? (
          <div className="field"><span>Section</span>
            <div style={{ padding: '6px 0' }}>{itemSection ? `${itemSection.num} ${itemSection.name}` : '—'} <span className="small muted">(where {item.name} is kept)</span></div>
            {p.section_id != null && item.section_id !== p.section_id && <span className="small warn-text" role="alert">The section sheet put this in {p.section}, but {item.name} is kept in {itemSection ? `${itemSection.num} ${itemSection.name}` : 'another section'}, so it files there. Choose “None” to file it in {p.section}.</span>}
          </div>
        ) : (
          <label className="field"><span>Section{sectionSuggested && <Suggested />}</span>
            <select className={sectionSuggested ? 'suggested' : undefined} value={sectionVal} disabled={busy} onChange={(e) => { setSectionSel(e.target.value); props.onWho({ sectionId: e.target.value ? Number(e.target.value) : null }); }} aria-label="Section">
              <option value="">Unsorted</option>
              {props.sections.map((x) => <option key={x.id} value={x.id}>{x.num} {x.name}</option>)}
            </select>
          </label>
        )}
        {item && <label className="field"><span>Completed / issued{completedSuggested && <Suggested />}</span><input className={completedSuggested ? 'suggested' : undefined} type="date" value={completedOn} max={todayIso()} onChange={(e) => setCompletedOn(e.target.value)} />
          {completedOn > todayIso() && <span className="small" style={{ color: 'var(--bad)' }} role="alert">This date is in the future. Check the year.</span>}</label>}
        {item && item.rule === 'document' && <label className="field"><span>Expiry on the document{expiresSuggested && <Suggested />}</span><input className={expiresSuggested ? 'suggested' : undefined} type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} /></label>}
      </div>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button className="btn primary" disabled={busy || !pilotVal} onClick={() => props.onFile({ pilotId: Number(pilotVal), sectionId: item ? null : sectionVal ? Number(sectionVal) : null, itemId: item ? item.id : null, completedOn: item ? completedOn || null : null, expiresOn: item && item.rule === 'document' ? expiresOn || null : null })}>File in the binder</button>
        <a className="btn" href={`/api/backscan/parts/${p.id}/pdf`} target="_blank" rel="noreferrer">Open as PDF</a>
        {!props.last && <button className="btn" disabled={busy} onClick={props.onJoin}>Join with the next document</button>}
        <button className="btn" disabled={busy} onClick={props.onSkip}>Skip</button>
      </div>
      {!pilotVal && <div className="small warn-text">Choose the pilot: no pilot sheet came before these pages, and no pilot's name was read on them.</div>}
    </article>
  );
}

/** Beside a box filled in from what was read on the page, until it is changed. */
function Suggested({ guess }: { guess?: boolean }) {
  return <span className={`suggested-tag${guess ? ' guess' : ''}`} title={guess ? 'A guess from one word on the page. Check it before filing.' : 'Read from the document. Check it against the paper.'}>{guess ? 'Guess: check it' : 'Suggested'}</span>;
}
