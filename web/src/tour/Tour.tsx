// The tour itself (one small window at a time, with the thing it talks about lit up on the screen) and the card that
// offers it. The steps are in steps.ts.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { isStandalone } from '../install/install';
import { markTourSeen, stepsFor, tourSeen, type TourRole, type TourStep } from './steps';
import './tour.css';

type Box = { top: number; left: number; width: number; height: number };
/** Where the window goes and where its arrow points: beside the thing (arrow on its left edge), under it (arrow on
 *  top), over it (arrow underneath), or in the middle with no arrow when the step points at nothing. */
type Place = { side: 'mid' | 'right' | 'below' | 'above'; style: CSSProperties; arrow?: number };
const shown = (e: Element) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
const menuBtn = () => { const m = document.querySelector<HTMLButtonElement>('.menu-btn'); return m && shown(m) ? m : null; };

/**
 * The step's target as it is on the screen now. On a phone the office menu is folded away behind its Menu button:
 * the tour opens the menu so the real entry can be lit up (and closes it again at the end, Tour below).
 */
function find(step: TourStep, opened: { current: boolean }): Element | null {
  if (!step.target) return null;
  const el = [...document.querySelectorAll(step.target)].find(shown);
  if (el) return el;
  const menu = menuBtn();
  if (menu && menu.getAttribute('aria-expanded') !== 'true' && document.querySelector(step.target)) { menu.click(); opened.current = true; }
  return null;
}

const GAP = 14, EDGE = 12;
function placeFor(box: Box | null): Place {
  if (!box) return { side: 'mid', style: {} };
  const vw = innerWidth, vh = innerHeight;
  const w = Math.min(vw - 2 * EDGE, 400);
  const cx = box.left + box.width / 2, cy = box.top + box.height / 2;
  // A menu down the left side (the office app on a computer, the PTR app's tabs on an iPad): right beside the entry.
  if (box.left + box.width < vw * 0.4 && vw - (box.left + box.width) - GAP - EDGE >= w) {
    const top = Math.max(EDGE, Math.min(cy - 60, vh - 300));
    return { side: 'right', style: { left: box.left + box.width + GAP, top, width: w }, arrow: Math.max(16, Math.min(cy - top, 260)) };
  }
  // Otherwise straight under it or straight over it, whichever has more room, with the arrow over the thing itself.
  const left = Math.max(EDGE, Math.min(cx - w / 2, vw - w - EDGE));
  const arrow = Math.max(20, Math.min(cx - left, w - 20));
  const below = vh - (box.top + box.height), above = box.top;
  if (Math.max(below, above) < 190) return { side: 'mid', style: {} }; // the thing fills the screen: the window goes over it
  if (below >= above) return { side: 'below', style: { left, width: w, top: box.top + box.height + GAP}, arrow };
  return { side: 'above', style: { left, width: w, bottom: vh - box.top + GAP}, arrow };
}

