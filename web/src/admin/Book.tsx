// The flip-through view: a pilot's binder laid out like the paper one. A cover, a divider for each section with
// its items and their dates, then each item's documents (the current version first, older ones behind it), and
// a "not on file" page where there is nothing. PDFs are drawn in the browser with pdf.js, a page at a time, and
// only the documents near the page being read are fetched. Turn pages with the arrow keys, a swipe, the page
// edges or the buttons; the tabs down the right jump to a section.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, type Status } from '../api';
import { fmt, daysText, Loading, StatusBadge, STATUS_LABEL } from '../ui';
import type { PDFDocumentProxy } from 'pdfjs-dist';

interface BookDoc { id: number; filename: string; mime: string; pages: number | null; version?: number; completedOn?: string | null; expiresOn?: string | null; current?: boolean; paper?: boolean; uploadedAt?: string; section?: string | null }
interface BookItem { itemId: number; name: string; why: string; essential: boolean; status: Status; daysLeft: number | null; pending: number; completedOn: string | null; expiresOn: string | null; version: number | null; documents: BookDoc[] }
interface BookSection { key: string; num: string; name: string; items: BookItem[] }
export interface Book {
  id: number; name: string; status: 'active' | 'offboarded'; licenceType: string; onboardedAt: string | null; offboardedAt: string | null;
  base: string | null; fleets: string[]; positions: string[]; tags: { id: number; name: string; color: string | null }[];
  overall: Status; counts: Partial<Record<Status, number>>; sections: BookSection[]; other: BookDoc[]; documents: number;
}

type Sheet =
  | { key: string; kind: 'cover'; tab: null }
  | { key: string; kind: 'divider'; tab: string; sec: BookSection | null }
  | { key: string; kind: 'missing'; tab: string; sec: BookSection; item: BookItem }
  | { key: string; kind: 'page'; tab: string; sec: BookSection | null; item: BookItem | null; doc: BookDoc; n: number; of: number | null };

const RED: Status[] = ['expired', 'missing'];
const AMBER: Status[] = ['due30', 'due60', 'due90', 'pending', 'confirm'];
const dotFor = (items: BookItem[]) => (items.some((i) => RED.includes(i.status)) ? 'red' : items.some((i) => AMBER.includes(i.status)) ? 'amber' : null);
const isPdf = (d: BookDoc) => d.mime === 'application/pdf';
const isImage = (d: BookDoc) => d.mime.startsWith('image/');
const docUrl = (id: number, book = true) => `/api/documents/${id}${book ? '?via=book' : ''}`;

let pdfjsP: Promise<typeof import('pdfjs-dist')> | null = null;
/** pdf.js, loaded the first time the view is opened (it is large), with its worker and run-time files from this site. */
function pdfjs() {
  return (pdfjsP ??= Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]).then(([lib, worker]) => {
    lib.GlobalWorkerOptions.workerSrc = worker.default;
    return lib;
  }));
}

/** Fetches each document once, as the view comes near it, and keeps it until the view closes. */
function useDocs() {
  const loaded = useRef(new Map<number, Promise<PDFDocumentProxy>>());
  const [counts, setCounts] = useState<Record<number, number | 'error'>>({});
  const load = useCallback((id: number) => {
    let p = loaded.current.get(id);
    if (!p) {
      p = (async () => {
        const res = await fetch(docUrl(id), { credentials: 'same-origin' });
        if (!res.ok) throw new Error(res.status === 403 ? 'You may not open this document.' : `The document could not be fetched (${res.status}).`);
        const data = new Uint8Array(await res.arrayBuffer());
        const lib = await pdfjs();
        const doc = await lib.getDocument({ data, wasmUrl: '/pdfjs/wasm/', standardFontDataUrl: '/pdfjs/standard_fonts/', cMapUrl: '/pdfjs/cmaps/', iccUrl: '/pdfjs/iccs/', isEvalSupported: false, enableScripting: false } as any).promise;
        return doc;
      })();
      loaded.current.set(id, p);
      p.then((d) => setCounts((c) => ({ ...c, [id]: d.numPages })), () => setCounts((c) => ({ ...c, [id]: 'error' })));
    }
    return p;
  }, []);
  useEffect(() => () => { for (const p of loaded.current.values()) p.then((d) => d.loadingTask.destroy(), () => {}); }, []);
  return { load, counts };
}

