// The Required reading reader, shared by the office app and the phone app (server/src/routes/reading.ts).
// - Pages come from the server one at a time as pictures, never the PDF: nothing to download, print or copy.
// - The page is covered whenever the app is not in front (switching apps, another window, a snipping tool taking
//   focus), and how long each page was on screen is sent as the reader leaves it.
// - "I have read and understood" stays locked until every page has been seen; signing is with a finger or a mouse.
import { useCallback, useEffect, useRef, useState } from 'react';
import './reader.css';

export interface ReaderApi { get: <T>(u: string) => Promise<T>; post: <T>(u: string, b?: unknown) => Promise<T> }
interface Meta {
  revisionId: number; docId: number; title: string; rev: string; note: string | null; pages: number; mode: 'sign' | 'read'; kind: 'sign' | 'reference';
  seen: number[]; seconds: number; lastPage: number | null; dueOn: string | null; statement: string; reader: string; preview: boolean;
}
export interface NextDoc { revisionId: number; title: string; rev: string }

const errText = (e: unknown) => (e as Error)?.message ?? String(e);

export function Reader({ api, revisionId, onClose, onSigned, onOpen }: {
  api: ReaderApi; revisionId: number; onClose: () => void;
  /** After signing: the next document still to read, if any. */
  onSigned?: (next: NextDoc | null) => void;
  /** Open another document (the "Next" button after signing). */
  onOpen?: (revisionId: number) => void;
}) {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [seen, setSeen] = useState<number[]>([]);
  const [picking, setPicking] = useState(false);
  const [hidden, setHidden] = useState(document.visibilityState !== 'visible');
  const [step, setStep] = useState<'read' | 'sign' | 'done'>('read');
  const [done, setDone] = useState<{ signedAt: string; statement: string; next: NextDoc | null } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [imgError, setImgError] = useState(false);
  const entered = useRef<{ page: number; at: number; acc: number } | null>(null);
  const hiddenRef = useRef(hidden);

  useEffect(() => {
    let live = true;
    api.get<Meta>(`/reading/rev/${revisionId}`).then((m) => {
      if (!live) return;
      setMeta(m); setSeen(m.seen);
      // Opens where they left off: the page they were last on, or else the first page not yet seen.
      const first = Array.from({ length: m.pages }, (_, i) => i + 1).find((n) => !m.seen.includes(n));
      setPage(m.lastPage && m.lastPage <= m.pages ? m.lastPage : first ?? 1);
    }, (e) => live && setError(errText(e)));
    return () => { live = false; };
  }, [api, revisionId]);


  /** Sends how long the current page was on screen (time while covered does not count). */
  const flush = useCallback(() => {
    const e = entered.current;
    if (!e || !meta) return;
    const secs = Math.round((e.acc + (document.visibilityState === 'visible' && !hiddenRef.current ? Date.now() - e.at : 0)) / 1000);
    entered.current = { page: e.page, at: Date.now(), acc: 0 };
    if (secs <= 0) return;
    api.post<{ seen: number[] }>(`/reading/rev/${revisionId}/view`, { page: e.page, seconds: Math.min(secs, 3600) })
      .then((r) => setSeen(r.seen), () => { /* counted next time */ });
  }, [api, revisionId, meta]);

  // Entering a page starts its clock; leaving it (another page, closing) sends the time.
  useEffect(() => {
    if (!meta || step !== 'read') return;
    entered.current = { page, at: Date.now(), acc: 0 };
    setLoaded(false); setImgError(false);
    // The next page is fetched ahead so turning is quick (fetching it counts nothing: only time on screen does).
    if (page < meta.pages) { const im = new Image(); im.src = `/api/reading/rev/${revisionId}/page/${page + 1}`; }
    return () => flush();
  }, [page, meta, step, revisionId, flush]);

  // A page counts as seen once it has been on screen a moment, without having to leave it: the only page of a memo,
  // and the last page of any document, are never left before signing. Time on screen is also sent every 20 seconds.
  const seenRef = useRef(seen);
  seenRef.current = seen;
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  useEffect(() => {
    if (!meta || step !== 'read') return;
    const t = setInterval(() => {
      const e = entered.current;
      if (!e || !loadedRef.current || hiddenRef.current || document.visibilityState !== 'visible') return;
      const ms = e.acc + Date.now() - e.at;
      if ((!seenRef.current.includes(e.page) && ms >= 1500) || ms >= 20_000) flush();
    }, 500);
    return () => clearInterval(t);
  }, [meta, step, flush]);

  // Covered whenever the app is not in front; the time it is covered does not count as reading.
  useEffect(() => {
    const cover = (h: boolean) => {
      const e = entered.current;
      if (e) { if (h && !hiddenRef.current) { e.acc += Date.now() - e.at; } e.at = Date.now(); }
      hiddenRef.current = h; setHidden(h);
    };
    const vis = () => { cover(document.visibilityState !== 'visible'); if (document.visibilityState !== 'visible') flush(); };
    const blur = () => cover(true);
    const focus = () => cover(document.visibilityState !== 'visible');
    document.addEventListener('visibilitychange', vis);
    window.addEventListener('blur', blur); window.addEventListener('focus', focus);
    window.addEventListener('pagehide', flush);
    const keys = (e: KeyboardEvent) => {
      // Print and save are refused here; the Print Screen key covers the page at once.
      if ((e.ctrlKey || e.metaKey) && ['p', 's'].includes(e.key.toLowerCase())) e.preventDefault();
      if (e.key === 'PrintScreen') cover(true);
      if (e.key === 'ArrowRight') setPage((p) => (meta ? Math.min(meta.pages, p + 1) : p));
      if (e.key === 'ArrowLeft') setPage((p) => Math.max(1, p - 1));
    };
    window.addEventListener('keydown', keys);
    return () => {
      document.removeEventListener('visibilitychange', vis);
      window.removeEventListener('blur', blur); window.removeEventListener('focus', focus);
      window.removeEventListener('pagehide', flush); window.removeEventListener('keydown', keys);
    };
  }, [flush, meta]);

  if (error) return <div className="rd-root"><div className="rd-top"><button className="rd-close" onClick={onClose}>‹ Close</button></div><div className="rd-msg rd-err">{error}</div></div>;
  if (!meta) return <div className="rd-root"><div className="rd-msg">Opening…</div></div>;

  const allSeen = seen.length >= meta.pages;
  const toGo = meta.pages - seen.length;
  const close = () => { flush(); onClose(); };

  if (step === 'done' && done) {
    const first = meta.reader.split(' ')[0];
    return (
      <div className="rd-root">
        <div className="rd-done">
          <div className="rd-tick" aria-hidden="true">✓</div>
          <h2>Signed. Thank you, {first}.</h2>
          <p><b>{meta.title}</b><br />{meta.rev} · {new Date(done.signedAt).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })}</p>
          <p className="rd-muted">Your signature and the pages you read are kept on file for audits.</p>
          {done.next && onOpen && <button className="rd-btn rd-primary" onClick={() => onOpen(done.next!.revisionId)}>Next: {done.next.title} {done.next.rev}</button>}
          <button className="rd-btn" onClick={onClose}>Done</button>
        </div>
      </div>
    );
  }

  if (step === 'sign') return <SignStep api={api} meta={meta} onBack={() => setStep('read')} onSigned={(r) => { setDone(r); setStep('done'); onSigned?.(r.next); }} />;

  const segs = meta.pages <= 40;
  return (
    <div className="rd-root" onContextMenu={(e) => e.preventDefault()}>
      <div className="rd-top">
        <button className="rd-close" onClick={close}>‹ Close</button>
        <div className="rd-title">{meta.title}<span>{meta.rev}</span></div>
        <button className="rd-pageno" aria-haspopup="dialog" aria-expanded={picking} onClick={() => setPicking(!picking)}>Page {page} of {meta.pages} ▾</button>
      </div>
      <div className="rd-band">{meta.preview ? 'Preview. Pages you open here are logged under your name.' : 'View only. Pages you open are logged under your name.'}</div>
      {meta.note && page === 1 && <div className="rd-note"><b>What changed:</b> {meta.note}</div>}
      <div className="rd-stage">
        {picking && <PagePicker pages={meta.pages} page={page} seen={seen} onPick={(n) => { setPage(n); setPicking(false); }} onClose={() => setPicking(false)} />}
        <div className="rd-sheet">
          {!imgError && <img src={`/api/reading/rev/${revisionId}/page/${page}`} alt={`Page ${page} of ${meta.title}`} draggable={false}
            onLoad={() => setLoaded(true)} onError={() => setImgError(true)} className={loaded ? '' : 'rd-loading'} />}
          {!loaded && !imgError && <div className="rd-wait">Loading page {page}…</div>}
          {imgError && <div className="rd-wait">This page could not be shown. <button className="rd-link" onClick={() => { setImgError(false); setLoaded(false); }}>Try again</button></div>}
        </div>
        {hidden && <div className="rd-cover"><b>Paused</b><span>The page is hidden while the app is not in front.</span></div>}
      </div>
      <div className="rd-foot">
        {segs ? (
          <div className="rd-segs" aria-hidden="true">{Array.from({ length: meta.pages }, (_, i) => i + 1).map((n) => <i key={n} className={n === page ? 'on' : seen.includes(n) ? 'seen' : ''} />)}</div>
        ) : (
          <div className="rd-bar" aria-hidden="true"><i style={{ width: `${(100 * seen.length) / meta.pages}%` }} /></div>
        )}
        <div className="rd-nav">
          <button className="rd-btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹ Back</button>
          <button className="rd-count rd-link" onClick={() => setPicking(true)}>{seen.length} of {meta.pages} pages seen</button>
          <button className="rd-btn rd-primary" disabled={page >= meta.pages} onClick={() => setPage(page + 1)}>Next page ›</button>
        </div>
        {meta.mode === 'sign' && (
          <>
            <button className={`rd-btn rd-sign ${allSeen ? 'rd-primary' : 'rd-locked'}`} disabled={!allSeen} onClick={() => { flush(); setStep('sign'); }}>
              {!allSeen && <span aria-hidden="true">🔒︎</span>} I have read and understood
            </button>
            <div className="rd-hint">{allSeen ? `You have seen all ${meta.pages} pages.` : `Locked until you have seen every page. ${toGo} page${toGo === 1 ? '' : 's'} to go.`}</div>
          </>
        )}
      </div>
    </div>
  );
}

