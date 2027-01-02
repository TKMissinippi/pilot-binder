import './binders.css';
import { BinderReadingSection } from './Reading';
import { DocLink } from '../DocViewer';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { screen } from '../screen';
import type { Binder, BinderItem, ExpiryCalc, Holds, OtherDocument, SwitchPreview, SyncChange, TagInfo, WaitingItem } from '../types';
import { effectiveIds } from '../tags';
import { RemoveModal } from './Remove';
import { fmt, fmtDay, fmtTime, daysText, Flash, takeFlash, flashNext, Loading, Modal, ProgressBar, StatusBadge, useAction, useLoad, todayIso, HowWorkedOut, fieldLabel } from '../ui';
import { TagPicker } from '../TagPicker';
import { listFor } from './Library';
import { BookView } from './Book';
import { Approvals } from './Approvals';
import { PilotCourses, PilotHistory, SignInAccess } from './PilotTabs';
import type { Page } from '../../../pilot/src/scan/image';
// The phone app's scanner, loaded only when someone opens the camera (it brings the page finder and the PDF maker). When
// PTR was updated meanwhile and it is gone, only its own place in the form says so: what is filled in stays.
const ScanCapture = screen(() => import('../../../pilot/src/scan/ScanCapture'), 'ScanCapture');

type Tab = 'binder' | 'approve' | 'courses' | 'forms' | 'profile' | 'access' | 'reading' | 'history';
const TABS: Tab[] = ['binder', 'approve', 'courses', 'forms', 'profile', 'access', 'reading', 'history'];

/** One binder at a time: going straight from one person's to another's (Find a person) starts afresh, so nothing of
 *  the first person's (their forms, a message, a half-filled dialog) is ever shown under the second one's name. */
export function BinderPage(props: { me: Me; pilotId: number }) { return <OneBinder key={props.pilotId} {...props} />; }