function buildSheets(b: Book, counts: Record<number, number | 'error'>): Sheet[] {
  const out: Sheet[] = [{ key: 'cover', kind: 'cover', tab: null }];
  const pages = (d: BookDoc, tab: string, sec: BookSection | null, item: BookItem | null) => {
    const c = counts[d.id];
    const of = typeof c === 'number' ? c : c === 'error' || !isPdf(d) ? 1 : d.pages;
    for (let n = 1; n <= (of ?? 1); n++) out.push({ key: `doc:${d.id}:${n}`, kind: 'page', tab, sec, item, doc: d, n, of: c === 'error' ? null : of });
  };
  for (const s of b.sections) {
    out.push({ key: `div:${s.key}`, kind: 'divider', tab: s.key, sec: s });
    for (const i of s.items) {
      if (i.documents.length) for (const d of i.documents) pages(d, s.key, s, i);
      else out.push({ key: `missing:${i.itemId}`, kind: 'missing', tab: s.key, sec: s, item: i });
    }
  }
  if (b.other.length) {
    out.push({ key: 'div:other', kind: 'divider', tab: 'other', sec: null });
    for (const d of b.other) pages(d, 'other', null, null);
  }
  return out;
}

const WIDE = '(min-width: 1100px) and (orientation: landscape)';
function useWide() {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  useEffect(() => {
    const m = window.matchMedia(WIDE);
    const f = () => setWide(m.matches);
    m.addEventListener('change', f);
    return () => m.removeEventListener('change', f);
  }, []);
  return wide;
}

export function BookView({ pilotId }: { pilotId: number }) {
  const b = useBook(pilotId);
  if (!b.data) return <Loading error={b.error} />;
  return <Flip book={b.data} />;
}
// The book is read once per opening: each opening is one entry in the audit log.
function useBook(pilotId: number) {
  const [s, set] = useState<{ data: Book | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    let live = true;
    api.get<Book>(`/pilots/${pilotId}/book`).then((data) => live && set({ data, error: null }), (e) => live && set({ data: null, error: e.message }));
    return () => { live = false; };
  }, [pilotId]);
  return s;
}

