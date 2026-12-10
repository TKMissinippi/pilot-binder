import { useEffect, useState } from 'react';
import { api, type BinderItem, type MyBinder, type Sent } from '../api';
import { ResultChip, sentLine } from './Sent';
import { navigate } from '../router';
import { DocLink } from '../../../web/src/DocViewer';
import { Header, STATUS_LABEL, daysText, daysUntil, dueText, fmt, tone } from '../ui';

const RULE_TEXT: Record<string, string> = {
  recurrent: 'Renewed on a fixed cycle from the date you complete it.',
  medical: 'Set by your medical exam date, your age and your licence type (CAR 404.04).',
  document: 'Expires on the date printed on the document.',
  initial: 'Done once. It does not expire.',
  evidence: 'Kept on file. It does not expire.',
  confirm: 'The office is still confirming the renewal cycle for this item.',
};

export function ItemScreen({ binder, itemId, embedded, sent = [] }: { binder: MyBinder; itemId: number; embedded?: boolean; sent?: Sent[] }) {
  const i = binder.items.find((x) => x.itemId === itemId);
  // The last thing the pilot sent for this item, and what came of it.
  const last = sent.find((e) => e.itemId === itemId);
  if (!i) return <div className="screen"><Header title="Not found" back={() => navigate('/')} /><p>This item is not in your binder.</p></div>;
  return (
    <div className="screen">
      <Header title={i.name} back={embedded ? undefined : () => (history.length > 1 ? history.back() : navigate('/'))} />
      <section className={`hero small t-${tone(i.status)}`}>
        <div className="hero-title">{i.newDueBy ? 'New: not done yet' : STATUS_LABEL[i.status]}</div>
        {!i.expiresOn && i.newDueBy && <div className="hero-next">New: due by <b>{fmt(i.newDueBy)}</b></div>}
        {i.expiresOn && <div className="hero-next">Expires <b>{fmt(i.expiresOn)}</b> · {daysText(i.daysLeft)}</div>}
      </section>
      {i.description && <p className="item-description" data-testid="item-description">{i.description}</p>}
      {/* The course comes before the facts: it is the thing to do. */}
      {i.course && i.status !== 'na' && <CourseButton item={i} />}
      <dl className="facts">
        <div><dt>Section</dt><dd>{i.section}</dd></div>
        <div><dt>Last completed</dt><dd>{fmt(i.completedOn)}</dd></div>
        <div><dt>Expires</dt><dd>{i.expiresOn ? fmt(i.expiresOn) : 'No expiry'}</dd></div>
        <div><dt>How the date is set</dt><dd>{RULE_TEXT[i.rule] ?? i.rule}</dd></div>
        {i.why && <div><dt>Why you have this</dt><dd>{Array.isArray(i.why) ? i.why.join(', ') : i.why}</dd></div>}
        {i.pending > 0 && <div><dt>Sent</dt><dd>{i.pending} document{i.pending === 1 ? '' : 's'} waiting for approval. The date above changes once it is approved.</dd></div>}
      </dl>
      {last && (
        <section className="group" data-testid="item-last-sent">
          <h2>What you last sent</h2>
          <ul className="list"><li>
            <button className="list-row" onClick={() => navigate(`/sent/${last.key}`)}>
              <span className="grow"><span className="row-sub">{sentLine(last)}</span>{last.result === 'sent_back' && last.reason && !last.sentAgain && <span className="reason clamp">{last.reason}</span>}</span>
              <ResultChip r={last.result} /><span className="chev" aria-hidden="true">›</span>
            </button>
          </li></ul>
        </section>
      )}
      {i.documentId && <DocLink className="btn block" href={`/api/documents/${i.documentId}`} data-testid="view-doc">View your document</DocLink>}
      {i.by === 'office'
        ? <p className="muted small" data-testid="office-files">{i.completedOn
          ? 'Filed by the office or your training captain. You see its status and dates here; the record itself stays at the office.'
          : 'The office or your training captain files this after you complete it. Nothing for you to send.'}</p>
        : binder.canUpload && i.status !== 'na' && <button className="btn primary block big" onClick={() => navigate(`/scan?item=${i.itemId}`)}>Scan and send a new document</button>}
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
    <section className={`card${c.dueOn ? ' course-due' : ''}`} data-testid="course">
      <p><b>{c.name}</b><span className="course-tag">AeroStudies</span></p>
      <p className="muted small">{c.byOffice ? `Assigned by the office${c.assignedOn ? ` on ${fmt(c.assignedOn)}` : ''}. ` : ''}{c.enrolled || c.byOffice
        ? `Finishing this course renews ${item.name}. Your certificate goes to the office for approval by itself.`
        : 'Take this course in AeroStudies. When you finish, your certificate goes to the office for approval by itself.'}</p>
      {c.dueOn && <p className={daysUntil(c.dueOn) < 0 ? 'err-text' : undefined} data-testid="course-due">Do it by <b>{fmt(c.dueOn)}</b> · {dueText(c.dueOn)}</p>}
      {c.enrolled && <><span className="course-bar wide" role="img" aria-label={`${c.percent}% done`}><i style={{ width: `${c.percent}%` }} /></span><p className="muted small">{c.percent > 0 ? `${c.percent}% done` : 'Not started'}</p></>}
      <button className="btn primary block big" disabled={busy} onClick={start}>{busy ? 'Opening…' : c.enrolled && c.percent > 0 ? 'Continue the course' : 'Start the course'}</button>
      {err && <p className="flash err">{err}</p>}
    </section>
  );
}
