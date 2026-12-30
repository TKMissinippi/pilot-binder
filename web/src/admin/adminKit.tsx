// The parts every Admin tools screen is built from: the tabs between related tools, a panel that slides in from the
// side for one person or one item, a search box, a bar that appears when something is not saved, and a file button.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { holdPage, navigate } from '../router';
import { Flash, Modal } from '../ui';
import './admin.css';

/** Tools that belong together open as tabs of one another. The rest stand alone. */
const TOGETHER: { label: string; tabs: [string, string][] }[] = [
  { label: 'Access', tabs: [['/users', 'Users'], ['/access-levels', 'Access levels'], ['/who-can', 'Who can do what']] },
  { label: 'Jobs and tags', tabs: [['/tags', 'Tags and positions'], ['/departments', 'Departments']] },
  { label: 'Training requirements', tabs: [['/training', 'Items'], ['/requirements', 'What each tag requires'], ['/validity-rules', 'Validity rules'], ['/binder-layout', 'Binder layout']] },
  { label: 'Server', tabs: [['/health', 'Server health'], ['/updates', 'Updates'], ['/recover', 'Bring back from a backup'], ['/go-live', 'Go-live checklist']] },
];

// A screen with changes not yet saved says so here, so no tab, menu or Back button drops them without asking.
const unsaved = new Set<object>();
let ask: ((go: () => void) => void) | null = null;
const hold = () => holdPage(unsaved.size && ask ? (to) => leave(() => navigate(to)) : null);
export function useUnsaved(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const me = {};
    unsaved.add(me); hold();
    const stop = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', stop);
    return () => { unsaved.delete(me); hold(); window.removeEventListener('beforeunload', stop); };
  }, [dirty]);
}
/** Does it now, or asks first when something is not saved. */
export function leave(go: () => void) { if (unsaved.size && ask) ask(go); else go(); }

/** The way back to Admin tools, and the tabs of the tools related to this one. */
export function AdminTrail({ path, home }: { path: string; home: string }) {
  const group = TOGETHER.find((g) => g.tabs.some(([p]) => p === path));
  const [leaving, setLeaving] = useState<{ go: () => void } | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setLeaving(null);
    const on = strip.current?.querySelector<HTMLElement>('.on');
    if (on && strip.current) strip.current.scrollLeft = on.offsetLeft - strip.current.offsetLeft - 16;
  }, [path]);
  useEffect(() => { ask = (go) => setLeaving({ go }); hold(); return () => { ask = null; hold(); }; }, []);
  const go = (to: string) => { if (to !== path) navigate(to); };
  return (
    <>
      <button className="btn link tools-back" onClick={() => go(home)}>‹ Admin tools</button>
      {group && (
        <div className="tabs hub-tabs no-print" role="tablist" aria-label={group.label} ref={strip}>
          {group.tabs.map(([p, label]) => <button key={p} role="tab" aria-selected={p === path} className={p === path ? 'on' : ''} onClick={() => go(p)}>{label}</button>)}
        </div>
      )}
      {leaving && createPortal(
        <div className="adm-ask"><Modal title="Your changes aren't saved" onClose={() => setLeaving(null)}>
          <div className="row"><button className="btn primary" autoFocus onClick={() => setLeaving(null)}>Stay</button><button className="btn" onClick={() => { const { go: on } = leaving; setLeaving(null); unsaved.clear(); hold(); on(); }}>Leave without saving</button></div>
        </Modal></div>, document.body)}
    </>
  );
}

const PATHS = {
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14M20 20l-4-4',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  cross: 'M6 6l12 12M18 6L6 18',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z',
  trash: 'M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v5M14 11v5',
  alert: 'M12 8v5M12 16.5h.01M12 3.5l9 16H3z',
  up: 'M12 19V6M6 12l6-6 6 6', down: 'M12 5v13M6 12l6 6 6-6',
  right: 'M9 5l7 7-7 7',
} as const;
export function Ico({ d, size = 18 }: { d: keyof typeof PATHS; size?: number }) {
  return <svg className="adm-ico" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={PATHS[d]} /></svg>;
}