export function Tour({ role, onClose }: { role: TourRole; onClose: () => void }) {
  // Only what this person has: a step about a screen that is not in their menu is left out.
  // (Worked out once the first screen is drawn: the tour may have just sent the app there.)
  const [steps, setSteps] = useState<TourStep[]>(() => stepsFor(role).filter((s) => !s.target));
  useLayoutEffect(() => { setSteps(stepsFor(role).filter((s) => !s.target || document.querySelector(s.target))); }, [role]);
  const [n, setN] = useState(0);
  const [box, setBox] = useState<Box | null>(null);
  const next = useRef<HTMLButtonElement>(null);
  const opened = useRef(false); // the tour opened the phone menu, so it closes it again
  const step = steps[Math.min(n, steps.length - 1)];
  const last = n >= steps.length - 1;

  const measure = useCallback(() => {
    const el = find(step, opened);
    if (!el) { setBox(null); return; }
    const r = el.getBoundingClientRect();
    // Off the screen (further down a list, or under the tab bar): bring it into view first.
    if (r.top < 0 || r.bottom > innerHeight) el.scrollIntoView({ block: 'center' });
    const q = el.getBoundingClientRect();
    const pad = 6;
    // A ring a little wider than the thing, kept on the screen (a tab at the edge has no room on that side).
    const top = Math.max(4, q.top - pad), left = Math.max(4, q.left - pad);
    setBox({ top, left, width: Math.min(innerWidth - 4, q.right + pad) - left, height: Math.min(innerHeight - 4, q.bottom + pad) - top });
  }, [step]);
  useLayoutEffect(() => {
    measure();
    // Again as the screen settles: the menu opening, a scroll, a list still loading.
    const ts = [60, 200, 450].map((ms) => window.setTimeout(measure, ms));
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true); // scrolling happens inside <main>, and scroll does not bubble
    return () => { ts.forEach((t) => window.clearTimeout(t)); window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true); };
  }, [measure]);
  // Leaves the screen as it found it: a menu the tour opened is closed again.
  useEffect(() => () => { if (opened.current && menuBtn()?.getAttribute('aria-expanded') === 'true') menuBtn()?.click(); }, []);
  useEffect(() => { next.current?.focus(); }, [n]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') setN((x) => Math.min(x + 1, steps.length - 1));
      else if (e.key === 'ArrowLeft') setN((x) => Math.max(x - 1, 0));
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose, steps.length]);

  const place = placeFor(box);
  const arrowAt: CSSProperties | undefined = place.arrow == null ? undefined : place.side === 'right' ? { top: place.arrow } : { left: place.arrow };
  return (
    <div className={`tr-layer${box ? '' : ' tr-dim'}`} data-testid="tour">
      {box && <div className="tr-light" style={box} data-testid="tour-light" />}
      <div className={`tr-card tr-${place.side}`} style={place.style} role="dialog" aria-modal="true" aria-labelledby="tr-title" data-testid="tour-card-window">
        {arrowAt && <i className="tr-arrow" style={arrowAt} aria-hidden="true" data-testid="tour-arrow" />}
        <div className="tr-count" aria-hidden="true">{n + 1} of {steps.length}</div>
        <h2 id="tr-title">{step.title}</h2>
        <p>{step.text}</p>
        <div className="tr-btns">
          {!last && <button className="tr-btn tr-quiet" onClick={onClose}>Skip</button>}
          <span className="tr-grow" />
          {n > 0 && <button className="tr-btn" onClick={() => setN(n - 1)}>Back</button>}
          <button ref={next} className="tr-btn tr-main" data-testid="tour-next" onClick={() => (last ? onClose() : setN(n + 1))}>{last ? 'Done' : 'Next'}</button>
        </div>
      </div>
    </div>
  );
}

const START = 'pb-tour-start', SEEN = 'pb-tour-seen';
/** Replays the tour from anywhere (My info, the foot of the menu). */
export const startTour = () => window.dispatchEvent(new Event(START));

/**
 * Holds the tour for the signed-in person. It starts by itself the first time they open the installed app (from the
 * home screen); in a browser it is offered by <TourOffer> instead, so nothing jumps in front of someone mid-task.
 * `home` goes to the first screen, where the things the tour points at are.
 */
export function TourHost({ userId, role, home }: { userId: number; role: TourRole | null; home: () => void }) {
  const [open, setOpen] = useState(() => role != null && isStandalone() && !tourSeen(userId));
  useEffect(() => {
    const f = () => { home(); setOpen(true); };
    window.addEventListener(START, f);
    return () => window.removeEventListener(START, f);
  }, [home]);
  const close = useCallback(() => { markTourSeen(userId); window.dispatchEvent(new Event(SEEN)); setOpen(false); }, [userId]);
  return open && role ? <Tour role={role} onClose={close} /> : null;
}

/** The card that offers the tour to someone who has not seen it. ✕ (or taking the tour) closes it for good. */
export function TourOffer({ userId }: { userId: number }) {
  const [seen, setSeen] = useState(() => tourSeen(userId));
  useEffect(() => {
    const f = () => setSeen(true);
    window.addEventListener(SEEN, f);
    return () => window.removeEventListener(SEEN, f);
  }, []);
  if (seen || isStandalone()) return null; // the installed app has started the tour by itself
  return (
    <section className="tr-offer" data-testid="tour-card" aria-label="Tour of PTR">
      <div className="tr-offer-text"><b>New to PTR?</b><span>A one-minute look at where everything is.</span></div>
      <div className="tr-offer-btns">
        <button className="tr-btn tr-main" onClick={startTour}>Show me around</button>
        <button className="tr-x" aria-label="No thanks" onClick={() => { markTourSeen(userId); setSeen(true); }}>✕</button>
      </div>
    </section>
  );
}
