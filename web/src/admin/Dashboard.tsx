import { useRef, useState, type ReactNode } from 'react';
import { api, type Me, type Status } from '../api';
import { navigate } from '../router';
import { fmt, fmtDay, fmtShort, daysText, Loading, ProgressBar, useLoad } from '../ui';
import { useKept } from './useKept';
import './dashboard.css';

/** Training booked on the calendar for this pilot and item, and whether this person may book it. */
interface Linked { booked: { id: number; on: string } | null; canBook: boolean }
interface Dash {
  on: string; counts: Record<string, number>;
  upcoming: ({ date: string; days: number; pilotId: number; pilot: string; itemId: number; item: string; section: string; status: Status; pending: boolean; essential: boolean } & Linked)[];
  /** On the pilots' schedule to fly on or after the day something essential runs out (office only). */
  dutyLapses?: ({ pilotId: number; pilot: string; itemId: number; item: string; expiresOn: string; day: string; code: string; label: string; pending: boolean } & Linked)[];
  missing: { pilotId: number; pilot: string; itemId: number; item: string; section: string; essential: boolean }[];
  /** Binders with items still not done: one line per pilot instead of one per item. */
  progress: { pilotId: number; pilot: string; total: number; done: number; waiting: number; todo: number; expired: number; na: number }[];
  pendingProfile: number; pendingForYou: number; rotations?: { missing: number; late: number; days: number; rest?: number }; storage?: { issues: number; staged: number }; lastBackup?: { at: string; ok: boolean; verified?: boolean; error?: string };
  backup?: { ok: boolean; problems: { code: string; message: string }[] }; keyCopies?: string | null;
  restore?: RestoreReport | null;
}
interface RedoItem { at: string; who: string; text: string }
interface RestoreReport {
  stamp: string; restoredAt: string; previousData: string | null; signedOut: number; linksCancelled: number; note?: string;
  afterBackup: { entries: number; security: RedoItem[]; records: RedoItem[]; settings: RedoItem[] } | null;
}
type Win = 'all' | 'expired' | 'missing' | 'due30' | 'due90';
type Line = Dash['upcoming'][number];
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const LOOK: [number, string][] = [[30, '30 days'], [60, '60 days'], [90, '90 days'], [180, '6 months'], [365, '1 year']];

