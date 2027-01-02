// A finger, pencil or mouse signature box: the one piece of code behind every signature in PTR, in the office app
// (admin/formInputs.tsx), Required reading (reading/Reader.tsx) and the phone app (pilot/src/screens/Sign.tsx). Each of
// those draws its own box around the <canvas>; how ink is drawn, kept and read is here only.
import { useEffect, useRef, useState, type Ref, type RefObject } from 'react';

/** What a screen reads when Sign is pressed: the signature as a PNG data address, or null when nothing is drawn. */
export interface SignatureHandle { data: () => string | null }

export function useSignature({ ref, initial, onStart, onDraw }: {
  ref: Ref<SignatureHandle>;
  /** A signature kept earlier, shown again in the box. */
  initial?: string | null;
  /** The pen touches the box. */
  onStart?: () => void;
  /** The signature after each stroke, or null once it is cleared. */
  onDraw?: (png: string | null) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawn = useRef(false);
  const [ink, setInk] = useState(false);
  // The signature as last drawn: shown again when the surface is made again (turned sideways, or a kept draft opened).
  const last = useRef<string | null>(initial ?? null);
  const told = useRef({ onStart, onDraw });
  told.current = { onStart, onDraw };
  useEffect(() => {
    const el = canvas.current!;
    const g = el.getContext('2d')!;
    let down = false;
    let live = true;
    // Draws a kept signature back, centred, made smaller if the box is now smaller (never larger).
    const paint = (png: string) => {
      const im = new Image();
      im.onload = () => {
        if (!live || last.current !== png) return;
        const r = el.getBoundingClientRect();
        const w = im.width / devicePixelRatio, h = im.height / devicePixelRatio;
        const k = Math.min(1, r.width / w, r.height / h);
        g.drawImage(im, (r.width - w * k) / 2, (r.height - h * k) / 2, w * k, h * k);
        drawn.current = true; setInk(true);
      };
      im.src = png;
    };
    // The drawing surface matches the box's size on screen. When the box changes size (a tablet or phone turned
    // sideways), it is made again: otherwise the ink lands away from the finger, or not at all. What was signed is
    // drawn back into it.
    let size = '';
    const fit = () => {
      const r = el.getBoundingClientRect();
      if (!r.width || `${r.width}x${r.height}` === size) return;
      size = `${r.width}x${r.height}`;
      el.width = Math.round(r.width * devicePixelRatio); el.height = Math.round(r.height * devicePixelRatio);
      g.setTransform(el.width / r.width, 0, 0, el.height / r.height, 0, 0); g.lineWidth = 2.2; g.lineCap = 'round'; g.strokeStyle = '#101048';
      down = false; drawn.current = false;
      if (last.current) paint(last.current);
    };
    fit();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    ro?.observe(el);
    const pt = (e: PointerEvent) => { const b = el.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top] as const; };
    const start = (e: PointerEvent) => { fit(); down = true; told.current.onStart?.(); el.setPointerCapture(e.pointerId); const [x, y] = pt(e); g.beginPath(); g.moveTo(x, y); };
    const move = (e: PointerEvent) => { if (!down) return; const [x, y] = pt(e); g.lineTo(x, y); g.stroke(); drawn.current = true; };
    const end = () => {
      if (down && drawn.current) { last.current = el.toDataURL('image/png'); setInk(true); told.current.onDraw?.(last.current); }
      down = false;
    };
    el.addEventListener('pointerdown', start); el.addEventListener('pointermove', move); el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
    return () => { live = false; ro?.disconnect(); el.removeEventListener('pointerdown', start); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end); };
  }, []);
  const handle: SignatureHandle = { data: () => (drawn.current ? canvas.current!.toDataURL('image/png') : null) };
  if (typeof ref === 'function') ref(handle); else if (ref) (ref as RefObject<SignatureHandle | null>).current = handle;
  const clear = () => {
    const el = canvas.current!;
    el.getContext('2d')!.clearRect(0, 0, el.width, el.height);
    drawn.current = false; last.current = null; setInk(false); told.current.onDraw?.(null);
  };
  return { canvas, /** Something is signed. */ ink, clear };
}
