import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError, goToSignIn, type FormToSign, type Me, type MyBinder, type Sent } from './api';
import { saveBinder, loadBinder, clearAll, loadDraft } from './store';
import { goBack, navigate, usePath } from './router';
import { Loading, errText, BrandLockup } from './ui';
import { syncPush } from './push';
import { Icon, type IconName } from './icons';
import { StatusScreen } from './screens/Status';
import { BinderScreen } from './screens/Binder';
import { ItemScreen } from './screens/Item';
import { ScanScreen } from './screens/Scan';
import { AlertsScreen } from './screens/Alerts';
import { ProfileScreen } from './screens/Profile';
import { SignScreen } from './screens/Sign';
import { SentDetail, SentScreen, needsYou } from './screens/Sent';
import { ReadingScreen, type MyReading } from './screens/Reading';
import type { Booked } from './screens/Booked';
import { ScheduleScreen, type MySchedule } from './screens/Schedule';
import { Reader } from '../../web/src/reading/Reader';
import { DocViewerHost } from '../../web/src/DocViewer';
import { TourHost } from '../../web/src/tour/Tour';
import '../../web/src/theme.css';
import './styles.css';
import { startTouches } from '../../web/src/touch';

function App() {
  const path = usePath();
  const [me, setMe] = useState<Me | null>(null);
  const [binder, setBinder] = useState<MyBinder | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What the pilot sent for approval and its results (null until loaded, or with no signal).
  const [sent, setSent] = useState<Sent[] | null>(null);
  const [, setSentSeen] = useState(0); // re-draws the list after "Nothing more to send"
  const [toSign, setToSign] = useState<FormToSign[]>([]);
  const [reading, setReading] = useState<MyReading | null>(null); // Required reading: to read and sign, manuals
  const [booked, setBooked] = useState<Booked[]>([]); // Training calendar: what they are booked on
  const [sched, setSched] = useState<MySchedule | null>(null); // Rotations: the published schedule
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
      api.get<MyReading>('/my/reading').then(setReading, () => {});
      api.get<{ events: Booked[] }>('/my/calendar').then((r) => setBooked(r.events), () => {});
      api.get<MySchedule>('/my/schedule').then(setSched, () => {});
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

  // A scan started or removed on the Scan tab: Status says so as soon as the pilot is back on it.
  const userId = me?.id;
  useEffect(() => { if (userId != null) void loadDraft(userId).then((d) => setHasDraft(!!d)); }, [path, userId]);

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
    return <div className="boot"><BrandLockup className="boot-logo" />{error ? <Loading error={error} onRetry={() => void load()} /> : <Loading />}</div>;
  }

  const tab = path.startsWith('/scan') ? 'scan' : path.startsWith('/alerts') ? 'alerts' : path.startsWith('/my-reading') || path.startsWith('/read/') ? 'reading' : path.startsWith('/me') || path.startsWith('/schedule') ? 'me' : path.startsWith('/binder') || path.startsWith('/item/') ? 'binder' : 'status';
  const readMatch = path.match(/^\/read\/(\d+)/);
  const itemMatch = path.match(/^\/item\/(\d+)/);
  const signMatch = path.match(/^\/sign\/(\d+)/);
  const sentMatch = path.match(/^\/sent(?:\/([rc]\d+))?\/?$/);
  const scanItem = new URLSearchParams(location.search).get('item');
  let screen;
  if (readMatch) screen = <><ReadingScreen reading={reading} offline={!!offlineSince} /><Reader api={api} revisionId={Number(readMatch[1])} onClose={() => { goBack('/my-reading'); void load(); }} onOpen={(r) => navigate(`/read/${r}`, { replace: true })} onSigned={() => void load()} key={readMatch[1]} /></>;
  else if (tab === 'reading') screen = <ReadingScreen reading={reading} offline={!!offlineSince} />;
  else if (path.startsWith('/schedule')) screen = <ScheduleScreen />;
  else if (signMatch) screen = <SignScreen id={Number(signMatch[1])} onDone={() => void load()} />;
  else if (sentMatch && split) {
    // Wide screens: everything sent on the left, the chosen one's result on the right.
    const id = sentMatch[1] ?? null;
    screen = (
      <div className="split">
        <div className="split-list"><SentScreen sent={sent} selected={id ?? undefined} /></div>
        <div className="split-detail">{id ? <SentDetail sent={sent} binder={binder} id={id} embedded onChange={() => setSentSeen((n) => n + 1)} /> : <div className="split-empty">Choose one from the list</div>}</div>
      </div>
    );
  } else if (sentMatch) screen = sentMatch[1] ? <SentDetail sent={sent} binder={binder} id={sentMatch[1]} onChange={() => setSentSeen((n) => n + 1)} /> : <SentScreen sent={sent} />;
  else if (split && tab === 'binder') {
    // Wide screens: the binder stays on the left, the chosen item opens on the right.
    const id = itemMatch ? Number(itemMatch[1]) : null;
    screen = (
      <div className="split">
        <div className="split-list"><BinderScreen binder={binder} selected={id ?? undefined} /></div>
        <div className="split-detail" key={id}>{id ? <ItemScreen binder={binder} itemId={id} sent={sent ?? []} booked={booked} embedded /> : <div className="split-empty">Choose an item</div>}</div>
      </div>
    );
  } else if (itemMatch) screen = <ItemScreen binder={binder} itemId={Number(itemMatch[1])} sent={sent ?? []} booked={booked} />;
  else if (tab === 'binder') screen = <BinderScreen binder={binder} />;
  else if (tab === 'scan') screen = <ScanScreen binder={binder} userId={me.id} itemId={scanItem ? Number(scanItem) : null} onSent={() => void load()} />;
  else if (tab === 'alerts') screen = <AlertsScreen onRead={() => void load()} opens={(id) => binder.items.some((i) => i.itemId === id)} />;
  else if (tab === 'me') screen = <ProfileScreen me={me} onSignOut={signOut} schedule={!!sched?.groups.length} />;
  else screen = <StatusScreen binder={binder} name={me.name} sent={sent ?? []} toSign={toSign} reading={reading?.toSign ?? []} booked={booked} hasDraft={hasDraft} offlineSince={offlineSince} />;

  return (
    <div className="app">
      <nav className="tabs" aria-label="Main">
        <img className="rail-logo" src="/pilot/missinippi-mark-128.png" alt="" /><b className="rail-ptr" aria-hidden="true">PTR</b>
        <Tab on={tab === 'status'} to="/" icon="status" label="Status" badge={(reading?.toSign.length ?? 0) + toSign.length + (sent ?? []).filter((e) => needsYou(e)).length} />
        <Tab on={tab === 'binder'} to="/binder" icon="binder" label="Binder" />
        <Tab on={tab === 'scan'} to="/scan" icon="scan" label="Scan" />
        <Tab on={tab === 'alerts'} to="/alerts" icon="alerts" label="Reminders" badge={me.unread} />
        <Tab on={tab === 'me' || tab === 'reading'} to="/me" icon="me" label="My info" />
      </nav>
      <main>{screen}</main>
      {me.pilotId !== -1 && <TourHost role="pilot" seen={!!me.tourSeen} onSeen={tourSeen} home={goHome} />}
    </div>
  );
}

