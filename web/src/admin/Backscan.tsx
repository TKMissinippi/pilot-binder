import { DocLink } from '../DocViewer';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { fmt, fmtDay, fmtShort, fmtTime, Help, Loading, useAction, useLoad, todayIso } from '../ui';
import type { Section, TrainingItem } from '../types';
import { BackscanSplit, BigPage } from './BackscanSplit';
import { Toast, useAsk } from './reviewParts';

interface Batch {
  id: number; filename: string; size: number; pages: number | null; read_pages: number; state: 'reading' | 'ready' | 'failed' | 'done';
  pilot_id: number | null; pilot: string | null; last_error: string | null; created_at: string; read_at: string | null;
  uploaded_by?: string; documents?: number; to_confirm?: number; kept_until?: string | null; duplex?: Duplex | null;
}
/** Paper scanned double-sided in two passes: the fronts, then the stack turned over and the backs. */
interface Duplex { fronts: number | null; backs: 'reversed' | 'in_order'; confirmed: boolean; combined: boolean; suggested?: 'reversed' | 'in_order' }
interface Sheet { sheet: number; front: number | null; back: number | null }
interface Page {
  n: number; kind: 'pilot' | 'section' | 'break' | 'blank' | 'content'; pilot_id: number | null; section_id: number | null; words: number; confidence?: number | null; thumb: boolean;
  pos: number;                                   // place in the order of the paper (the scan's page order, unless two-pass double-sided)
  sheet?: number; side?: 'front' | 'back'; separator_back?: boolean;
}
interface DateHit { date: string; line: string }
interface Part {
  id: number; seq: number; pages: number[]; state: 'proposed' | 'filed' | 'skipped'; pilot_id: number | null; pilot: string | null; section_id: number | null; section: string | null;
  document_id: number | null; preview: string;
  suggest?: { item: { id: number; name: string; sure: boolean; noLongerRequired?: boolean } | null; sectionId: number | null; otherSection?: boolean; pilot?: { id: number; name: string } | null; expiry: DateHit | null; issued: DateHit | null };
}
interface Detail { batch: Batch; pages: Page[]; parts: Part[]; sheets?: Sheet[] }
interface PilotLite { id: number; name: string; status: string }

