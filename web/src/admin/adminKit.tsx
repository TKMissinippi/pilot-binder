// The parts every Admin tools screen is built from: the tabs between related tools, a panel that slides in from the
// side for one person or one item, a search box, a bar that appears when something is not saved, and a file button.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { navigate } from '../router';
import './admin.css';

/** Tools that belong together open as tabs of one another. The rest stand alone. */
const TOGETHER: { label: string; tabs: [string, string][] }[] = [
  { label: 'Access', tabs: [['/users', 'Users'], ['/access-levels', 'Access levels'], ['/who-can', 'Who can do what']] },
  { label: 'Jobs and tags', tabs: [['/tags', 'Tags and positions'], ['/departments', 'Departments']] },
  { label: 'Training requirements', tabs: [['/training', 'Items'], ['/requirements', 'What each tag requires'], ['/validity-rules', 'Validity rules'], ['/binder-layout', 'Binder layout']] },
  { label: 'Server', tabs: [['/health', 'Server health'], ['/updates', 'Updates'], ['/recover', 'Bring back from a backup'], ['/go-live', 'Go-live checklist']] },
];

// A screen with changes not yet saved says so here, so a tab never drops them without asking.
let unsaved = false;
export function useUnsaved(dirty: boolean) {
  useEffect(() => {
    unsaved = dirty;
    const stop = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); };
    window.addEventListener('beforeunload', stop);
    return () => { unsaved = false; window.removeEventListener('beforeunload', stop); };
  }, [dirty]);
}

/** The way back to Admin tools, and the tabs of the tools related to this one. */
export function AdminTrail({ path, home }: { path: string; home: string }) {
  const group = TOGETHER.find((g) => g.tabs.some(([p]) => p === path));
  const [leaving, setLeaving] = useState<string | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setLeaving(null);
    const on = strip.current?.querySelector<HTMLElement>('.on');
    if (on && strip.current) strip.current.scrollLeft = on.offsetLeft - strip.current.offsetLeft - 16;
  }, [path]);
  const go = (to: string) => { if (to === path) return; if (unsaved) setLeaving(to); else navigate(to); };
  return (
    <>
      <button className="btn link tools-back" onClick={() => go(home)}>‹ Admin tools</button>
      {group && (
        <div className="tabs hub-tabs no-print" role="tablist" aria-label={group.label} ref={strip}>
          {group.tabs.map(([p, label]) => <button key={p} role="tab" aria-selected={p === path} className={p === path ? 'on' : ''} onClick={() => go(p)}>{label}</button>)}
        </div>
      )}
      {leaving && (
        <div className="flash warn" role="alert"><span>Your changes aren't saved.</span>
          <span className="row" style={{ gap: 6 }}><button className="btn small" onClick={() => setLeaving(null)}>Stay</button><button className="btn small" onClick={() => { unsaved = false; navigate(leaving); }}>Leave without saving</button></span></div>
      )}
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

/** One person or one item, opened beside the list it was picked from. Its buttons stay in view at the foot. */
export function Panel({ title, sub, lead, onClose, children, foot, wide }: { title: string; sub?: ReactNode; lead?: ReactNode; onClose: () => void; children: ReactNode; foot?: ReactNode; wide?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (!box.current?.contains(document.activeElement)) box.current?.focus();
    // Escape closes what is on top: a question opened over the panel goes first.
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.modal')) close.current(); };
    window.addEventListener('keydown', key);
    const scroll = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', key); document.body.style.overflow = scroll; before?.focus?.(); };
  }, []);
  return (
    <div className="adm-panel-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`adm-panel${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={box}>
        <header>{lead}<div className="grow"><h2>{title}</h2>{sub && <div className="small muted">{sub}</div>}</div>
          <button className="icon-btn adm-x" aria-label="Close" onClick={onClose}><Ico d="cross" size={20} /></button></header>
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