const goHome = () => navigate('/');
const tourSeen = () => { void api.post('/me/tour-seen').catch(() => { /* it plays once more next time: harmless */ }); };

function Tab({ on, to, icon, label, badge }: { on: boolean; to: string; icon: IconName; label: string; badge?: number }) {
  return (
    <a href={`/pilot${to === '/' ? '/' : to}`} data-tour={icon} className={on ? 'on' : ''} aria-current={on ? 'page' : undefined}
      onClick={(e) => { e.preventDefault(); navigate(to); }}>
      <span className="tab-icon" aria-hidden="true"><Icon i={icon} w={on ? 2.1 : 1.7} />{badge ? <i className="tab-badge">{badge > 9 ? '9+' : badge}</i> : null}</span>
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
      for (const e of performance.getEntriesByType('resource')) if (e.name.endsWith('.woff2')) files.push(e.name); // the typeface, for no signal
      reg.active?.postMessage({ cache: files });
    })
    .catch(() => { /* the app still works without it */ });
}

/**
 * iPhone home-screen app: iOS can report a viewport short of the screen by the status bar's height and paints nothing in
 * the strip below it. Stretching the page over that strip cut the tab bar in half (labels and the bottom of the icons
 * went into the blank strip), so the page stays inside the viewport and --home-gap tells the CSS how tall the strip is:
 * it already covers the home bar, so the tab bar needs that much less space for it.
 * iPhone only: an iPad window can be smaller than its screen (Split View, Stage Manager).
 */
function fitScreen() {
  const standalone = (navigator as { standalone?: boolean }).standalone === true || matchMedia('(display-mode: standalone)').matches;
  if (!standalone || !/iPhone|iPod/.test(navigator.userAgent)) return;
  const root = document.documentElement;
  const portrait = matchMedia('(orientation: portrait)').matches;
  const full = portrait ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height); // never swapped on iOS
  const gap = Math.round(full - window.innerHeight);
  // A gap bigger than the status bar is a keyboard or a stale reading, not the blank strip.
  if (gap > 1 && gap < 80) { root.style.setProperty('--home-gap', `${gap}px`); root.classList.add('pb-short'); }
  else { root.style.removeProperty('--home-gap'); root.classList.remove('pb-short'); }
}
fitScreen();
window.addEventListener('resize', fitScreen);
// innerHeight is stale straight after turning the phone: measure again once it has settled.
window.addEventListener('orientationchange', () => setTimeout(fitScreen, 300));

startTouches();
createRoot(document.getElementById('root')!).render(<StrictMode><App /><DocViewerHost /></StrictMode>);
