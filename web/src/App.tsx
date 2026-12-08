import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, setSignedOutHandler, type Me } from './api';
import { navigate, usePath } from './router';
import { SignIn, SIGNED_OUT } from './pages/SignIn';
import { Welcome } from './pages/Welcome';
import { Forgot } from './pages/Forgot';
import { OutsideSign } from './pages/OutsideSign';
import { AdminShell } from './admin/Shell';
import { Loading } from './ui';
import { Setup, isSetupPath } from './setup/Setup';

export function App() {
  const path = usePath();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  const loadMe = useCallback(() => {
    api.get<Me>('/me').then(setMe, (e) => {
      if (e instanceof ApiError && e.status === 401) setMe(null);
      else setError((e as Error).message);
    });
  }, []);
  // An outside signer's link has no account (and on the signing address there is no /api/me at all).
  useEffect(() => { if (!location.pathname.startsWith('/outside-sign')) loadMe(); }, [loadMe]);
  useEffect(() => { setSignedOutHandler(() => setMe(null)); }, []);

  const signOut = useCallback(async () => {
    try { sessionStorage.setItem(SIGNED_OUT, '1'); } catch { /* private mode */ }
    await api.post('/auth/signout').catch(() => {});
    setMe(null);
    navigate('/signin');
  }, []);
  useIdleSignOut(me ? me.settings.idleMinutes : null, signOut);

  if (path.startsWith('/welcome')) return <Welcome />;
  if (path.startsWith('/forgot')) return <Forgot />;
  // An outside person's signing link: no account, so it never waits for /me.
  if (path.startsWith('/outside-sign')) return <OutsideSign />;
  if (isSetupPath(path)) return <Setup />;
  if (me === undefined) return <div className="center-page"><div className="auth-card"><Loading error={error} /></div></div>;
  // A link from a notice (a result, the queue, a form to sign) opens that page after signing in.
  if (me === null) return <SignIn onSignedIn={() => { loadMe(); navigate(/^\/(sent|approvals|signing)(\/|$)/.test(path) ? path : '/'); }} />;
  // Pilots use the phone app, a separate build served at /pilot/ (same session cookie).
  if (me.role === 'pilot') { location.replace(/^\/sent(\/|$)/.test(path) ? `/pilot${path}` : '/pilot/'); // a result link (/sent/r12) opens the same result there
    return <div className="center-page"><div className="auth-card"><Loading>Opening your binder…</Loading></div></div>; }
  return <AdminShell me={me} onSignOut={signOut} />;
}

/** Signs out in this browser after the idle time the admin set. The server enforces the same limit on its side. */
function useIdleSignOut(minutes: number | null, signOut: () => void) {
  const last = useRef(Date.now());
  useEffect(() => {
    if (!minutes) return;
    const bump = () => { last.current = Date.now(); };
    const evs = ['pointerdown', 'keydown', 'scroll', 'touchstart'];
    evs.forEach((e) => window.addEventListener(e, bump, { passive: true }));
    const t = window.setInterval(() => { if (Date.now() - last.current > minutes * 60_000) signOut(); }, 30_000);
    return () => { evs.forEach((e) => window.removeEventListener(e, bump)); window.clearInterval(t); };
  }, [minutes, signOut]);
}
