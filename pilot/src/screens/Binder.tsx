// The whole binder, section by section as the office laid it out: search it, or narrow it to what is expired, missing,
// due or waiting. A closed section says what is inside that needs attention.
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { BinderItem, MyBinder } from '../api';
import { BASE, cameBack, navigate, scroller, useAskedAgain } from '../router';
import { Chev, Icon } from '../icons';
import { Header, ItemChip, fmt, fmtDay, itemLine } from '../ui';

export const SHOW: { id: string; label: string; test: (i: BinderItem) => boolean }[] = [
  { id: 'all', label: 'All', test: () => true },
  { id: 'expired', label: 'Expired', test: (i) => i.status === 'expired' },
  { id: 'missing', label: 'Missing', test: (i) => i.status === 'missing' },
  { id: 'due30', label: '30 days', test: (i) => i.status === 'due30' },
  { id: 'due', label: '90 days', test: (i) => i.daysLeft != null && i.daysLeft > 0 && i.daysLeft <= 90 && i.status !== 'na' },
  { id: 'waiting', label: 'Waiting', test: (i) => i.pending > 0 || i.status === 'pending' },
];

/** What a closed section says: the worst thing in it, or that all of it is in order. */
function sectionState(list: BinderItem[]) {
  const c = (s: BinderItem['status']) => list.filter((i) => i.status === s).length;
  if (c('expired')) return { t: `${c('expired')} expired`, tone: 'bad' };
  if (c('missing')) return { t: `${c('missing')} missing`, tone: 'bad' };
  if (c('due30')) return { t: `${c('due30')} due soon`, tone: 'warn' };
  if (list.some((i) => i.status === 'confirm' || i.status === 'pending')) return { t: 'Being checked', tone: 'info' };
  return null;
}
const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f’']/g, '').toLowerCase();

// What the list looked like when an item was opened from it, so Back returns to the same place.
let left = { show: 'all', q: '', open: [] as string[], at: '' };
const onBinder = () => location.pathname === `${BASE}/binder`;
const asked = () => { const s = new URLSearchParams(location.search).get('show'); return SHOW.some((x) => x.id === s) ? s! : 'all'; };

