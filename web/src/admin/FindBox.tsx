// The box at the top of the menu: type part of a name to open that person's binder, or part of a screen's name to go
// there. While something is typed, what it finds takes the menu's place. "/" puts the cursor in it.
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import type { PilotRow } from '../types';

interface Hit { key: string; label: string; sub: string; to: string }

export function FindBox({ screens, onFinding }: { screens: { path: string; label: string }[]; onFinding: (on: boolean) => void }) {
  const [q, setQ] = useState('');
  const [people, setPeople] = useState<PilotRow[] | null>(null);
  const [at, setAt] = useState(0);
  const box = useRef<HTMLInputElement>(null);
  const words = q.trim().toLowerCase();
  useEffect(() => { onFinding(!!words); setAt(0); }, [words, onFinding]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || document.querySelector('[aria-modal=true]')) return;
      e.preventDefault(); box.current?.focus();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  // Asked for each time the box is opened, so someone just onboarded is found. No answer: screens are still found.
  const load = () => { api.get<PilotRow[]>('/pilots?status=active').then(setPeople, () => setPeople((p) => p ?? [])); };

  const fits = (s: string) => words.split(/\s+/).every((w) => s.toLowerCase().includes(w));
  const hits: Hit[] = !words ? [] : [
    ...(people ?? []).filter((p) => fits(p.name)).slice(0, 8).map((p) => ({ key: `p${p.id}`, label: p.name, sub: p.positions.join(', ') || 'Binder', to: `/pilots/${p.id}` })),
    ...screens.filter((s, i) => fits(s.label) && screens.findIndex((x) => x.path === s.path) === i).slice(0, 6).map((s) => ({ key: s.path, label: s.label, sub: 'Screen', to: s.path })),
  ];
  const go = (h: Hit) => { setQ(''); box.current?.blur(); navigate(h.to); };
  return (
    <div className="find">
      <input ref={box} type="search" value={q} placeholder="Find a person or screen" aria-label="Find a person or screen" autoComplete="off"
        onFocus={load} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { setQ(''); e.currentTarget.blur(); }
          else if (e.key === 'ArrowDown') { e.preventDefault(); setAt((n) => Math.min(n + 1, hits.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((n) => Math.max(n - 1, 0)); }
          else if (e.key === 'Enter' && hits[at]) go(hits[at]);
        }} />
      {words && (
        <div className="find-hits" role="group" aria-label="Found" aria-live="polite">
          {hits.map((h, i) => <button key={h.key} className={i === at ? 'at' : ''} onClick={() => go(h)}><span className="nav-label">{h.label}<small>{h.sub}</small></span></button>)}
          {!hits.length && <p>{people ? 'Nothing found.' : 'Looking…'}</p>}
        </div>
      )}
    </div>
  );
}
