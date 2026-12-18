// What each tag requires (reviews/2026-12-05-tag-requirements-design.md, screen 1): pick a scope on the left, tick the
// items it requires on the right, review who is affected, save. Every save re-syncs pilots; nothing is ever deleted.
import { useMemo, useState } from 'react';
import { api } from '../api';
import { Flash, Help, Loading, Modal, useAction, useLoad } from '../ui';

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
  const { busy, err, run } = useAction();
  const data = v.data;
  const scope = data?.scopes.find((s) => s.key === scopeKey) ?? data?.scopes[0];
  // Every seat of every aircraft: an item with all of them plus one extra (Medevac) is "anyone with Medevac".
  const allPositions = [...new Set((data?.scopes ?? []).filter((s) => s.kind === 'aircraft').flatMap((s) => s.positions))];
  const cur = (i: Item) => edits.get(i.id) ?? i;
  const changes: Change[] = useMemo(() => !data ? [] : [...edits].filter(([id, e]) => { const i = data.items.find((x) => x.id === id)!; return !same(i.any, e.any) || !same(i.all, e.all); }).map(([itemId, e]) => ({ itemId, ...e })), [edits, data]);
  if (!data || !scope) return <Loading error={v.error} />;
  const req = data.items.filter((i) => ticked(scope, cur(i)));
  // A row just ticked or unticked stays where it is until saved, so it doesn't jump away under the pointer.
  const shown = data.items.filter((i) => (show === 'all' || edits.has(i.id) || (show === 'required') === ticked(scope, cur(i))) && (!q || i.name.toLowerCase().includes(q.toLowerCase())));
  const sections = [...new Set(shown.map((i) => `${i.sectionNum}|${i.sectionName}`))];
  const added = changes.filter((c) => { const i = data.items.find((x) => x.id === c.itemId)!; return ticked(scope, c) && !ticked(scope, i); }).length;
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
    setMsg(r.autoSync ? `Saved. ${r.pilotsChanged} ${r.pilotsChanged === 1 ? 'pilot' : 'pilots'} re-synced. No records were deleted.` : 'Saved. Auto-sync is off: binders change when you press Sync training now on each binder.');
    v.reload(); hist.reload();
  }
  function copyFrom(from: Scope) {
    const next = new Map(edits);
    for (const i of data!.items) if (ticked(from, cur(i)) && !ticked(scope!, cur(i)) && !locked(cur(i), allPositions)) next.set(i.id, toggled(scope!, cur(i), allPositions));
    setEdits(next); setCopyOpen(false);
  }

  return (
    <>
      <div className="row between">
        <h1>What each tag requires</h1>
        <button className="btn" onClick={() => setCopyOpen(true)}>Copy from another tag…</button>
      </div>
      <Flash msg={msg} onClose={() => setMsg(null)} />
      {err && <div className="flash err">{err}</div>}
      <div className="panes">
        <nav className="card sec-list" style={{ padding: 10 }} aria-label="Tags">
          {/* Jobs (Pilot, Ramp Attendant...) get their own heading after Everyone; they work like any other extra. */}
          {([['all', false], ['job', true], ['aircraft', false], ['seat', false], ['position', false], ['extra', false]] as [Scope['kind'] | 'job', boolean][]).map(([k, job]) => {
            const ss = data.scopes.filter((s) => (job ? s.kind === 'extra' && s.job : s.kind === k && !s.job));
            return ss.length ? (
              <div key={k}>
                <div className="tiny muted" style={{ fontWeight: 600, margin: '10px 10px 4px' }}>{k === 'job' ? 'Jobs' : GROUP[k as Scope['kind']]}</div>
                {ss.map((s) => (
                  <button key={s.key} onClick={() => setScopeKey(s.key)} aria-current={s.key === scope.key ? 'true' : undefined}
                    style={{ display: 'flex', width: '100%', justifyContent: 'space-between', minHeight: 36, padding: '0 10px', border: 0, borderRadius: 8, cursor: 'pointer', fontSize: 13, background: s.key === scope.key ? '#E6EEFB' : 'transparent', fontWeight: s.key === scope.key ? 600 : 400, color: 'var(--ink)', alignItems: 'center' }}>
                    <span>{s.label}</span><span className="muted">{data.items.filter((i) => ticked(s, cur(i))).length}</span>
                  </button>
                ))}
              </div>
            ) : null;
          })}
        </nav>
        <section className="card col" style={{ gap: 10 }}>
          <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <div><h2 style={{ margin: 0 }} data-testid="scope-title">{scope.label} · {req.length} items</h2>
              <div className="small muted">{scope.kind === 'extra' ? `Ticking an item makes it required for anyone with ${scope.label} as well. Nobody who already needs it loses it.` : <span title={scope.positions.map((p) => data.scopes.find((s) => s.tagId === p)?.label).join(', ')}>Applies to {scope.positions.length === 1 ? data.scopes.find((s) => s.tagId === scope.positions[0])?.label : `all ${scope.positions.length} positions`}</span>}</div></div>
            <div className="row" role="group" aria-label="Show">
              {(['required', 'not', 'all'] as const).map((k) => <button key={k} className={`btn small ${show === k ? 'primary' : ''}`} onClick={() => setShow(k)}>{k === 'required' ? `Required (${req.length})` : k === 'not' ? `Not required (${data.items.length - req.length})` : `All ${data.items.length}`}</button>)}
            </div>
          </div>
          <label className="field"><span>Search items</span><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. de-ice, PPC, CRM" /></label>
          <table className="list small">
            <thead><tr><th>Req.</th><th>Item</th><th>Lasts</th><th>Who needs it</th><th>Pilots</th></tr></thead>
            <tbody>
              {sections.map((sk) => [
                <tr key={sk}><td colSpan={5} className="muted" style={{ fontWeight: 600 }}>Section {sk.replace('|', ' ')}</td></tr>,
                ...shown.filter((i) => `${i.sectionNum}|${i.sectionName}` === sk).map((i) => {
                  const ex = extraOf(i);
                  const c = cur(i);
                  const changed = edits.has(i.id) && (!same(i.any, c.any) || !same(i.all, c.all));
                  return (
                    <tr key={i.id} style={{ background: changed ? '#FFF8E6' : undefined, opacity: ex ? 0.6 : 1 }}>
                      <td><input type="checkbox" aria-label={`${scope.label} requires ${i.name}`} checked={ticked(scope, c)} disabled={!!ex} onChange={() => setEdits(new Map(edits).set(i.id, toggled(scope, c, allPositions)))} /></td>
                      <td>{i.name}{!i.active && <span className="muted"> · turned off</span>}
                        {ex && <div className="tiny muted">Only for {i.who}. Change it in Licences, certificates and training.</div>}
                        {partly(i) && <div className="tiny muted">Partly ticked</div>}</td>
                      <td>{i.lasts}</td>
                      <td>{changed ? <i>changed, not saved</i> : i.who}</td>
                      <td>{i.pilots}</td>
                    </tr>
                  );
                }),
              ])}
            </tbody>
          </table>
          {changes.length > 0 && (
            <div className="card row between" style={{ position: 'sticky', bottom: 0, background: 'white' }} data-testid="save-bar">
              <span className="small"><b>{changes.length} {changes.length === 1 ? 'change' : 'changes'} not saved</b>{scope && `: ${added} added, ${changes.length - added} removed or changed.`}</span>
              <div className="row"><button className="btn" onClick={() => setEdits(new Map())}>Undo changes</button><button className="btn primary" disabled={busy} onClick={() => openReview(changes, scope.label)}>Review who is affected</button></div>
            </div>
          )}
          {(hist.data ?? []).length > 0 && (
            <details className="small"><summary>Recent changes ({hist.data!.length})</summary>
              <ul style={{ paddingLeft: 18 }}>{hist.data!.map((h) => <li key={h.id}>{new Date(h.at).toLocaleString()} · {h.text} <button className="btn small" disabled={busy} onClick={() => openReview(h.undo, null, h.id)}>Undo</button></li>)}</ul>
            </details>
          )}
        </section>
      </div>
      {copyOpen && (
        <Modal title="Copy from another tag" onClose={() => setCopyOpen(false)}>
          <p className="small">Adds every item the other tag requires to <b>{scope.label}</b>, as unsaved ticks. Nothing is removed.</p>
          <div className="chips">{data.scopes.filter((s) => s.key !== scope.key).map((s) => <button key={s.key} className="chip" onClick={() => copyFrom(s)}>{s.label}</button>)}</div>
        </Modal>
      )}
      {review && (
        <Modal title="Review before saving" onClose={() => setReview(null)} wide>
          {err && <div className="flash err">{err}</div>}
          <ReviewItems r={review.r} />
          <div className="row"><button className="btn primary" disabled={busy || !review.r.items.length} onClick={save}>{review.r.autoSync ? `Save and re-sync ${review.r.pilotsAffected} ${review.r.pilotsAffected === 1 ? 'pilot' : 'pilots'}` : 'Save'}</button><button className="btn" onClick={() => setReview(null)}>Back to editing</button></div>
        </Modal>
      )}
    </>
  );
}