function SignStep({ api, meta, onBack, onSigned }: { api: ReaderApi; meta: Meta; onBack: () => void; onSigned: (r: { signedAt: string; statement: string; next: NextDoc | null }) => void }) {
  const pad = useRef<{ data: () => string | null }>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function sign() {
    const sig = pad.current?.data();
    if (!sig) { setErr('Sign in the box first.'); return; }
    setBusy(true); setErr(null);
    try { onSigned(await api.post(`/reading/rev/${meta.revisionId}/sign`, { signature: sig })); }
    catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  }
  return (
    <div className="rd-root">
      <div className="rd-top"><button className="rd-close" onClick={onBack}>‹ Back</button><div className="rd-title">Sign<span>{meta.title}</span></div><div /></div>
      <div className="rd-signwrap">
        <div className="rd-card">
          <div className="rd-label">What you are signing</div>
          <p className="rd-statement">{meta.statement}</p>
          <p className="rd-muted">You opened all {meta.pages} pages. Your signature, the time and the pages you read are kept on file.</p>
        </div>
        <div className="rd-card">
          <div className="rd-label">Your signature: {meta.reader}</div>
          <Pad ref={pad} />
        </div>
        {err && <div className="rd-msg rd-err">{err}</div>}
        <button className="rd-btn rd-primary rd-sign" disabled={busy} onClick={() => void sign()}>{busy ? 'Signing…' : 'Sign'}</button>
        <button className="rd-link" onClick={onBack}>Go back and read again</button>
      </div>
    </div>
  );
}

