import { useEffect, useState } from 'react';
// A tiny router on the History API under /pilot/. The server sends the app's index.html for every /pilot/ path.
export const BASE = '/pilot';
/** The last move was Back (or Forward): a list can then open where the person left it. */
export let cameBack = false;
export function navigate(path: string, opts: { replace?: boolean } = {}) {
  const full = BASE + (path.startsWith('/') ? path : `/${path}`);
  if (full !== location.pathname + location.search) (opts.replace ? history.replaceState : history.pushState).call(history, null, '', full);
  window.dispatchEvent(new Event('pb:nav'));
  window.scrollTo(0, 0);
  document.querySelector('main')?.scrollTo(0, 0); // the app scrolls inside <main>, not the page
}
export function usePath() {
  const read = () => (location.pathname.startsWith(BASE) ? location.pathname.slice(BASE.length) : location.pathname) || '/';
  const [p, setP] = useState(read);
  useEffect(() => {
    const pop = () => { cameBack = true; setP(read()); };
    const nav = () => { cameBack = false; setP(read()); };
    window.addEventListener('popstate', pop); window.addEventListener('pb:nav', nav);
    return () => { window.removeEventListener('popstate', pop); window.removeEventListener('pb:nav', nav); };
  }, []);
  return p;
}