export function BinderScreen({ binder, selected }: { binder: MyBinder; selected?: number }) {
  const [was] = useState(() => (cameBack && (!onBinder() || left.at === location.search) ? left : null));
  const [open, setOpen] = useState<string[]>(was?.open ?? []);
  const [show, setShow] = useState(() => (onBinder() ? asked() : was?.show ?? 'all'));
  const [q, setQ] = useState(was?.q ?? '');
  const go = (id: number) => { left = { show, q, open, at: onBinder() ? location.search : left.at }; navigate(`/item/${id}`); };
  // The address says which filter is on, so Back and a reload keep it.
  const choose = (id: string) => { setShow(id); if (onBinder()) history.replaceState(history.state, '', `${BASE}/binder${id === 'all' ? '' : `?show=${id}`}`); };
  useAskedAgain('/binder', () => { setShow(asked()); setQ(''); });
  useEffect(() => {
    const back = () => { if (onBinder()) setShow(asked()); };
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);
  // Beside an item opened from somewhere else (Status, a reminder), the list shows where that item is.
  useLayoutEffect(() => {
    const list = scroller(), row = document.querySelector('.split-list .list-row.selected');
    if (!list || !row) return;
    const l = list.getBoundingClientRect(), r = row.getBoundingClientRect();
    if (r.bottom > l.bottom || r.top < l.top) list.scrollTop += r.top - l.top - l.height / 2;
  }, []);
  const pick = SHOW.find((x) => x.id === show)!;
  const words = plain(q).split(/\s+/).filter(Boolean);
  const hit = (i: BinderItem) => pick.test(i) && words.every((w) => plain(`${i.name} ${i.section}`).includes(w));
  const sections = useMemo(() => {
    const m = new Map<string, BinderItem[]>();
    const order = [...binder.items].sort((a, b) => (a.pos != null && b.pos != null ? a.pos - b.pos : a.section.localeCompare(b.section) || a.name.localeCompare(b.name)));
    for (const i of order) m.set(i.section, [...(m.get(i.section) ?? []), i]);
    return [...m.entries()];
  }, [binder]);
  const narrowed = show !== 'all' || words.length > 0;
  const shown = sections.map(([s, list]) => [s, list.filter(hit)] as const).filter(([, l]) => l.length);
  const row = (i: BinderItem) => (
    <button className={`list-row item-row ${selected === i.itemId ? 'selected' : ''}`} aria-current={selected === i.itemId ? 'true' : undefined} onClick={() => go(i.itemId)}>
      <span className="grow"><span className="row-title">{i.name}</span><span className="row-sub">{itemLine(i)}{i.pending > 0 && ', new one waiting for approval'}</span></span>
      <ItemChip i={i} /><Chev />
    </button>
  );
  return (
    <div className="screen binder" data-testid="binder">
      <Header title="Binder" />
      <label className="find"><Icon i="search" /><input type="search" placeholder="Find an item" aria-label="Find an item" value={q} onChange={(e) => setQ(e.target.value)} /></label>
      <div className="chips scroll" role="group" aria-label="Show">
        {SHOW.map((s) => { const c = binder.items.filter(s.test).length; return <button key={s.id} className="chip" aria-pressed={show === s.id} onClick={() => choose(s.id)}>{s.label} <span>{c}</span></button>; })}
      </div>
      {narrowed ? (
        shown.length ? shown.map(([s, list]) => (
          <section key={s} className="group"><h2 className="sec-title">{s}</h2><ul className="list">{list.map((i) => <li key={i.itemId}>{row(i)}</li>)}</ul></section>
        )) : <p className="none">{words.length ? 'No item by that name' : 'None'}</p>
      ) : (
        <div className="sections">
          {sections.map(([s, list]) => {
            const [, num, name] = s.match(/^(\d+)\s+(.*)$/) ?? [null, '', s];
            const st = sectionState(list);
            const next = list.filter((i) => i.daysLeft != null && i.daysLeft > 0).sort((a, b) => a.daysLeft! - b.daysLeft!)[0];
            return (
              <details key={s} className="sec" open={open.includes(s) || list.some((i) => i.itemId === selected)} onToggle={(e) => { const on = e.currentTarget.open; setOpen((o) => (on === o.includes(s) ? o : on ? [...o, s] : o.filter((x) => x !== s))); }}>
                <summary className="list-row">
                  <span className="sec-num">{num}</span>
                  <span className="grow"><span className="row-title">{name}</span><span className="row-sub">{list.length} item{list.length === 1 ? '' : 's'}{next ? `, next ${fmt(next.expiresOn)}` : ''}</span></span>
                  {st && <span className={`badge t-${st.tone}`}>{st.t}</span>}<Chev />
                </summary>
                <ul>{list.map((i) => <li key={i.itemId}>{row(i)}</li>)}</ul>
              </details>
            );
          })}
        </div>
      )}
      {!narrowed && (binder.kept ?? []).length > 0 && (
        <section className="group" data-testid="kept-on-file">
          <h2>No longer required</h2>
          <ul className="list">
            {binder.kept!.map((i) => (
              <li key={i.itemId}><div className="list-row still">
                <span className="grow"><span className="row-title">{i.name}</span>
                  <span className="row-sub">{i.expiresOn ? `${i.daysLeft != null && i.daysLeft <= 0 ? 'Expired' : 'Valid to'} ${fmt(i.expiresOn)}` : i.completedOn ? `Done ${fmt(i.completedOn)}` : 'Waiting for approval'}{i.since && `, not required since ${fmtDay(i.since)}`}</span></span>
                <span className="badge t-grey">On file</span>
              </div></li>
            ))}
          </ul>
        </section>
      )}
      {!binder.items.length && <p className="none">Nothing has been assigned to you yet</p>}
    </div>
  );
}