/** A finger, pencil or mouse signature box. */
function Pad({ ref }: { ref: React.Ref<{ data: () => string | null }> }) {
  const c = useRef<HTMLCanvasElement>(null);
  const drawn = useRef(false);
  useEffect(() => {
    const el = c.current!;
    const g = el.getContext('2d')!;
    let down = false;
    let size = '';
    const fit = () => {
      const r = el.getBoundingClientRect();
      if (!r.width || `${r.width}x${r.height}` === size) return;
      size = `${r.width}x${r.height}`;
      el.width = Math.round(r.width * devicePixelRatio); el.height = Math.round(r.height * devicePixelRatio);
      g.setTransform(el.width / r.width, 0, 0, el.height / r.height, 0, 0); g.lineWidth = 2.2; g.lineCap = 'round'; g.strokeStyle = '#0F2233';
      down = false; drawn.current = false;
    };
    fit();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    ro?.observe(el);
    const pt = (e: PointerEvent) => { const b = el.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top] as const; };
    const start = (e: PointerEvent) => { fit(); down = true; el.setPointerCapture(e.pointerId); const [x, y] = pt(e); g.beginPath(); g.moveTo(x, y); };
    const move = (e: PointerEvent) => { if (!down) return; const [x, y] = pt(e); g.lineTo(x, y); g.stroke(); drawn.current = true; };
    const end = () => { down = false; };
    el.addEventListener('pointerdown', start); el.addEventListener('pointermove', move); el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
    return () => { ro?.disconnect(); el.removeEventListener('pointerdown', start); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end); };
  }, []);
  const handle = { data: () => (drawn.current ? c.current!.toDataURL('image/png') : null) };
  if (typeof ref === 'function') ref(handle); else if (ref) (ref as React.RefObject<{ data: () => string | null } | null>).current = handle;
  return (
    <div className="rd-padwrap">
      <canvas ref={c} className="rd-pad" aria-label="Your signature" />
      <button type="button" className="rd-link" onClick={() => { const el = c.current!; el.getContext('2d')!.clearRect(0, 0, el.width, el.height); drawn.current = false; }}>Clear</button>
    </div>
  );
}

