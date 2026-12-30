// What the Reports screens share: the filter button that opens a list to tick, the options they load, and the
// spreadsheet download.
import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { isPilotJob, plural as jobPlural } from '../tags';
import { Modal, useLoad } from '../ui';

export interface Options { sections: { num: string; name: string }[]; items: { id: number; name: string; sectionNum: string; aircraft?: boolean }[]; pilots: { id: number; name: string; jobs?: string[] }[]; leftOut?: string[]; canEditLeftOut?: boolean }
export const useReportOptions = () => useLoad(() => api.get<Options>('/reports/options'));

/** Everyone with each job, for picking them in one tap: Pilots first. */
export function jobGroups(o: Options) {
  const jobs = [...new Set(o.pilots.flatMap((p) => p.jobs ?? []))].sort((a, b) => +isPilotJob(b) - +isPilotJob(a) || a.localeCompare(b));
  return jobs.length > 1 ? jobs.map((j) => ({ label: jobPlural(j), ids: o.pilots.filter((p) => p.jobs?.includes(j)).map((p) => p.id) })) : [];
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function downloadCsv(name: string, lines: string[][]) {
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  // The mark at the start tells Excel the file is UTF-8, so names with accents come out right.
  const blob = new Blob(['\uFEFF' + lines.map((l) => l.map(esc).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Numbers (or section numbers) in the page's address: ?pilots=1,2,3. */
export const idsFromUrl = (key: string) => (new URLSearchParams(location.search).get(key) ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
/** Keeps the choices in the page's address, so Back from a binder returns to the same report. Anything already there
 *  that is not named here (the Binders page's view=items) stays. Commas are left as they are, to keep it readable. */
export function keepInUrl(params: Record<string, string>) {
  const q = new URLSearchParams(location.search);
  for (const [k, v] of Object.entries(params)) { q.delete(k); if (v) q.set(k, v); }
  const s = q.toString().replace(/%2C/g, ',');
  history.replaceState(null, '', location.pathname + (s ? `?${s}` : ''));
}

/** A window opened from a filter or a button row. It is drawn at the end of the page, not inside the row that opened it,
 *  so the row's own look (centred text, small grey text, buttons in another order on a phone) doesn't reach into it. */
export const Window = (p: { title: string; onClose: () => void; children: ReactNode }) => createPortal(<Modal {...p} />, document.body);

export const printedLine = (what: string) => <p className="tiny muted print-only">Printed from PTR, {new Date().toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })}. {what}</p>;

const Chevron = () => <svg className="rp-chev" viewBox="0 0 12 12" aria-hidden><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>;

/** A filter button ("People  Everyone") that opens a list to tick, with a search box. Nothing ticked means `all`.
 *  `quick`: groups ticked in one tap. `count`: how many each choice would list. `primary`: a plain button saying `all`,
 *  for a page that starts with this choice. */
export function PickMany<T extends string | number>({ label, all, noun, options, value, onChange, groups, quick, everyIsAll, primary }: {
  label: string; all: string; noun: [string, string]; options: { id: T; name: string; group?: string; count?: number }[]; value: T[]; onChange: (v: T[]) => void;
  groups?: Record<string, string>; quick?: { label: string; ids: T[] }[]; everyIsAll?: boolean; primary?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [draft, setDraft] = useState<T[]>(value);
  const words = q.trim().toLowerCase();
  const shown = options.filter((o) => !words || o.name.toLowerCase().includes(words) || (o.group && groups?.[o.group]?.toLowerCase().includes(words)));
  const byGroup = new Map<string, typeof shown>();
  for (const o of shown) byGroup.set(o.group ?? '', [...(byGroup.get(o.group ?? '') ?? []), o]);
  const toggle = (id: T) => setDraft((d) => (d.includes(id) ? d.filter((x) => x !== id) : [...d, id]));
  const text = value.length === 0 ? all : value.length === 1 ? options.find((o) => o.id === value[0])?.name ?? `1 ${noun[0]}` : label.toLowerCase() === noun[1] ? `${value.length} of ${options.length}` : `${value.length} ${noun[1]}`;
  const same = (ids: T[]) => ids.length === draft.length && ids.every((i) => draft.includes(i));
  const start = () => { setDraft(value); setQ(''); setOpen(true); };
  const done = () => { onChange(everyIsAll && draft.length === options.length ? [] : draft); setOpen(false); };
  return (
    <>
      {primary ? <button type="button" className="btn primary" onClick={start}>{all}</button> : (
        <button type="button" className={`btn rp-pick ${value.length ? 'on' : ''}`} onClick={start} aria-label={`${label}: ${text}`}>
          <span className="rp-pick-label">{label}</span><span className="rp-pick-value">{text}</span><Chevron />
        </button>
      )}
      {open && (
        <Window title={label} onClose={() => setOpen(false)}>
          <input type="search" className="rp-search" autoFocus={!window.matchMedia('(pointer: coarse)').matches} placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} aria-label={`Search ${noun[1]}`} />
          {!!quick?.length && (
            <div className="chips" role="group" aria-label="Pick a group">
              {quick.map((k) => <button key={k.label} type="button" className={`chip ${same(k.ids) ? 'on' : ''}`} aria-pressed={same(k.ids)} onClick={() => setDraft(same(k.ids) ? [] : k.ids)}>{k.label} ({k.ids.length})</button>)}
            </div>
          )}
          <div className="rp-list" data-testid="pick-list">
            {[...byGroup].map(([g, os]) => {
              const ids = os.map((o) => o.id); const every = ids.every((i) => draft.includes(i));
              return (
                <div key={g} role="group" aria-label={g ? groups?.[g] ?? g : label}>
                  {g && <div className="rp-list-head"><b>{groups?.[g] ?? g}</b>
                    <button type="button" className="btn link small" onClick={() => setDraft(every ? draft.filter((d) => !ids.includes(d)) : [...new Set([...draft, ...ids])])}>{every ? 'Clear' : 'Select all'}</button>
                  </div>}
                  {os.map((o) => (
                    <label key={String(o.id)} className="rp-option"><input type="checkbox" checked={draft.includes(o.id)} onChange={() => toggle(o.id)} aria-label={o.name} />
                      <span>{o.name}</span>{o.count != null && <em className={o.count ? '' : 'none'}>{o.count}</em>}</label>
                  ))}
                </div>
              );
            })}
            {shown.length === 0 && <p className="muted small rp-none">No match for “{q.trim()}”.</p>}
          </div>
          <div className="row between rp-foot">
            <span className="small muted" aria-live="polite">{draft.length === 0 ? (primary || !everyIsAll ? 'None selected' : all) : `${draft.length} selected`}
              {draft.length > 0 && <button type="button" className="btn link small" onClick={() => setDraft([])}>Clear</button>}</span>
            <div className="row"><button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button><button type="button" className="btn primary" onClick={done}>Done</button></div>
          </div>
        </Window>
      )}
    </>
  );
}