function OneBinder({ me, pilotId }: { me: Me; pilotId: number }) {
  const b = useLoad(() => api.get<Binder>(`/pilots/${pilotId}`), [pilotId]);
  // The tab is in the address (?tab=approve), so a link can open one and Back returns to it.
  const [tab, setTabState] = useState<Tab>(() => { const t = new URLSearchParams(location.search).get('tab') as Tab; return TABS.includes(t) ? t : 'binder'; });
  const setTab = (t: Tab) => { setTabState(t); const u = new URL(location.href); if (t === 'binder') u.searchParams.delete('tab'); else u.searchParams.set('tab', t); history.replaceState(null, '', u.pathname + u.search); };
  // List or book (flip-through), remembered for each person on this device.
  const viewKey = `pb.binderView.${me.id}`;
  const [view, setView] = useState<'list' | 'book'>(() => (localStorage.getItem(viewKey) === 'book' ? 'book' : 'list'));
  const pickView = (v: 'list' | 'book') => { setView(v); localStorage.setItem(viewKey, v); };
  const [flash, setFlash] = useState<string | null>(takeFlash);
  const [modal, setModal] = useState<null | { kind: 'record'; item: BinderItem; replaces?: Correcting } | { kind: 'history'; item: BinderItem } | { kind: 'tags' } | { kind: 'remove' } | { kind: 'na'; item: BinderItem }>(null);
  const sync = useAction();
  const reinstate = useAction();
  const required = useAction();
  const admin = me.role === 'admin';
  const isAdmin = me.roles.includes('admin');
  const canReading = me.roles.some((r) => r === 'admin' || r === 'chief_pilot' || r === 'auditor');
  const canApprove = me.roles.some((r) => r === 'admin' || r === 'chief_pilot' || r === 'training_captain');
  const [toTodo, setToTodo] = useState(0); // opens Needs attention from the header
  const moreRef = useMenu();
  const tabsRef = useRef<HTMLDivElement>(null);
  // On a phone the tabs scroll sideways: the open one is brought into view.
  useEffect(() => {
    const row = tabsRef.current, on = row?.querySelector<HTMLElement>('.on');
    if (row && on) row.scrollLeft = on.offsetLeft - row.offsetLeft - (row.clientWidth - on.offsetWidth) / 2;
  }, [tab, !b.data]);

  if (!b.data) return <Loading error={b.error} />;
  const p = b.data;
  const canEnter = p.can.enter;
  const canSign = p.can.sign;
  const given = p.tags.filter((t) => t.how === 'given');
  const positions = p.tags.filter((t) => t.kind === 'combined').map((t) => t.name);
  // The aircraft, the seat and the Pilot job are already in the position's name: only the other tags get a chip.
  const extras = given.filter((t) => !positions.length || !(t.kind === 'combined' || ['Aircraft', 'Seat'].includes(t.category ?? '') || (t.category === 'Job' && t.name.toLowerCase() === 'pilot')));
  const monthYear = (d: string) => `${fmt(d).split(' ')[0]} ${d.slice(0, 4)}`;
  const done = (msg: string) => { setModal(null); setFlash(msg); b.reload(); };

  // Can they fly: an essential item expired or not done, or required reading overdue (the same rule as Crew currency).
  const activeItems = p.sections.flatMap((s) => s.items).filter((i) => i.assignment === 'active' && !i.na);
  const blocking = activeItems.filter((i) => i.blocks);
  const reading = p.readingOverdue ?? [];
  const grounded = blocking.length + reading.length > 0;
  const flies = positions.length > 0 || p.tags.some((t) => t.category === 'Job' && t.name.toLowerCase() === 'pilot');
  const soon = activeItems.filter((i) => i.essential && i.status === 'due30').sort((x, y) => (x.daysLeft ?? 0) - (y.daysLeft ?? 0))[0];
  const first = p.name.split(' ')[0];
  // What else they still have to send, beyond what is already listed as keeping them from flying.
  const toSend = activeItems.filter((i) => i.by === 'pilot' && i.pending === 0 && NEEDS_ACTION.has(i.status) && !blocking.includes(i) && i !== soon);
  const toApprove = p.sections.reduce((n, s) => n + s.items.reduce((m, i) => m + i.pending, 0), 0);
  const active = p.status === 'active';
  const closeMore = () => moreRef.current?.removeAttribute('open');
  const tabs = ([['binder', 'Binder'], ['approve', toApprove ? `To approve (${toApprove})` : 'To approve'], ['courses', 'Online courses'], ['forms', 'Check forms'], ['profile', 'Personal details'], ['access', 'Sign-in and access'], ['reading', 'Required reading'], ['history', 'History']] as [Tab, string][])
    .filter(([k]) => (k !== 'approve' || canApprove) && (k !== 'courses' || isAdmin) && (k !== 'profile' || p.can.profile) && (k !== 'access' || isAdmin) && (k !== 'reading' || canReading) && (k !== 'history' || isAdmin));

  return (
    <>
      <button className="btn link" onClick={() => navigate(listFor(pilotId))}>‹ Binders</button>
      {flash && <div className="bd-flash"><Flash msg={flash} onClose={() => setFlash(null)} /></div>}
      <section className="card bd-head">
        <div className="bd-id">
          <span className="avatar" aria-hidden>{p.name.split(' ').map((x) => x[0]).join('').slice(0, 2).toUpperCase()}</span>
          <div>
            <div className="bd-name"><h1>{p.name}</h1>
              <span data-testid="fly-state">{!active ? <span className="badge b-on_file">Archived · read only</span> : grounded ? <span className="badge b-expired">{flies ? "Can't fly" : 'Not ready'}</span> : <span className="badge b-current">Ready</span>}</span>
            </div>
            <div className="bd-meta">
              <span className="muted">{positions.join(' and ') || (flies ? 'No aircraft yet' : 'No position')} · {p.licenceType}{p.status === 'offboarded' ? ` · Archived ${fmt(p.offboardedAt)}` : p.onboardedAt ? ` · since ${monthYear(p.onboardedAt)}` : ''}</span>
              {extras.map((t) => <span key={t.id} className="tag"><i style={{ background: t.color ?? '#969CB3' }} />{t.name}</span>)}
            </div>
          </div>
        </div>
        <div className="bd-acts">
          {canSign && active && <button className="btn" onClick={() => navigate(`/pilots/${pilotId}/check`)}>Sign a check form</button>}
          {p.can.auditPack && <DocLink className="btn" href={`/api/pilots/${pilotId}/audit-pack.pdf`} download title="Current records, with the dates of earlier ones">Audit pack (PDF)</DocLink>}
          {(isAdmin || p.can.auditPack || p.can.offboard) && <details className="more-menu" ref={moreRef}>
            <summary className="btn bd-more" aria-label="More">More</summary>
            <div className="menu" onClick={closeMore}>
              {admin && active && <button onClick={() => setModal({ kind: 'tags' })}>Edit tags</button>}
              {isAdmin && active && <button onClick={() => navigate(`/courses?assign=1&pilots=${pilotId}`)}>Assign an online course</button>}
              {isAdmin && active && <DocLink href={`/api/backscan/sheets?pilotId=${pilotId}&sections=all&breaks=0`} download>Print section sheets</DocLink>}
              {isAdmin && active && <button onClick={() => navigate('/backscan')}>Back-scan paper binder</button>}
              {p.can.auditPack && <DocLink href={`/api/pilots/${pilotId}/audit-pack.pdf?history=1`} download data-testid="history-pack" title="Every earlier version, items no longer required and the audit trail">Audit pack with past records</DocLink>}
              {p.can.offboard && (active
                ? <button className="danger" onClick={() => setModal({ kind: 'remove' })}>Remove…</button>
                : <button disabled={reinstate.busy} onClick={async () => { if (await reinstate.run(() => api.post(`/pilots/${pilotId}/reinstate`))) done(`${p.name} reinstated.`); }}>Reinstate</button>)}
              {isAdmin && !active && <button className="danger" onClick={() => setModal({ kind: 'remove' })}>Permanently delete…</button>}
            </div>
          </details>}
        </div>
        {p.progress.total > 0 && <div className="bd-file" data-testid="binder-progress"><ProgressBar p={p.progress} /></div>}
        {active && (grounded || toSend.length > 0 || soon) && (
          <ul className="todo-strip" data-testid="todo-strip">
            {blocking.slice(0, 3).map((i) => (
              <li key={i.itemId} className="bad"><div><b>{i.name}</b><span className="muted">{i.status === 'expired' ? `expired ${fmt(i.record?.expiresOn)}` : i.status === 'pending' ? 'waiting for approval' : 'not done'}{i.status === 'pending' ? '' : i.pending > 0 ? ', waiting for approval' : i.by === 'pilot' ? `, ${first} sends this` : ''}</span></div>
                {i.status === 'pending' ? canApprove && <button className="btn small" aria-label={`To approve: ${i.name}`} onClick={() => setTab('approve')}>To approve</button>
                  : canEnter && <button className="btn small" aria-label={`Add record: ${i.name}`} onClick={() => setModal({ kind: 'record', item: i })}>Add record</button>}</li>
            ))}
            {blocking.length > 3 && <li className="bad"><button className="btn link" onClick={() => { setTab('binder'); pickView('list'); setToTodo((n) => n + 1); }}>{blocking.length - 3} more</button></li>}
            {reading.map((t) => <li key={t} className="bad"><div><b>{t}</b><span className="muted">reading overdue</span></div></li>)}
            {soon && <li className="warn"><div><b>{soon.name}</b><span className="muted">{soon.daysLeft != null && soon.daysLeft >= 0 ? `due in ${soon.daysLeft} day${soon.daysLeft === 1 ? '' : 's'}` : 'due soon'}</span></div></li>}
            {toSend.length > 0 && <li className="info"><div><b>{first} to send</b><span className="muted">{toSend.slice(0, 3).map((i) => i.name).join(', ')}{toSend.length > 3 ? ` and ${toSend.length - 3} more` : ''}</span></div></li>}
          </ul>
        )}
      </section>
      {p.syncPending.length > 0 && (
        <div className="card bd-sync">
          <div className="row between">
            <div><b>Training does not match the tags</b> <span className="small muted">Auto-sync is off</span></div>
            <button className="btn primary" disabled={sync.busy} onClick={async () => {
              const r = await sync.run(() => api.post<{ changes: SyncChange[] }>(`/pilots/${pilotId}/sync`));
              if (r) done(`Synced: ${r.changes.filter((c) => c.change !== 'archived').length} assigned, ${r.changes.filter((c) => c.change === 'archived').length} archived.`);
            }}>{sync.busy ? 'Syncing…' : 'Sync training now'}</button>
          </div>
          {sync.err && <div className="flash err">{sync.err}</div>}
          <ul className="small" style={{ margin: '8px 0 0', paddingLeft: 18 }}>{p.syncPending.map((c) => <li key={c.itemId}>{c.itemName}: {c.change === 'archived' ? 'will be archived (records kept)' : c.change === 'restored' ? 'will be restored from the archive' : 'will be assigned'}</li>)}</ul>
        </div>
      )}
      {(reinstate.err || required.err) && <div className="flash err">{reinstate.err || required.err}</div>}

      <div className="row between">
      <div className="tabs" role="tablist" aria-label="Pilot page" ref={tabsRef}>
        {tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === 'binder' && p.canSeeDocuments && (
        <div className="seg" role="group" aria-label="How to show the binder">
          <button aria-pressed={view === 'list'} onClick={() => pickView('list')}>List</button>
          <button aria-pressed={view === 'book'} onClick={() => pickView('book')}>Flip through</button>
        </div>
      )}
      </div>

      {tab === 'binder' && view === 'book' && p.canSeeDocuments && <BookView pilotId={pilotId} />}
      {tab === 'binder' && (view === 'list' || !p.canSeeDocuments) && <Sections b={p} toTodo={toTodo} canEnter={canEnter && p.status === 'active'} onRecord={(item) => setModal({ kind: 'record', item })} onHistory={(item) => setModal({ kind: 'history', item })}
        onNa={async (item) => {
          if (!item.na) return setModal({ kind: 'na', item });
          if (await required.run(async () => { await api.del(`/pilots/${pilotId}/items/${item.itemId}/not-applicable`); return true; })) done(`${item.name} is required again for ${p.name}.`);
        }} />}
      {tab === 'profile' && <Profile pilotId={pilotId} admin={admin} onSaved={b.reload} />}
      {tab === 'reading' && <BinderReadingSection pilotId={pilotId} />}
      {tab === 'forms' && <Forms pilotId={pilotId} isAdmin={isAdmin} active={p.status === 'active'} />}
      {tab === 'approve' && <Approvals me={me} pilotId={pilotId} onChanged={b.reload} />}
      {tab === 'courses' && <PilotCourses pilotId={pilotId} />}
      {tab === 'access' && <SignInAccess pilotId={pilotId} name={p.name} />}
      {tab === 'history' && <PilotHistory pilotId={pilotId} />}

      {modal?.kind === 'record' && <RecordModal pilotId={pilotId} item={modal.item} canOverride={p.can.override} replaces={modal.replaces} onClose={() => setModal(null)} onDone={done} />}
      {modal?.kind === 'history' && <HistoryModal pilotId={pilotId} item={modal.item} canCorrect={canEnter && p.status === 'active'} onCorrect={(r) => setModal({ kind: 'record', item: modal.item, replaces: r })} onClose={() => setModal(null)} />}
      {modal?.kind === 'tags' && <TagsModal pilotId={pilotId} given={given.map((t) => t.id)} onClose={() => setModal(null)} onDone={done} />}
      {modal?.kind === 'na' && <NaModal pilotId={pilotId} pilot={p.name} item={modal.item} onClose={() => setModal(null)} onDone={done} />}
      {modal?.kind === 'remove' && <RemoveModal kind="pilot" id={pilotId} name={p.name} isAdmin={isAdmin}
        archive={p.status === 'active' ? { pilotId } : null} onClose={() => setModal(null)} onArchived={done}
        onDeleted={(m) => { flashNext(m); navigate('/library'); }} />}
    </>
  );
}