/** Jump to any page: a number to type, and every page as a button, with the pages already seen ticked. */
function PagePicker({ pages, page, seen, onPick, onClose }: { pages: number; page: number; seen: number[]; onPick: (n: number) => void; onClose: () => void }) {
  const [typed, setTyped] = useState('');
  const go = () => { const n = Math.round(Number(typed)); if (n >= 1 && n <= pages) onPick(n); };
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  return (
    <div className="rd-picker" role="dialog" aria-label="Go to a page">
      <div className="rd-picker-top">
        <form className="rd-goto" onSubmit={(e) => { e.preventDefault(); go(); }}>
          <label htmlFor="rd-goto">Go to page</label>
          <input id="rd-goto" type="number" inputMode="numeric" min={1} max={pages} value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={`1 to ${pages}`} />
          <button className="rd-btn rd-primary" type="submit" disabled={!(Number(typed) >= 1 && Number(typed) <= pages)}>Go</button>
        </form>
        <button className="rd-btn" onClick={onClose}>Close</button>
      </div>
      <div className="rd-pages">
        {Array.from({ length: pages }, (_, i) => i + 1).map((n) => (
          <button key={n} className={`rd-pagebtn ${n === page ? 'on' : ''} ${seen.includes(n) ? 'seen' : ''}`} aria-current={n === page ? 'page' : undefined} onClick={() => onPick(n)}>
            {n}{seen.includes(n) && <span aria-label="seen">✓</span>}
          </button>
        ))}
      </div>
    </div>
  );
}
