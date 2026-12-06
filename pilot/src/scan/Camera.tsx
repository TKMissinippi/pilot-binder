import { FullScreen } from './FullScreen';
import { useEffect, useRef, useState } from 'react';
import { detectInVideo, photoFromVideo, type Photo } from './image';
import type { Quad } from './geometry';

const AUTO_KEY = 'pb.pilot.autoCapture';
const STEADY_MS = 1100;   // the outline must hold still this long before the photo is taken by itself
const LOOK_EVERY_MS = 140;

/**
 * Full-screen live camera with a shutter button. Like a scanner app, it outlines the document it sees and, with Auto
 * on, takes the photo by itself once the outline holds still. Calls onUnavailable when the browser gives no camera.
 */
export function Camera({ onShot, onClose, onUnavailable, count }: { onShot: (p: Photo) => void; onClose: () => void; onUnavailable: (why: string) => void; count: number }) {
  const video = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const [flash, setFlash] = useState(false);
  const [seen, setSeen] = useState<Quad | null>(null);
  const [steady, setSteady] = useState(0); // 0..1, how close the auto photo is
  const [auto, setAuto] = useState(() => { try { return localStorage.getItem(AUTO_KEY) !== 'off'; } catch { return true; } });
  const stream = useRef<MediaStream | null>(null);
  const shotTaken = useRef(false);
  const autoRef = useRef(auto); autoRef.current = auto;
  const seenRef = useRef<Quad | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });

  useEffect(() => {
    let live = true;
    if (!navigator.mediaDevices?.getUserMedia) { onUnavailable('This browser cannot open the camera here.'); return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 3264 }, height: { ideal: 2448 } }, audio: false })
      .then(async (s) => {
        if (!live) { s.getTracks().forEach((t) => t.stop()); return; }
        stream.current = s;
        const v = video.current!;
        v.srcObject = s;
        await v.play().catch(() => {});
        setReady(true);
      })
      .catch((e: DOMException) => {
        onUnavailable(e?.name === 'NotAllowedError'
          ? 'Camera permission was not given. You can allow it in your phone settings, or use "Choose photos" instead.'
          : 'The camera could not be opened. Use "Choose photos" instead.');
      });
    return () => { live = false; stream.current?.getTracks().forEach((t) => t.stop()); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Size of the video on screen (it fills the space and is cropped to fit, like the phone's own camera).
  useEffect(() => {
    const v = video.current; if (!v) return;
    const fit = () => setBox({ w: v.clientWidth, h: v.clientHeight });
    fit();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    ro?.observe(v);
    window.addEventListener('resize', fit);
    return () => { ro?.disconnect(); window.removeEventListener('resize', fit); };
  }, []);

  // Look for the document a few times a second; take the photo once the outline has held still.
  useEffect(() => {
    if (!ready) return;
    let stop = false, timer = 0, steadySince = 0;
    let smooth: Quad | null = null, misses = 0;
    const look = () => {
      if (stop) return;
      const v = video.current;
      const q = v ? detectInVideo(v) : null;
      if (q && v) {
        const diag = Math.hypot(v.videoWidth, v.videoHeight);
        const moved = smooth ? Math.max(...q.map((p, i) => Math.hypot(p.x - smooth![i].x, p.y - smooth![i].y))) / diag : 1;
        // Small moves are smoothed so the outline does not jitter; a big move (a new page) jumps straight there.
        smooth = moved < 0.05 && smooth ? (smooth.map((p, i) => ({ x: p.x * 0.5 + q[i].x * 0.5, y: p.y * 0.5 + q[i].y * 0.5 })) as Quad) : q;
        misses = 0;
        if (moved < 0.02) { steadySince ||= performance.now(); } else steadySince = 0;
      } else if (++misses > 3) { smooth = null; steadySince = 0; } // keep the outline through a missed frame or two
      seenRef.current = smooth;
      setSeen(smooth);
      const held = steadySince ? Math.min(1, (performance.now() - steadySince) / STEADY_MS) : 0;
      setSteady(held);
      if (held >= 1 && autoRef.current && !shotTaken.current) { shoot(); return; }
      timer = window.setTimeout(look, LOOK_EVERY_MS);
    };
    timer = window.setTimeout(look, 300);
    return () => { stop = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  function shoot() {
    const v = video.current;
    if (!v || !v.videoWidth || shotTaken.current) return;
    shotTaken.current = true;
    setFlash(true); setTimeout(() => setFlash(false), 120);
    onShot(photoFromVideo(v, seenRef.current));
  }
  function toggleAuto() {
    const next = !auto; setAuto(next);
    try { localStorage.setItem(AUTO_KEY, next ? 'on' : 'off'); } catch { /* private mode */ }
  }

  // Video pixels to screen: the video is scaled to cover the space (whole on a computer screen) and centred.
  const v = video.current;
  let pts = '';
  if (seen && v?.videoWidth && box.w) {
    const fit = getComputedStyle(v).objectFit === 'contain' ? Math.min : Math.max;
    const k = fit(box.w / v.videoWidth, box.h / v.videoHeight);
    const ox = (box.w - v.videoWidth * k) / 2, oy = (box.h - v.videoHeight * k) / 2;
    pts = seen.map((p) => `${p.x * k + ox},${p.y * k + oy}`).join(' ');
  }
  const tip = !ready ? null : !seen ? 'Lay the page on a plain surface and fit it in the screen.'
    : auto ? (steady > 0 ? 'Hold still…' : 'Page found. Hold still to take it, or press the button.') : 'Page found. Press the button to take it.';
  return <FullScreen>
    <div className="camera" role="dialog" aria-label="Camera">
      <div className="camera-view">
        <video ref={video} playsInline muted autoPlay />
        {!seen && <div className="camera-guide" aria-hidden="true" />}
        {pts && (
          <svg className="camera-outline" width={box.w} height={box.h} aria-hidden="true" data-testid="live-outline">
            <polygon points={pts} fill="rgba(76,141,255,.22)" stroke="#4C8DFF" strokeWidth="3" strokeLinejoin="round" />
          </svg>
        )}
      </div>
      {flash && <div className="camera-flash" />}
      <div className="camera-bar">
        <button className="btn ghost" onClick={onClose}>{count ? 'Done' : 'Cancel'}</button>
        <button className="shutter" onClick={shoot} disabled={!ready} aria-label="Take photo" style={{ ['--held' as string]: `${Math.round(steady * 360)}deg` }}><span /></button>
        <div className="camera-side">
          <button className={`auto-btn ${auto ? 'on' : ''}`} onClick={toggleAuto} aria-pressed={auto} aria-label="Take the photo automatically">Auto</button>
          <span className="camera-count">{count ? `${count} page${count === 1 ? '' : 's'}` : ''}</span>
        </div>
      </div>
      {!ready && <div className="camera-msg">Opening camera…</div>}
      {tip && <p className="camera-tip" role="status">{tip}</p>}
    </div>
  </FullScreen>;
}