const WORST = ['expired', 'missing', 'due30', 'pending', 'due60', 'due90', 'confirm', 'current', 'on_file', 'na'] as const;
const NEEDS_ACTION = new Set(['expired', 'missing', 'due30']); // a new item due soon ("New from") is due30 too

interface Sec { key: string; num: string; name: string; items: BinderItem[]; progress?: Binder['progress'] }

function Sections({ b, toTodo, canEnter, onRecord, onHistory, onNa }: { b: Binder; toTodo: number; canEnter: boolean; onRecord: (i: BinderItem) => void; onHistory: (i: BinderItem) => void; onNa: (i: BinderItem) => void }) {
  const params = new URLSearchParams(location.search);
  const wantItem = Number(params.get('item')) || null;
  const secs = useMemo(() => {
    const list: Sec[] = b.sections
      .map((s) => ({ key: s.num, num: s.num, name: s.name, items: s.items.filter((i) => i.assignment === 'active'), progress: s.progress })).filter((s) => s.items.length);
    // Everything to deal with, from every section, worst first.
    const todo = b.status === 'active' ? list.flatMap((s) => s.items).filter((i) => !i.na && (NEEDS_ACTION.has(i.status) || i.pending > 0))
      .sort((x, y) => WORST.indexOf(x.status as any) - WORST.indexOf(y.status as any) || (x.daysLeft ?? 0) - (y.daysLeft ?? 0)) : [];
    if (todo.length) list.unshift({ key: 'todo', num: '', name: 'Needs attention', items: todo });
    // Archive: items no longer required that hold something (a record or one waiting). One never done is not history.
    const archived = b.sections.flatMap((s) => s.items.filter((i) => i.assignment === 'archived' && (i.record || i.pending > 0)));
    if (archived.length) list.push({ key: 'archive', num: '', name: 'No longer required', items: archived });
    // Documents filed without a record (a failed check not tied to an item, a letter): never out of sight.
    if (b.other?.length) list.push({ key: 'other', num: '', name: 'Other documents', items: [] });
    return list;
  }, [b]);
  // A link to one item opens its own section; ?todo=1 (the dashboard's one line per pilot) opens Needs attention.
  const [sel, setSel] = useState<string>(() => (wantItem && secs.find((s) => s.key !== 'todo' && s.items.some((i) => i.itemId === wantItem))?.key) || (params.get('todo') ? 'todo' : '') || secs.find((s) => s.key !== 'todo')?.key || '');
  useEffect(() => { if (toTodo) setSel('todo'); }, [toTodo]);
  useEffect(() => { if (wantItem) document.getElementById(`item-${wantItem}`)?.scrollIntoView({ block: 'center' }); }, [wantItem, sel]);
  const cur = secs.find((s) => s.key === sel) ?? secs.find((s) => s.key !== 'todo') ?? secs[0];
  if (!cur) return <div className="card muted">Nothing is required yet. Add tags to fill the binder.</div>;
  const other = b.other?.length ?? 0;
  return (
    <div className="panes bd-binder">
      {/* On a phone the list of sections is one drop-down, so the items are on screen straight away. */}
      <label className="sec-jump">
        <span className="sr">Section</span>
        <select className="btn" value={cur.key} onChange={(e) => setSel(e.target.value)} data-testid="section-jump">
          {secs.map((s) => {
            const left = s.progress ? s.progress.total - s.progress.done : 0;
            return <option key={s.key} value={s.key}>{`${s.num} ${s.name}`.trim()}{s.progress ? (left ? ` (${left} left)` : ' ✓') : ` (${s.key === 'other' ? other : s.items.length})`}</option>;
          })}
        </select>
      </label>
      <nav className="card sec-list bd-places" aria-label="Binder sections">
        {secs.map((s) => {
          const pr = s.progress;
          const full = !!pr && pr.done === pr.total;
          // What needs doing here, in words ("2 to do", "1 due"); "3 / 6" on file, or a tick, when nothing does.
          // Not done counts as to do once the section has been started: a binder still being filled shows "0 / 6", not red.
          const live = b.status === 'active'; // an archived binder has nothing left to do
          const todo = !live ? 0 : s.items.filter((i) => i.assignment === 'active' && (i.status === 'expired' || (i.status === 'missing' && !!pr && pr.done > 0))).length;
          const due = !live ? 0 : s.items.filter((i) => i.assignment === 'active' && i.status === 'due30').length;
          return (
            <button key={s.key} className={s.num ? 'sec' : `sec wide ${s.key}`} onClick={() => setSel(s.key)} aria-current={s.key === cur.key ? 'true' : undefined}>
              {s.num && <span className="num">{s.num} </span>}<span>{s.name}</span>
              {pr ? (
                <span className={`sec-count ${full ? 'full' : ''}`} data-testid={`sec-count-${s.key}`} title={`${pr.done} of ${pr.total} on file${pr.waiting ? `, ${pr.waiting} waiting for approval` : ''}`}>
                  {todo > 0 ? <span className="sec-note bad">{todo} to do</span> : due > 0 ? <span className="sec-note warn">{due} due</span> : full ? <span className="sec-note ok">✓ {pr.total}</span> : `${pr.done} / ${pr.total}`}
                </span>
              ) : <span className="sec-count">{s.key === 'other' ? other : s.items.length}</span>}
            </button>
          );
        })}
      </nav>
      <section className="card bd-items" key={cur.key} aria-label={`${cur.num} ${cur.name}`.trim()}>
        <header className="bd-items-head"><h2>{cur.num && <span className="num">{cur.num}</span>}{cur.name}</h2>
          {cur.progress && <ProgressBar p={cur.progress} />}</header>
        {cur.key === 'other' ? <OtherDocuments docs={b.other ?? []} /> : <>
          <div className="item-head" aria-hidden><span>Item</span><span>Done</span><span>Expires</span><span>Status</span></div>
          {cur.items.map((i) => <ItemRow key={i.itemId} i={i} b={b} todo={cur.key === 'todo'} section={cur.key === 'todo' || cur.key === 'archive'} wanted={i.itemId === wantItem} canEnter={canEnter} onRecord={onRecord} onHistory={onHistory} onNa={onNa} />)}
        </>}
      </section>
    </div>
  );
}

