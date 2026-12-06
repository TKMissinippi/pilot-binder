// Admin tools > Binder layout: the order of the binder's sections and of the licences, certificates and training in
// each, one layout for the whole company. It is what every binder shows: the list view, the flip-through view, the
// pilot's phone app (choosing what a scan is), the back-scan separator sheets and the audit pack.
//
// Rows move three ways, so it works with a mouse, a finger or Apple Pencil on an iPad, and a keyboard:
//   - drag the grip (⠿) up or down: pointer events, so touch and pen work the same as a mouse;
//   - the ↑ and ↓ buttons on every row;
//   - with the grip focused, the arrow keys (Home and End for the top and bottom).
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { Flash, Loading, fmtTime, useAction, useLoad } from '../ui';

interface LItem { id: number; name: string; kind: string | null; pilots: number }
interface LSection { id: number; num: string; name: string; items: LItem[] }
interface Layout { sections: LSection[]; custom: boolean; last: { at: string; by: string; action: string } | null; pilots: number }

const move = <T,>(list: T[], from: number, to: number) => {
  const out = [...list];
  const [x] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to)), 0, x);
  return out;
};
const orderKey = (l: LSection[]) => JSON.stringify(l.map((s) => [s.id, s.items.map((i) => i.id)]));

export function BinderLayout() {
  const saved = useLoad(() => api.get<Layout>('/binder-layout'));
  const [draft, setDraft] = useState<LSection[] | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [said, setSaid] = useState('');
  const act = useAction();
  useEffect(() => { if (saved.data) { setDraft(saved.data.sections); setSel((s) => s ?? saved.data!.sections[0]?.id ?? null); } }, [saved.data]);
  if (!saved.data || !draft) return <Loading error={saved.error} />;
  const L = saved.data;
  const dirty = orderKey(draft) !== orderKey(L.sections);
  const cur = draft.find((s) => s.id === sel) ?? draft[0];
  const label = (s: LSection) => `${s.num} ${s.name}`;

  const moveSection = (from: number, to: number) => {
    if (to < 0 || to >= draft.length || from === to) return;
    setDraft(move(draft, from, to));
    setSaid(`${label(draft[from])} moved to position ${to + 1} of ${draft.length}.`);
  };
  const moveItem = (from: number, to: number) => {
    if (!cur || to < 0 || to >= cur.items.length || from === to) return;
    setDraft(draft.map((s) => (s.id === cur.id ? { ...s, items: move(s.items, from, to) } : s)));
    setSaid(`${cur.items[from].name} moved to position ${to + 1} of ${cur.items.length} in ${label(cur)}.`);
  };
  async function save() {
    const r = await act.run(() => api.put<{ changed: boolean; layout: Layout }>('/binder-layout', {
      sections: draft!.map((s) => s.id), items: Object.fromEntries(draft!.map((s) => [String(s.id), s.items.map((i) => i.id)])),
    }));
    if (r) { saved.setData(r.layout); setFlash(`Saved. Every binder now shows this order (${L.pilots} active ${L.pilots === 1 ? 'pilot' : 'pilots'}).`); }
  }
  async function reset() {
    const r = await act.run(() => api.post<{ layout: Layout }>('/binder-layout/reset', {}));
    setConfirmReset(false);
    if (r) { saved.setData(r.layout); setFlash('Back to the Training Master order: sections by number, items by name.'); }
  }

  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="row between">
        <div>
          <h1>Binder layout</h1>
          <div className="muted small">The order of the sections, and of the licences, certificates and training in each. One layout for every pilot's binder: the list view, the flip-through view, the phone app, separator sheets and the audit pack.</div>
        </div>
        <button className="btn" onClick={() => navigate('/training')}>Licences, certificates and training</button>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {act.err && <div className="flash err" role="alert">{act.err}{/changed since/.test(act.err) && <button className="btn small" onClick={() => { act.setErr(null); saved.reload(); }}>Reload</button>}</div>}
      <section className="card row between layout-note" style={{ padding: '12px 20px' }}>
        <div className="small">
          {L.custom ? <><b>Company order.</b> </> : <><b>Training Master order</b> (sections by number, items by name). </>}
          {L.last && <span className="muted">Last {L.last.action === 'binder.layout_reset' ? 'reset' : 'changed'} by {L.last.by}, {fmtTime(L.last.at).replace(/\.$/, '')}. </span>}
          <span className="muted">Section numbers stay as they are, so separator sheets and records still match. Only the order changes: nobody's requirements or records do.</span>
        </div>
        {L.custom && !confirmReset && <button className="btn small" onClick={() => setConfirmReset(true)}>Back to the Training Master order…</button>}
        {confirmReset && (
          <div className="row" style={{ gap: 8 }}>
            <span className="small">Put every binder back in the Training Master order?</span>
            <button className="btn small danger" disabled={act.busy} onClick={reset}>Yes, reset</button>
            <button className="btn small" onClick={() => setConfirmReset(false)}>Cancel</button>
          </div>
        )}
      </section>
      <p className="small muted" style={{ margin: 0 }}>Drag a row by its grip <span aria-hidden="true">⠿</span>, or use the arrows. With the grip selected, the arrow keys move it too.</p>
      <div aria-live="polite" className="sr-only">{said}</div>

      <div className="layout-panes">
        <section className="card layout-pane" aria-labelledby="layout-sections">
          <h2 id="layout-sections">Sections</h2>
          <SortList
            ids={draft.map((s) => s.id)} onMove={moveSection} testid="layout-sections"
            row={(i, grip) => {
              const s = draft[i];
              return (
                <div className={`layout-row${s.id === cur?.id ? ' on' : ''}`}>
                  {grip(`Move section ${label(s)}`)}
                  <button className="layout-name" aria-pressed={s.id === cur?.id} onClick={() => setSel(s.id)}>
                    <span><b>{s.num}</b> {s.name}</span><span className="layout-sub tiny muted">{s.items.length} {s.items.length === 1 ? 'item' : 'items'}</span>
                  </button>
                  <Arrows i={i} n={draft.length} what={label(s)} onMove={moveSection} />
                </div>
              );
            }}
          />
        </section>
        {cur && (
          <section className="card layout-pane" aria-labelledby="layout-items">
            <h2 id="layout-items">In {label(cur)}</h2>
            {cur.items.length === 0 ? <p className="muted small">No licences, certificates or training in this section yet.</p> : (
              <SortList
                key={cur.id} ids={cur.items.map((x) => x.id)} onMove={moveItem} testid="layout-items"
                row={(i, grip) => {
                  const it = cur.items[i];
                  return (
                    <div className="layout-row">
                      {grip(`Move ${it.name}`)}
                      <span className="layout-name"><span className="layout-pos small muted">{i + 1}.</span>{it.name}
                        <span className="layout-sub tiny muted">{[it.kind, `${it.pilots} ${it.pilots === 1 ? 'pilot' : 'pilots'}`].filter(Boolean).join(' · ')}</span>
                      </span>
                      <Arrows i={i} n={cur.items.length} what={it.name} onMove={moveItem} />
                    </div>
                  );
                }}
              />
            )}
            <p className="tiny muted" style={{ marginTop: 12 }}>A new item, or one moved here from another section, goes after these until you place it.</p>
          </section>
        )}
      </div>

      {dirty && (
        <div className="layout-save card row between" role="region" aria-label="Unsaved layout">
          <span className="small"><b>Not saved yet.</b> Saving changes the order in every pilot's binder.</span>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn" disabled={act.busy} onClick={() => { setDraft(L.sections); setSaid('Changes undone.'); }}>Undo changes</button>
            <button className="btn primary" disabled={act.busy} onClick={save} data-testid="layout-save">{act.busy ? 'Saving…' : 'Save layout'}</button>
          </div>
        </div>
      )}
    </div>
  );
}

