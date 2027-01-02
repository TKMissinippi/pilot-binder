// The blank form in the editor, drawn with pdf.js, with a box over each answer's place: picked, moved, resized and drawn
// here (FormEditor.tsx).
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { openPdf } from '../pdf';
import type { FormField } from '../types';
import type { Place } from './formEdit';

/** Screen pixels per page pixel: more than 1 when the app is shown larger on a big monitor (CSS zoom). Pointer positions
 *  come in screen pixels, the page's own sizes in page pixels. */
const screenPx = (el: HTMLElement) => (el.offsetWidth ? el.getBoundingClientRect().width / el.offsetWidth : 1) || 1;
/** Where a box sits on the drawn page, in screen pixels (PDF points have their origin at the bottom left). */
const boxAt = (p: Place, scale: number, pageH: number) => ({ left: p.x * scale, top: (pageH - p.y - p.h) * scale, width: Math.max(8, p.w * scale), height: Math.max(8, p.h * scale) });
interface BoxActions {
  click: (f: FormField) => void; key: (e: React.KeyboardEvent, f: FormField) => void; start: (e: React.PointerEvent, f: FormField, mode: 'move' | 'size') => void;
  move: (e: React.PointerEvent) => void; end: () => void;
}
/** One field's box on the form in the editor: dragged to move, resized from its corner. */
const PreviewBox = memo(function PreviewBox({ f, on, also, scale, pageH, act, moving }: { f: FormField; on: boolean; also?: boolean; scale: number; pageH: number; act: BoxActions; moving: boolean }) {
  const canMove = moving && movable(f);
  return (
    <button type="button" className={`form-box ${f.type} ${on ? 'on' : ''} ${also && !on ? 'also' : ''} ${canMove ? 'movable' : ''}`}
      title={canMove ? `${f.label}: drag to move, drag the corner to resize` : f.label}
      aria-label={`Place of ${f.label}`} style={boxAt(f.place!, scale, pageH)}
      onClick={() => act.click(f)} onKeyDown={(e) => act.key(e, f)}
      onPointerDown={(e) => act.start(e, f, 'move')} onPointerMove={act.move} onPointerUp={act.end} onPointerCancel={act.end}>
      {on && <span className="form-box-label">{f.label}</span>}
      {canMove && <span className="form-box-handle" aria-hidden="true" onPointerDown={(e) => act.start(e, f, 'size')} onPointerMove={act.move} onPointerUp={act.end} onPointerCancel={act.end} />}
    </button>
  );
});

/** Every box can be moved and resized, the PDF's own fillable fields too: the answer is printed where the box is
 *  now (formPdf.fillFormPdf moves the field), so staff can fix a form's layout without a new PDF. */
const movable = (_f: FormField) => true;

/** The blank form drawn with pdf.js, with a box over each field's place. Boxes the app prints into can be dragged,
 *  resized from their corner (or moved with the arrow keys; Shift for bigger steps, Alt to resize), and new ones drawn. */