export function Dashboard({ me }: { me: Me }) {
  const [days, setDays] = useKept('days', 90);
  // Never less than 90 days: the "31 to 90 days" tile lists its items however short the look ahead is.
  const { data, error } = useLoad(() => api.get<Dash>(`/dashboard?days=${Math.max(days, 90)}`), [Math.max(days, 90)]);
  const [win, setWin] = useKept<Win>('win', 'all');
  const [span, setSpan] = useKept<Span | null>('span', null); // the week (or month) picked on the chart
  const [by, setBy] = useKept<'date' | 'person'>('by', 'date');
  const [essentialOnly, setEssentialOnly] = useKept('essential', false);
  const listRef = useRef<HTMLElement>(null);
  if (!data) return error ? <Loading error={error} /> : <Skeleton />;
  const c = data.counts;
  const tiles: [Win, string, number, string][] = [
    ['expired', 'Expired', c.expired, 'bad'],
    ['due30', 'Due in 30 days', c.due30, 'warn'],
    ['due90', 'Due in 31 to 90 days', c.due60 + c.due90, ''],
    ['missing', 'Not done', c.missing, ''],
  ];
  const ahead = data.upcoming.filter((u) => u.days <= days);
  const rows = (win === 'all' ? ahead : data.upcoming.filter((u) => (win === 'due90' ? u.status === 'due60' || u.status === 'due90' : u.status === win)))
    .filter((r) => !span || (r.date >= span.from && r.date <= span.to))
    .filter((r) => !essentialOnly || r.essential);
  const missing = data.missing.filter((m) => !essentialOnly || m.essential);
  const title = span ? span.label : win === 'all' ? `Next ${LOOK.find((l) => l[0] === days)![1]}` : tiles.find((t) => t[0] === win)![1];
  const shown = win === 'missing' ? missing.length : rows.length;
  const pick = (w: Win) => { setWin(w); setSpan(null); };
  // On a phone the list is below the screen, so picking a tile or a bar goes to it.
  const showList = () => requestAnimationFrame(() => {
    const el = listRef.current;
    if (el && el.getBoundingClientRect().top > innerHeight * 0.7) el.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });

  return (
    <div className="dash">
      <header className="dash-head"><h1>Dashboard</h1><time dateTime={data.on} className="muted">{fmt(data.on)}</time></header>
      {me.role === 'admin' && data.restore && <RestoredNotice r={data.restore} />}
      {data.dutyLapses && data.dutyLapses.length > 0 && <DutyLapses on={data.on} list={data.dutyLapses} />}
      <div className="kpis">
        {tiles.map(([k, label, n, tone]) => (
          <button key={k} className={`kpi ${win === k ? 'sel' : ''}`} onClick={() => { pick(win === k ? 'all' : k); if (win !== k) showList(); }} aria-pressed={win === k}>
            <span className="small muted">{label}</span><b className={n ? tone : 'none'}>{n}</b>
          </button>
        ))}
      </div>
      <div className="dash-grid">
        <div className="dash-main">
          <Horizon on={data.on} days={days} items={ahead.filter((u) => u.days >= 0)} picked={span} onPick={(x) => { setSpan(x); setWin('all'); if (x) showList(); }}
            onDays={(d) => { setDays(d); setSpan(null); setWin('all'); }} />
          <section ref={listRef} className="card dash-list" aria-label="What runs out">
            <div className="dash-bar">
              <h2>{title} <span className="dash-n">{shown}</span></h2>
              {(span || win !== 'all') && <button className="btn link small" onClick={() => pick('all')}>Show all</button>}
              <div className="dash-tools">
                <button className={`chip ${essentialOnly ? 'on' : ''}`} aria-pressed={essentialOnly} onClick={() => setEssentialOnly(!essentialOnly)}>Essential only</button>
                {win !== 'missing' && <div className="seg" role="group" aria-label="Group the list">
                  <button aria-pressed={by === 'date'} onClick={() => setBy('date')}>By date</button>
                  <button aria-pressed={by === 'person'} onClick={() => setBy('person')}>By person</button>
                </div>}
              </div>
            </div>
            {/* Remounted when the view changes, so a group opened in one view does not stay open in the next. */}
            <div key={`${win}|${span?.from}|${by}|${essentialOnly}`} className="dash-groups">
              {shown === 0 ? <p className="muted dash-none">{win === 'missing' ? 'Everything assigned is done.' : 'Nothing runs out.'}</p>
                : win === 'missing' ? <NotDone missing={missing} progress={data.progress} />
                : by === 'date' ? <ByDate rows={rows} /> : <ByPerson rows={rows} />}
            </div>
          </section>
        </div>
        <aside className="dash-side">
          {me.role !== 'auditor' && <ToDo me={me} d={data} />}
          <ReadyToday />
          <Filling d={data} />
        </aside>
      </div>
    </div>
  );
}

const Skeleton = () => <div className="dash" role="status" aria-label="Loading"><div className="dash-skel" style={{ height: 34, width: 170 }} /><div className="dash-skel" style={{ height: 92 }} /><div className="dash-skel" style={{ height: 210 }} /><div className="dash-skel" style={{ height: 320 }} /></div>;

/** A heading with its lines under it. A long group shows its first few, with a button for the rest. */
function Group<T>({ head, items, most, line }: { head: ReactNode; items: T[]; most: number; line: (t: T) => ReactNode }) {
  const [all, setAll] = useState(false);
  const cut = !all && items.length > most + 1; // never a button for one more line
  return (
    <div className="dash-group">
      <div className="dash-ghead">{head}</div>
      <ul>{(cut ? items.slice(0, most) : items).map(line)}</ul>
      {cut && <button className="btn link small dash-more" onClick={() => setAll(true)}>Show {items.length - most} more</button>}
    </div>
  );
}
const groupBy = <T,>(rows: T[], key: (r: T) => string) => {
  const m = new Map<string, T[]>();
  for (const r of rows) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
  return [...m.values()];
};
const tone = (r: Line) => (r.status === 'expired' ? 'bad' : r.status === 'due30' ? 'warn' : '');
const openItem = (r: { pilotId: number; itemId: number }) => navigate(`/pilots/${r.pilotId}?item=${r.itemId}`);