function Arrows({ i, n, what, onMove }: { i: number; n: number; what: string; onMove: (from: number, to: number) => void }) {
  return (
    <span className="layout-arrows">
      <button className="btn small" disabled={i === 0} aria-label={`Move ${what} up`} title="Move up" onClick={() => onMove(i, i - 1)}>↑</button>
      <button className="btn small" disabled={i === n - 1} aria-label={`Move ${what} down`} title="Move down" onClick={() => onMove(i, i + 1)}>↓</button>
    </span>
  );
}

/** A list whose rows are dragged by a grip. The list is reordered as the row passes the middle of its neighbours, so
 *  what you see is where it lands. Near the top or bottom of the screen the page scrolls on its own. */
function SortList({ ids, onMove, row, testid }: {
  ids: number[]; onMove: (from: number, to: number) => void; testid?: string;
  row: (index: number, grip: (label: string) => ReactNode) => ReactNode;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const [focusId, setFocusId] = useState<number | null>(null);
  const drag = useRef<{ id: number; y: number; timer: number | null } | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const moveRef = useRef(onMove);
  moveRef.current = onMove;

  // Keep the grip focused when the keyboard moved its row (moving a node in the page can drop the focus).
  useEffect(() => {
    if (focusId == null) return;
    listRef.current?.querySelector<HTMLButtonElement>(`[data-grip="${focusId}"]`)?.focus();
    setFocusId(null);
  }, [ids, focusId]);

  function track() {
    const d = drag.current;
    const list = listRef.current;
    if (!d || !list) return;
    const rows = [...list.children] as HTMLElement[];
    const from = idsRef.current.indexOf(d.id);
    let to = from;
    rows.forEach((r, i) => {
      if (i === from) return;
      const b = r.getBoundingClientRect();
      const mid = b.top + b.height / 2;
      if (i < from && d.y < mid) to = Math.min(to, i);
      if (i > from && d.y > mid) to = Math.max(to, i);
    });
    if (to !== from) moveRef.current(from, to);
  }
  // The moves and the release are followed on the window, not on the grip: the row (and its grip) is moved around
  // the page as the list reorders, which drops a pointer capture held by the grip.
  function down(e: RPointerEvent<HTMLButtonElement>, id: number) {
    if (e.button !== 0 || drag.current) return;
    e.preventDefault();
    const pointer = e.pointerId;
    const onMove = (ev: PointerEvent) => { if (ev.pointerId === pointer && drag.current) { ev.preventDefault(); drag.current.y = ev.clientY; track(); } };
    const onUp = (ev: PointerEvent) => { if (ev.pointerId === pointer) up(); };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    stop.current = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp); };
    const timer = window.setInterval(() => {
      // Scroll while held near the edge of the screen, for long lists on a phone or iPad.
      const d = drag.current;
      if (!d) return;
      const edge = 70;
      const dy = d.y < edge ? -12 : d.y > window.innerHeight - edge ? 12 : 0;
      if (dy) { window.scrollBy(0, dy); track(); }
    }, 30);
    drag.current = { id, y: e.clientY, timer };
    setDragging(id);
  }
  function up() {
    stop.current?.(); stop.current = null;
    if (drag.current?.timer) clearInterval(drag.current.timer);
    drag.current = null;
    setDragging(null);
  }
  useEffect(() => () => { stop.current?.(); if (drag.current?.timer) clearInterval(drag.current.timer); }, []);
  function key(e: KeyboardEvent<HTMLButtonElement>, i: number, id: number) {
    const to = e.key === 'ArrowUp' ? i - 1 : e.key === 'ArrowDown' ? i + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? ids.length - 1 : null;
    if (to == null) return;
    e.preventDefault();
    setFocusId(id);
    onMove(i, to);
  }

  return (
    <>
    <ol className={`layout-list${dragging != null ? ' dragging' : ''}`} ref={listRef} data-testid={testid}>
      {ids.map((id, i) => (
        <li key={id} className={dragging === id ? 'lifted' : undefined}>
          {row(i, (label) => (
            <button
              className="layout-grip" data-grip={id} aria-label={label} title="Drag to move, or use the arrow keys"
              aria-describedby="layout-grip-help"
              onPointerDown={(e) => down(e, id)}
              onKeyDown={(e) => key(e, i, id)}
            >⠿</button>
          ))}
        </li>
      ))}
    </ol>
    <span id="layout-grip-help" hidden>Arrow keys move it up or down; Home and End move it to the top or bottom.</span>
    </>
  );
}
