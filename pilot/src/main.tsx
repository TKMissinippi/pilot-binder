import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError, goToSignIn, type FormToSign, type Me, type MyBinder, type Sent } from './api';
import { saveBinder, loadBinder, clearAll, loadDraft } from './store';
import { navigate, usePath } from './router';
import { Loading, errText } from './ui';
import { syncPush } from './push';
import { StatusScreen } from './screens/Status';
import { ItemScreen } from './screens/Item';
import { ScanScreen } from './screens/Scan';
import { AlertsScreen } from './screens/Alerts';
import { ProfileScreen } from './screens/Profile';
import { SignScreen } from './screens/Sign';
import { SentDetail, SentScreen } from './screens/Sent';
import './styles.css';

function App() {
  const path = usePath();
  const [me, setMe] = useState<Me | null>(null);
  const [binder, setBinder] = useState<MyBinder | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What the pilot sent for approval and its results (null until loaded, or with no signal).
  const [sent, setSent] = useState<Sent[] | null>(null);
  const [, setSentSeen] = useState(0); // re-draws the list after "Nothing more to send"
  const [toSign, setToSign] = useState<FormToSign[]>([]);
  const [hasDraft, setHasDraft] = useState(false);
  // When there is no signal: the last dates this phone saw, and when.
  const [offlineSince, setOfflineSince] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const m = await api.get<Me>('/me');
      if (!m.pilotId) { location.replace('/'); return; } // staff without a binder of their own use the main app
      const b = await api.get<MyBinder>('/my/binder');
      setMe(m); setBinder(b); setError(null); setOfflineSince(null);
      saveBinder(m.id, m.name, b);
      api.get<{ entries: Sent[] }>('/my/sent?own=1').then((r) => setSent(r.entries), () => {});
      api.get<{ toSign: FormToSign[] }>('/forms/inbox').then((r) => setToSign(r.toSign), () => {});
      loadDraft(m.id).then((d) => setHasDraft(!!d));
      void syncPush(); // keeps reminders reaching this phone (push.ts)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return;
      const cached = e instanceof ApiError && e.status === 0 ? loadBinder() : null;
      if (cached) {
        setMe((cur) => cur ?? ({ id: cached.userId, name: cached.name, email: '', role: 'pilot', pilotId: -1, unread: 0, settings: { idleMinutes: 0, pilotsCanSeeDocs: false, pilotsCanUpload: true, pilotsCanEditProfile: false, currencyOnly: cached.b.currencyOnly ?? true } }));
        setBinder((cur) => cur ?? cached.b);
        setOfflineSince(cached.at);
      } else setError(errText(e));
    }
  }, []);
  useEffect(() => {
    const on = () => void load();
    window.addEventListener('online', on);
    return () => window.removeEventListener('online', on);
  }, [load]);
  useEffect(() => { void load(); }, [load]);

  // Fresh dates whenever the pilot comes back to the app.
  useEffect(() => {
    const f = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', f);
    return () => document.removeEventListener('visibilitychange', f);
  }, [load]);

  const signOut = useCallback(async () => {
    await clearAll(); // nothing of the pilot's stays on the phone after signing out
    try { sessionStorage.setItem('pb-signed-out', '1'); } catch { /* private mode */ } // the sign-in page then waits (web/src/pages/SignIn.tsx)
    await api.post('/auth/signout').catch(() => {});
    goToSignIn();
  }, []);
  useIdleSignOut(me?.settings.idleMinutes ?? null, signOut);
  const split = useMedia('(min-width: 1000px)');

  if (!me || !binder) {
    return <div className="boot"><img className="boot-logo" src="/pilot/missinippi-logo-600.png" alt="Missinippi Airways" />{error ? <Loading error={error} onRetry={() => void load()} /> : <Loading />}</div>;
  }

  const tab = path.startsWith('/scan') ? 'scan' : path.startsWith('/alerts') ? 'alerts' : path.startsWith('/me') ? 'me' : 'status';
  const itemMatch = path.match(/^\/item\/(\d+)/);
  const signMatch = path.match(/^\/sign\/(\d+)/);
  const sentMatch = path.match(/^\/sent(?:\/([rc]\d+))?\/?$/);
  const scanItem = new URLSearchParams(location.search).get('item');
  const statusScreen = (selected?: number) => <StatusScreen binder={binder} name={me.name} sent={sent ?? []} toSign={toSign} hasDraft={hasDraft} offlineSince={offlineSince} selected={selected} />;
  let screen;
  if (signMatch) screen = <SignScreen id={Number(signMatch[1])} onDone={() => void load()} />;
  else if (sentMatch && split) {
    // Wide screens: everything sent on the left, the chosen one's result on the right.
    const id = sentMatch[1] ?? null;
    screen = (
      <div className="split">
        <div className="split-list"><SentScreen sent={sent} selected={id ?? undefined} /></div>
        <div className="split-detail">{id ? <SentDetail sent={sent} binder={binder} id={id} embedded onChange={() => setSentSeen((n) => n + 1)} /> : <div className="split-empty">Choose one to see its result.</div>}</div>
      </div>
    );
  } else if (sentMatch) screen = sentMatch[1] ? <SentDetail sent={sent} binder={binder} id={sentMatch[1]} /> : <SentScreen sent={sent} />;
  else if (split && (tab === 'status' || itemMatch)) {
    // Tablet landscape: the list stays on the left, the chosen item opens on the right.
    const id = itemMatch ? Number(itemMatch[1]) : null;
    screen = (
      <div className="split">
        <div className="split-list">{statusScreen(id ?? undefined)}</div>
        <div className="split-detail">{id ? <ItemScreen binder={binder} itemId={id} sent={sent ?? []} embedded /> : <div className="split-empty">Choose an item to see its dates and details.</div>}</div>
      </div>
    );
  } else if (itemMatch) screen = <ItemScreen binder={binder} itemId={Number(itemMatch[1])} sent={sent ?? []} />;
  else if (tab === 'scan') screen = <ScanScreen binder={binder} userId={me.id} itemId={scanItem ? Number(scanItem) : null} onSent={() => void load()} />;
  else if (tab === 'alerts') screen = <AlertsScreen onRead={() => void load()} />;
  else if (tab === 'me') screen = <ProfileScreen me={me} onSignOut={signOut} />;
  else screen = statusScreen();

  return (
    <div className="app">
      <nav className="tabs" aria-label="Main">
        <img className="rail-logo" src="/pilot/missinippi-mark-128.png" alt="" />
        <Tab on={tab === 'status'} to="/" icon="◉" label="Status" />
        <Tab on={tab === 'scan'} to="/scan" icon="⎙" label="Scan" />
        <Tab on={tab === 'alerts'} to="/alerts" icon="🔔" label="Reminders" badge={me.unread} />
        <Tab on={tab === 'me'} to="/me" icon="☺" label="My info" />
      </nav>
      <main>{screen}</main>
    </div>
  );
}

