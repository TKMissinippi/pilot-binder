// The document viewer: a full-screen panel inside the app with a Close button, used for every "View", "Open" and
// audit-pack link on an iPad or phone. Opening a file the usual way (a new tab) is fine in a browser, but in the
// app added to the home screen it takes over the whole window: a PDF has no back button there and the only way
// out was to close the app. Shared by the admin app and the pilots' phone app (pilot/ imports this file).
import { useEffect, useRef, useState, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { openPdf } from './pdf';
import './doc-viewer.css';

interface Shown { url: string; title?: string }
let show: ((d: Shown | null) => void) | null = null;

/** Opens a document from this site in the viewer. */
export function openDocument(url: string, title?: string) {
  if (show) show({ url, title });
  else window.open(url, '_blank', 'noopener');
}

/** The app added to the home screen (iPad, iPhone, Android), or a touch screen: where a new tab is a trap or clumsy. */
export function viewerHere() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true
    || window.matchMedia('(pointer: coarse)').matches;
}

/** A link to a document. On an iPad or phone it opens in the viewer; with a mouse it opens a new tab as before (or
 *  downloads, for `download` links). Ctrl/Cmd-click and the long-press menu still work as for any link. */
export function DocLink({ href, title, download, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; title?: string; download?: boolean; children: ReactNode }) {
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    rest.onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !viewerHere()) return;
    e.preventDefault();
    openDocument(href, typeof children === 'string' ? children : undefined);
  };
  return download
    ? <a {...rest} href={href} title={title} download onClick={click}>{children}</a>
    : <a {...rest} href={href} title={title} target="_blank" rel="noopener" onClick={click}>{children}</a>;
}

/** Mounted once near the top of each app. */
export function DocViewerHost() {
  const [doc, setDoc] = useState<Shown | null>(null);
  useEffect(() => { show = setDoc; return () => { show = null; }; }, []);
  if (!doc) return null;
  return <DocViewer key={doc.url} url={doc.url} title={doc.title} onClose={() => setDoc(null)} />;
}

type Loaded = { kind: 'pdf'; pdf: PDFDocumentProxy; file: File } | { kind: 'image'; src: string; file: File } | { kind: 'other'; file: File };

function fileName(res: Response, fallback: string) {
  const cd = res.headers.get('content-disposition') ?? '';
  const exact = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  if (exact) try { return decodeURIComponent(exact[1]); } catch { /* fall through */ }
  return /filename="([^"]+)"/i.exec(cd)?.[1] ?? fallback;
}

export function DocViewer({ url, title, onClose }: { url: string; title?: string; onClose: () => void }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    let objectUrl: string | null = null;
    (async () => {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(res.status === 403 ? 'You may not open this document.' : res.status === 404 ? 'This document is no longer there.' : `The document could not be opened (${res.status}).`);
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
      const blob = await res.blob();
      const file = new File([blob], fileName(res, title || 'document'), { type: type || blob.type });
      if (!live) return;
      if (type === 'application/pdf') setLoaded({ kind: 'pdf', pdf: await openPdf(await blob.arrayBuffer()), file });
      else if (type.startsWith('image/')) { objectUrl = URL.createObjectURL(blob); setLoaded({ kind: 'image', src: objectUrl, file }); }
      else setLoaded({ kind: 'other', file });
    })().catch((e) => { if (live) setError((e as Error).message || 'The document could not be opened.'); });
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [url, title]);

  // Escape closes; the page behind does not scroll while the viewer is open.
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    const was = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeBtn.current?.focus();
    return () => { window.removeEventListener('keydown', key); document.body.style.overflow = was; };
  }, [onClose]);
  useEffect(() => () => { if (loaded?.kind === 'pdf') void loaded.pdf.loadingTask.destroy(); }, [loaded]);

  // On an iPad or phone: the share sheet (Save to Files, Mail, Print, AirDrop). Elsewhere: an ordinary download.
  async function save() {
    if (!loaded) return;
    const f = loaded.file;
    setNote(null);
    if (navigator.canShare?.({ files: [f] })) {
      try { await navigator.share({ files: [f], title: f.name }); return; }
      catch (e) { if ((e as Error).name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    setNote('Saved to your downloads.');
  }

  const name = loaded?.file.name ?? title ?? 'Document';
  return (
    <div className="docv" role="dialog" aria-modal="true" aria-label={name}>
      <div className="docv-bar">
        <button ref={closeBtn} className="docv-close" onClick={onClose} data-testid="doc-close">‹ Close</button>
        <div className="docv-title" title={name}>{name}{loaded?.kind === 'pdf' && <span className="docv-pages"> · {loaded.pdf.numPages} page{loaded.pdf.numPages === 1 ? '' : 's'}</span>}</div>
        <button className="docv-save" onClick={save} disabled={!loaded}>Save or share</button>
      </div>
      {note && <div className="docv-note" role="status">{note}</div>}
      <div className="docv-body" data-testid="doc-viewer">
        {error ? <div className="docv-msg">{error}</div>
          : !loaded ? <div className="docv-msg">Opening…</div>
          : loaded.kind === 'image' ? <img className="docv-img" src={loaded.src} alt={name} />
          : loaded.kind === 'pdf' ? <PdfPages pdf={loaded.pdf} name={name} />
          : <div className="docv-msg">This kind of file can't be shown here. Use Save or share to open it in another app.</div>}
      </div>
    </div>
  );
}

/** Every page, one under the other, fitted to the width. Pages are drawn as they come near the screen, so a long
 *  audit pack opens at once. */
export function PdfPages({ pdf, name }: { pdf: PDFDocumentProxy; name: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => setWidth((w) => (Math.abs(w - el.clientWidth) < 2 ? w : el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={box} className="docv-pdf">
      {width > 0 && Array.from({ length: pdf.numPages }, (_, i) => <PdfPage key={i} pdf={pdf} n={i + 1} width={width} name={name} />)}
    </div>
  );
}

function PdfPage({ pdf, n, width, name }: { pdf: PDFDocumentProxy; n: number; width: number; name: string }) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(1.294); // letter, until the page says otherwise
  const [near, setNear] = useState(n <= 2);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    if (near) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) setNear(true); }, { rootMargin: '1200px 0px' });
    io.observe(wrap.current!);
    return () => io.disconnect();
  }, [near]);
  useEffect(() => {
    if (!near) return;
    let live = true;
    let task: { cancel: () => void; promise: Promise<void> } | null = null;
    (async () => {
      const page = await pdf.getPage(n);
      if (!live) return;
      const base = page.getViewport({ scale: 1 });
      setRatio(base.height / base.width);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = Math.min(width, 1100);
      const vp = page.getViewport({ scale: (cssW / base.width) * dpr });
      const c = canvas.current!;
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      task = page.render({ canvas: c, viewport: vp } as any);
      await task!.promise;
      if (live) setState('ready');
    })().catch((e) => { if (live && e?.name !== 'RenderingCancelledException') setState('error'); });
    return () => { live = false; task?.cancel(); };
  }, [pdf, n, width, near]);
  const cssW = Math.min(width, 1100);
  return (
    <div ref={wrap} className="docv-page" style={{ width: cssW, height: Math.round(cssW * ratio) }}>
      <canvas ref={canvas} role="img" aria-label={`${name}, page ${n}`} style={{ visibility: state === 'ready' ? 'visible' : 'hidden' }} />
      {state === 'error' && <div className="docv-msg">Page {n} could not be shown.</div>}
    </div>
  );
}