const mb = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(b < 10 * 1024 * 1024 ? 1 : 0)} MB`);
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
      {picked.length === 0 && <div className="tiny muted" style={{ marginTop: 6 }}>Pilot and break sheets only</div>}
    </details>
  );
}

function stateText(b: Batch) {
  if (b.state === 'ready' && b.duplex && !b.duplex.confirmed) return 'Check the fronts and backs';
  if (b.state === 'reading') return b.pages ? `Reading page ${b.read_pages} of ${b.pages}` : 'In line to be read';
  if (b.state === 'failed') return `Could not be read: ${b.last_error ?? 'unknown error'}`;
  if (b.state === 'done') return `Finished${b.kept_until ? `. The upload is kept until ${fmtDay(b.kept_until)}` : ''}`;
  return b.to_confirm ? `${b.to_confirm} document${b.to_confirm === 1 ? '' : 's'} to check and file` : 'Ready';
}

function BatchList() {
  const list = useLoad(() => api.get<{ batches: Batch[]; reading: boolean }>('/backscan'));
  const pilots = useLoad(() => api.get<PilotLite[]>('/pilots'));
  const [sheetPilot, setSheetPilot] = useState('');
  const [breaks, setBreaks] = useState(5);
  const [uploadPilot, setUploadPilot] = useState('');
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, setErr, run } = useAction();
  const [asking, ask] = useAsk();
  const [over, setOver] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const reading = list.data?.batches.some((b) => b.state === 'reading');
  useEffect(() => {
    if (!reading) return;
    const t = setInterval(list.reload, 4000);
    return () => clearInterval(t);
  }, [reading]); // eslint-disable-line react-hooks/exhaustive-deps

  async function upload(f: File) {
    if (!/\.pdf$/i.test(f.name) && f.type !== 'application/pdf') return setErr('The scan has to be a PDF.');
    setSending(f.name);
    const fd = new FormData();
    if (uploadPilot) fd.append('pilotId', uploadPilot);
    fd.append('file', f);
    const r = await run(() => api.upload<{ id: number }>('/backscan', fd));
    setSending(null);
    if (r) { setFlash(`${f.name} uploaded.`); list.reload(); }
  }
  // A scan that could not be read can't be opened, so it is thrown away from the list (then scanned again).
  async function discardFailed(b: Batch) {
    if (!(await ask({ title: 'Delete this scan?', text: `${b.filename} could not be read. Nothing from it was filed.`, action: 'Delete scan' }))) return;
    const ok = await run(() => api.del(`/backscan/${b.id}`));
    if (ok) { setFlash(`${b.filename} deleted.`); list.reload(); }
  }
  const active = (pilots.data ?? []).filter((p) => p.status === 'active');
  const sectionSheets = useSectionPick();
  const sheetsHref = `/api/backscan/sheets?${new URLSearchParams({ ...(sheetPilot ? { pilotId: sheetPilot } : {}), sections: sectionSheets.param, breaks: String(breaks) })}`;

  return (
    <div className="ap bs">
      <h1>Back-scan paper binders</h1>
      <Toast msg={flash} onClose={() => setFlash(null)} err={err} onErrClose={() => setErr(null)} />
      {asking}
      <div className="bs-start">
        <section className="card bs-upload">
          <h2>Upload a scan<Help label="Copier settings">200 to 300 dpi, greyscale or black and white. For double-sided pages, use the copier's 2-sided setting and turn off its blank-page skipping: PTR leaves blank backs out itself. Separator sheets are optional. Without them, you split the pages on screen.</Help></h2>
          <label className="field bs-pilot"><span>Whose binder</span>
            <select value={uploadPilot} onChange={(e) => setUploadPilot(e.target.value)} aria-label="Pilot for the scan">
              <option value="">From the pilot sheet</option>
              {active.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <label className={`bs-drop${over ? ' over' : ''}${sending ? ' sending' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files?.[0]; if (f && !busy) void upload(f); }}>
            <input className="sr" type="file" aria-label="Scan PDF" accept="application/pdf,.pdf" disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }} />
            <svg className="bs-drop-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15" /></svg>
            {sending ? <><b>Uploading {sending}</b><i className="bs-bar"><i /></i></>
              : <><b><span className="bs-link">Choose a PDF</span><span className="bs-mouse"> or drop it here</span></b><span className="small muted">Up to 300 MB</span></>}
          </label>
        </section>
        <section className="card bs-sheets">
          <h2>Separator sheets<Help>A pilot sheet goes on top of the binder, a section sheet in front of each section, and a break sheet between two documents in the same section.</Help></h2>
          <label className="field"><span>Pilot</span>
            <select value={sheetPilot} onChange={(e) => setSheetPilot(e.target.value)} aria-label="Pilot for the sheets">
              <option value="">Break sheets only</option>
              {active.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {sheetPilot && <SectionPick pick={sectionSheets} />}
          <label className="field"><span>Break sheets</span><input type="number" min={0} max={50} value={breaks} onChange={(e) => setBreaks(Math.max(0, Math.min(50, Number(e.target.value) || 0)))} /></label>
          <DocLink className={`btn ${!sheetPilot && breaks === 0 ? 'disabled' : ''}`} href={sheetsHref} download aria-disabled={!sheetPilot && breaks === 0}>Download sheets (PDF)</DocLink>
        </section>
      </div>
      <section className="card bs-scans">
        <h2>Scans</h2>
        {list.data && !list.data.reading && <div className="flash warn">Scans are not being read right now. Ask IT to check the server.</div>}
        {!list.data ? <Loading error={list.error} /> : list.data.batches.length === 0 ? <p className="muted small" style={{ margin: 0 }}>No scans yet</p> : (
          <table className="list bs-table" aria-label="Scans">
            <thead><tr><th>Scan</th><th>Pilot</th><th>Status</th><th>Uploaded</th><th /></tr></thead>
            <tbody>{list.data.batches.map((b) => (
              <tr key={b.id} data-state={b.state}>
                <td className="bs-file"><b>{b.filename}</b><div className="tiny muted">{b.pages ? `${b.pages} page${b.pages === 1 ? '' : 's'} · ` : ''}{mb(b.size)}</div></td>
                <td>{b.pilot ?? <span className="muted">From the sheets</span>}</td>
                <td><span className={`bs-state s-${b.state}`}>{stateText(b)}</span>
                  {b.state === 'reading' && <i className={`bs-bar${b.pages ? ' set' : ''}`}><i style={b.pages ? { width: `${(100 * b.read_pages) / b.pages}%` } : undefined} /></i>}</td>
                <td className="small muted">{fmtShort(b.created_at)}{b.uploaded_by && <div className="tiny">{b.uploaded_by}</div>}</td>
                <td className="bs-go">{b.state === 'failed'
                  ? <button className="btn small" disabled={busy} onClick={() => discardFailed(b)}>Delete</button>
                  : b.state !== 'reading' && <button className={`btn small${b.state === 'ready' ? ' primary' : ''}`} onClick={() => navigate(`/backscan/${b.id}`)}>Open</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
    </div>
  );
}

/** A scanned page whose text was read poorly (or not at all): shown so it is checked by eye, not filed on a guess. */
const HARD_TO_READ = 55;
const hardToRead = (p: Page) => p.kind === 'content' && p.thumb && p.confidence != null && p.confidence < HARD_TO_READ;

/** One page, small. With `width`, large enough to read (drawn from the scan itself). Pressing it opens the page,
 *  except in a finished scan (`flat`), whose pages can no longer be opened one by one. */
function Thumb({ batchId, page, children, width, flat }: { batchId: number; page: Page; children?: ReactNode; width?: number; flat?: boolean }) {
  const picture = width ? <BigPage batchId={batchId} page={page} width={width} /> : page.thumb ? <img src={`/api/backscan/${batchId}/pages/${page.n}/thumb`} alt={`Page ${page.n}`} loading="lazy" /> : <span className="thumb-none">{page.words ? `Page ${page.n}` : 'No picture'}</span>;
  return (
    <figure className={`thumb k-${page.kind}`} style={width ? { width } : undefined}>
      {flat ? picture : <DocLink className="thumb-open" href={`/api/backscan/${batchId}/pages/${page.n}/pdf`} title="Open this page">{picture}</DocLink>}
      <figcaption>{page.sheet ? `Sheet ${page.sheet} ${page.side}` : `Page ${page.n}`}{page.separator_back && page.kind !== 'blank' ? ' · Back of a separator sheet' : SEP_LABEL[page.kind] ? ` · ${SEP_LABEL[page.kind]}` : ''}</figcaption>
      {page.separator_back && page.kind !== 'blank' && page.words > 0 && <span className="thumb-warn" title="The back of a separator sheet is left out, but text was read on this one. Check it.">Has text</span>}
      {hardToRead(page) && <span className="thumb-warn" title="The text on this page could not be read clearly. Check the picture, and open the PDF if it looks wrong.">Hard to read</span>}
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
  // The screen where a scan is split into documents by hand. It opens by itself on a scan that came with no
  // separator sheets (one long run of pages), until it has been saved or closed once.
  const [splitting, setSplitting] = useState<boolean | null>(null);
  const { busy, err, setErr, run } = useAction();
  const [asking, ask] = useAsk();
  if (!d.data || !pilots.data || !sections.data || !items.data) return <Loading error={d.error ?? pilots.error ?? sections.error ?? items.error} />;
  const { batch, pages, parts } = d.data;
  if (batch.duplex && !batch.duplex.confirmed && batch.state === 'ready') return <Pairing detail={d.data} onChanged={d.reload} flash={flash} setFlash={setFlash} />;
  const byN = new Map(pages.map((p) => [p.n, p]));
  // Pages are compared by their place in the paper, not their number in the scan (they differ for a two-pass scan).
  const posOf = (n: number) => byN.get(n)?.pos ?? n;
  const firstPos = (p: { pages: number[] }) => Math.min(...p.pages.map(posOf));
  const proposed = parts.filter((p) => p.state === 'proposed');
  const inPart = new Set(parts.flatMap((p) => p.pages));
  const leftOut = pages.filter((p) => (p.kind === 'blank' || p.kind === 'content') && !inPart.has(p.n));
  const separators = pages.filter((p) => p.kind === 'pilot' || p.kind === 'section' || p.kind === 'break');
  const canEdit = batch.state === 'ready';
  const noSheets = separators.length === 0 && parts.length === 1 && proposed.length === 1 && proposed[0].pages.length > 1;
  if (canEdit && (splitting ?? noSheets)) {
    return <BackscanSplit batch={batch} pages={pages} parts={parts} sections={sections.data}
      onSaved={(msg) => { setSplitting(false); setFlash(msg); d.reload(); window.scrollTo({ top: 0 }); }} onCancel={() => { setSplitting(false); window.scrollTo({ top: 0 }); }} />;
  }
  /** The section sheet this document's section came from: the last separator before its first page, if a section sheet. */
  const sheetFor = (p: Part) => {
    const before = separators.filter((x) => x.pos < firstPos(p)).pop();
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
    const at = posOf(n);
    x.forEach((p, i) => { if (firstPos(p) < at && (best < 0 || firstPos(p) > firstPos(x[best]))) best = i; });
    if (best >= 0) x[best].pages = [...x[best].pages, n].sort((a, b) => posOf(a) - posOf(b));
    else x.unshift({ pages: [n], pilotId: batch.pilot_id, sectionId: null });
    void save(x, `Page ${n} put back.`);
  };
  const setWho = (i: number, patch: Partial<Draft>) => { const x = draft(); x[i] = { ...x[i], ...patch }; void save(x, 'Saved.'); };
  async function skip(p: Part, yes: boolean) {
    // Skipping the last document finishes the scan: say so first, since its pages are then filed nowhere.
    if (yes && proposed.length === 1 && !(await ask({ title: 'Skip the last document?', text: 'This finishes the scan, and these pages are not filed. You can undo it for 7 days, then the upload is deleted.', action: 'Skip and finish' }))) return;
    const r = await run(() => api.post<{ batchDone: boolean }>(`/backscan/parts/${p.id}/skip`, { skip: yes }));
    if (r) { setFlash(r.batchDone ? 'Scan finished.' : yes ? 'Skipped.' : 'Back in the list to file.'); d.reload(); }
  }
  async function discard() {
    if (!(await ask({ title: 'Delete this scan?', text: `${batch.filename}. Nothing from it has been filed.`, action: 'Delete scan' }))) return;
    const ok = await run(() => api.del(`/backscan/${id}`));
    if (ok) navigate('/backscan');
  }

  const finished = parts.length - proposed.length;
  return (
    <div className="ap bs">
      {asking}
      <Toast msg={flash} onClose={() => setFlash(null)} err={err} onErrClose={() => setErr(null)} />
      <ScanHead title={batch.filename} sub={<>{batch.pages} pages{batch.pilot ? ` · ${batch.pilot}` : ''}{batch.state !== 'ready' && ` · ${stateText(batch)}`}</>}>
        {canEdit && !parts.some((p) => p.state === 'filed') && <button className="btn danger" disabled={busy} onClick={discard}>Delete scan</button>}
        {canEdit && batch.duplex && !parts.some((p) => p.state !== 'proposed') && <button className="btn" disabled={busy} onClick={async () => { const ok = await run(() => api.put(`/backscan/${id}/pairing`, { confirmed: false })); if (ok) d.reload(); }}>Check fronts and backs</button>}
        {canEdit && proposed.length > 0 && <button className="btn" disabled={busy} onClick={() => setSplitting(true)}>Split pages</button>}
      </ScanHead>
      {canEdit && parts.length > 0 && (
        <div className="bs-progress">
          <b>{proposed.length} document{proposed.length === 1 ? '' : 's'} to file</b>{finished > 0 && <span className="muted small">{finished} done</span>}
          <i className="bs-bar set"><i style={{ width: `${(100 * finished) / parts.length}%` }} /></i>
        </div>
      )}
      <section aria-label="Documents to file" className="bs-docs">
        {proposed.map((p, i) => (
          // Keyed by its pages (see below).
          <Fragment key={p.pages.join(',')}>
          {(i === 0 || proposed[i - 1].section_id !== p.section_id || proposed[i - 1].pilot_id !== p.pilot_id) && (
            /* The section sheets sort the scan: every document after one is in that section until the next sheet. */
            <h2 className="section-group" aria-label={`Section group: ${p.section ?? 'No section sheet'}`}>
              {p.section ? <>Section {p.section}</> : 'No section sheet'}
              <span className="small muted">
                {p.pilot ?? 'Pilot not known'}{sheetFor(p) ? ` · section sheet on page ${sheetFor(p)!.n}` : p.section ? ' · chosen by hand' : ''}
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
              if (r) { setFlash(`Filed${r.status === 'pending' ? ', waiting for approval' : ''}.${r.batchDone ? ' Scan finished.' : ''}`); d.reload(); }
            }} />
          </Fragment>
        ))}
      </section>
      {leftOut.length > 0 && (
        <section className="card col">
          <h2>Left out ({leftOut.length})</h2>
          <div className="thumbs">{leftOut.map((pg) => (
            <Thumb key={pg.n} batchId={id} page={pg} flat={!canEdit}>{canEdit && <button className="btn small" disabled={busy} onClick={() => putBack(pg.n)}>Put back</button>}</Thumb>
          ))}</div>
        </section>
      )}
      {parts.some((p) => p.state !== 'proposed') && (
        <section className="card col">
          <h2>Done ({finished})</h2>
          <table className="list bs-table" aria-label="Filed and skipped">
            <thead><tr><th>Pages</th><th>Pilot</th><th>Section</th><th>Result</th><th /></tr></thead>
            <tbody>{parts.filter((p) => p.state !== 'proposed').map((p) => (
              <tr key={p.id}>
                <td><b>{p.pages.length === 1 ? 'Page' : 'Pages'} {p.pages.join(', ')}</b></td><td>{p.pilot ?? '—'}</td><td>{p.section ?? '—'}</td>
                <td><span className={`bs-state ${p.state === 'filed' ? 's-done' : ''}`}>{p.state === 'filed' ? 'Filed' : 'Skipped'}</span></td>
                <td className="bs-go">{p.state === 'filed' && p.document_id ? <DocLink className="btn small" href={`/api/documents/${p.document_id}`}>Open</DocLink>
                  : p.state === 'skipped' && (canEdit || batch.kept_until) ? <button className="btn small" disabled={busy} onClick={() => skip(p, false)}>Undo skip</button> : null}</td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      )}
      {separators.length > 0 && <details className="bs-seps"><summary>Separator sheets ({separators.length})</summary><div className="thumbs">{separators.map((pg) => <Thumb key={pg.n} batchId={id} page={pg} flat={!canEdit} />)}</div></details>}
    </div>
  );
}

/** The top of a scan's own page: the way back, its name, and what can be done with the whole scan. */
function ScanHead({ title, sub, children }: { title: string; sub: ReactNode; children?: ReactNode }) {
  return (
    <header className="bs-head">
      <div><a className="small" href="/backscan" onClick={(e) => { e.preventDefault(); navigate('/backscan'); }}>‹ All scans</a><h1>{title}</h1><div className="muted small">{sub}</div></div>
      <div className="row bs-head-do">{children}</div>
    </header>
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
    <article className="card bs-part" aria-label={`Document ${props.index + 1}`}>
      <header><span className="bs-num">{props.index + 1}</span><h2>{title}</h2><span className="small muted">{p.pages.length} page{p.pages.length === 1 ? '' : 's'}</span></header>
      <div className="bs-part-pages">
        <div className="thumbs">
          {p.pages.map((n, k) => {
            const pg = props.byN.get(n) ?? { n, kind: 'content', pilot_id: null, section_id: null, words: 0, thumb: false, pos: n } as Page;
            return (
              <Thumb key={n} batchId={props.batchId} page={pg} width={p.pages.length === 1 ? 340 : 230}>
                <div className="thumb-do">
                  {k > 0 && <button className="btn small" disabled={busy} onClick={() => props.onSplit(k)} title="Start a new document at this page">Split here</button>}
                  <button className="btn small" disabled={busy} onClick={() => props.onLeave(n)}>Leave out</button>
                </div>
              </Thumb>
            );
          })}
        </div>
        <div className="row bs-part-links">
          <DocLink className="btn link small" href={`/api/backscan/parts/${p.id}/pdf`}>Open as PDF</DocLink>
          {!props.last && <button className="btn link small" disabled={busy} onClick={props.onJoin}>Join with the next document</button>}
        </div>
      </div>
      <div className="bs-form">
        <label className="field"><span>Pilot{pilotSuggested && <Suggested />}</span>
          <select className={pilotSuggested ? 'suggested' : undefined} value={pilotVal} disabled={busy} onChange={(e) => { setPilotSel(e.target.value); props.onWho({ pilotId: e.target.value ? Number(e.target.value) : null }); }} aria-label="Pilot">
            <option value="">Choose…</option>
            {props.pilots.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </label>
        <label className="field"><span>Training item{itemSuggested && <Suggested guess={!s!.item!.sure} />}</span>
          <select className={itemSuggested ? (s!.item!.sure ? 'suggested' : 'suggested guess') : undefined} value={itemId} disabled={busy} onChange={(e) => setItemId(e.target.value)} aria-label="Training item">
            <option value="">None, document only</option>
            {bySection.map((g) => <optgroup key={g.sec.id} label={`${g.sec.num} ${g.sec.name}`}>{g.items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>)}
          </select>
          {s?.item && !itemSuggested && itemId !== String(s.item.id) && <span className="hint">Looks like {s.item.name}{s.otherSection ? ', which is kept in another section' : ''}</span>}
          {itemSuggested && s!.item!.noLongerRequired && <span className="hint">No longer required for this pilot. It files as history.</span>}
        </label>
        {item ? (
          <div className="field"><span>Section</span>
            <div className="bs-fixed">{itemSection ? `${itemSection.num} ${itemSection.name}` : '—'}</div>
            {p.section_id != null && item.section_id !== p.section_id && <span className="small warn-text" role="alert">The section sheet says {p.section}. To file it there, set the training item to None.</span>}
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
          {completedSuggested && <span className="hint">“{s!.issued!.line}”</span>}
          {completedOn > todayIso() && <span className="small" style={{ color: 'var(--bad)' }} role="alert">This date is in the future.</span>}</label>}
        {item && item.rule === 'document' && <label className="field"><span>Expiry on the document{expiresSuggested && <Suggested />}</span><input className={expiresSuggested ? 'suggested' : undefined} type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} />{expiresSuggested && <span className="hint">“{s!.expiry!.line}”</span>}</label>}
      <footer>
        {!pilotVal && <span className="small warn-text">Choose the pilot first</span>}
        <button className="btn" disabled={busy} onClick={props.onSkip}>Skip</button>
        <button className="btn primary" disabled={busy || !pilotVal} onClick={() => props.onFile({ pilotId: Number(pilotVal), sectionId: item ? null : sectionVal ? Number(sectionVal) : null, itemId: item ? item.id : null, completedOn: item ? completedOn || null : null, expiresOn: item && item.rule === 'document' ? expiresOn || null : null })}>File in the binder</button>
      </footer>
      </div>
    </article>
  );
}

/** Beside a box filled in from what was read on the page, until it is changed. */
function Suggested({ guess }: { guess?: boolean }) {
  return <span className={`suggested-tag${guess ? ' guess' : ''}`} title={guess ? 'A guess from one word on the page. Check it before filing.' : 'Read from the document. Check it against the paper.'}>{guess ? 'Guess' : 'Suggested'}</span>;
}

/** A two-pass double-sided scan, before it is split: each sheet of paper with its front and back, to check the
 *  pairing (and which way round the backs are) against the paper. Nothing is split until it is confirmed. */
function Pairing({ detail, onChanged, flash, setFlash }: { detail: Detail; onChanged: () => void; flash: string | null; setFlash: (m: string | null) => void }) {
  const { batch, pages } = detail;
  const d = batch.duplex!;
  const sheets = detail.sheets ?? [];
  const byN = new Map(pages.map((p) => [p.n, p]));
  const total = batch.pages ?? pages.length;
  const F = d.fronts ?? Math.ceil(total / 2);
  const B = total - F;
  const [frontsInput, setFrontsInput] = useState(String(F));
  const { busy, err, setErr, run } = useAction();
  const [asking, ask] = useAsk();
  const save = async (body: object, msg?: string) => { const ok = await run(() => api.put(`/backscan/${batch.id}/pairing`, body)); if (ok) { if (msg) setFlash(msg); onChanged(); } return ok; };
  const isSep = (p?: Page) => !!p && (p.kind === 'pilot' || p.kind === 'section' || p.kind === 'break');
  // Signs that a pair is wrong: a separator sheet's back with something on it, or a back that is itself a separator.
  const trouble = sheets.filter((s) => {
    const f = s.front != null ? byN.get(s.front) : undefined, b = s.back != null ? byN.get(s.back) : undefined;
    return isSep(b) || (isSep(f) && b && b.kind !== 'blank');
  }).map((s) => s.sheet);
  const dropped = pages.filter((p) => p.side === 'back' && (p.kind === 'blank' || p.separator_back)).length;
  async function discard() {
    if (!(await ask({ title: 'Delete this scan?', text: `${batch.filename}. Nothing from it has been filed.`, action: 'Delete scan' }))) return;
    const ok = await run(() => api.del(`/backscan/${batch.id}`));
    if (ok) navigate('/backscan');
  }
  return (
    <div className="ap bs">
      {asking}
      <Toast msg={flash} onClose={() => setFlash(null)} err={err} onErrClose={() => setErr(null)} />
      <ScanHead title={batch.filename} sub={<>{total} pages, fronts and backs scanned separately{batch.pilot ? ` · ${batch.pilot}` : ''}</>}>
        <button className="btn danger" disabled={busy} onClick={discard}>Delete scan</button>
        <button className="btn primary" disabled={busy} onClick={() => void save({ confirmed: true }, 'Pairs confirmed.')}>Pairs are right</button>
      </ScanHead>
      <section className="card col" aria-label="Pairing">
        <h2 style={{ margin: 0 }}>Check the fronts and backs<Help>Each box is one sheet of paper. Faded backs are blank or behind a separator sheet, and are left out.</Help></h2>
        <div className="small muted">{F} front{F === 1 ? '' : 's'}, {B} back{B === 1 ? '' : 's'}, {dropped} left out</div>
        {F !== B && (
          <div className="flash warn" role="alert">
            <span><b>{F} fronts but {B} backs.</b> A sheet was missed or two went through together. Scan both passes again, unless every pair below matches the paper.</span>
          </div>
        )}
        {trouble.length > 0 && F === B && (
          <div className="flash warn" role="alert">Sheet{trouble.length === 1 ? '' : 's'} {trouble.slice(0, 8).join(', ')}{trouble.length > 8 ? '…' : ''} may be paired wrong: the back of a separator sheet should be blank. Try the other order.</div>
        )}
        <fieldset className="sides" aria-label="Order of the backs">
          <legend className="small"><b>The backs were scanned…</b></legend>
          <label className="check small"><input type="radio" name="backs" checked={d.backs === 'reversed'} disabled={busy} onChange={() => void save({ backs: 'reversed' })} />
            <span>Last sheet first (stack turned over)</span></label>
          <label className="check small"><input type="radio" name="backs" checked={d.backs === 'in_order'} disabled={busy} onChange={() => void save({ backs: 'in_order' })} />
            <span>First sheet first</span></label>
        </fieldset>
        {d.combined && (
          <div className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <label className="field" style={{ margin: 0 }}><span>Number of fronts</span>
              <input type="number" min={1} max={total - 1} value={frontsInput} onChange={(e) => setFrontsInput(e.target.value)} style={{ width: 120 }} /></label>
            <button className="btn" disabled={busy || Number(frontsInput) === F || !(Number(frontsInput) >= 1 && Number(frontsInput) < total)} onClick={() => void save({ fronts: Number(frontsInput) }, 'Saved where the backs start.')}>Save</button>
            <span className="tiny muted">Backs start at page {F + 1}</span>
          </div>
        )}
      </section>
      <section className="card" aria-label="Sheets">
        <div className="pairs">
          {sheets.map((s) => {
            const f = s.front != null ? byN.get(s.front) : undefined, b = s.back != null ? byN.get(s.back) : undefined;
            const bad = trouble.includes(s.sheet);
            return (
              <div key={s.sheet} className={`pair${bad ? ' bad' : ''}`} aria-label={`Sheet ${s.sheet}`}>
                <div className="pair-n">Sheet {s.sheet}{bad && <div className="tiny warn-text">Check</div>}</div>
                {f ? <Thumb batchId={batch.id} page={f} /> : <div className="pair-missing small muted">No front</div>}
                {b ? <div className={b.kind === 'blank' || b.separator_back ? 'faded' : undefined}><Thumb batchId={batch.id} page={b} /></div> : <div className="pair-missing small muted">No back</div>}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