function Flip({ book }: { book: Book }) {
  const { load, counts } = useDocs();
  const sheets = useMemo(() => buildSheets(book, counts), [book, counts]);
  const wide = useWide();
  const step = wide ? 2 : 1;
  const [atKey, setAtKey] = useState('cover');
  const [dir, setDir] = useState<'next' | 'prev' | null>(null);
  const at = Math.max(0, sheets.findIndex((s) => s.key === atKey));
  const shown = sheets.slice(at, at + step);
  const go = useCallback((i: number, d?: 'next' | 'prev') => {
    const to = Math.min(Math.max(0, i), sheets.length - 1);
    if (to === at) return;
    setDir(d ?? (to > at ? 'next' : 'prev'));
    setAtKey(sheets[to].key);
  }, [sheets, at]);
  const next = useCallback(() => go(at + step, 'next'), [go, at, step]);
  const prev = useCallback(() => go(at - step, 'prev'), [go, at, step]);

  // Fetch the documents on and near the open pages, so turning the page is quick.
  useEffect(() => {
    for (const s of sheets.slice(Math.max(0, at - step), at + step * 3)) if (s.kind === 'page' && isPdf(s.doc)) load(s.doc.id).catch(() => {});
  }, [sheets, at, step, load]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, [role=dialog]') || e.altKey || e.ctrlKey || e.metaKey) return;
      if (['ArrowRight', 'ArrowDown', 'PageDown'].includes(e.key)) { e.preventDefault(); next(); }
      else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(e.key)) { e.preventDefault(); prev(); }
      else if (e.key === 'Home') { e.preventDefault(); go(0, 'prev'); }
      else if (e.key === 'End') { e.preventDefault(); go(sheets.length - 1, 'next'); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [next, prev, go, sheets.length]);

  const swipe = useRef<{ x: number; y: number } | null>(null);
  const tabs = useMemo(() => [
    ...book.sections.map((s) => ({ key: s.key, label: s.num || 'Arch.', title: `${s.num} ${s.name}`.trim(), dot: s.key === 'archive' ? null : dotFor(s.items) })),
    ...(book.other.length ? [{ key: 'other', label: 'Other', title: 'Other documents', dot: null }] : []),
  ], [book]);
  const curTab = shown[0]?.tab ?? null;
  const jump = (tab: string) => go(sheets.findIndex((s) => s.kind === 'divider' && s.tab === tab));
  const jumpItem = (itemId: number) => go(sheets.findIndex((s) => (s.kind === 'page' || s.kind === 'missing') && s.item?.itemId === itemId));
  const openDoc = shown.find((s): s is Extract<Sheet, { kind: 'page' }> => s.kind === 'page')?.doc;

  return (
    <section className="book" aria-label={`Binder of ${book.name}, flip-through view`}>
      <div className="book-bar row between">
        <div className="row" style={{ gap: 8 }}>
          <button className="btn small" onClick={prev} disabled={at === 0}>‹ Previous</button>
          <button className="btn small" onClick={next} disabled={at + step >= sheets.length}>Next ›</button>
          <span className="small muted" aria-live="polite">Page {at + 1}{shown.length > 1 ? `–${at + shown.length}` : ''} of {sheets.length}</span>
        </div>
        <div className="row" style={{ gap: 8 }}>
          {openDoc && <a className="btn small" href={docUrl(openDoc.id, false)} target="_blank" rel="noopener">Open this document on its own</a>}
          <span className="tiny muted">Arrow keys, swipe or the page edges turn the pages</span>
        </div>
      </div>
      <div className="book-body">
        <div className="book-desk"
          onPointerDown={(e) => { swipe.current = { x: e.clientX, y: e.clientY }; }}
          onPointerUp={(e) => {
            const s = swipe.current; swipe.current = null;
            if (!s) return;
            const dx = e.clientX - s.x, dy = e.clientY - s.y;
            if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) (dx < 0 ? next : prev)();
          }}>
          <div key={atKey + step} className={`book-spread ${wide ? 'two' : 'one'} ${dir ? `turn-${dir}` : ''}`}>
            {shown.map((s) => <Leaf key={s.key} s={s} book={book} load={load} onItem={jumpItem} />)}
            {wide && shown.length === 1 && <div className="leaf leaf-end" aria-hidden />}
          </div>
          <button className="book-edge left" aria-label="Previous page" onClick={prev} disabled={at === 0}>‹</button>
          <button className="book-edge right" aria-label="Next page" onClick={next} disabled={at + step >= sheets.length}>›</button>
        </div>
        <nav className="book-tabs" aria-label="Sections">
          <button className={`book-tab ${curTab === null ? 'on' : ''}`} aria-current={curTab === null ? 'true' : undefined} onClick={() => go(0)} title="Cover">Cover</button>
          {tabs.map((t) => (
            <button key={t.key} className={`book-tab ${curTab === t.key ? 'on' : ''}`} aria-current={curTab === t.key ? 'true' : undefined} onClick={() => jump(t.key)} title={t.title}>
              {t.label}{t.dot && <i className={`dot ${t.dot}`} aria-label={t.dot === 'red' ? 'has expired or missing items' : 'has items coming due'} />}
            </button>
          ))}
        </nav>
      </div>
    </section>
  );
}

