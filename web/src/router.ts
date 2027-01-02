import { useEffect, useState } from 'react';
// A very small router on the History API: the server sends index.html for every non-API path.

// A screen with changes not yet saved can hold the page: it is asked before any move away, by a button, the menu or
// the browser's Back, and decides whether to go on.
let hold: { here: string; ask: (to: string) => void } | null = null;
export const holdPage = (ask: ((to: string) => void) | null) => { hold = ask && { here: location.pathname + location.search, ask }; };
window.addEventListener('popstate', (e) => {
  const to = location.pathname + location.search;
  if (!hold || to === hold.here) return;
  e.stopImmediatePropagation();
  history.pushState(null, '', hold.here);
  hold.ask(to);
});

export function navigate(path: string) {
  if (hold && path !== hold.here) return hold.ask(path);
  if (path !== location.pathname + location.search) history.pushState(null, '', path);
  window.dispatchEvent(new Event('pb:nav'));
  window.scrollTo(0, 0);
}
export function usePath() {
  const [p, setP] = useState(location.pathname + location.search);
  useEffect(() => {
    const f = () => setP(location.pathname + location.search);
    window.addEventListener('popstate', f); window.addEventListener('pb:nav', f);
    f(); // something on the page may have gone elsewhere as it was first drawn, before this listened (the tour, which starts on the Dashboard)
    return () => { window.removeEventListener('popstate', f); window.removeEventListener('pb:nav', f); };
  }, []);
  return p;
}

/** The setup wizard's address: known here so the wizard itself is loaded only by the people who open it. */
export const isSetupPath = (p: string) => p === '/setup' || p.startsWith('/setup?') || p.startsWith('/setup/');
