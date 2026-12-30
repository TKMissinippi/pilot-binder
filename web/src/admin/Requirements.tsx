// What each tag requires (reviews/2026-12-05-tag-requirements-design.md, screen 1): pick a scope on the left, tick the
// items it requires on the right, review who is affected, save. Every save re-syncs pilots; nothing is ever deleted.
import { useMemo, useState } from 'react';
import { api } from '../api';
import { fmtTime, Help, Loading, Modal, useAction, useLoad } from '../ui';
import { people, Said, SaveBar, Search, useUnsaved } from './adminKit';

export interface Scope { key: string; kind: 'all' | 'aircraft' | 'seat' | 'position' | 'extra'; label: string; tagId: number | null; positions: number[]; job?: boolean }
interface Item { id: number; name: string; sectionNum: string; sectionName: string; active: boolean; essential: boolean; lasts: string; pilots: number; any: number[]; all: number[]; who: string }
interface View { scopes: Scope[]; items: Item[] }
interface Change { itemId: number; any: number[]; all: number[] }
type Outcome = 'not_done' | 'on_file' | 'on_file_expired' | 'pending' | 'archived_with_record' | 'removed_nothing_on_file' | 'archived_pending';
export interface Review {
  items: { itemId: number; name: string; essential: boolean; before: { who: string }; after: { who: string }; nobodyAfter: boolean; pilots: { pilotId: number; name: string; change: 'added' | 'removed'; outcome: Outcome }[] }[];
  pilotsAffected: number; autoSync: boolean; expect: string;
}
interface History { id: number; at: string; text: string; undo: Change[]; undoOf: number | null }