export function FormPreview({ moving = false, tools, bar, picked, also, id, stamp, pages, fields, sel, onSelect, drawFor, onDrawn, onCancelDraw, onPlace, found, onToggleFound, goto, onPageShown }: {
  goto?: { page: number; n: number } | null; onPageShown?: (page: number) => void; moving?: boolean; tools?: React.ReactNode; bar?: React.ReactNode; picked?: React.ReactNode; also?: string[];
  id: number; stamp: string; pages: { w: number; h: number }[]; fields: FormField[]; sel: string | null; onSelect: (k: string, scroll?: boolean) => void;
  drawFor: string | null; onDrawn: (p: Place) => void; onCancelDraw: () => void; onPlace: (key: string, p: Place) => void;
  found: { key: string; label: string; type: FormField['type']; place: Place; keep: boolean }[]; onToggleFound: (key: string) => void;
}) {
  const [temp, setTemp] = useState<Place | null>(null);
  const alsoSet = useMemo(() => (also ? new Set(also) : null), [also]);
  const drag = useRef<{ key: string; mode: 'move' | 'size'; sx: number; sy: number; orig: Place } | null>(null);
  const dragged = useRef(false);   // a drag just ended: its click does not also jump the list to the field
  // The boxes get the same handlers every render, so dragging one box redraws that box alone, not every box on the page.
  const boxAct = useRef<BoxActions>(null!);
  const boxFns = useMemo<BoxActions>(() => ({
    click: (f) => boxAct.current.click(f), key: (e, f) => boxAct.current.key(e, f), start: (e, f, m) => boxAct.current.start(e, f, m),
    move: (e) => boxAct.current.move(e), end: () => boxAct.current.end(),
  }), []);
  const drawStart = useRef<{ x: number; y: number } | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPageRaw] = useState(0);
  const setPage = (n: number) => { setPageRaw(n); onPageShown?.(n); };
  const canvas = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  // Zoom: 1 fills the width of the panel; "Whole page" is the zoom at which the page's height fits as well.
  const [zoom, setZoomRaw] = useState<number | null>(null);
  const viewH = () => Math.max(320, Math.round(window.innerHeight * 0.78));
  useEffect(() => {
    let live = true; let d: PDFDocumentProxy | null = null;
    openPdf(`/api/forms/templates/${id}/pdf?at=${encodeURIComponent(stamp)}`).then((x) => { d = x; if (live) setDoc(x); else void x.loadingTask.destroy(); }, (e) => live && setError(e.message));
    return () => { live = false; if (d) void d.loadingTask.destroy(); };
  }, [id, stamp]);
  useEffect(() => {
    const el = scroller.current; if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth - 2)); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => { if (goto && goto.page >= 0 && goto.page < pages.length) { setPage(goto.page); scroller.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } }, [goto]); // eslint-disable-line react-hooks/exhaustive-deps
  // Follow the selected field to its page.
  useEffect(() => { const f = fields.find((x) => x.key === sel); if (f?.place && f.place.page !== page) setPage(f.place.page); }, [sel]); // eslint-disable-line react-hooks/exhaustive-deps
  const size = pages[page] ?? pages[0];
  const base = width && size ? width / size.w : 0;
  const wholePage = base && size ? Math.min(1, viewH() / (size.h * base)) : 1;
  // Opens on the whole page where there is room to work on it at that size; on a narrow screen, on its width.
  const z = zoom ?? (width >= 560 ? wholePage : 1);
  const scale = base * z;
  /** Zooms about a point of the view (the pointer, or the middle), so what is under it stays under it. */
  const setZoom = (next: number, at?: { x: number; y: number }) => {
    const el = scroller.current; const n = Math.min(4, Math.max(0.25, Math.round(next * 100) / 100));
    if (el && z > 0) {
      const r = el.getBoundingClientRect(); const sp = screenPx(el); const px = at ? (at.x - r.left) / sp : el.clientWidth / 2, py = at ? (at.y - r.top) / sp : el.clientHeight / 2;
      // The point of the page under (px, py), measured from the page's own corner (it is centred when narrower).
      const c = box.current!; const ox = c.offsetLeft, oy = c.offsetTop;
      const k = n / z; pendingScroll.current = { x: (el.scrollLeft + px - ox) * k, y: (el.scrollTop + py - oy) * k, px, py };
    }
    setZoomRaw(n);
  };
  // Scrolled once the page has its new size: React may draw the new zoom after the next frame, and a scroll set
  // before then is cut short by the old size.
  const pendingScroll = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current, c = box.current, s = pendingScroll.current;
    if (!el || !c || !s) return;
    pendingScroll.current = null;
    el.scrollLeft = s.x + c.offsetLeft - s.px; el.scrollTop = s.y + c.offsetTop - s.py;
  }, [z]);
  const zRef = useRef(z); zRef.current = z;
  const zoomTo = useRef(setZoom); zoomTo.current = setZoom;
  useEffect(() => {
    const el = scroller.current; if (!el) return;
    // Ctrl + wheel, which is also what a pinch on a trackpad sends.
    const wheel = (e: WheelEvent) => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); zoomTo.current(zRef.current * Math.exp(-e.deltaY / 300), { x: e.clientX, y: e.clientY }); };
    // A two-finger pinch on an iPad (Safari's own gesture events).
    let start = 1;
    const gs = (e: any) => { e.preventDefault(); start = zRef.current; };
    const gc = (e: any) => { e.preventDefault(); zoomTo.current(start * e.scale, { x: e.clientX, y: e.clientY }); };
    el.addEventListener('wheel', wheel, { passive: false }); el.addEventListener('gesturestart', gs); el.addEventListener('gesturechange', gc);
    return () => { el.removeEventListener('wheel', wheel); el.removeEventListener('gesturestart', gs); el.removeEventListener('gesturechange', gc); };
  }, []);
  // Dragging the empty part of the page with the mouse moves it around (touch scrolls by itself).
  const pan = useRef<{ x: number; y: number; l: number; t: number } | null>(null);
  const panDown = (e: React.PointerEvent) => { if (e.pointerType !== 'mouse' || e.button !== 0 || drawFor || (e.target as HTMLElement).closest('.form-box, .box-say')) return; const el = scroller.current!; pan.current = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop }; el.setPointerCapture(e.pointerId); };
  const panMove = (e: React.PointerEvent) => { const p0 = pan.current; if (!p0) return; const el = scroller.current!; const sp = screenPx(el); el.scrollLeft = p0.l - (e.clientX - p0.x) / sp; el.scrollTop = p0.t - (e.clientY - p0.y) / sp; };
  const panUp = () => { pan.current = null; };
  useEffect(() => {
    if (!doc || !scale) return;
    let task: { cancel: () => void; promise: Promise<void> } | null = null; let live = true;
    (async () => {
      const p = await doc.getPage(page + 1);
      if (!live) return;
      // As sharp as the screen, whatever the zoom, without a canvas larger than a tablet can hold.
      const dpr = Math.min(window.devicePixelRatio || 1, 3, 4096 / Math.max(1, size.w * scale), 4096 / Math.max(1, size.h * scale));
      const vp = p.getViewport({ scale: scale * dpr });
      const c = canvas.current!;
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      c.style.width = `${Math.floor(vp.width / dpr)}px`; c.style.height = `${Math.floor(vp.height / dpr)}px`;
      task = p.render({ canvas: c, viewport: vp } as any);
      await task!.promise;
    })().catch((e) => { if (live && e?.name !== 'RenderingCancelledException') setError(e.message); });
    return () => { live = false; task?.cancel(); };
  }, [doc, page, scale]);
  const onPage = useMemo(() => fields.filter((f) => f.place && f.place.page === page), [fields, page]);
  useEffect(() => {
    if (!drawFor) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setTemp(null); onCancelDraw(); } };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [drawFor]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Kept on the page, at least 6 points each way, rounded to a tenth of a point. */
  const fit = (p: Place): Place => {
    const r = (v: number) => Math.round(v * 10) / 10;
    const w = Math.min(Math.max(6, p.w), size.w), h = Math.min(Math.max(6, p.h), size.h);
    return { page: p.page, x: r(Math.min(Math.max(0, p.x), size.w - w)), y: r(Math.min(Math.max(0, p.y), size.h - h)), w: r(w), h: r(h) };
  };
  // Screen to PDF points (PDF y runs up from the bottom of the page).
  const pt = (e: React.PointerEvent) => { const b = box.current!.getBoundingClientRect(); const k = screenPx(box.current!) * scale; return { x: (e.clientX - b.left) / k, y: size.h - (e.clientY - b.top) / k }; };
  const startDrag = (e: React.PointerEvent, f: FormField, mode: 'move' | 'size') => {
    if (!moving || !movable(f) || drawFor) return;
    // With a finger, only the selected box moves: a swipe that starts on any other box scrolls the form (on a page
    // covered in boxes there is little else to start a swipe on), and a tap selects it.
    if (e.pointerType !== 'mouse' && sel !== f.key) return;
    e.preventDefault(); e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    // Taking the press for the drag also keeps the browser from moving the focus; move it to the box, so the arrow
    // keys and Ctrl+C / Ctrl+V act on it, not on the box last typed in.
    (e.currentTarget as HTMLElement).closest('button')?.focus({ preventScroll: true });
    // Pointer movement in screen pixels, so a page that scrolls under the pointer does not move the box.
    drag.current = { key: f.key, mode, sx: e.clientX, sy: e.clientY, orig: f.place! };
    dragged.current = false;
    onSelect(f.key, false);   // selected, without scrolling the page under the pointer
  };
  const moveDrag = (e: React.PointerEvent) => {
    const d = drag.current; if (!d) return;
    const k = screenPx(box.current!) * scale; const dx = (e.clientX - d.sx) / k, dy = -(e.clientY - d.sy) / k; const o = d.orig;
    if (Math.abs(dx) + Math.abs(dy) > 1) dragged.current = true;
    onPlace(d.key, fit(d.mode === 'move' ? { ...o, x: o.x + dx, y: o.y + dy } : { ...o, w: o.w + dx, h: o.h - dy, y: o.y + dy }));
  };
  const endDrag = () => { drag.current = null; };
  const keyMove = (e: React.KeyboardEvent, f: FormField) => {
    const dirs: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
    const d = dirs[e.key]; if (!d || !moving || !movable(f)) return;
    e.preventDefault();
    const k = e.shiftKey ? 10 : 1; const o = f.place!;
    onPlace(f.key, fit(e.altKey ? { ...o, w: o.w + d[0] * k, h: o.h - d[1] * k, y: o.y + d[1] * k } : { ...o, x: o.x + d[0] * k, y: o.y + d[1] * k }));
  };
  const rectOf = (a: { x: number; y: number }, b: { x: number; y: number }): Place => ({ page, x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
  const drawDown = (e: React.PointerEvent) => { e.preventDefault(); (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); drawStart.current = pt(e); setTemp(null); };
  const drawMove = (e: React.PointerEvent) => { if (drawStart.current) setTemp(rectOf(drawStart.current, pt(e))); };
  const drawUp = (e: React.PointerEvent) => {
    const s0 = drawStart.current; if (!s0) return;
    drawStart.current = null; setTemp(null);
    const r = rectOf(s0, pt(e));
    // A click without a drag puts a one-line box there.
    onDrawn(fit(r.w < 4 && r.h < 4 ? { page, x: s0.x, y: s0.y - 18, w: 150, h: 18 } : r));
  };
  const at = (p: Place) => boxAt(p, scale, size.h);
  boxAct.current = { click: (f) => { if (!dragged.current) onSelect(f.key); dragged.current = false; }, key: keyMove, start: startDrag, move: moveDrag, end: endDrag };
  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="fe-tools" role="toolbar" aria-label="Page and zoom">
        {pages.length > 1 && <>
          <button className="btn small" aria-label="Previous page" disabled={page === 0} onClick={() => setPage(page - 1)}>‹</button>
          <span className="small">Page {page + 1} of {pages.length}</span>
          <button className="btn small" aria-label="Next page" disabled={page >= pages.length - 1} onClick={() => setPage(page + 1)}>›</button>
        </>}
        <span className="grow" />
        <button className="btn small" aria-label="Zoom out" disabled={z <= 0.25} onClick={() => setZoom(z / 1.25)}>−</button>
        <span className="small" aria-label="Zoom" style={{ minWidth: 44, textAlign: 'center' }}>{Math.round(scale * 100)}%</span>
        <button className="btn small" aria-label="Zoom in" disabled={z >= 4} onClick={() => setZoom(z * 1.25)}>+</button>
        <button className="btn small" aria-pressed={Math.abs(z - wholePage) < 0.01} onClick={() => setZoom(wholePage)}>Whole page</button>
        <button className="btn small" aria-pressed={Math.abs(z - 1) < 0.01} onClick={() => setZoom(1)}>Fit width</button>
        {tools}
      </div>
      {bar}
      {error && <div className="flash err">{error}</div>}
      <div ref={scroller} className="form-preview-scroll" style={{ maxHeight: viewH() + 2 }} onPointerDown={panDown} onPointerMove={panMove} onPointerUp={panUp} onPointerCancel={panUp}>
      <div ref={box} className="form-preview" style={{ width: size && scale ? size.w * scale : '100%', height: size && scale ? size.h * scale : 400 }}>
        <canvas ref={canvas} aria-label={`Blank form, page ${page + 1}`} role="img" />
        {scale > 0 && onPage.map((f) => <PreviewBox key={f.key} f={f} on={sel === f.key} scale={scale} pageH={size.h} act={boxFns} moving={moving} also={alsoSet?.has(f.key)} />)}
        {scale > 0 && picked && (() => {
          const f = fields.find((x) => x.key === sel);
          if (!f?.place || f.place.page !== page) return null;
          const b = at(f.place), W = size.w * scale, H = size.h * scale, w = Math.min(380, W - 16);
          // Beside the page when there is room (it then covers no box); otherwise under or over the box.
          const room = (width - W) / 2 - 20, side = room >= 300;
          const below = b.top + b.height + 10 < H * 0.55;
          const style: React.CSSProperties = side ? { left: W + 12, width: Math.min(380, room), top: Math.max(0, Math.min(b.top - 24, H - 420)) }
            : { left: Math.max(8, Math.min(b.left, W - w - 8)), width: w, ...(below ? { top: b.top + b.height + 10 } : { bottom: H - b.top + 10 }) };
          return <div className={`box-say${side ? ' beside' : ''}`} role="dialog" aria-label="The picked box" onPointerDown={(e) => e.stopPropagation()} style={style}>{picked}</div>;
        })()}
        {scale > 0 && found.filter((f) => f.place.page === page).map((f) => (
          <button key={`found-${f.key}`} type="button" className={`form-box found-box ${f.type} ${f.keep ? 'keep' : 'drop'}`} aria-pressed={f.keep}
            title={`${f.label}: ${f.keep ? 'will be added (click to leave out)' : 'left out (click to add)'}`} aria-label={`Found: ${f.label}`} style={at(f.place)}
            onClick={() => onToggleFound(f.key)} />
        ))}
        {scale > 0 && drawFor && (
          <div className="form-draw" role="application" aria-label="Draw the box on the form" onPointerDown={drawDown} onPointerMove={drawMove} onPointerUp={drawUp}>
            {temp && <div className="form-box drawing" style={at(temp)} />}
          </div>
        )}
      </div>
      </div>
    </div>
  );
}
