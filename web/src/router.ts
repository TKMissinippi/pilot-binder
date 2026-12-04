import { useEffect, useState } from 'react';
// A very small router on the History API: the server sends index.html for every non-API path.
export function navigate(path: string) {
  if (path !== location.pathname + location.search) history.pushState(null, '', path);
  window.dispatchEvent(new Event('pb:nav'));
  window.scrollTo(0, 0);
}
export function usePath() {
  const [p, setP] = useState(location.pathname + location.search);
  useEffect(() => {
    const f = () => setP(location.pathname + location.search);
    window.addEventListener('popstate', f); window.addEventListener('pb:nav', f);
    return () => { window.removeEventListener('popstate', f); window.removeEventListener('pb:nav', f); };
  }, []);
  return p;
}