const OUTCOME: Record<Outcome, string> = {
  not_done: 'will show Not done', on_file: 'already on file, shows its own date', on_file_expired: 'on file but expired', pending: 'waiting for approval',
  archived_with_record: 'record kept in Archive', removed_nothing_on_file: 'nothing on file, removed from their list', archived_pending: 'record waiting for approval stays in the queue, kept in Archive',
};
const GROUP: Record<Scope['kind'], string> = { all: 'Everyone', aircraft: 'Aircraft (every seat)', seat: 'Seat (every aircraft)', position: 'Positions', extra: 'Extras' };
const same = (a: number[], b: number[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** Is the item required by this scope? Positions: every position of the scope is in its "any" list. Extras (Medevac,
 *  Ramp Attendant): the tag is in its "any" list, or in its "all" list for an item set as "only pilots who also hold
 *  it" in the item editor. */
function ticked(s: Scope, i: { any: number[]; all: number[] }) {
  if (s.kind === 'extra') return i.any.includes(s.tagId!) || i.all.includes(s.tagId!);
  return !i.all.length && s.positions.length > 0 && s.positions.every((p) => i.any.includes(p));
}
/** "Every position with Medevac" is the same people as "anyone with Medevac" (Medevac is given to pilots), so such an
 *  item can be written the simple way and then shared with another tag: Medevac pilots + Ramp Attendants. */
function simple(i: { any: number[]; all: number[] }, allPositions: number[]) {
  return i.all.length === 1 && allPositions.length > 0 && allPositions.every((p) => i.any.includes(p));
}
/** A tick here only ever adds the scope's holders to who needs an item, and an untick takes only them away. */
function toggled(s: Scope, i0: { any: number[]; all: number[] }, allPositions: number[]): { any: number[]; all: number[] } {
  const i = simple(i0, allPositions) ? { any: [i0.all[0]], all: [] } : i0;
  const ids = s.kind === 'extra' ? [s.tagId!] : s.positions;
  return ticked(s, i) ? { any: i.any.filter((x) => !ids.includes(x)), all: i.all } : { any: [...new Set([...i.any, ...ids])], all: i.all };
}
/** Items for "only pilots in some positions who also hold …" (BE20 Captain with Right seat) are changed in the item's
 *  own editor, not here. */
const locked = (i: { any: number[]; all: number[] }, allPositions: number[]) => i.all.length > 0 && !simple(i, allPositions);

export function Requirements() {
  const v = useLoad(() => api.get<View>('/tags/requirements'));
  const hist = useLoad(() => api.get<History[]>('/tags/requirements/history'));
  const [scopeKey, setScopeKey] = useState('all');
  const [edits, setEdits] = useState<Map<number, { any: number[]; all: number[] }>>(new Map());
  const [show, setShow] = useState<'required' | 'not' | 'all'>('required');
  const [q, setQ] = useState('');
  const [review, setReview] = useState<{ r: Review; changes: Change[]; scope: string | null; undoOf?: number } | null>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const { busy, err, setErr, run } = useAction();
  const data = v.data;
  const scope = data?.scopes.find((s) => s.key === scopeKey) ?? data?.scopes[0];
  // Every seat of every aircraft: an item with all of them plus one extra (Medevac) is "anyone with Medevac".
  const allPositions = [...new Set((data?.scopes ?? []).filter((s) => s.kind === 'aircraft').flatMap((s) => s.positions))];
  const cur = (i: Item) => edits.get(i.id) ?? i;
  const changes: Change[] = useMemo(() => !data ? [] : [...edits].filter(([id, e]) => { const i = data.items.find((x) => x.id === id)!; return !same(i.any, e.any) || !same(i.all, e.all); }).map(([itemId, e]) => ({ itemId, ...e })), [edits, data]);
  useUnsaved(changes.length > 0);
  if (!data || !scope) return <Loading error={v.error} />;
  const req = data.items.filter((i) => ticked(scope, cur(i)));
  // A row just ticked or unticked stays where it is until saved, so it doesn't jump away under the pointer.
  const shown = data.items.filter((i) => (show === 'all' || edits.has(i.id) || (show === 'required') === ticked(scope, cur(i))) && (!q || i.name.toLowerCase().includes(q.toLowerCase())));
  const sections = [...new Set(shown.map((i) => `${i.sectionNum}|${i.sectionName}`))];
  // Added or removed as it was ticked, whichever tag is on screen now.
  const added = changes.filter((c) => { const i = data.items.find((x) => x.id === c.itemId)!; return data.scopes.some((s) => ticked(s, c) && !ticked(s, i)); }).length;
  const extraOf = (i: Item) => locked(cur(i), allPositions) ? data.scopes.filter((s) => s.kind === 'extra' && cur(i).all.includes(s.tagId!)).map((s) => s.label).join(' + ') : null;
  const partly = (i: Item) => scope.kind !== 'extra' && !ticked(scope, cur(i)) && !cur(i).all.length && scope.positions.some((p) => cur(i).any.includes(p));

  async function openReview(cs: Change[], scopeLabel: string | null, undoOf?: number) {
    const r = await run(() => api.post<Review>('/tags/requirements/review', { changes: cs }));
    if (r) setReview({ r, changes: cs, scope: scopeLabel, undoOf });
  }
  async function save() {
    const rv = review!;
    const r = await run(() => api.put<{ pilotsChanged: number; archived: number; autoSync: boolean }>('/tags/requirements', { changes: rv.changes, expect: rv.r.expect, scope: rv.scope, ...(rv.undoOf ? { undoOf: rv.undoOf } : {}) }));
    if (!r) { // Stale: someone saved in between. Show the new review.
      const again = await api.post<Review>('/tags/requirements/review', { changes: rv.changes }).catch(() => null);
      if (again) setReview({ ...rv, r: again });
      return;
    }
    setReview(null); setEdits(new Map());
    setMsg(r.autoSync ? `Saved. Updated for ${people(r.pilotsChanged)}. No records were deleted.` : 'Saved. Auto-sync is off: binders change when you press Sync training now on each binder.');
    v.reload(); hist.reload();
  }
  function copyFrom(from: Scope) {
    const next = new Map(edits);
    for (const i of data!.items) if (ticked(from, cur(i)) && !ticked(scope!, cur(i)) && !locked(cur(i), allPositions)) next.set(i.id, toggled(scope!, cur(i), allPositions));
    setEdits(next); setCopyOpen(false);
  }

  // Jobs (Medic, Mechanic...) get their own heading; they work like any other extra.
  const groups = ([['all', false], ['aircraft', false], ['seat', false], ['position', false], ['job', true], ['extra', false]] as [Scope['kind'] | 'job', boolean][])
    .map(([k, job]) => ({ title: k === 'job' ? 'Jobs' : GROUP[k as Scope['kind']], scopes: data.scopes.filter((s) => (job ? s.kind === 'extra' && s.job : s.kind === k && !s.job)) })).filter((g) => g.scopes.length);
  const countOf = (s: Scope) => data.items.filter((i) => ticked(s, cur(i))).length;
  const labelOf = (id: number) => data.scopes.find((s) => s.tagId === id)?.label;

  return (
    <>
      <div className="row between">
        <h1>What each tag requires</h1>
        <button className="btn" onClick={() => setCopyOpen(true)}>Copy from another tag</button>
      </div>
      <Said msg={msg} onClose={() => setMsg(null)} err={review ? null : err} onErr={() => setErr(null)} />
      <div className="adm-split">
        <nav className="card adm-side" aria-label="Tags">
          {groups.map((g) => (
            <div key={g.title}><h3>{g.title}</h3>
              {g.scopes.map((s) => <button key={s.key} onClick={() => setScopeKey(s.key)} aria-current={s.key === scope.key ? 'true' : undefined}><span>{s.label}</span><span>{countOf(s)}</span></button>)}</div>
          ))}
        </nav>
        <label className="adm-side-pick"><select className="adm-select" aria-label="Tag" value={scope.key} onChange={(e) => setScopeKey(e.target.value)}>
          {groups.map((g) => <optgroup key={g.title} label={g.title}>{g.scopes.map((s) => <option key={s.key} value={s.key}>{s.label} ({countOf(s)})</option>)}</optgroup>)}</select></label>
        <div className="col" style={{ gap: 20, minWidth: 0 }}>
          <section className="card adm-card">
            <div className="adm-head" style={{ paddingBottom: 0 }}>
              <div><h2 data-testid="scope-title">{scope.label} · {req.length} {req.length === 1 ? 'item' : 'items'}</h2>
                <div className="small muted">{scope.kind === 'extra' ? `Ticking an item makes it required for anyone with ${scope.label} as well.` : scope.positions.length === 1 ? labelOf(scope.positions[0]) : scope.positions.map(labelOf).join(', ')}</div></div>
            </div>
            <div className="adm-bar">
              <Search label="Search items" value={q} onChange={setQ} />
              <div className="seg" role="group" aria-label="Show">
                {(['required', 'not', 'all'] as const).map((k) => <button key={k} aria-pressed={show === k} onClick={() => setShow(k)}>{k === 'required' ? `Required ${req.length}` : k === 'not' ? `Not required ${data.items.length - req.length}` : `All ${data.items.length}`}</button>)}
              </div>
            </div>
            <table className="adm-table adm-stack ticks">
              <thead><tr><th><span className="sr-only">Required</span></th><th>Item</th><th>Lasts</th><th>Who needs it</th><th className="num">People</th></tr></thead>
              <tbody>
                {sections.map((sk) => [
                  <tr key={sk} className="group"><td colSpan={5}><b>{sk.split('|')[0]}</b>{sk.split('|')[1]}</td></tr>,
                  ...shown.filter((i) => `${i.sectionNum}|${i.sectionName}` === sk).map((i) => {
                    const ex = extraOf(i);
                    const c = cur(i);
                    const changed = edits.has(i.id) && (!same(i.any, c.any) || !same(i.all, c.all));
                    return (
                      <tr key={i.id} className={changed ? 'changed' : ex ? 'dim' : undefined}>
                        <td><input type="checkbox" id={`req-${i.id}`} aria-label={`${scope.label} requires ${i.name}`} checked={ticked(scope, c)} disabled={!!ex} onChange={() => setEdits(new Map(edits).set(i.id, toggled(scope, c, allPositions)))} /></td>
                        <td><label htmlFor={`req-${i.id}`}>{i.name}</label>
                          {ex && <span className="sub">Only for {i.who}. Change it under Items.</span>}
                          {!i.active && <span className="sub">Turned off</span>}
                          {partly(i) && <span className="sub">Some positions only</span>}</td>
                        <td className="small">{i.lasts}</td>
                        <td className="small">{changed ? 'Not saved yet' : i.who}</td>
                        <td className="num small" data-l="People:">{i.pilots}</td>
                      </tr>
                    );
                  }),
                ])}
              </tbody>
            </table>
            {!shown.length && <div className="adm-empty">{q ? 'No item matches.' : 'Nothing here.'}</div>}
          </section>
          {(hist.data ?? []).length > 0 && (
            <details className="card adm-card adm-fold"><summary>Recent changes ({hist.data!.length})</summary>
              <ul className="adm-hist">{hist.data!.map((h) => <li key={h.id}><span>{h.text}<span className="muted" style={{ display: 'block' }}>{fmtTime(h.at)}</span></span><button className="adm-quiet" disabled={busy} onClick={() => openReview(h.undo, null, h.id)}>Undo</button></li>)}</ul>
            </details>
          )}
          {changes.length > 0 && (
            <SaveBar testid="save-bar" text={`${changes.length} ${changes.length === 1 ? 'change' : 'changes'} not saved: ${[added && `${added} added`, changes.length - added && `${changes.length - added} removed`].filter(Boolean).join(', ')}`}>
              <button className="btn" onClick={() => setEdits(new Map())}>Undo</button><button className="btn primary" disabled={busy} onClick={() => openReview(changes, scope.label)}>Review who is affected</button>
            </SaveBar>
          )}
        </div>
      </div>
      {copyOpen && (
        <Modal title="Copy from another tag" onClose={() => setCopyOpen(false)}>
          <p className="small" style={{ margin: 0 }}>Adds everything the other tag requires to <b>{scope.label}</b>. You review it before it is saved.</p>
          <div className="chips">{data.scopes.filter((s) => s.key !== scope.key).map((s) => <button key={s.key} className="chip" onClick={() => copyFrom(s)}>{s.label}</button>)}</div>
        </Modal>
      )}
      {review && (
        <Modal title="Review before saving" onClose={() => setReview(null)} wide>
          {err && <div className="flash err">{err}</div>}
          <ReviewItems r={review.r} />
          <div className="row"><button className="btn primary" disabled={busy || !review.r.items.length} onClick={save}>{review.r.autoSync ? `Save for ${people(review.r.pilotsAffected)}` : 'Save'}</button><button className="btn" onClick={() => setReview(null)}>Back to editing</button></div>
        </Modal>
      )}
    </>
  );
}

/** What a requirement change does to each person: the review shown before saving here and in the item editor. */
export function ReviewItems({ r }: { r: Review }) {
  if (!r.items.length) return <p className="small">Nothing would change.</p>;
  const lose = r.items.flatMap((it) => it.pilots.filter((p) => p.change === 'removed'));
  const gain = r.items.flatMap((it) => it.pilots.filter((p) => p.change === 'added'));
  const who = (xs: { pilotId: number }[]) => new Set(xs.map((p) => p.pilotId)).size;
  return (
    <>
      {lose.length
        ? <div className="flash warn" data-testid="review-removes">{people(who(lose))} would no longer need {lose.length === 1 ? 'an item' : 'items'} they need today.</div>
        : <div className="small" data-testid="review-removes">Nobody loses an item.{gain.length ? ` ${people(who(gain))} will need something new.` : ''}</div>}
      <div className="adm-lines">
        {r.items.map((it) => {
          const notDone = it.pilots.filter((p) => p.outcome === 'not_done').length;
          return (
            <div key={it.itemId} className="adm-line" data-testid="review-item">
              <div><b>{it.name}</b><span className="sub">{it.before.who} → {it.after.who}</span>
                {it.pilots.length > 0 && <ul className="small" style={{ margin: '6px 0 0', paddingLeft: 18 }}>{it.pilots.map((p) => <li key={p.pilotId}><b style={{ fontWeight: 550 }}>{p.name}</b>: {OUTCOME[p.outcome]}</li>)}</ul>}
                {it.essential && notDone > 0 && <span className="sub bad">Essential: {people(notDone)} can't fly until it is done</span>}
                {it.nobodyAfter && <span className="sub bad">Nobody will need this item</span>}
              </div>
            </div>
          );
        })}
      </div>
      <div className="small muted">Nothing is deleted. Items no longer required move to the Archive with their records.{!r.autoSync && ' Binders change when you press Sync training now.'}</div>
    </>
  );
}