function ByDate({ rows }: { rows: Line[] }) {
  return groupBy(rows, (r) => r.date).map((g) => (
    <Group key={g[0].date} items={g} most={6}
      head={<><b>{fmt(g[0].date)}</b><span className={`dash-when ${tone(g[0])}`}>{g[0].status === 'expired' ? `Expired ${daysText(g[0].days)}` : daysText(g[0].days)}</span></>}
      line={(r) => <Row key={`${r.pilotId}-${r.itemId}`} r={r} lead={r.pilot} />} />
  ));
}
function ByPerson({ rows }: { rows: Line[] }) {
  return groupBy(rows, (r) => String(r.pilotId)).map((g) => (
    <Group key={g[0].pilotId} items={g} most={6}
      head={<><b>{g[0].pilot}</b><span className="dash-when">{plural(g.length, 'item')}</span></>}
      line={(r) => <Row key={r.itemId} r={r} lead={<span className={tone(r)}>{fmt(r.date)}</span>} />} />
  ));
}
function Row({ r, lead }: { r: Line; lead: ReactNode }) {
  return (
    <li className="dash-row" data-testid="dash-row">
      <button className="dash-open" onClick={() => openItem(r)}>
        <span className="dash-lead">{lead}</span>
        <span className="dash-item"><span>{r.item}{r.essential && <em>Essential</em>}</span><small>{r.section}</small></span>
      </button>
      <TrainingLink r={r} />
    </li>
  );
}

/** What each person still has to do, the emptiest binder first. */
function NotDone({ missing, progress }: { missing: Dash['missing']; progress: Dash['progress'] }) {
  const share = (id: number) => { const p = progress.find((x) => x.pilotId === id); return p ? p.done / p.total : 1; };
  return groupBy(missing, (m) => String(m.pilotId)).sort((a, b) => share(a[0].pilotId) - share(b[0].pilotId)).map((g) => {
    const p = progress.find((x) => x.pilotId === g[0].pilotId);
    return (
      <Group key={g[0].pilotId} items={[...g].sort((a, b) => Number(b.essential) - Number(a.essential))} most={5}
        head={<><button className="btn link" onClick={() => navigate(`/pilots/${g[0].pilotId}?todo=1`)}>{g[0].pilot}</button>{p && <span className="dash-when">{p.done} of {p.total} on file</span>}</>}
        line={(m) => (
          <li key={m.itemId} className="dash-row"><button className="dash-open one" onClick={() => openItem(m)}>
            <span className="dash-item"><span>{m.item}{m.essential && <em>Essential</em>}</span><small>{m.section}</small></span>
          </button></li>
        )} />
    );
  });
}

/** On the crew schedule to fly on or after the day something essential runs out. */
function DutyLapses({ on, list }: { on: string; list: NonNullable<Dash['dutyLapses']> }) {
  return (
    <section className="card dash-alert" data-testid="duty-lapses">
      <h2>Scheduled to fly with something expired <span className="dash-n">{list.length}</span></h2>
      <ul>
        {list.map((l) => (
          <li key={`${l.pilotId}-${l.itemId}`} className="dash-row">
            <button className="dash-open" onClick={() => openItem(l)}>
              <span className="dash-lead">{l.pilot}</span>
              <span className="dash-item"><span>{l.item}</span><small><span className="bad">{l.expiresOn <= on ? 'Expired' : 'Runs out'} {fmt(l.expiresOn)}</span>, flying {l.day <= on ? 'today' : fmt(l.day)} ({l.label})</small></span>
            </button>
            <TrainingLink r={l} />
          </li>
        ))}
      </ul>
    </section>
  );
}

interface Span { from: string; to: string; label: string }
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** When things run out: a bar for each week ahead (each month when looking past half a year), essential items at the
 *  foot of it. Tap one for its list. */
