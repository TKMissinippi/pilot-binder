import { useEffect, useState } from 'react';
import { api, type BinderItem, type MyBinder, type Sent } from '../api';
import { ResultChip, sentLine } from './Sent';
import { bookedFor, when, type Booked } from './Booked';
import { Chev } from '../icons';
import { navigate } from '../router';
import { DocLink } from '../../../web/src/DocViewer';
import { Header, STATUS_LABEL, daysText, daysUntil, dueText, fmt, todayIso, tone } from '../ui';

const RULE_TEXT: Record<string, string> = {
  recurrent: 'On a fixed cycle',
  medical: 'By age and licence type',
  document: 'By the date printed on it',
  initial: 'Never, done once',
  evidence: 'Never, kept on file',
  confirm: 'The office is confirming this',
};
const renews = (i: BinderItem) => (i.rule === 'recurrent' && i.months ? `Every ${i.months} months` : RULE_TEXT[i.rule] ?? i.rule);
/** "BE20 Captain" from the server's "Required because of BE20 Captain". */
const neededFor = (w: string | string[]) => (Array.isArray(w) ? w.join(', ') : w).replace(/^Required because of /, '');

/** How far through its life the item is: from the day it was done to the day it runs out. */
function Life({ i }: { i: BinderItem }) {
  if (!i.completedOn || !i.expiresOn || i.expiresOn <= i.completedOn) return null;
  const t = (d: string) => Date.parse(`${d}T12:00:00`);
  const used = Math.min(1, Math.max(0, (t(todayIso()) - t(i.completedOn)) / (t(i.expiresOn) - t(i.completedOn))));
  return (
    <div className="life" aria-hidden="true">
      <div className="life-bar"><i style={{ width: `${used * 100}%` }} /></div>
      <div className="life-ends"><span>{fmt(i.completedOn)}</span><span>{fmt(i.expiresOn)}</span></div>
    </div>
  );
}

export function ItemScreen({ binder, itemId, embedded, sent = [], booked = [] }: { binder: MyBinder; itemId: number; embedded?: boolean; sent?: Sent[]; booked?: Booked[] }) {
  const i = binder.items.find((x) => x.itemId === itemId);
  // The last thing the pilot sent for this item, and what came of it.
  const last = sent.find((e) => e.itemId === itemId);
  if (!i) return <div className="screen"><Header title="Not found" back={() => navigate('/binder')} /><p className="none">This item is not in your binder</p></div>;
  const on = bookedFor(booked, i.itemId);
  const send = i.by !== 'office' && binder.canUpload && i.status !== 'na';
  const urgent = ['expired', 'missing', 'due30', 'due60', 'due90'].includes(i.status) && !i.pending;
  return (
    <div className="screen item">
      <Header title={embedded ? i.name : i.section.replace(/^\d+\s+/, '')} back={embedded ? undefined : () => (history.length > 1 ? history.back() : navigate('/binder'))} />
      <section className={`plate t-${tone(i.status)}`}>
        {!embedded && <h2 className="plate-name">{i.name}</h2>}
        <p className="plate-state"><i className="lamp" />{i.newDueBy && !i.expiresOn ? 'Not done yet' : STATUS_LABEL[i.status]}</p>
        {i.expiresOn ? <p className="plate-days">{daysText(i.daysLeft)}</p> : i.newDueBy ? <p className="plate-days">Due by {fmt(i.newDueBy)}</p> : null}
        <Life i={i} />
      </section>
      {/* The course comes before the facts: it is the thing to do. */}
      {i.course && i.status !== 'na' && <CourseButton item={i} />}
      {i.description && <p className="item-description" data-testid="item-description">{i.description}</p>}
      <dl className="facts">
        {i.expiresOn ? <div><dt>Expires</dt><dd>{fmt(i.expiresOn)}</dd></div> : null}
        <div><dt>Last done</dt><dd>{i.completedOn ? fmt(i.completedOn) : 'No record'}</dd></div>
        <div><dt>Renews</dt><dd>{renews(i)}</dd></div>
        {on && <div><dt>Booked</dt><dd>{when(on)}{on.place ? `, ${on.place}` : ''}</dd></div>}
        {i.why && <div><dt>Needed for</dt><dd>{neededFor(i.why)}</dd></div>}
        <div><dt>Filed by</dt><dd>{i.by === 'office' ? <span data-testid="office-files">The office</span> : 'You'}</dd></div>
        {embedded && <div><dt>Section</dt><dd>{i.section}</dd></div>}
      </dl>
      {last && (
        <section className="group" data-testid="item-last-sent">
          <h2>Last sent</h2>
          <ul className="list"><li>
            <button className="list-row" onClick={() => navigate(`/sent/${last.key}`)}>
              <span className="grow"><span className="row-title">{sentLine(last)}</span>{last.result === 'sent_back' && last.reason && !last.sentAgain && <span className="reason clamp">{last.reason}</span>}{last.result === 'waiting' && <span className="row-sub">The dates above change once it is approved</span>}</span>
              <ResultChip r={last.result} /><Chev />
            </button>
          </li></ul>
        </section>
      )}
      {i.documentId && <DocLink className="btn block" href={`/api/documents/${i.documentId}`} data-testid="view-doc">View document</DocLink>}
      {send && <div className="actions"><button className={`btn block big ${urgent ? 'primary' : ''}`} onClick={() => navigate(`/scan?item=${i.itemId}`)}>Scan and send</button></div>}
    </div>
  );
}

/** Opens the AeroStudies course for this item. The binder assigns it the first time and goes back to the same course
 *  after that, each time through a fresh one-time sign-in link from AeroStudies. When the pilot comes back to the app, the binder checks at once, so a finished
 *  course reaches the office's approval queue straight away. */
function CourseButton({ item }: { item: BinderItem }) {
  const c = item.course!;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!c.enrolled) return;
    const back = () => { if (document.visibilityState === 'visible') void api.post('/my/courses/check').catch(() => {}); };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [c.enrolled]);
  async function start() {
    setBusy(true); setErr(null);
    // Opened before the wait, so a phone does not block it as a pop-up.
    const w = window.open('', '_blank');
    try {
      const r = await api.post<{ url: string }>(`/my/courses/${item.itemId}/start`);
      if (w) { w.opener = null; w.location.href = r.url; } else window.location.href = r.url;
    } catch (e) {
      w?.close();
      setErr((e as Error).message);
    } finally { setBusy(false); }
  }
  if (c.blocked) return <section className="card" data-testid="course"><p className="muted small">{c.blocked}</p></section>;
  return (
    <section className="card course" data-testid="course">
      <p className="muted small">Online course{c.byOffice ? ', assigned by the office' : ''}</p>
      <h2>{c.name}</h2>
      {c.dueOn && <p className={daysUntil(c.dueOn) < 0 ? 'err-text' : undefined} data-testid="course-due">Due {fmt(c.dueOn)}, {dueText(c.dueOn).replace(/^D/, 'd')}</p>}
      {c.enrolled && c.percent > 0 && <div className="course-line"><span className="course-bar wide" role="img" aria-label={`${c.percent}% done`}><i style={{ width: `${c.percent}%` }} /></span><b>{c.percent}%</b></div>}
      <button className="btn primary block big" disabled={busy} onClick={start}>{busy ? 'Opening…' : c.enrolled && c.percent > 0 ? 'Continue in AeroStudies' : 'Start in AeroStudies'}</button>
      {err && <p className="flash err">{err}</p>}
    </section>
  );
}
