import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, setSignedOutHandler, type Me } from './api';
import { isSetupPath, navigate, usePath } from './router';
import { SignIn, SIGNED_OUT } from './pages/SignIn';
import { Forgot } from './pages/Forgot';
import { AdminShell, preloadOffice } from './admin/screens';
import { screen } from './screen';
import { lastActivity } from './activity';
import { Opening } from './ui';
import { dropKit, lock, meta as offlineMeta } from './offline/vault';
import { clearDrafts } from './offline/drafts';

const Welcome = screen(() => import('./pages/Welcome'), 'Welcome', { wait: <Opening /> });
const OutsideSign = screen(() => import('./pages/OutsideSign'), 'OutsideSign', { wait: <Opening /> });
const Setup = screen(() => import('./setup/Setup'), 'Setup', { wait: <Opening /> });
const OfflineApp = screen(() => import('./offline/OfflineForms'), 'OfflineApp', { wait: <Opening /> });

// The office app and the screen asked for start loading at once, beside the question of who is signed in.
if (!/^\/(welcome|forgot|outside-sign)/.test(location.pathname) && !isSetupPath(location.pathname)) preloadOffice(location.pathname);

export function App() {
  const path = usePath();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  // No connection to the office, on an iPad holding check forms saved for use with no signal (web/src/offline).
  const [offline, setOffline] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const loadMe = useCallback(() => {
    setRetrying(true);
    api.get<Me>('/me').then((m) => { setOffline(false); setMe(m); }, async (e) => {
      if (e instanceof ApiError && e.status === 401) { setOffline(false); setMe(null); }
      else if (e instanceof ApiError && (e.status === 0 || e.status >= 502) && await offlineMeta()) setOffline(true);
      else setError((e as Error).message);
    }).finally(() => setRetrying(false));
  }, []);
  // With no connection, tried again whenever the iPad says it is back online, and every half minute.
  useEffect(() => {
    if (!offline) return;
    window.addEventListener('online', loadMe);
    const t = window.setInterval(() => { if (navigator.onLine !== false) loadMe(); }, 30_000);
    return () => { window.removeEventListener('online', loadMe); window.clearInterval(t); };
  }, [offline, loadMe]);
  // An outside signer's link has no account (and on the signing address there is no /api/me at all).
  useEffect(() => { if (!location.pathname.startsWith('/outside-sign')) loadMe(); }, [loadMe]);
  useEffect(() => { setSignedOutHandler(() => setMe(null)); }, []);

  // The Sign out button also removes the check forms saved for use with no signal (never the signed ones waiting
  // to send); signing out after the idle time only locks them, so a kit saved at the office survives the drive out.
  // Forms half filled in on this device go with the Sign out button too, and stay after the idle sign-out.
  const signOut = useCallback(async (pressed: boolean = true) => {
    if (pressed === true) { await dropKit(); await clearDrafts(); } else lock();
    try { sessionStorage.setItem(SIGNED_OUT, '1'); } catch { /* private mode */ }
    await api.post('/auth/signout').catch(() => {});
    setMe(null);
    navigate('/signin');
  }, []);
  const idleSignOut = useCallback(() => { void signOut(false); }, [signOut]);
  useIdleSignOut(me ? me.settings.idleMinutes : null, idleSignOut);

  if (path.startsWith('/welcome')) return <Welcome />;
  if (path.startsWith('/forgot')) return <Forgot />;
  // An outside person's signing link: no account, so it never waits for /me.
  if (path.startsWith('/outside-sign')) return <OutsideSign />;
  if (isSetupPath(path)) return <Setup />;
  if (offline && me === undefined) return <OfflineApp retrying={retrying} onRetry={loadMe} />;
  if (me === undefined) return <Opening error={error} />;
  // A link from a notice (a result, the queue, a form to sign) opens that page after signing in.
  if (me === null) return <SignIn onSignedIn={() => { loadMe(); navigate(/^\/(sent|approvals|signing|reading|my-reading|calendar)(\/|$)/.test(path) ? path : '/'); }} />;
  // Pilots use the phone app, a separate build served at /pilot/ (same session cookie).
  if (me.role === 'pilot') { location.replace(/^\/(sent|my-reading)(\/|$)/.test(path) ? `/pilot${path}` : '/pilot/'); // a result link (/sent/r12) opens the same result there
    return <Opening>Opening your binder…</Opening>; }
  return <AdminShell me={me} onSignOut={() => void signOut(true)} />;
}

/** Signs out in this browser after the idle time the admin set. The server enforces the same limit on its side. */
function useIdleSignOut(minutes: number | null, signOut: () => void) {
  useEffect(() => {
    if (!minutes) return;
    const t = window.setInterval(() => { if (Date.now() - lastActivity() > minutes * 60_000) signOut(); }, 30_000);
    return () => window.clearInterval(t);
  }, [minutes, signOut]);
}