/** What a requirement change does to each pilot: the review shown before saving here and in the item editor. */
export function ReviewItems({ r }: { r: Review }) {
  return (
    <>
      {r.items.length === 0 && <p className="small">Nothing would change.</p>}
      {(() => {
        const lose = r.items.flatMap((it) => it.pilots.filter((p) => p.change === 'removed'));
        const gain = r.items.flatMap((it) => it.pilots.filter((p) => p.change === 'added'));
        if (!r.items.length) return null;
        const who = (n: number) => `${n} ${n === 1 ? 'pilot' : 'pilots'}`;
        return lose.length
          ? <div className="flash err" data-testid="review-removes">This takes items away: {who(new Set(lose.map((p) => p.pilotId)).size)} would no longer need {lose.length === 1 ? 'an item' : 'some items'} they need today. Check this is what you meant before saving.</div>
          : <div className="small" data-testid="review-removes">Nobody loses an item.{gain.length ? ` ${who(new Set(gain.map((p) => p.pilotId)).size)} start needing something new.` : ''}</div>;
      })()}
      {r.items.map((it) => (
        <div key={it.itemId} className="card col" style={{ gap: 6 }} data-testid="review-item">
          <div><b>{it.name}</b>: <span className="muted">{it.before.who}</span> → <b>{it.after.who}</b></div>
          {it.pilots.length ? <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{it.pilots.map((p) => <li key={p.pilotId}><b>{p.name}</b>: {OUTCOME[p.outcome]}</li>)}</ul> : <div className="small muted">No pilot gains or loses this item right now.</div>}
          {it.essential && it.pilots.some((p) => p.outcome === 'not_done') && <div className="tiny" style={{ color: 'var(--bad)' }}>Essential: {it.pilots.filter((p) => p.outcome === 'not_done').length} {it.pilots.filter((p) => p.outcome === 'not_done').length === 1 ? 'pilot becomes' : 'pilots become'} Not ready as soon as this is saved.</div>}
          {it.nobodyAfter && <div className="tiny" style={{ color: 'var(--warn)' }}>Nobody will need this item after this change.</div>}
        </div>
      ))}
      <div className="flash"><b>Nothing is deleted</b><Help>Items no longer required move to each pilot's Archive with their records and documents. Items added show what is already on file. This is written to the audit log.</Help>{!r.autoSync && ' · Binders change when you press Sync training now.'}</div>
    </>
  );
}
