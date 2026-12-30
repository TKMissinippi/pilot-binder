import { useEffect, useLayoutEffect, useRef, useState } from 'react';
// A tiny router on the History API under /pilot/. The server sends the app's index.html for every /pilot/ path.
export const BASE = '/pilot';
/** The last move was Back (or Forward): a list can then open where the person left it. */
export let cameBack = false;
/** What scrolls: the list beside an open item on a wide screen, or else the whole screen. */
export const scroller = () => document.querySelector('.split-list') ?? document.querySelector('main');
// How far down each address was when it was left, so Back returns to the same place.
const places = new Map<string, number>();
const here = () => location.pathname + location.search;

export function navigate(path: string, opts: { replace?: boolean } = {}) {
  const full = BASE + (path.startsWith('/') ? path : `/${path}`);
  if (full !== here()) {
    places.set(here(), scroller()?.scrollTop ?? 0);
    // `inApp`: the entry before this one is a screen of this app, so Back can go to it (goBack).
    if (opts.replace) history.replaceState(history.state, '', full);
    else history.pushState({ inApp: true }, '', full);
  }
  window.dispatchEvent(new Event('pb:nav'));
  window.scrollTo(0, 0);
  toTop(); // the app scrolls inside <main>, not the page
}
export const toTop = () => document.querySelector('main')?.scrollTo(0, 0);
/** Back to the screen this one was opened from; opened from an email or a notification, to `otherwise`. */
export function goBack(otherwise: string) {
  if ((history.state as { inApp?: boolean } | null)?.inApp) history.back(); else navigate(otherwise, { replace: true });
}
/** Runs when this address is asked for again while it is already open: its own tab, tapped a second time. */
export function useAskedAgain(path: string, f: () => void) {
  const fn = useRef(f); fn.current = f;
  useEffect(() => {
    const on = () => { if (location.pathname === BASE + path) fn.current(); };
    window.addEventListener('pb:nav', on);
    return () => window.removeEventListener('pb:nav', on);
  }, [path]);
}
export function usePath() {
  const read = () => (location.pathname.startsWith(BASE) ? location.pathname.slice(BASE.length) : location.pathname) || '/';
  const [p, setP] = useState(read);
  const [pops, setPops] = useState(0);
  useEffect(() => {
    const pop = () => { cameBack = true; setP(read()); setPops((n) => n + 1); };
    const nav = () => { cameBack = false; setP(read()); };
    window.addEventListener('popstate', pop); window.addEventListener('pb:nav', nav);
    return () => { window.removeEventListener('popstate', pop); window.removeEventListener('pb:nav', nav); };
  }, []);
  // After Back: where the screen was left. A list still on its way from the server is waited for, for a moment.
  useLayoutEffect(() => {
    if (!pops) return;
    const y = places.get(here()) ?? 0;
    let n = 0, t = 0;
    const put = () => {
      const s = scroller();
      s?.scrollTo(0, y);
      if (s && s.scrollTop < y - 1 && ++n < 15) t = window.setTimeout(put, 60);
    };
    put();
    const stop = () => clearTimeout(t);
    window.addEventListener('pointerdown', stop); window.addEventListener('pb:nav', stop);
    return () => { stop(); window.removeEventListener('pointerdown', stop); window.removeEventListener('pb:nav', stop); };
  }, [pops]);
  return p;
}
