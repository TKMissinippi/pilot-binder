import { useState } from 'react';
import { api, type Me, type Status } from '../api';
import { navigate } from '../router';
import { fmt, fmtDay, fmtShort, daysText, Loading, ProgressBar, useLoad } from '../ui';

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
const DAY_COLOUR: Record<string, string> = { expired: 'var(--bad)', due30: 'var(--warn)' };
type Win = 'all' | 'expired' | 'missing' | 'due30' | 'due90';

export function Dashboard({ me }: { me: Me }) {
  const [days, setDays] = useState(90);
  const { data, error } = useLoad(() => api.get<Dash>(`/dashboard?days=${days}`), [days]);
  const [win, setWin] = useState<Win>('all');
  const [span, setSpan] = useState<Span | null>(null); // the week (or month) picked on the chart
  if (!data) return <Loading error={error} />;
  const c = data.counts;
  const kpis: [Win, string, number, string][] = [
    ['expired', 'Expired', c.expired, ''],
    ['missing', 'Assigned, not done', c.missing, `${new Set(data.missing.map((m) => m.pilotId)).size} binders being filled`],
    ['due30', 'Due in 30 days', c.due30, ''],
    ['due90', 'Due in 31 to 90 days', c.due60 + c.due90, ''],
    ['all', 'Everything', data.upcoming.length + new Set(data.missing.map((m) => m.pilotId)).size, `Next ${days} days`],
  ];
  const rows = data.upcoming.map((u) => ({ ...u, kind: u.status as string }))
    .filter((r) => win === 'all' || (win === 'due90' ? r.kind === 'due60' || r.kind === 'due90' : r.kind === win))
    .filter((r) => !span || (r.date >= span.from && r.date <= span.to))
    .sort((a, b) => a.days - b.days);
  // A new hire has dozens of items not done yet. They show as one line per pilot, below the dated items, so a real
  // expiry is never buried under them.
  const missingBy = new Map<number, Dash['missing']>();
  for (const m of data.missing) missingBy.set(m.pilotId, [...(missingBy.get(m.pilotId) ?? []), m]);
  const binders = !span && (win === 'all' || win === 'missing') ? data.progress.filter((b) => missingBy.has(b.pilotId)).sort((a, b) => a.done / a.total - b.done / b.total) : [];

  return (
    <>
      <div className="row between">
        <h1>Dashboard</h1>
        <label className="field" style={{ minWidth: 160 }}><span className="small">Look ahead</span>
          <select value={days} onChange={(e) => { setDays(Number(e.target.value)); setSpan(null); }}>{[30, 60, 90, 180, 365].map((d) => <option key={d} value={d}>{d} days</option>)}</select>
        </label>
      </div>
      {me.role === 'admin' && data.restore && <RestoredNotice r={data.restore} />}
      {me.role === 'admin' && <AdminAlerts d={data} />}
      {data.dutyLapses && data.dutyLapses.length > 0 && (
        <section className="card" style={{ borderLeft: '4px solid var(--bad)' }} data-testid="duty-lapses">
          <h2 style={{ marginBottom: 2 }}>On the schedule to fly after something runs out</h2>
          <p className="small muted" style={{ margin: '0 0 8px' }}>From the crew schedule and each binder. Renew it first, or change the schedule.</p>
          <table className="list">
            <tbody>
              {data.dutyLapses.map((l) => (
                <tr key={`${l.pilotId}-${l.itemId}`} className="click" onClick={() => navigate(`/pilots/${l.pilotId}?item=${l.itemId}`)}>
                  <td><b>{l.pilot}</b></td>
                  <td>{l.item}<div className="tiny" style={{ color: 'var(--bad)', fontWeight: 600 }}>{l.expiresOn <= data.on ? 'Expired' : 'Runs out'} {fmt(l.expiresOn)}</div>
                    {l.pending && <div className="tiny" style={{ marginTop: 2, color: 'var(--info)' }}>Renewal waiting for approval</div>}<TrainingLink r={l} /></td>
                  <td className="small">{l.label}{l.label !== l.code ? ` (${l.code})` : ''}<div className="tiny muted">{l.day <= data.on ? 'Today' : fmt(l.day)}</div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <div className="kpis">
        {kpis.map(([k, label, n, sub]) => (
          <button key={k} className={`kpi ${win === k ? 'sel' : ''}`} onClick={() => { setWin(k); setSpan(null); }} aria-pressed={win === k}>
            <span className="small muted">{label}</span><b style={{ color: !n ? undefined : k === 'expired' || k === 'missing' ? 'var(--bad)' : k === 'due30' ? 'var(--warn)' : undefined }}>{n}</b>{sub && <span className="tiny muted">{sub}</span>}
          </button>
        ))}
      </div>
      <Horizon on={data.on} days={days} dates={data.upcoming.map((u) => u.date).filter((d) => d >= data.on)} picked={span} onPick={(x) => { setSpan(x); setWin('all'); }} />
      <section className="card">
        <div className="row between" style={{ marginBottom: 8 }}>
          <h2>{span ? span.label : win === 'all' ? 'Everything coming up' : kpis.find((k) => k[0] === win)![1]}</h2>
          {span && <button className="btn small" onClick={() => setSpan(null)}>Show every date</button>}
        </div>
        {rows.length === 0 && binders.length === 0 ? <p className="muted">Nothing here.</p> : rows.length === 0 ? null : (
          <div style={{ overflowX: 'auto' }}>
            <table className="list">
              <thead><tr><th>Date</th><th>Name</th><th>Item</th><th>Section</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.pilotId}-${r.itemId}`} className="click" onClick={() => navigate(`/pilots/${r.pilotId}?item=${r.itemId}`)}>
                    {/* The date says it all: coloured by how soon, so a separate status column isn't needed. */}
                    <td style={{ whiteSpace: 'nowrap' }}>{r.date ? <>{fmt(r.date)}<div className="tiny" style={{ color: DAY_COLOUR[r.status] ?? 'var(--muted)', fontWeight: r.status === 'expired' || r.status === 'due30' ? 600 : 400 }}>{r.status === 'expired' ? `Expired ${daysText(r.days)}` : daysText(r.days)}</div></> : <span className="muted">Not done</span>}</td>
                    <td>{r.pilot}</td><td>{r.item}{!r.essential && <div className="tiny muted">Not essential</div>}{r.pending && <div className="tiny" style={{ marginTop: 2, color: 'var(--info)' }}>Renewal waiting for approval</div>}<TrainingLink r={r} /></td><td className="small muted">{r.section}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {binders.length > 0 && (
          <div style={{ marginTop: rows.length ? 18 : 0 }}>
            <h3 style={{ marginBottom: 6 }}>Binders still being filled</h3>
            <table className="list" data-testid="binders-filling">
              <thead><tr><th>Name</th><th>On file</th><th>Not done</th></tr></thead>
              <tbody>
                {binders.map((b) => {
                  const m = missingBy.get(b.pilotId)!;
                  const essential = m.filter((x) => x.essential).length;
                  return (
                    <tr key={b.pilotId} className="click" onClick={() => navigate(`/pilots/${b.pilotId}?todo=1`)}>
                      <td>{b.pilot}</td>
                      <td style={{ minWidth: 200 }}><ProgressBar p={b} compact /><div className="tiny muted" style={{ marginTop: 4 }}>{b.done} of {b.total} on file{b.waiting ? ` · ${b.waiting} waiting for approval` : ''}</div></td>
                      <td><span className="badge b-missing">{m.length} not done</span>{essential > 0 && <div className="tiny muted" style={{ marginTop: 4 }}>{essential} essential</div>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

interface Span { from: string; to: string; label: string }
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** When things run out: a bar for each week ahead (each month when looking past half a year). Tap one for its list. */
function Horizon({ on, days, dates, picked, onPick }: { on: string; days: number; dates: string[]; picked: Span | null; onPick: (s: Span | null) => void }) {
  const end = addDays(on, days);
  const spans: Span[] = [];
  for (let from = on; from <= end;) {
    const monthEnd = addDays(`${addDays(`${from.slice(0, 7)}-28`, 4).slice(0, 7)}-01`, -1);
    const last = days > 180 ? monthEnd : addDays(from, 6);
    const to = last > end ? end : last;
    spans.push({ from, to, label: from === to ? fmt(from) : `${fmtShort(from)} to ${fmtShort(to)}` });
    from = addDays(to, 1);
  }
  const n = spans.map((s) => dates.filter((d) => d >= s.from && d <= s.to).length);
  const most = Math.max(1, ...n);
  if (!dates.length) return null;
  return (
    <section className="card horizon" aria-label="When things run out">
      <h2>When things run out</h2>
      <div className="hz-bars">
        {spans.map((s, i) => {
          const sel = picked?.from === s.from;
          return (
            <button key={s.from} className={`hz-bar${sel ? ' on' : ''}${s.from <= addDays(on, 30) ? ' soon' : ''}`} disabled={!n[i]} aria-pressed={sel} aria-label={`${s.label}: ${n[i]}`} title={s.label} onClick={() => onPick(sel ? null : s)}>
              <b>{n[i] || ''}</b><i style={{ height: `${(100 * n[i]) / most}%` }} /><span>{days > 180 ? fmtShort(s.from).slice(0, 3) : fmtShort(s.from).split(',')[0]}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** Under an item that is expiring: the training already booked for it on the calendar, or a button to book it with
 *  the pilot and the item filled in. Nothing for items nobody books (a medical, a passport). */
function TrainingLink({ r }: { r: { pilotId: number; itemId: number; pending: boolean } & Linked }) {
  if (r.booked) return <div className="tiny" style={{ marginTop: 2 }}><button className="btn link tiny" data-testid="training-booked" onClick={(e) => { e.stopPropagation(); navigate(`/calendar/${r.booked!.id}`); }}>Training booked {fmtShort(r.booked.on)}</button></div>;
  if (!r.canBook || r.pending) return null;
  return <div className="tiny" style={{ marginTop: 2 }}><button className="btn link tiny" data-testid="book-from-dashboard" onClick={(e) => { e.stopPropagation(); navigate(`/calendar?book=${r.pilotId}&item=${r.itemId}`); }}>Book training</button></div>;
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
    <section className="card" style={{ borderLeft: '4px solid var(--warn)' }} data-testid="restored-notice">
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

/** Two kinds of note for an admin: work for the office (approvals), and server items that are for IT. The IT
 *  items are one line here, pointing at Admin tools, where each is listed with what to do. */
function AdminAlerts({ d }: { d: Dash }) {
  const office: { text: string; to: string }[] = [];
  // Matches the approval queue's badge: what this person can approve. The rest wait for someone else (for example
  // records this person entered), said separately so the two numbers never seem to disagree.
  const others = Math.max(0, d.counts.pending - d.pendingForYou);
  if (d.pendingForYou) office.push({ text: `${d.pendingForYou} record${d.pendingForYou === 1 ? '' : 's'} for you to approve${others ? ` (${others} more waiting for someone else)` : ''}`, to: '/approvals' });
  else if (others) office.push({ text: `${others} record${others === 1 ? ' is' : 's are'} waiting for someone else to approve`, to: '/approvals' });
  if (d.rotations?.missing || d.rotations?.late) office.push({ text: [d.rotations.missing ? `${d.rotations.missing} rotation flight${d.rotations.missing === 1 ? '' : 's'} to book` : '', d.rotations.late ? `${d.rotations.late} to check` : ''].filter(Boolean).join(', ') + ` in the next ${d.rotations.days} days`, to: '/rotations' });
  if (d.rotations?.rest) office.push({ text: `${d.rotations.rest} rest problem${d.rotations.rest === 1 ? '' : 's'} on the pilots' schedule in the next ${d.rotations.days} days (days off under the CARs)`, to: '/rotations' });
  if (d.pendingProfile) office.push({ text: `${d.pendingProfile} personal detail change${d.pendingProfile === 1 ? '' : 's'} to approve`, to: '/approvals' });
  let it = 0;
  if (d.storage?.issues) it++;
  if (d.storage?.staged) it++;
  if (d.backup) it += d.backup.problems.length;
  if (d.keyCopies) it++;
  else if (!d.lastBackup || d.lastBackup.ok === false || d.lastBackup.verified === false) it++;
  if (!office.length && !it) return null;
  return (
    <div className="notes" data-testid="admin-alerts">
      {office.length > 0 && (
        <div className="flash note">
          <span>{office.map((o, i) => <span key={o.text}>{i > 0 && ' · '}<button className="btn link" onClick={() => navigate(o.to)}>{o.text}</button></span>)}</span>
        </div>
      )}
      {it > 0 && (
        <div className="flash note it">
          <span>{it} item{it === 1 ? '' : 's'} for IT</span>
          <button className="btn link small" onClick={() => navigate('/admin-tools')}>See Admin tools</button>
        </div>
      )}
    </div>
  );
}
