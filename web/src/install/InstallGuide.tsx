// The "put it on your phone" card and the step-by-step window it opens, with an arrow on the screen pointing at the
// button to tap first. Used by the admin app and the pilots' phone app; the steps come from install.ts.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { guideFor, hideInstall, installHidden, isStandalone, promptInstall, useInstall, type Guide, type Icon } from './install';
import './install.css';

const ICONS: Record<Icon, ReactNode> = {
  share: <><path d="M12 15V3.5M8 7l4-4 4 4" /><path d="M8.5 10.5H6.8A1.8 1.8 0 0 0 5 12.3v6.9A1.8 1.8 0 0 0 6.8 21h10.4a1.8 1.8 0 0 0 1.8-1.8v-6.9a1.8 1.8 0 0 0-1.8-1.8h-1.7" /></>,
  add: <><rect x="4" y="4" width="16" height="16" rx="4" /><path d="M12 8.5v7M8.5 12h7" /></>,
  'dots-v': <><circle cx="12" cy="5.5" r="1.3" fill="currentColor" /><circle cx="12" cy="12" r="1.3" fill="currentColor" /><circle cx="12" cy="18.5" r="1.3" fill="currentColor" /></>,
  'dots-h': <><circle cx="5.5" cy="12" r="1.3" fill="currentColor" /><circle cx="12" cy="12" r="1.3" fill="currentColor" /><circle cx="18.5" cy="12" r="1.3" fill="currentColor" /></>,
  lines: <path d="M5 7.500h14M5 12h14M5 16.500h14" />,
  install: <><path d="M12 4v10.500M7.8 10.5 12 14.700l4.2-4.2" /><path d="M5 19.500h14" /></>,
  home: <><path d="M4.5 11 12 4.5 19.5 11" /><path d="M6.5 9.800V19.500h11V9.8" /></>,
  open: <><path d="M13.5 4.500h6v6M19.5 4.5 11 13" /><path d="M18 14v4.200A1.8 1.8 0 0 1 16.2 20H5.800A1.8 1.8 0 0 1 4 18.200V7.800A1.8 1.8 0 0 1 5.8 6H10" /></>,
};
const Ico = ({ i }: { i: Icon }) => <svg className="ig-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ICONS[i]}</svg>;

const WHERE: Record<Guide['device'], string> = { iphone: 'your iPhone', ipad: 'your iPad', android: 'your phone', desktop: 'this computer' };
const env = () => ({ ua: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints });

/** The window with the steps. `app` is the name the icon gets. */
export function InstallGuide({ app, onClose }: { app: string; onClose: () => void }) {
  const guide = useMemo(() => guideFor(env(), app), [app]);
  const { canPrompt, installed } = useInstall();
  const [busy, setBusy] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    close.current?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  // The arrow points at the browser's own button, so it only makes sense while the written steps are what to follow.
  const point = !installed && !canPrompt ? guide.point : undefined;

  return (
    <div className={`ig-scrim${point ? ` ig-at-${point}` : ''}`} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ig-sheet" role="dialog" aria-modal="true" aria-labelledby="ig-title" data-testid="install-guide" data-device={guide.device} data-browser={guide.browser}>
        <div className="ig-head">
          <h2 id="ig-title">{installed ? `${app} is installed` : guide.cannot ? `${app} on ${WHERE[guide.device]}` : `Put ${app} on ${WHERE[guide.device]}`}</h2>
          <button ref={close} className="ig-x" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {installed ? (
          <p className="ig-done" role="status">Done. Look for the <b>{app}</b> icon on your {guide.device === 'desktop' ? 'computer' : 'home screen'} and open it from there from now on.</p>
        ) : (
          <>
            {canPrompt && (
              <div className="ig-one">
                <button className="ig-btn" disabled={busy} data-testid="install-now" onClick={async () => { setBusy(true); await promptInstall(); setBusy(false); }}>
                  <Ico i="install" /> Install {app}
                </button>
                <p className="ig-hint">Your {guide.device === 'desktop' ? 'browser' : 'phone'} asks you to confirm. Tap <b>Install</b>.</p>
                <p className="ig-or">If nothing happens, do it by hand:</p>
              </div>
            )}
            <ol className="ig-steps">
              {guide.steps.map((s, n) => (
                <li key={n}>
                  <span className="ig-num" aria-hidden="true">{n + 1}</span>
                  <span className="ig-step"><span className="ig-text"><Ico i={s.icon} /> {s.text}</span>{s.hint && <span className="ig-hint">{s.hint}</span>}</span>
                </li>
              ))}
            </ol>
            {guide.note && <p className="ig-note">{guide.note}</p>}
          </>
        )}
        <button className="ig-btn ig-plain" onClick={onClose}>{installed ? 'Close' : 'Close for now'}</button>
      </div>
      {point && <div className="ig-arrow" aria-hidden="true" data-testid="install-arrow"><span>Tap here first</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v17M5 13l7 7 7-7" /></svg></div>}
    </div>
  );
}

/**
 * The card that offers it: shown in a browser only, never once the app runs from the home screen, and not again in
 * this browser after ✕. `always` is the row in the phone app's My info, which stays so the steps can be found again.
 */
export function InstallCard({ app, always = false, className = '' }: { app: string; always?: boolean; className?: string }) {
  const [hidden, setHidden] = useState(installHidden);
  const [open, setOpen] = useState(false);
  const { canPrompt, installed } = useInstall();
  const guide = useMemo(() => guideFor(env(), app), [app]);
  if (isStandalone() || (!always && (hidden || (guide.cannot && !canPrompt)))) return null;
  if (installed && !open && !always) return null;
  // With the browser's Install window on offer, the button opens it straight away; the steps window follows either
  // way: "installed" after a yes, the taps to do it by hand after a no.
  const phone = guide.device !== 'desktop';
  return (
    <section className={`ig-card ${className}`} data-testid="install-card" aria-label={`Install ${app}`}>
      <div className="ig-card-text">
        <b>Put {app} on {WHERE[guide.device]}</b>
        <span>{phone ? 'It gets its own icon, opens full screen and can send you reminders.' : 'It gets its own icon and its own window.'}</span>
      </div>
      <div className="ig-card-btns">
        <button className="ig-btn" data-testid="install-show" onClick={async () => { if (canPrompt) await promptInstall(); setOpen(true); }}>{canPrompt ? 'Install' : phone ? 'Show me where to tap' : 'Show me how'}</button>
        {!always && <button className="ig-x" aria-label="Hide this" onClick={() => { hideInstall(); setHidden(true); }}>✕</button>}
      </div>
      {open && <InstallGuide app={app} onClose={() => setOpen(false)} />}
    </section>
  );
}