/** One item: what it is, when it was done, when it runs out, how it stands, and what can be done about it. */
function ItemRow({ i, b, section, todo, wanted, canEnter, onRecord, onHistory, onNa }: { i: BinderItem; b: Binder; section: boolean; todo: boolean; wanted: boolean; canEnter: boolean; onRecord: (i: BinderItem) => void; onHistory: (i: BinderItem) => void; onNa: (i: BinderItem) => void }) {
  const archived = i.assignment === 'archived';
  const doc = b.canSeeDocuments ? i.record?.documentId : null;
  const lapsed = (i.daysLeft ?? 0) < 0;
  const from = i.record ? (i.record.paper ? 'From the paper binder' : i.record.lms ? `From ${i.record.lms}` : '') : '';
  // Fine as it stands, and here only because something newer waits for approval.
  const waits = todo && i.pending > 0 && !NEEDS_ACTION.has(i.status);
  const act = canEnter && !archived && !i.na && NEEDS_ACTION.has(i.status);
  return (
    <div id={`item-${i.itemId}`} className={`item-row${wanted ? ' wanted' : ''}`}>
      <div className="item-what">
        <div className="item-title">{doc ? <DocLink className="item-name" href={`/api/documents/${doc}`} title="Open the document">{i.name}</DocLink> : <b>{i.name}</b>}{!i.essential && !archived && <span className="tiny muted">Not essential</span>}</div>
        {section && <div className="small muted">{i.sectionNum} {i.sectionName}</div>}
        {i.record?.viaAlternate && <div className="small muted">Met by {i.record.viaAlternate}</div>}
        {from && <div className="small muted">{from}</div>}
        {archived && <div className="small muted" data-testid="archived-since">No longer required{i.archivedAt ? ` since ${fmtDay(i.archivedAt)}` : ''}{i.archivedReason && /^Tags changed: /.test(i.archivedReason) ? ` (${i.archivedReason.replace(/^Tags changed: /, '')})` : ''}</div>}
        {i.na && <div className="small">Not applicable: {i.na.reason} <span className="muted">({i.na.byName ?? 'an admin'}, {fmtDay(i.na.at)})</span></div>}
        {i.newDueBy && !i.record && <div className="small" data-testid="new-due">New, due by {fmt(i.newDueBy)}</div>}
        {i.pending > 0 && i.status !== 'pending' && <div className="small info-text">{i.pending} waiting for approval</div>}
        {i.pending > 0 && i.status === 'pending' && <span className="sr">{i.pending} waiting for approval</span>}
        {i.booked && <div className="small"><button className="btn link small" data-testid="item-booked" onClick={() => navigate(`/calendar/${i.booked!.id}`)}>Training booked for {fmt(i.booked.on)}</button></div>}
        <FailedCheckLine item={i} canSeeDocuments={b.canSeeDocuments} />
      </div>
      <div className="item-date">{i.record ? <><span className="lbl">Done </span>{fmt(i.record.completedOn)}</> : <span className="muted none">—</span>}</div>
      <div className="item-date">{i.record?.expiresOn ? <><span className="lbl">{archived ? (lapsed ? 'Lapsed ' : 'Valid to ') : 'Expires '}</span>{fmt(i.record.expiresOn)}{i.status === 'expired' && !archived && <span className="small bad-text"> {daysText(i.daysLeft)}</span>}</> : i.record ? <span className="muted">No expiry</span> : <span className="muted none">—</span>}</div>
      <div className="item-state"><StatusBadge s={waits ? 'pending' : i.status} label={waits ? 'To approve' : i.newDueBy ? 'New' : ['due30', 'due60', 'due90'].includes(i.status) && i.daysLeft != null ? (i.daysLeft === 0 ? 'Due today' : `Due in ${i.daysLeft} day${i.daysLeft === 1 ? '' : 's'}`) : undefined} /></div>
      <div className="item-acts">
        {/* Add record shows on its own only where something needs doing; the rest is under ⋯. */}
        {act && <button className="btn small" onClick={() => onRecord(i)}>Add record</button>}
        <RowMenu name={i.name}>
          {doc && <DocLink href={`/api/documents/${doc}`}>Open document</DocLink>}
          {canEnter && !archived && !i.na && !act && <button onClick={() => onRecord(i)}>Add record</button>}
          {canEnter && archived && <button onClick={() => onRecord(i)} title="File an older record as history">Add record</button>}
          <button onClick={() => onHistory(i)}>History</button>
          {b.canMarkNa && !archived && !i.record && i.pending === 0 && <button onClick={() => onNa(i)}>{i.na ? 'Required again' : 'Not applicable'}</button>}
        </RowMenu>
      </div>
    </div>
  );
}

/** A menu that also closes on a press anywhere else and on Escape, so two are never open at once. */
function useMenu() {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const out = (e: Event) => { if (ref.current?.open && !ref.current.contains(e.target as Node)) ref.current.open = false; };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && ref.current?.open) { ref.current.open = false; ref.current.querySelector('summary')?.focus(); } };
    // Opened near the bottom of the screen: the whole menu is brought into view, once it has finished growing (touch.css).
    const el = ref.current, shown = () => setTimeout(() => { if (el?.open) el.querySelector('.menu')?.scrollIntoView({ block: 'nearest' }); }, 180);
    el?.addEventListener('toggle', shown);
    document.addEventListener('pointerdown', out); document.addEventListener('keydown', esc);
    return () => { el?.removeEventListener('toggle', shown); document.removeEventListener('pointerdown', out); document.removeEventListener('keydown', esc); };
  }, []);
  return ref;
}

/** The ⋯ menu on a binder row: closes when something in it is picked. */
function RowMenu({ name, children }: { name: string; children: ReactNode }) {
  const ref = useMenu();
  return (
    <details className="row-menu more-menu" ref={ref}>
      <summary className="btn small" aria-label={`More for ${name}`}>⋯</summary>
      <div className="menu" onClick={() => ref.current?.removeAttribute('open')}>{children}</div>
    </details>
  );
}

/** The approved version being corrected: a correction is a new record that replaces it once someone else approves it. */
interface Correcting { id: number; version: number; completed_on: string | null; expires_on: string | null }

