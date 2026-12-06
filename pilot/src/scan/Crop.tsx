import { FullScreen } from './FullScreen';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { findPage, makePage, rotatePhoto, type Page, type Photo } from './image';
import { insetQuad, type Pt, type Quad } from './geometry';

/**
 * Adjust the four corners of the page (found automatically first), turn it, choose the clean look, then save.
 * Corners are dragged with a finger; a magnified view shows the corner being moved.
 */
export function Crop({ photo: initial, onDone, onCancel }: { photo: Photo; onDone: (p: Page) => void; onCancel: () => void }) {
  const [photo, setPhoto] = useState(initial);
  const [first] = useState(() => findPage(initial));
  const [quad, setQuad] = useState<Quad>(first.quad);
  const [found, setFound] = useState(first.found);
  const [clean, setClean] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const imgUrl = useRef<string>('');
  const [url, setUrl] = useState('');
  const [box, setBox] = useState({ w: 1, h: 1 });

  useEffect(() => {
    photo.canvas.toBlob((b) => { if (!b) return; const u = URL.createObjectURL(b); imgUrl.current && URL.revokeObjectURL(imgUrl.current); imgUrl.current = u; setUrl(u); }, 'image/jpeg', 0.85);
  }, [photo]);
  useEffect(() => () => { imgUrl.current && URL.revokeObjectURL(imgUrl.current); }, []);

  // Fit the photo in the space available.
  useLayoutEffect(() => {
    const fit = () => {
      const el = wrap.current; if (!el) return;
      const cs = getComputedStyle(el);
      const aw = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const ah = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const k = Math.min(aw / photo.w, ah / photo.h);
      setBox({ w: photo.w * k, h: photo.h * k });
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [photo]);
  const k = box.w / photo.w;

  function toPhotoPt(e: React.PointerEvent): Pt {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    return { x: Math.min(photo.w, Math.max(0, (e.clientX - r.left) / k)), y: Math.min(photo.h, Math.max(0, (e.clientY - r.top) / k)) };
  }
  function down(e: React.PointerEvent) {
    const p = toPhotoPt(e);
    // Pick the nearest corner within reach of a finger.
    let best = -1, bd = Infinity;
    quad.forEach((c, i) => { const d = Math.hypot(c.x - p.x, c.y - p.y) * k; if (d < bd) { bd = d; best = i; } });
    if (bd > 60) return;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setDrag(best);
  }
  function move(e: React.PointerEvent) {
    if (drag == null) return;
    const p = toPhotoPt(e);
    setQuad((q) => q.map((c, i) => (i === drag ? p : c)) as Quad);
  }

  async function rotate() {
    const r = rotatePhoto(photo);
    setPhoto(r);
    const f = findPage({ ...r, hint: null });
    setQuad(f.quad); setFound(f.found);
  }
  async function save() {
    setBusy(true); setErr(null);
    try { onDone(await makePage(photo, quad, clean)); } catch (e) { setErr((e as Error).message); setBusy(false); }
  }

  const pts = quad.map((p) => `${p.x * k},${p.y * k}`).join(' ');
  const lens = drag != null ? quad[drag] : null;
  return <FullScreen>
    <div className="crop" role="dialog" aria-label="Adjust page edges">
      <div className="crop-head"><button className="btn ghost" onClick={onCancel}>Retake</button><strong>Adjust edges</strong><button className="btn ghost" onClick={() => setQuad(insetQuad(photo.w, photo.h, 0))}>Full</button></div>
      <div className="crop-stage" ref={wrap}>
        <div className="crop-img" style={{ width: box.w, height: box.h }}>
          {url && <img src={url} alt="Photo of the page" draggable={false} />}
          <svg width={box.w} height={box.h} onPointerDown={down} onPointerMove={move} onPointerUp={() => setDrag(null)} onPointerCancel={() => setDrag(null)} data-testid="crop-svg">
            <defs><mask id="m"><rect width="100%" height="100%" fill="white" /><polygon points={pts} fill="black" /></mask></defs>
            <rect width="100%" height="100%" fill="rgba(0,0,0,.45)" mask="url(#m)" />
            <polygon points={pts} fill="none" stroke="#4C8DFF" strokeWidth="2" />
            {quad.map((c, i) => <circle key={i} cx={c.x * k} cy={c.y * k} r={drag === i ? 16 : 13} fill="rgba(76,141,255,.25)" stroke="#fff" strokeWidth="3" />)}
          </svg>
          {lens && url && (
            <div className="lens" style={{ left: lens.x * k < box.w / 2 ? box.w - 104 : 8 }} aria-hidden="true">
              <div style={{ backgroundImage: `url(${url})`, backgroundSize: `${box.w * 3}px ${box.h * 3}px`, backgroundPosition: `${-(lens.x * k * 3 - 48)}px ${-(lens.y * k * 3 - 48)}px` }} />
            </div>
          )}
        </div>
      </div>
      <p className="crop-note" role="status">{found ? 'Edges found. Drag a corner if it is not quite right.' : 'Could not find the page edges. Drag each corner onto a corner of the page.'}</p>
      {err && <div className="flash err">{err}</div>}
      <div className="crop-tools">
        <button className="btn ghost" onClick={rotate} disabled={busy}>↻ Turn</button>
        <div className="seg" role="group" aria-label="Look">
          <button className={clean ? 'on' : ''} onClick={() => setClean(true)} aria-pressed={clean}>Document</button>
          <button className={!clean ? 'on' : ''} onClick={() => setClean(false)} aria-pressed={!clean}>Colour</button>
        </div>
        <button className="btn primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Use page'}</button>
      </div>
    </div>
  </FullScreen>;
}