function Horizon({ on, days, items, picked, onPick, onDays }: { on: string; days: number; items: Line[]; picked: Span | null; onPick: (s: Span | null) => void; onDays: (d: number) => void }) {
  const end = addDays(on, days);
  const spans: Span[] = [];
  for (let from = on; from <= end;) {
    const monthEnd = addDays(`${addDays(`${from.slice(0, 7)}-28`, 4).slice(0, 7)}-01`, -1);
    const last = days > 180 ? monthEnd : addDays(from, 6);
    const to = last > end ? end : last;
    spans.push({ from, to, label: from === to ? fmt(from) : `${fmtShort(from)} to ${fmtShort(to)}` });
    from = addDays(to, 1);
  }
  const n = spans.map((s) => { const x = items.filter((i) => i.date >= s.from && i.date <= s.to); return { all: x.length, essential: x.filter((i) => i.essential).length }; });
  const most = Math.max(1, ...n.map((x) => x.all));
  return (
    <section className="card horizon" aria-label="When things run out">
      <div className="dash-bar">
        <h2>When things run out</h2>
        <div className="hz-key small muted"><span><i className="k-ess" />Essential</span><span><i />Other</span></div>
        <label className="dash-look small"><span>Look ahead</span>
          <select value={days} onChange={(e) => onDays(Number(e.target.value))}>{LOOK.map(([d, t]) => <option key={d} value={d}>{t}</option>)}</select>
        </label>
      </div>
      {!items.length ? <p className="muted dash-none">Nothing runs out.</p> : (
        <div className="hz-bars">
          {spans.map((s, i) => {
            const sel = picked?.from === s.from;
            const say = `${s.label}: ${n[i].all}, ${n[i].essential} essential`;
            return (
              <button key={s.from} className={`hz-bar${sel ? ' on' : ''}`} disabled={!n[i].all} aria-pressed={sel} aria-label={say} title={say} onClick={() => onPick(sel ? null : s)}>
                <b>{n[i].all || ''}</b>
                <i style={{ height: Math.max(n[i].all ? 5 : 2, Math.round((84 * n[i].all) / most)) }}>{n[i].all > n[i].essential && <u style={{ flexGrow: n[i].all - n[i].essential }} />}{n[i].essential > 0 && <u className="ess" style={{ flexGrow: n[i].essential }} />}</i>
                <span>{days > 180 ? fmtShort(s.from).slice(0, 3) : fmtShort(s.from).split(',')[0]}</span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** Beside an item that is expiring: a renewal already sent in, the training already booked for it on the calendar, or
 *  a button to book it with the pilot and the item filled in. */
function TrainingLink({ r }: { r: { pilotId: number; itemId: number; pending: boolean } & Linked }) {
  if (r.pending) return <span className="badge b-pending">Waiting for approval</span>;
  if (r.booked) return <button className="btn link small" data-testid="training-booked" onClick={() => navigate(`/calendar/${r.booked!.id}`)}>Booked {fmtShort(r.booked.on)}</button>;
  if (!r.canBook) return null;
  return <button className="btn small" data-testid="book-from-dashboard" onClick={() => navigate(`/calendar?book=${r.pilotId}&item=${r.itemId}`)}>Book</button>;
}

const stampText = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(9, 11)}:${s.slice(11, 13)} UTC`;

/** After a full restore: everything done after the backup was undone, for every account. Lists it so it can be
 *  redone, until an admin marks it done (server lib/afterRestore.ts). */
function RestoredNotice({ r }: { r: RestoreReport }) {
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  if (gone) return null;
  const a = r.afterBackup;
  const group = (title: string, why: string, items: RedoItem[], testid: string) => items.length > 0 && (
    <details data-testid={testid}>
      <summary><b>{title}</b> ({items.length}) <span className="muted small">{why}</span></summary>
      <ul className="small" style={{ margin: '6px 0 0 18px' }}>{items.map((i, k) => <li key={k}><span className="muted">{fmtDay(i.at)}</span> {i.text}</li>)}</ul>
    </details>
  );
  return (
    <section className="card dash-restored" data-testid="restored-notice">
      <h2 style={{ marginBottom: 4 }}>Restored from the backup of {stampText(r.stamp)}</h2>
      <p className="small" style={{ margin: '0 0 8px' }}>
        Everything done after that backup was undone, for every account. Everyone was signed out and {r.linksCancelled} unused reset, invite or signing {r.linksCancelled === 1 ? 'link was' : 'links were'} cancelled.
        {a ? ` ${a.entries} audit ${a.entries === 1 ? 'entry was' : 'entries were'} made after the backup. Redo what still applies:` : ''}
        {r.note ? ` ${r.note}` : ''}
      </p>
      {a && (
        <div className="col" style={{ gap: 6 }}>
          {group('Access and sign-in', 'offboarding, access changes, password resets: redo these first', a.security, 'restored-security')}
          {group('Records and documents', 'ask pilots to send these again, or file them again', a.records, 'restored-records')}
          {group('Settings', 'tags, training, validity rules, forms, reminders', a.settings, 'restored-settings')}
          {!a.security.length && !a.records.length && !a.settings.length && <p className="muted small">Nothing that needs redoing.</p>}
        </div>
      )}
      {r.previousData && <p className="tiny muted" style={{ margin: '8px 0 0' }}>The replaced data is kept on the server in {r.previousData}.</p>}
      <div className="row" style={{ marginTop: 8 }}>
        <button className="btn small" disabled={busy} onClick={async () => { setBusy(true); try { await api.post('/restore-report/dismiss'); setGone(true); } finally { setBusy(false); } }}>Done, hide this</button>
      </div>
    </section>
  );
}

/** What is waiting for this person, each line opening the screen where it is done. Server items are for IT: one line,
 *  pointing at Admin tools, where each is listed with what to do. */
function ToDo({ me, d }: { me: Me; d: Dash }) {
  const list: { n: number; text: string; to: string; it?: boolean }[] = [];
  const add = (n: number | undefined, one: string, many: string, to: string, it?: boolean) => { if (n) list.push({ n, text: n === 1 ? one : many, to, it }); };
  // Matches the badge on Approvals: what this person can approve. The rest wait for someone else (for example records
  // this person entered), said separately so the two numbers never seem to disagree.
  add(d.pendingForYou, 'record to approve', 'records to approve', '/approvals');
  if (me.role === 'admin') add(Math.max(0, d.counts.pending - d.pendingForYou), 'record for someone else to approve', 'records for someone else to approve', '/approvals');
  add(d.pendingProfile, 'personal detail change to approve', 'personal detail changes to approve', '/approvals');
  add(d.rotations?.missing, 'rotation flight to book', 'rotation flights to book', '/rotations?view=flights');
  add(d.rotations?.late, 'rotation flight to check', 'rotation flights to check', '/rotations?view=flights');
  add(d.rotations?.rest, 'rest problem on the crew schedule', 'rest problems on the crew schedule', '/rotations?view=rest');
  if (me.role === 'admin') {
    let it = 0;
    if (d.storage?.issues) it++;
    if (d.storage?.staged) it++;
    if (d.backup) it += d.backup.problems.length;
    if (d.keyCopies) it++;
    // A backup that failed, or none yet, is already one of the problems above.
    if (d.lastBackup?.ok && d.lastBackup.verified === false) it++;
    add(it, 'item for IT', 'items for IT', '/admin-tools', true);
  }
  return (
    <section className="card dash-todo" data-testid="to-do">
      <h2>To do</h2>
      {!list.length ? <p className="muted dash-none">Nothing waiting for you.</p> : (
        <ul>{list.map((t) => (
          <li key={t.text}><button className="list-row dash-link" onClick={() => navigate(t.to)}><b className={t.it ? 'it' : ''}>{t.n}</b><span>{t.text}</span><i className="chev" aria-hidden="true">›</i></button></li>
        ))}</ul>
      )}
    </section>
  );
}

/** How many pilots are ready to fly today, by the same rule as Crew currency. */
function ReadyToday() {
  const { data } = useLoad(() => api.get<{ blockers: unknown[] }[]>('/currency'));
  if (!data?.length) return null;
  const ready = data.filter((r) => !r.blockers.length).length;
  return (
    <section className="card dash-ready" data-testid="ready-today">
      <h2>Ready to fly today</h2>
      <p><b>{ready}</b> of {plural(data.length, 'pilot')}</p>
      <ProgressBar p={{ total: data.length, done: ready, waiting: 0 }} compact label="ready" />
      <button className="btn link small" onClick={() => navigate('/currency')}>Crew currency</button>
    </section>
  );
}

/** Binders with items still not done, the emptiest first: a new hire is one line here, not dozens. */
function Filling({ d }: { d: Dash }) {
  const [all, setAll] = useState(false);
  const list = [...d.progress].sort((a, b) => a.done / a.total - b.done / b.total);
  if (!list.length) return null;
  return (
    <section className="card dash-filling" data-testid="binders-filling">
      <h2>Binders to finish <span className="dash-n">{list.length}</span></h2>
      <ul>{(all ? list : list.slice(0, 5)).map((b) => (
        <li key={b.pilotId}><button className="list-row" onClick={() => navigate(`/pilots/${b.pilotId}?todo=1`)}>
          <span className="dash-fname">{b.pilot}</span><span className="small muted">{b.done} of {b.total} on file{b.waiting ? `, ${b.waiting} waiting` : ''}</span>
          <ProgressBar p={b} compact />
        </button></li>
      ))}</ul>
      {!all && list.length > 5 && <button className="btn link small" onClick={() => setAll(true)}>Show all {list.length}</button>}
    </section>
  );
}