function RecordModal({ pilotId, item, canOverride, replaces, onClose, onDone }: { pilotId: number; item: BinderItem; canOverride: boolean; replaces?: Correcting; onClose: () => void; onDone: (m: string) => void }) {
  const [completedOn, setCompletedOn] = useState(replaces ? replaces.completed_on ?? '' : todayIso());
  const [documentExpiry, setDocumentExpiry] = useState(replaces && item.rule === 'document' ? replaces.expires_on ?? '' : '');
  const [note, setNote] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [pages, setPages] = useState<Page[]>([]);       // scanned with the camera, sent as one PDF
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState<string | null>(null);
  const [fileKey, setFileKey] = useState(0);            // clears the file box when a scan takes its place
  const pagesRef = useRef(pages); pagesRef.current = pages;
  useEffect(() => () => pagesRef.current.forEach((p) => URL.revokeObjectURL(p.url)), []);
  const removePage = (i: number) => setPages((ps) => { URL.revokeObjectURL(ps[i].url); return ps.filter((_, j) => j !== i); });
  const [override, setOverride] = useState({ on: false, date: '', reason: '' });
  const [calc, setCalc] = useState<ExpiryCalc | null>(null);
  const { busy, err, run } = useAction();
  const isDoc = item.rule === 'document';
  const future = !!completedOn && completedOn > todayIso();
  useEffect(() => {
    const h = setTimeout(() => {
      api.post<ExpiryCalc>('/records/preview', { pilotId, itemId: item.itemId, completedOn: completedOn || null, documentExpiry: documentExpiry || null }).then(setCalc, () => setCalc(null));
    }, 250);
    return () => clearTimeout(h);
  }, [pilotId, item.itemId, completedOn, documentExpiry]);
  async function save() {
    await run(async () => {
      let documentId: number | null = null;
      const doc = pages.length ? new File([await (await import('../../../pilot/src/scan/image')).pagesToPdf(pages)], `${item.name.replace(/[^\w\- ]+/g, '').trim().slice(0, 60) || 'Document'} ${completedOn || todayIso()}.pdf`, { type: 'application/pdf' }) : file;
      if (doc) {
        if (doc.size > 25 * 1024 * 1024) throw new Error(`The scan is ${(doc.size / 1048576).toFixed(1)} MB. The limit is 25 MB: scan fewer pages.`);
        const fd = new FormData(); fd.append('itemId', String(item.itemId)); fd.append('file', doc);
        documentId = (await api.upload<{ id: number }>(`/pilots/${pilotId}/documents`, fd)).id;
      }
      const body = { completedOn: completedOn || null, documentExpiry: documentExpiry || null, note: note || null,
        ...(documentId ? { documentId } : {}), ...(override.on ? { overrideExpiry: override.date, overrideReason: override.reason } : {}) };
      if (replaces) await api.post(`/records/${replaces.id}/correct`, body);
      else await api.post('/records', { pilotId, itemId: item.itemId, ...body, documentId });
      onDone(replaces ? `Correction of ${item.name} v${replaces.version} saved. It replaces that version once someone else approves it.` : `${item.name} saved. Someone else must approve it before it counts.`);
    });
  }
  return (
    <Modal title={replaces ? `Correct v${replaces.version}: ${item.name}` : `Add record: ${item.name}`} onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      {replaces && <div className="small muted">The version in use stays until someone else approves this one. With no file chosen, the current document is kept.</div>}
      {!replaces && item.record && <div className="bd-now small"><span className="muted">On file</span> Done {fmt(item.record.completedOn)}{item.record.expiresOn ? `, expires ${fmt(item.record.expiresOn)}` : ''}</div>}
      <div className="split">
        <label className="field"><span>Date completed</span><input type="date" value={completedOn} max={todayIso()} onChange={(e) => setCompletedOn(e.target.value)} aria-invalid={future} />
          {future && <span className="small" style={{ color: 'var(--bad)' }} role="alert">This date is in the future. Check the year.</span>}</label>
        {isDoc && <label className="field"><span>Expiry printed on the document</span><input type="date" value={documentExpiry} onChange={(e) => setDocumentExpiry(e.target.value)} /></label>}
      </div>
      <div className="field">
        <label htmlFor="record-file">Document</label>
        {pages.length ? (
          <div className="scan-pages">
            <ol aria-label="Scanned pages">
              {pages.map((p, i) => <li key={p.id}><img src={p.url} alt={`Page ${i + 1}`} /><button type="button" className="btn small" onClick={() => removePage(i)} aria-label={`Remove page ${i + 1}`}>Remove</button></li>)}
            </ol>
            <div className="row" style={{ gap: 8 }}>
              <span className="small muted">{pages.length} scanned page{pages.length === 1 ? '' : 's'}, saved as one PDF.</span>
              <button type="button" className="btn small" onClick={() => { setScanMsg(null); setScanning(true); }}>Scan another page</button>
            </div>
          </div>
        ) : (
          <div className="row" style={{ gap: 8 }}>
            <input id="record-file" key={fileKey} type="file" accept="application/pdf,image/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} style={{ flex: '1 1 220px' }} />
            <button type="button" className="btn" onClick={() => { setScanMsg(null); setScanning(true); }}>Scan with camera</button>
          </div>
        )}
        {scanMsg && <span className="small" style={{ color: 'var(--bad)' }} role="alert">{scanMsg}</span>}
      </div>
      {scanning && <ScanCapture count={pages.length}
        onPage={(p) => { setPages((ps) => [...ps, p]); setFile(null); setFileKey((k) => k + 1); }}
        onClose={() => setScanning(false)}
        onUnavailable={(why) => { setScanning(false); setScanMsg(`${why.replace(/ Use "Choose photos" instead\.| You can allow it.*$/, '')} Choose a file instead.`.trim()); }} />}
      <label className="field"><span>{replaces ? 'What was wrong' : 'Note'}</span><input value={note} onChange={(e) => setNote(e.target.value)} placeholder={replaces ? 'e.g. Wrong completion date typed in' : undefined} /></label>
      {calc && (
        <div className="bd-result">
          <b>New expiry: {calc.expiresOn ? fmt(calc.expiresOn) : 'none'}</b>
          {calc.steps.some((x) => x.includes('TPM 2.8.4')) && <div className="small warn-text" role="alert">The last one ran out 24 months or more ago, so the manual (TPM 2.8.4) calls for the initial course. Check this is the initial training.</div>}
          <HowWorkedOut steps={calc.steps} />
        </div>
      )}
      {canOverride && (
        <details>
          <summary className="small bd-fold">Use a different expiry</summary>
          <label className="check small" style={{ marginTop: 8 }}><input type="checkbox" checked={override.on} onChange={(e) => setOverride({ ...override, on: e.target.checked })} /> Override the calculated date</label>
          {override.on && <div className="split" style={{ marginTop: 8 }}>
            <label className="field"><span>Expiry</span><input type="date" value={override.date} onChange={(e) => setOverride({ ...override, date: e.target.value })} /></label>
            <label className="field"><span>Reason</span><input value={override.reason} onChange={(e) => setOverride({ ...override, reason: e.target.value })} /></label>
          </div>}
        </details>
      )}
      <div className="bd-foot"><button className="btn primary" disabled={busy || future || (override.on && (!override.date || !override.reason))} onClick={save}>{busy ? 'Saving…' : replaces ? 'Save correction for approval' : 'Save for approval'}</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}

const HIST: Record<string, [string, string]> = { approved: ['Approved', 'b-current'], pending: ['Waiting', 'b-pending'], superseded: ['Replaced', 'b-on_file'], rejected: ['Sent back', 'b-expired'] };
interface Hist { id: number; replaces_id: number | null; completed_on: string | null; expires_on: string | null; explanation: string | null; status: string; version: number; document_id: number | null; note: string | null; override_reason: string | null; created_at: string; decided_at: string | null; decision_note: string | null; entered_by: string; decided_by: string | null }
function HistoryModal({ pilotId, item, canCorrect, onCorrect, onClose }: { pilotId: number; item: BinderItem; canCorrect: boolean; onCorrect: (r: Correcting) => void; onClose: () => void }) {
  const h = useLoad(() => api.get<Hist[]>(`/pilots/${pilotId}/items/${item.itemId}/history`));
  // Only the approved version in use can be corrected, and only once at a time.
  const correctable = (r: Hist) => canCorrect && r.status === 'approved' && !h.data!.some((x) => x.status === 'pending' && x.replaces_id === r.id);
  return (
    <Modal title={`History: ${item.name}`} onClose={onClose} wide>
      <div className="small muted">{item.why.replace(/^Required because of /, 'For ')} · {item.by === 'pilot' ? 'They send it' : 'The office files it'}</div>
      {!h.data ? <Loading error={h.error} /> : h.data.length === 0 ? <p className="muted">No records yet.</p> : (
        <div className="bd-scroll"><table className="list bd-table bd-stack">
          <thead><tr><th>Version</th><th>Done</th><th>Expires</th><th>Status</th><th>Entered by</th><th>Decided by</th><th /></tr></thead>
          <tbody>{h.data.map((r) => (
            <tr key={r.id}>
              <td data-l="Version">v{r.version}</td><td data-l="Done">{fmt(r.completed_on)}</td><td data-l="Expires">{fmt(r.expires_on)}{r.override_reason && <div className="tiny muted">Override: {r.override_reason}</div>}</td>
              <td data-l="Status"><span className={`badge ${HIST[r.status]?.[1] ?? 'b-on_file'}`}>{HIST[r.status]?.[0] ?? r.status}</span></td><td className="small" data-l="Entered by">{r.entered_by}<div className="tiny muted">{fmtTime(r.created_at)}</div>{r.note && <div className="tiny">{r.note}</div>}</td>
              <td className="small" data-l="Decided by">{r.decided_by ?? '—'}{r.decided_at && <div className="tiny muted">{fmtTime(r.decided_at)}</div>}{r.decision_note && <div className="tiny">{r.decision_note}</div>}</td>
              <td><div className="bd-cell">{r.document_id && <DocLink className="btn small" href={`/api/documents/${r.document_id}`}>View</DocLink>}
                {correctable(r) && <button className="btn small" onClick={() => onCorrect(r)}>Correct</button>}</div></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {!!item.failedChecks?.length && (
        <>
          <h3 style={{ marginTop: 14 }}>Checks not passed</h3>
          <table className="list bd-table" data-testid="history-failed-checks">
            <thead><tr><th>Date of check</th><th>Form</th><th>Signed by</th><th /></tr></thead>
            <tbody>{item.failedChecks.map((c) => (
              <tr key={c.submissionId}><td>{fmt(c.completedOn)}</td><td>{c.template}<div className="tiny muted">{c.voided ? <>Voided by {c.voided.by ?? 'an admin'} {fmtDay(c.voided.at)}: {c.voided.reason}</> : 'Not passed'}</div></td><td className="small">{c.signedBy ?? '—'}{c.signedAt && <div className="tiny muted">{fmtTime(c.signedAt)}</div>}</td>
                <td>{c.documentId && <DocLink className="btn small" href={`/api/documents/${c.documentId}`}>View form</DocLink>}</td></tr>
            ))}</tbody>
          </table>
        </>
      )}
    </Modal>
  );
}

/** The latest check signed as not passed, on the item's row, when it came after the record in use (or there is none). */
function FailedCheckLine({ item, canSeeDocuments }: { item: BinderItem; canSeeDocuments: boolean }) {
  const c = item.failedChecks?.find((x) => !x.voided);
  if (!c) return null;
  if (item.record?.completedOn && c.completedOn && c.completedOn < item.record.completedOn) return null;
  return (
    <div className="small" style={{ marginTop: 4 }} data-testid="failed-check">
      <span className="badge b-expired">Check not passed</span> {fmt(c.completedOn)} · {c.template}{c.signedBy ? `, signed by ${c.signedBy}` : ''}.
      {canSeeDocuments && c.documentId && <> <DocLink href={`/api/documents/${c.documentId}`}>View form</DocLink></>}
    </div>
  );
}

function OtherDocuments({ docs }: { docs: OtherDocument[] }) {
  return (
    <div className="bd-scroll">
      <table className="list bd-table" data-testid="other-documents">
        <thead><tr><th>Document</th><th>Section</th><th>Filed</th><th /></tr></thead>
        <tbody>{docs.map((d) => (
          <tr key={d.id}>
            <td>{d.check ? <>{d.check.template}<div className="tiny"><span className="badge b-expired">{d.check.voided ? 'Voided' : 'Not passed'}</span> check of {fmt(d.check.completedOn)}{d.check.signedBy ? `, signed by ${d.check.signedBy}` : ''}</div></> : d.filename}</td>
            <td className="small">{d.section ?? <span className="muted">No section</span>}</td><td className="small">{fmtDay(d.filedAt)}</td>
            <td><DocLink className="btn small" href={`/api/documents/${d.id}`}>View</DocLink></td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

function waitingGroups(w: WaitingItem[]): [string, string[]][] {
  const m = new Map<string, string[]>();
  for (const x of w) (m.get(x.needs) ?? m.set(x.needs, []).get(x.needs)!).push(x.itemName);
  return [...m];
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** What the save did, in words: never "auto-sync is off" when it is on, and why a tag changed nothing. */
function tagsSavedText(r: { changes: SyncChange[]; autoSync?: boolean; waiting?: WaitingItem[]; summary?: SwitchPreview | null }) {
  if (r.autoSync === false) return 'Auto-sync is off, so training has not changed yet. Press Sync training now on the binder.';
  const why = (r.waiting ?? []).length ? ` ${waitingGroups(r.waiting!).map(([needs, names]) => `${plural(names.length, 'item')} still ${names.length === 1 ? 'needs' : 'need'} ${needs}`).join('; ')}.` : '';
  const sm = r.summary;
  if (sm && (sm.added.length || sm.archived.length)) {
    const onFile = sm.added.filter((a) => a.holds !== 'none').length;
    const forWhat = sm.positionsAfter.length ? ` for ${sm.positionsAfter.join(' + ')}` : '';
    return `${plural(sm.stays.count, 'item')} stay, ${sm.added.length} new${forWhat}${onFile ? ` (${onFile} already on file)` : ''}, ${sm.archived.length} no longer required and kept on file.${why}`;
  }
  return `No training changed.${why}`;
}

const HOLDS: Record<Holds, string> = { current: 'already on file', due: 'already on file, due soon', expired: 'on file but expired', pending: 'waiting for approval', na: 'not applicable', none: 'to do' };

/** A position: a combined tag that is a Position, or that has a fleet through its parts (as on the server). */
function isPositionTag(tags: TagInfo[], t: TagInfo): boolean {
  if (t.kind !== 'combined') return false;
  if (t.category === 'Position' || t.fleet) return true;
  const byId = new Map(tags.map((x) => [x.id, x]));
  const fleet = (id: number, seen = new Set<number>()): boolean => { if (seen.has(id)) return false; seen.add(id); const x = byId.get(id); return !!x && (!!x.fleet || x.components.some((c) => fleet(c, seen))); };
  return fleet(t.id);
}

function TagsModal({ pilotId, given, onClose, onDone }: { pilotId: number; given: number[]; onClose: () => void; onDone: (m: string) => void }) {
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const [ids, setIds] = useState(given);
  const [preview, setPreview] = useState<SwitchPreview | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const { busy, err, run } = useAction();
  const all = tags.data ?? [];
  const byId = new Map(all.map((t) => [t.id, t]));
  // Two or more aircraft with both seats ticked as loose tags would make every aircraft x seat position. Ask which.
  const looseAir = ids.filter((id) => byId.get(id)?.category === 'Aircraft');
  const looseSeat = ids.filter((id) => byId.get(id)?.category === 'Seat');
  const ambiguous = looseAir.length >= 2 && looseSeat.length >= 2;
  const candidates = ambiguous ? all.filter((t) => t.kind === 'combined' && t.category === 'Position' && t.components.length > 0 && t.components.every((c) => looseAir.includes(c) || looseSeat.includes(c))) : [];
  const eff = effectiveIds(all, ids);
  const positions = all.filter((t) => eff.has(t.id) && isPositionTag(all, t)).map((t) => t.name).sort();
  useEffect(() => {
    if (ambiguous) { setPreview(null); return; }
    const h = setTimeout(() => { api.post<SwitchPreview>(`/pilots/${pilotId}/tags/switch-preview`, { tagIds: ids }).then(setPreview, () => {}); }, 250);
    return () => clearTimeout(h);
  }, [ids, pilotId, ambiguous]);
  function usePicked() {
    setIds([...ids.filter((id) => !looseAir.includes(id) && !looseSeat.includes(id)), ...picked]);
    setPicked([]);
  }
  async function save() {
    const r = await run(() => api.put<{ changes: SyncChange[]; autoSync: boolean; waiting: WaitingItem[]; summary: SwitchPreview | null }>(`/pilots/${pilotId}/tags`, { tagIds: ids, positions }));
    if (r) onDone(`Tags saved. ${tagsSavedText(r)}`);
  }
  const rightSeat = all.find((t) => t.name === 'Right seat');
  const rightSeatIdle = !!rightSeat && ids.includes(rightSeat.id) && !positions.some((p) => / Captain$/.test(p)) && positions.length > 0;
  const dropped = preview ? preview.positionsBefore.filter((p) => !preview.positionsAfter.includes(p)) : [];
  const onFile = preview ? preview.added.filter((a) => a.holds !== 'none').length : 0;
  return (
    <Modal title="Edit tags" onClose={onClose} wide>
      {err && <div className="flash err">{err}</div>}
      {!tags.data ? <Loading error={tags.error} /> : <TagPicker tags={tags.data} value={ids} onChange={setIds} />}
      {ambiguous && (
        <div className="card col" data-testid="which-positions" style={{ gap: 8, borderColor: 'var(--warn)' }}>
          <b>Which positions do they fly?</b>
          <div className="chips">{candidates.map((t) => (
            <button type="button" key={t.id} className={`chip ${picked.includes(t.id) ? 'on' : ''}`} aria-pressed={picked.includes(t.id)} onClick={() => setPicked(picked.includes(t.id) ? picked.filter((x) => x !== t.id) : [...picked, t.id])}>{t.name}</button>
          ))}</div>
          <div className="row"><button className="btn primary small" disabled={!picked.length} onClick={usePicked}>Use these positions</button></div>
        </div>
      )}
      {preview && !ambiguous && (
        <div className="bd-group" data-testid="switch-preview">
          {(preview.positionsBefore.join() !== preview.positionsAfter.join()) && <div className="small"><b>{preview.positionsBefore.join(' + ') || 'No position'}</b> → <b>{preview.positionsAfter.join(' + ') || 'No position'}</b></div>}
          {(preview.added.length > 0 || preview.archived.length > 0) && <div className="bd-change">
            <div data-testid="stays"><h3>Stays: {preview.stays.count}</h3><div className="small muted">{preview.stays.current} on file{preview.stays.attention ? `, ${preview.stays.attention} need attention` : ''}</div></div>
            <div><h3>New{preview.positionsAfter.length ? ` for ${preview.positionsAfter.join(' + ')}` : ''} ({preview.added.length}){onFile ? `, ${onFile} already on file` : ''}</h3>
              <ul className="small">{preview.added.map((c) => <li key={c.itemId}>{c.itemName}: <span className={c.holds === 'none' || c.holds === 'expired' ? '' : 'muted'}>{HOLDS[c.holds]}{c.expiresOn && c.holds !== 'none' ? `, ${c.holds === 'expired' ? 'lapsed' : 'valid to'} ${fmt(c.expiresOn)}` : ''}</span></li>)}</ul></div>
            <div><h3>No longer required ({preview.archived.length})</h3>
              <ul className="small">{preview.archived.map((c) => <li key={c.itemId}>{c.itemName}{c.hasRecord ? '' : <span className="muted"> (never done)</span>}</li>)}</ul>
              {preview.archived.length > 0 && <div className="small muted">Records are kept</div>}</div>
          </div>}
          {dropped.length > 0 && <div className="tiny muted">Still flying the {dropped.join(' and ')}? Keep that position until they stop: its training stops being tracked when you save.</div>}
          {preview.waiting.length > 0 && (
            <div className="small" data-testid="tags-waiting">
              <h3>Not assigned: needs another tag ({preview.waiting.length})</h3>
              <ul style={{ paddingLeft: 18 }}>{waitingGroups(preview.waiting).map(([needs, names]) => <li key={needs}>{plural(names.length, 'item needs', 'items need')} <b>{needs}</b>: {names.join(', ')}</li>)}</ul>
            </div>
          )}
          {rightSeatIdle && <div className="small row" style={{ gap: 8 }}>Right seat applies to captains only. <button type="button" className="btn small" onClick={() => setIds(ids.filter((x) => x !== rightSeat!.id))}>Remove Right seat</button></div>}
        </div>
      )}
      <div className="bd-foot"><button className="btn primary" disabled={busy || ambiguous} onClick={save}>Save tags</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}

const PROFILE_GROUPS: [string, [string, string, string?][]][] = [
  ['Flying', [['licenceType', 'Licence type'], ['licenceNumber', 'Licence number'], ['base', 'Home base'], ['singlePilotPax', 'Single-pilot with passengers']]],
  ['Personal', [['dob', 'Date of birth', 'date'], ['passportNumber', 'Passport number'], ['address', 'Home address']]],
  ['Contact', [['phone', 'Mobile phone'], ['email', 'Personal email'], ['emergencyName', 'Emergency contact'], ['emergencyPhone', 'Emergency phone']]],
];
const PROFILE_FIELDS = PROFILE_GROUPS.flatMap(([, f]) => f);
function Profile({ pilotId, admin, onSaved }: { pilotId: number; admin: boolean; onSaved: () => void }) {
  const p = useLoad(() => api.get<Record<string, any>>(`/pilots/${pilotId}/profile`), [pilotId]);
  const [edit, setEdit] = useState<Record<string, any> | null>(null);
  const { busy, err, run } = useAction();
  const [msg, setMsg] = useState<string | null>(null);
  if (!p.data) return <Loading error={p.error} />;
  async function save() {
    const body: Record<string, unknown> = {};
    for (const [k] of PROFILE_FIELDS) if (edit![k] !== p.data![k] && edit![k] !== undefined) body[k] = edit![k];
    const r = await run(() => api.patch(`/pilots/${pilotId}/profile`, body));
    // Only a new date of birth or type of flying moves the medical dates.
    if (r) { setEdit(null); setMsg('dob' in body || 'licenceType' in body || 'singlePilotPax' in body ? 'Saved. Medical expiry dates were worked out again.' : 'Saved.'); p.reload(); onSaved(); }
  }
  return (
    <section className="card col">
      <Flash msg={msg} onClose={() => setMsg(null)} />
      {err && <div className="flash err">{err}</div>}
      {p.data.pendingFields?.length > 0 && <div className="small">Waiting for approval: {p.data.pendingFields.map(fieldLabel).join(', ')} (see Approvals).</div>}
      <div className="bd-items-head"><h2>Personal details</h2>{admin && !edit && <button className="btn" onClick={() => setEdit({ ...p.data })}>Edit</button>}</div>
      <div className="bd-profile">{PROFILE_GROUPS.map(([title, fields]) => (
      <div key={title} className="bd-group"><h3>{title}</h3>
        {fields.map(([k, label, type]) => (
          <label key={k} className="field"><span>{label}</span>
            {!edit ? <div>{k === 'singlePilotPax' ? (p.data!.singlePilotFromTags?.length ? `Yes (${p.data!.singlePilotFromTags.join(', ')})` : p.data![k] ? 'Yes' : 'No') : type === 'date' ? fmt(p.data![k]) : p.data![k] || <span className="muted">—</span>}</div>
              : k === 'singlePilotPax' ? <select value={edit[k] ? 'yes' : 'no'} onChange={(e) => setEdit({ ...edit, [k]: e.target.value === 'yes' })}><option value="no">No</option><option value="yes">Yes</option></select>
              : k === 'licenceType' ? <select value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })}>{['ATPL', 'CPL', 'MPL', 'PPL'].map((x) => <option key={x}>{x}</option>)}</select>
              : <input type={type ?? 'text'} value={edit[k] ?? ''} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} />}
          </label>
        ))}
      </div>))}</div>
      {edit && <div className="bd-foot"><button className="btn primary" disabled={busy} onClick={save}>Save</button><button className="btn" onClick={() => setEdit(null)}>Cancel</button></div>}
      {!admin && <div className="small muted">Numbers are partly hidden.</div>}
    </section>
  );
}

interface SignedForm { id: number; template_id: number; template: string; status: string; signed_at: string; signature_name: string; result: string | null; completedOn: string | null; record_id: number | null; record_status: string | null; document_id: number | null; item: string | null; section: string | null; waitingFor: string | null; voided_at: string | null; voided_by: string | null; void_reason: string | null }
function Forms({ pilotId, isAdmin, active }: { pilotId: number; isAdmin: boolean; active: boolean }) {
  const f = useLoad(() => api.get<SignedForm[]>(`/pilots/${pilotId}/forms`));
  const [voiding, setVoiding] = useState<SignedForm | null>(null);
  if (!f.data) return <Loading error={f.error} />;
  // Void is offered on a finished form whose record (if any) is not approved yet; an approved one is corrected from History.
  const canVoid = (s: SignedForm) => isAdmin && active && !s.waitingFor && !s.voided_at && s.record_status !== 'approved' && s.record_status !== 'superseded';
  return (
    <section className="card">
      <div className="bd-items-head"><h2>Check forms</h2></div>
      {f.data.length === 0 ? <p className="muted">None signed yet.</p> : (
        <div className="bd-scroll"><table className="list bd-table bd-stack"><thead><tr><th>Form</th><th>Filed under</th><th>Date</th><th>Result</th><th>Signed by</th><th /></tr></thead>
          <tbody>{f.data.map((s) => {
            const where = <td className="small" data-l="Filed under">{s.item ? <>{s.item}<div className="tiny muted">{s.section}</div></> : <span className="muted">Other documents</span>}</td>;
            if (s.waitingFor) return <tr key={s.id}><td>{s.template}</td>{where}<td data-l="Date">{fmt(s.completedOn)}</td><td><span className="badge b-pending">Waiting for {s.waitingFor}</span></td><td className="small muted">Not signed yet</td><td /></tr>;
            return (
              <tr key={s.id} style={s.voided_at ? { opacity: 0.75 } : undefined}>
                <td>{s.template}{s.voided_at && <div className="tiny" data-testid="voided"><span className="badge b-expired">Voided</span> by {s.voided_by ?? 'an admin'} {fmtDay(s.voided_at)}: {s.void_reason}</div>}</td>{where}<td data-l="Date">{fmt(s.completedOn)}</td>
                <td><span className={`badge ${s.result === 'pass' ? 'b-current' : 'b-expired'}`}>{s.result === 'pass' ? 'Pass' : 'Not passed'}</span></td>
                <td data-l="Signed by">{s.signature_name}<div className="tiny muted">{fmtTime(s.signed_at)}</div></td>
                <td><div className="bd-cell">{s.document_id && <DocLink className="btn small" href={`/api/documents/${s.document_id}`}>View</DocLink>}
                  {canVoid(s) && <button className="btn small" onClick={() => setVoiding(s)}>Void and re-sign…</button>}</div></td>
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
      {voiding && <VoidModal pilotId={pilotId} form={voiding} onClose={() => setVoiding(null)} />}
    </section>
  );
}

/** Voids a form that was filed wrong, then opens a fresh copy of the same form with the old answers filled in. */
function VoidModal({ pilotId, form, onClose }: { pilotId: number; form: SignedForm; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const { busy, err, run } = useAction();
  return (
    <Modal title={`Void and re-sign: ${form.template}`} onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      <p className="small">The form signed on {fmt(form.completedOn)} stays on file, marked <b>Voided</b>.{form.record_status === 'pending' ? ' Its record, still waiting for approval, is sent back.' : ''} A copy opens with the same answers to fix and sign again.</p>
      <label className="field"><span>Why it is being voided</span><input value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></label>
      <div className="row">
        <button className="btn primary" disabled={busy || reason.trim().length < 5} onClick={() => run(async () => {
          const r = await api.post<{ templateId: number; sameVersion: boolean; answers: Record<string, unknown>; itemId: number | null; completedOn: string | null; result: 'pass' | 'fail' | null }>(`/forms/submissions/${form.id}/void`, { reason: reason.trim() });
          sessionStorage.setItem(`pb.resign.${pilotId}`, JSON.stringify({ templateId: r.templateId, answers: r.answers, itemId: r.itemId, completedOn: r.completedOn, result: r.result, from: form.template, on: form.completedOn, newer: !r.sameVersion }));
          navigate(`/pilots/${pilotId}/check`);
        })}>Void and open a fresh copy</button>
        <button className="btn" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

/** Takes one assigned item off one pilot's list, with a reason that goes into the audit log and the audit pack. */
function NaModal({ pilotId, pilot, item, onClose, onDone }: { pilotId: number; pilot: string; item: BinderItem; onClose: () => void; onDone: (m: string) => void }) {
  const [reason, setReason] = useState('');
  const { busy, err, run } = useAction();
  return (
    <Modal title={`Not applicable: ${item.name}`} onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      <p className="small">{pilot} will not need this item and gets no reminders for it. Your reason shows in the binder and the audit pack.</p>
      <label className="field"><span>Why it does not apply</span><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Holds a valid ATPL; licence conversion not needed" autoFocus /></label>
      <div className="row">
        <button className="btn primary" disabled={busy || reason.trim().length < 5} onClick={() => run(async () => {
          await api.put(`/pilots/${pilotId}/items/${item.itemId}/not-applicable`, { reason: reason.trim() });
          onDone(`${item.name} marked not applicable for ${pilot}.`);
        })}>Mark not applicable</button>
        <button className="btn" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}
