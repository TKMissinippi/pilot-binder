// The tour itself (one small window at a time, with the thing it talks about lit up on the screen) and the card that
// offers it. The steps are in steps.ts.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isStandalone } from '../install/install';
import { markTourSeen, stepsFor, tourSeen, type TourRole, type TourStep } from './steps';
import './tour.css';

type Box = { top: number; left: number; width: number; height: number };
const shown = (e: Element) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
/** The step's target as it is on the screen now. On a phone the office menu is folded: then the Menu button stands in. */
function find(step: TourStep): { el: Element; folded: boolean } | null {
  if (!step.target) return null;
  const el = [...document.querySelectorAll(step.target)].find(shown);
  if (el) return { el, folded: false };
  const menu = document.querySelector('.menu-btn');
  return menu && shown(menu) ? { el: menu, folded: true } : null;
}

export function Tour({ role, onClose }: { role: TourRole; onClose: () => void }) {
  // Only what this person has: a step about a screen that is not in their menu is left out.
  // (Worked out once the first screen is drawn: the tour may have just sent the app there.)
  const [steps, setSteps] = useState<TourStep[]>(() => stepsFor(role).filter((s) => !s.target));
  useLayoutEffect(() => { setSteps(stepsFor(role).filter((s) => !s.target || document.querySelector(s.target))); }, [role]);
  const [n, setN] = useState(0);
  const [box, setBox] = useState<Box | null>(null);
  const [folded, setFolded] = useState(false);
  const next = useRef<HTMLButtonElement>(null);
  const step = steps[Math.min(n, steps.length - 1)];
  const last = n >= steps.length - 1;

  const measure = useCallback(() => {
    const f = find(step);
    if (!f) { setBox(null); setFolded(false); return; }
    const r = f.el.getBoundingClientRect();
    // Off the screen (further down a list): bring it into view, and measure again once it has moved.
    if (r.bottom < 0 || r.top > innerHeight) f.el.scrollIntoView({ block: 'center' });
    const q = f.el.getBoundingClientRect();
    const pad = 6;
    // A ring a little wider than the thing, kept on the screen (a tab at the edge has no room on that side).
    const top = Math.max(4, q.top - pad), left = Math.max(4, q.left - pad);
    setBox({ top, left, width: Math.min(innerWidth - 4, q.right + pad) - left, height: Math.min(innerHeight - 4, q.bottom + pad) - top });
    setFolded(f.folded);
  }, [step]);
  useLayoutEffect(() => {
    measure();
    const t = window.setTimeout(measure, 300); // after a scroll or the menu settling
    window.addEventListener('resize', measure);
    return () => { window.clearTimeout(t); window.removeEventListener('resize', measure); };
  }, [measure]);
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

  // The window keeps clear of what it points at: top of the screen when that is low, bottom when it is high.
  // On a wide screen the menu is down the left side, so the window sits right beside the entry it is about.
  const wide = innerWidth > 860;
  const beside = !!box && wide && box.left + box.width < innerWidth * 0.4;
  const place = !box ? 'mid' : beside ? 'side' : wide ? 'mid' : box.top > innerHeight - (box.top + box.height) ? 'top' : 'bottom'; // on a phone: the side with more room
  const at = beside && box ? { left: box.left + box.width + 20, top: Math.max(16, Math.min(box.top, innerHeight - 340)) } : undefined;
  return (
    <div className={`tr-layer${box ? '' : ' tr-dim'}`} data-testid="tour">
      {box && <div className="tr-light" style={box} data-testid="tour-light" />}
      <div className={`tr-card tr-${place}`} style={at} role="dialog" aria-modal="true" aria-labelledby="tr-title">
        <div className="tr-count" aria-hidden="true">{n + 1} of {steps.length}</div>
        <h2 id="tr-title">{step.title}</h2>
        <p>{step.text}</p>
        {folded && <p className="tr-hint">On a phone it is under <b>Menu</b>, lit up here.</p>}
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