function Tab({ on, to, icon, label, badge }: { on: boolean; to: string; icon: string; label: string; badge?: number }) {
  return (
    <a href={`/pilot${to === '/' ? '/' : to}`} className={on ? 'on' : ''} aria-current={on ? 'page' : undefined}
      onClick={(e) => { e.preventDefault(); navigate(to); }}>
      <span className="tab-icon" aria-hidden="true">{icon}{badge ? <i className="tab-badge">{badge > 9 ? '9+' : badge}</i> : null}</span>
      <span>{label}</span>
    </a>
  );
}

/** True while a CSS media query matches (follows rotation). */
function useMedia(q: string) {
  const [m, setM] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q);
    const f = () => setM(mq.matches);
    mq.addEventListener('change', f);
    return () => mq.removeEventListener('change', f);
  }, [q]);
  return m;
}

/** Signs out after the idle time the admin set (the server enforces the same limit). */
function useIdleSignOut(minutes: number | null, signOut: () => void) {
  const last = useRef(Date.now());
  useEffect(() => {
    if (!minutes) return;
    const bump = () => { last.current = Date.now(); };
    const evs = ['pointerdown', 'keydown', 'scroll', 'touchstart'];
    // capture: scrolling happens inside <main>, and scroll events do not bubble up to the window
    evs.forEach((e) => window.addEventListener(e, bump, { passive: true, capture: true }));
    const check = () => { if (Date.now() - last.current > minutes * 60_000) signOut(); };
    const t = window.setInterval(check, 30_000);
    document.addEventListener('visibilitychange', check); // phones pause timers in the background
    return () => { evs.forEach((e) => window.removeEventListener(e, bump, { capture: true })); window.clearInterval(t); document.removeEventListener('visibilitychange', check); };
  }, [minutes, signOut]);
}

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('/pilot/sw.js', { scope: '/pilot/' })
    .then(() => navigator.serviceWorker.ready)
    .then((reg) => {
      const files = [...document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>('script[src], link[rel=stylesheet], link[rel=modulepreload]')].map((e) => ('src' in e ? e.src : e.href));
      reg.active?.postMessage({ cache: files });
    })
    .catch(() => { /* the app still works without it */ });
}

/**
 * iPhone home-screen app: the page should fill the whole screen, but iOS can report a viewport short by the status bar
 * (a band of empty page under the tab bar). If the page ends above the bottom of the screen, size it to the screen.
 * iPhone only: an iPad window can be smaller than its screen (Split View, Stage Manager).
 */
function fitScreen() {
  const standalone = (navigator as { standalone?: boolean }).standalone === true || matchMedia('(display-mode: standalone)').matches;
  if (!standalone || !/iPhone|iPod/.test(navigator.userAgent)) return;
  const root = document.documentElement;
  root.classList.remove('pb-short');
  const portrait = matchMedia('(orientation: portrait)').matches;
  const full = portrait ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height); // never swapped on iOS
  if (document.body.getBoundingClientRect().bottom < full - 1) {
    root.style.setProperty('--app-h', `${full}px`);
    root.classList.add('pb-short');
  }
}
fitScreen();
window.addEventListener('resize', fitScreen);
// innerHeight is stale straight after turning the phone: measure again once it has settled.
window.addEventListener('orientationchange', () => setTimeout(fitScreen, 300));

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