export function Search({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  return <label className="adm-search"><Ico d="search" /><input type="search" aria-label={label} placeholder={placeholder ?? label} value={value} onChange={(e) => onChange(e.target.value)} /></label>;
}

/** What just happened, or why it didn't. Stays in view however far down the page the button was. */
export function Said({ msg, onClose, err, onErr, children }: { msg?: string | null; onClose?: () => void; err?: string | null; onErr?: () => void; children?: ReactNode }) {
  if (!msg && !err) return null;
  return (
    <div className="adm-said">
      {msg && <Flash msg={msg} onClose={onClose!} />}
      {err && <div className="flash err" role="alert"><span>{err}</span><span className="row" style={{ gap: 12 }}>{children}<button className="btn link" onClick={onErr}>Dismiss</button></span></div>}
    </div>
  );
}

const CAN_FOCUS = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]';

/** One person or one item, opened beside the list it was picked from. Its buttons stay in view at the foot. */
export function Panel({ title, sub, lead, onClose, children, foot, wide, err, unsaved: lost }: {
  title: string; sub?: ReactNode; lead?: ReactNode; onClose: () => void; children: ReactNode; foot?: ReactNode; wide?: boolean;
  /** Why the last button didn't work: kept above the part that scrolls. */ err?: string | null;
  /** What closing would lose, in a sentence. Closing asks first while this is set. */ unsaved?: string | false;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [asking, setAsking] = useState(false);
  useUnsaved(!!lost);
  useEffect(() => { if (!lost) setAsking(false); }, [lost]);
  const shut = () => (lost ? setAsking(true) : onClose());
  const close = useRef(shut);
  close.current = shut;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (!box.current?.contains(document.activeElement)) box.current?.focus();
    // Escape closes what is on top: a question opened over the panel goes first.
    const key = (e: KeyboardEvent) => {
      if (document.querySelector('.modal')) return;
      if (e.key === 'Escape') close.current();
      if (e.key !== 'Tab' || !box.current) return;
      // Tab goes round inside the panel, not into the page behind it.
      const all = [...box.current.querySelectorAll<HTMLElement>(CAN_FOCUS)].filter((x) => x.getClientRects().length);
      const at = document.activeElement, first = all[0], last = all[all.length - 1];
      if (!box.current.contains(at) || at === (e.shiftKey ? first : last) || (e.shiftKey && at === box.current)) { e.preventDefault(); (e.shiftKey ? last : first)?.focus(); }
    };
    window.addEventListener('keydown', key);
    const scroll = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', key); document.body.style.overflow = scroll; before?.focus?.(); };
  }, []);
  return (
    <div className="adm-panel-back" onMouseDown={(e) => e.target === e.currentTarget && shut()}>
      <div className={`adm-panel${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={box}>
        <header>{lead}<div className="grow"><h2>{title}</h2>{sub && <div className="small muted">{sub}</div>}</div>
          <button className="icon-btn adm-x" aria-label="Close" onClick={shut}><Ico d="cross" size={20} /></button></header>
        {err && <div className="flash err adm-panel-said" role="alert">{err}</div>}
        {asking && (
          <div className="flash warn adm-panel-said" role="alert"><span>{lost}</span>
            <span className="row" style={{ gap: 6 }}><button className="btn small" onClick={() => setAsking(false)}>Keep editing</button><button className="btn small" onClick={onClose}>Close without saving</button></span></div>
        )}
        <div className="adm-panel-body">{children}</div>
        {foot && <footer>{foot}</footer>}
      </div>
    </div>
  );
}

/** Slides up from the foot of the page while something is not saved. */
export function SaveBar({ label, text, children, testid }: { label?: string; text: ReactNode; children: ReactNode; testid?: string }) {
  return <div className="adm-save" role="region" aria-label={label ?? 'Not saved'} data-testid={testid}><span>{text}</span><div className="row" style={{ gap: 8 }}>{children}</div></div>;
}

export function FileButton({ label, accept, disabled, onFile, children, primary }: { label: string; accept: string; disabled?: boolean; onFile: (f: File) => void; children: ReactNode; primary?: boolean }) {
  return (
    <label className={`btn adm-file${primary ? ' primary' : ''}${disabled ? ' off' : ''}`}>{children}
      <input type="file" aria-label={label} accept={accept} disabled={disabled} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onFile(f); }} /></label>
  );
}

export const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
export const initials = (name: string) => { const w = name.replace(/\(.*?\)/g, '').trim().split(/\s+/); return ((w[0]?.[0] ?? '') + (w.length > 1 ? w[w.length - 1][0] : '')).toUpperCase(); };