function Leaf({ s, book, load, onItem }: { s: Sheet; book: Book; load: (id: number) => Promise<PDFDocumentProxy>; onItem: (itemId: number) => void }) {
  if (s.kind === 'cover') return <Cover book={book} />;
  if (s.kind === 'divider') return <Divider sec={s.sec} book={book} onItem={onItem} />;
  if (s.kind === 'missing') return <Missing item={s.item} sec={s.sec} name={book.name} />;
  return (
    <article className="leaf doc" aria-label={`${s.item?.name ?? s.doc.filename}, page ${s.n}${s.of ? ` of ${s.of}` : ''}`}>
      <header className="leaf-head">
        <div className="grow">
          <b>{s.item ? s.item.name : s.doc.filename}</b>
          <div className="tiny muted">{caption(s)}</div>
        </div>
        {s.item && (s.doc.current ? <StatusBadge s={s.item.status} /> : <span className="badge b-on_file">Older version</span>)}
      </header>
      <div className="leaf-paper">
        {isPdf(s.doc) ? <PdfPage load={load} doc={s.doc} n={s.n} />
          : isImage(s.doc) ? <img src={docUrl(s.doc.id)} alt={`${s.item?.name ?? s.doc.filename} (photo)`} />
          : <div className="leaf-note">This file ({s.doc.filename}) can't be shown as a page. <a href={docUrl(s.doc.id, false)} target="_blank" rel="noopener">Open it</a>.</div>}
      </div>
      <footer className="leaf-foot tiny muted"><span>{book.name}</span><span>{s.sec ? `${s.sec.num} ${s.sec.name}` : 'Other documents'}{s.of && s.of > 1 ? ` · page ${s.n} of ${s.of}` : ''}</span></footer>
    </article>
  );
}

function caption(s: Extract<Sheet, { kind: 'page' }>) {
  const d = s.doc;
  if (!s.item) return [d.section ?? 'No section', d.uploadedAt ? `filed ${fmt(d.uploadedAt.slice(0, 10))}` : '', d.filename].filter(Boolean).join(' · ');
  return [
    d.version ? `v${d.version}${d.current ? ', current' : ', replaced'}` : '',
    d.completedOn ? `done ${fmt(d.completedOn)}` : '',
    d.expiresOn ? `expires ${fmt(d.expiresOn)}` : 'no expiry',
    d.paper ? 'from the paper binder' : '',
  ].filter(Boolean).join(' · ');
}

/** One PDF page drawn to fit the paper, sharp on high-density screens; redrawn when the paper changes size. */
function PdfPage({ load, doc, n }: { load: (id: number) => Promise<PDFDocumentProxy>; doc: BookDoc; n: number }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | string>('loading');
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = box.current!;
    // clientWidth/Height: the layout size, not the size on screen while the page-turn animation tilts it.
    const ro = new ResizeObserver(() => { const r = { width: el.clientWidth, height: el.clientHeight }; setSize((s) => (s && Math.abs(s.w - r.width) < 2 && Math.abs(s.h - r.height) < 2 ? s : { w: r.width, h: r.height })); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (!size || size.w < 10 || size.h < 10) return;
    let live = true;
    let task: { cancel: () => void; promise: Promise<void> } | null = null;
    (async () => {
      const pdf = await load(doc.id);
      const page = await pdf.getPage(n);
      if (!live) return;
      const base = page.getViewport({ scale: 1 });
      const fit = Math.min(size.w / base.width, size.h / base.height);
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const vp = page.getViewport({ scale: fit * dpr });
      const c = canvas.current!;
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      c.style.width = `${Math.floor(vp.width / dpr)}px`; c.style.height = `${Math.floor(vp.height / dpr)}px`;
      task = page.render({ canvas: c, viewport: vp } as any);
      await task!.promise;
      if (live) setState('ready');
    })().catch((e) => { if (live && e?.name !== 'RenderingCancelledException') setState(e?.message || 'This page could not be shown.'); });
    return () => { live = false; task?.cancel(); };
  }, [load, doc.id, n, size]);
  return (
    <div ref={box} className="pdf-page" data-state={state === 'loading' || state === 'ready' ? state : 'error'}>
      <canvas ref={canvas} role="img" aria-label={`${doc.filename}, page ${n}`} style={{ visibility: state === 'ready' ? 'visible' : 'hidden' }} />
      {state === 'loading' && <div className="leaf-note muted">Opening the page…</div>}
      {state !== 'loading' && state !== 'ready' && <div className="leaf-note">{state} <a href={docUrl(doc.id, false)} target="_blank" rel="noopener">Open it on its own</a>.</div>}
    </div>
  );
}

const countLine = (c: Book['counts']) => (['expired', 'missing', 'due30', 'due60', 'due90', 'pending', 'confirm', 'current', 'on_file'] as Status[])
  .filter((s) => c[s]).map((s) => `${c[s]} ${STATUS_LABEL[s].toLowerCase()}`).join(' · ');

function Cover({ book }: { book: Book }) {
  return (
    <article className="leaf cover" aria-label="Cover">
      <div className="cover-band" />
      <div className="col" style={{ gap: 18, padding: '36px 40px' }}>
        <div className="tiny muted" style={{ letterSpacing: '.12em', textTransform: 'uppercase' }}>Pilot training binder</div>
        <h1 style={{ fontSize: 32 }}>{book.name}</h1>
        <dl className="cover-facts">
          <Fact k="Base">{book.base || <span className="muted">Not recorded</span>}</Fact>
          <Fact k="Licence">{book.licenceType}</Fact>
          <Fact k="Position">{book.positions.join(', ') || <span className="muted">None yet</span>}</Fact>
          <Fact k="Fleets">{book.fleets.join(', ') || <span className="muted">None</span>}</Fact>
          <Fact k={book.status === 'offboarded' ? 'Offboarded' : 'Onboarded'}>{fmt(book.status === 'offboarded' ? book.offboardedAt : book.onboardedAt)}</Fact>
          <Fact k="Documents">{book.documents}</Fact>
        </dl>
        <div className="chips">{book.tags.map((t) => <span key={t.id} className="tag"><i style={{ background: t.color ?? '#98A2B3' }} />{t.name}</span>)}</div>
        <div className="col" style={{ gap: 6 }}>
          <div><StatusBadge s={book.overall} label={book.overall === 'current' ? 'All current' : undefined} /></div>
          <div className="small">{countLine(book.counts) || 'No training assigned yet.'}</div>
        </div>
        {book.status === 'offboarded' && <div className="small muted">This binder is frozen and kept read-only for audits.</div>}
      </div>
    </article>
  );
}
const Fact = ({ k, children }: { k: string; children: ReactNode }) => <div><dt className="tiny muted">{k}</dt><dd>{children}</dd></div>;

function Divider({ sec, book, onItem }: { sec: BookSection | null; book: Book; onItem: (itemId: number) => void }) {
  if (!sec) return (
    <article className="leaf divider" aria-label="Other documents">
      <div className="divider-tab">Other</div>
      <h2 className="divider-title">Other documents</h2>
      <p className="small muted">Filed for {book.name} without a training record: letters, older paperwork and the like.</p>
      <ul className="small">{book.other.map((d) => <li key={d.id}>{d.filename}{d.section ? ` (${d.section})` : ''}</li>)}</ul>
    </article>
  );
  return (
    <article className="leaf divider" aria-label={`Section ${sec.num} ${sec.name}`}>
      <div className="divider-tab">{sec.num || 'Archive'}</div>
      <h2 className="divider-title">{sec.num ? `${sec.num}  ${sec.name}` : sec.name}</h2>
      <table className="list divider-list">
        <thead><tr><th>Item</th><th>Status</th><th>Expires</th></tr></thead>
        <tbody>{sec.items.map((i) => (
          <tr key={i.itemId} className="click" onClick={() => onItem(i.itemId)}>
            <td><button className="btn link" onClick={(e) => { e.stopPropagation(); onItem(i.itemId); }}>{i.name}</button>{!i.essential && <span className="tiny muted"> · not essential</span>}</td>
            <td><StatusBadge s={i.status} /></td>
            <td className="small">{i.expiresOn ? <>{fmt(i.expiresOn)}<div className="tiny muted">{daysText(i.daysLeft)}</div></> : <span className="muted">—</span>}</td>
          </tr>
        ))}</tbody>
      </table>
    </article>
  );
}

function Missing({ item, sec, name }: { item: BookItem; sec: BookSection; name: string }) {
  return (
    <article className="leaf missing" aria-label={`${item.name}: not on file`}>
      <header className="leaf-head"><div className="grow"><b>{item.name}</b><div className="tiny muted">{item.why}</div></div><StatusBadge s={item.status} /></header>
      <div className="leaf-paper empty">
        <div className="col" style={{ gap: 10, textAlign: 'center', maxWidth: 360 }}>
          <div className={`missing-title ${RED.includes(item.status) ? 'bad' : ''}`}>{item.completedOn || item.expiresOn ? 'No document on file' : 'Not on file'}</div>
          <div className="small">{item.completedOn || item.expiresOn
            ? <>Recorded as done {fmt(item.completedOn)}{item.expiresOn ? `, expires ${fmt(item.expiresOn)} (${daysText(item.daysLeft)})` : ''}, but no document was filed with it.</>
            : <>Nothing has been recorded for {item.name} yet.</>}</div>
          {item.pending > 0 && <div className="small">{item.pending} waiting for approval.</div>}
        </div>
      </div>
      <footer className="leaf-foot tiny muted"><span>{name}</span><span>{sec.num} {sec.name}</span></footer>
    </article>
  );
}
