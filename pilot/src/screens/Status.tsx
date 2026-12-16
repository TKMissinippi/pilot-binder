import { useState } from 'react';
import type { BinderItem, FormToSign, MyBinder, Sent, Status } from '../api';
import { isIos, isStandalone } from '../push';
import { navigate } from '../router';
import { FormsToSign } from './Sign';
import { ToRead, type MyReading } from './Reading';
import { BookedTraining, type Booked } from './Booked';
import { myRuns, type MySchedule } from './Schedule';
import { SentRow, doneKeys, needsYou } from './Sent';
import { BrandLockup, Badge, Progress, STATUS_LABEL, daysText, daysUntil, dueText, fmt, fmtWhen, tone, fmtDay } from '../ui';

// What the pilot can do something about comes first. Items nobody has filed yet are split by who files them: the
// pilot sends their licence, medical and outside certificates; checks, company training and flight training are
// filed by the office or a training captain, so they sit in their own folded group with nothing to send.
const office = (i: BinderItem) => i.by === 'office';
const GROUPS: { title: string; note?: string; folded?: boolean; test: (i: BinderItem) => boolean }[] = [
  { title: 'Needs attention', test: (i) => i.status === 'expired' || i.status === 'due30' },
  { title: 'You send these', test: (i) => i.status === 'missing' && !office(i) },
  { title: 'Coming up', test: (i) => i.status === 'due60' || i.status === 'due90' },
  // Sent and waiting stays in view even when the item is still current, so "Current" can stay folded.
  { title: 'Being checked', test: (i) => i.status === 'pending' || i.status === 'confirm' || i.pending > 0 },
  { title: 'The office does these', folded: true, test: (i) => i.status === 'missing' && office(i) },
  { title: 'Current', folded: true, test: (i) => i.status === 'current' || i.status === 'on_file' || i.status === 'na' },
];

const HEADLINE: Partial<Record<Status, string>> = {
  expired: 'Something has expired', missing: 'Something is missing', due30: 'Something expires within 30 days',
  pending: 'Waiting for approval', due60: 'All current, renewals coming up', due90: 'All current', current: 'All current', on_file: 'All current', confirm: 'All current',
};

const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function StatusScreen({ binder, name, sent, toSign = [], reading = [], booked = [], sched = null, hasDraft, offlineSince, selected }: { binder: MyBinder; name: string; sent: Sent[]; toSign?: FormToSign[]; reading?: MyReading['toSign']; booked?: Booked[]; sched?: MySchedule | null; hasDraft: boolean; offlineSince: string | null; selected?: number }) {
  const [installHidden, setInstallHidden] = useState(() => localStorage.getItem('pb.pilot.installTip') === 'hidden');
  const showInstall = isIos() && !isStandalone() && !installHidden;
  // Sent for approval, in short: what needs the pilot first (sent back), then what is waiting, then the latest
  // approvals from the last two weeks. The whole list is one tap away.
  const done = doneKeys();
  const back = sent.filter((e) => needsYou(e, done));
  const recent = [...back, ...sent.filter((e) => e.result === 'waiting'), ...sent.filter((e) => e.result === 'approved' && Date.now() - Date.parse(e.decidedAt ?? e.sentAt) < 14 * 86_400_000)].slice(0, Math.max(3, back.length));
  const items = binder.items;
  const next = items.filter((i) => i.daysLeft != null && i.daysLeft > 0).sort((a, b) => a.daysLeft! - b.daysLeft!)[0];
  const n = (f: (i: BinderItem) => boolean) => items.filter(f).length;
  const shown = new Set<number>();
  // AeroStudies courses that are open: the ones with the nearest deadline first, then the ones with none.
  const courses = items.filter((i) => i.course?.enrolled && i.status !== 'na').sort((a, b) => (a.course!.dueOn ?? '9999').localeCompare(b.course!.dueOn ?? '9999'));
  return (
    <div className="screen">
      <div className="brand"><BrandLockup className="brand-logo" /></div>
      {offlineSince && <div className="flash warn" role="status">No connection. Showing your dates as of {fmtWhen(offlineSince)}</div>}
      {hasDraft && !offlineSince && (
        <button className="flash info as-button" onClick={() => navigate('/scan')}>You have a scan that was not sent yet. <b>Finish sending ›</b></button>
      )}
      <section className={`hero t-${tone(binder.overall)}`} style={{ marginTop: 0 }} aria-label="Overall status">
        <div className="hero-hi">Hi {name.split(' ')[0]}</div>
        <div className="hero-title" data-testid="overall">{binder.readingOverdue?.length && !items.some((i) => i.status === 'expired') ? 'A document is overdue' : HEADLINE[binder.overall] ?? STATUS_LABEL[binder.overall]}</div>
        {binder.readingOverdue?.length ? <div className="hero-next">Read and sign <b>{binder.readingOverdue.join(', ')}</b> to be current again.</div> : null}
        {next && <div className="hero-next">Next: <b>{next.name}</b> on {fmt(next.expiresOn)} ({daysText(next.daysLeft).toLowerCase()})</div>}
        {binder.progress && binder.progress.done < binder.progress.total && <Progress p={binder.progress} />}
        <div className="hero-counts">
          <span><b>{n((i) => i.status === 'expired')}</b> expired</span>
          <span><b>{n((i) => i.status === 'missing' && !office(i))}</b> to send</span>
          <span><b>{n((i) => i.status === 'due30')}</b> due in 30 days</span>
          <span><b>{n((i) => i.pending > 0)}</b> waiting</span>
          {courses.length > 0 && <span><b>{courses.length}</b> course{courses.length === 1 ? '' : 's'} to do</span>}
        </div>
      </section>
      {back.length > 0 && (
        <button className="flash err as-button" data-testid="sent-back-alert" onClick={() => navigate(back.length === 1 ? `/sent/${back[0].key}` : '/sent')}>
          <span>{back.length === 1 ? <><b>{back[0].item}</b> was sent back.</> : <><b>{back.length} documents</b> were sent back.</>} <b>See why ›</b></span>
        </button>
      )}
      {!offlineSince && <ToRead list={reading} />}
      {!offlineSince && <BookedTraining list={booked} />}
      {!offlineSince && sched && sched.groups.length > 0 && (
        <section className="group" data-testid="schedule-link">
          <h2>Schedule</h2>
          <ul className="list"><li><button className="list-row" onClick={() => navigate('/schedule')}>
            <span className="grow"><span className="row-title">{MONTH[Number(sched.month.slice(5, 7)) - 1]} schedule</span>
              <span className="row-sub">{myRuns(sched).filter((r) => r.to >= sched.today).slice(0, 2).map((r) => `${r.code} ${Number(r.from.slice(8))}${r.to !== r.from ? ` to ${Number(r.to.slice(8))}` : ''}`).join(' · ') || 'See who is on what'}</span></span>
            <span className="chev" aria-hidden="true">›</span>
          </button></li></ul>
        </section>
      )}
      {courses.length > 0 && (
        <section className="group" data-testid="courses-to-do">
          <h2>Courses to do <span className="muted">({courses.length})</span></h2>
          <ul className="list">
            {courses.map((i) => {
              const c = i.course!;
              const left = c.dueOn ? daysUntil(c.dueOn) : null;
              return (
                <li key={i.itemId}>
                  <button className={`list-row ${selected === i.itemId ? 'selected' : ''}`} onClick={() => navigate(`/item/${i.itemId}`)}>
                    <span className="grow">
                      <span className="row-title">{c.name}</span>
                      <span className="row-sub">{c.dueOn ? `Do it by ${fmt(c.dueOn)}` : 'No deadline'} · {c.percent > 0 ? `${c.percent}% done` : 'not started'}</span>
                      {c.percent > 0 && <span className="course-bar" role="img" aria-label={`${c.percent}% done`}><i style={{ width: `${c.percent}%` }} /></span>}
                    </span>
                    {left != null && <span className={`badge t-${left < 0 ? 'bad' : left <= 14 ? 'warn' : 'grey'}`}>{dueText(c.dueOn!).replace(/^d/, 'D')}</span>}
                    <span className="chev" aria-hidden="true">›</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {!offlineSince && <FormsToSign list={toSign} />}
      {binder.canUpload && !offlineSince && (
        <button className="btn primary block big" onClick={() => navigate('/scan')}>Scan and send a document</button>
      )}
      {sent.length > 0 && (
        <section className="group" data-testid="sent-summary">
          <h2>Sent for approval</h2>
          <ul className="list">
            {recent.map((e) => <li key={e.key}><SentRow e={e} /></li>)}
            <li><button className="list-row more" onClick={() => navigate('/sent')}><span className="grow">See everything you sent <span className="muted">({sent.length})</span></span><span className="chev" aria-hidden="true">›</span></button></li>
          </ul>
        </section>
      )}
      {showInstall && (
        <section className="card tip">
          <h2>Add to Home Screen for reminders</h2>
          <p className="small">Share <span aria-hidden="true">⎋</span> in Safari, then <b>Add to Home Screen</b>.</p>
          <button className="btn small" onClick={() => { localStorage.setItem('pb.pilot.installTip', 'hidden'); setInstallHidden(true); }}>Got it</button>
        </section>
      )}
      {GROUPS.map((g) => {
        const list = items.filter((i) => !shown.has(i.itemId) && g.test(i));
        list.forEach((i) => shown.add(i.itemId));
        if (!list.length) return null;
        const Wrap = g.folded ? 'details' : 'section';
        const title = <h2>{g.title} <span className="muted">({list.length})</span></h2>;
        return (
          <Wrap key={g.title} className="group" {...(g.folded && list.some((i) => i.itemId === selected) ? { open: true } : {})}>
            {g.folded ? <summary>{title}</summary> : title}
            {g.note && <p className="group-note">{g.note}</p>}
            <ul className="list">
              {list.map((i) => (
                <li key={i.itemId}>
                  <button className={`list-row ${selected === i.itemId ? 'selected' : ''}`} aria-current={selected === i.itemId ? 'true' : undefined} onClick={() => navigate(`/item/${i.itemId}`)}>
                    <span className="grow">
                      <span className="row-title">{i.name}{i.course && !i.course.blocked && i.status !== 'na' && <span className="course-tag">Online course</span>}</span>
                      <span className="row-sub">
                        {i.status === 'na' ? 'Not needed for you' : i.expiresOn ? <>{fmt(i.expiresOn)} · {(i.daysLeft ?? 0) > 0 ? `${i.daysLeft} day${i.daysLeft === 1 ? '' : 's'}` : daysText(i.daysLeft)}</> : i.newDueBy ? <>New, due by {fmt(i.newDueBy)}</> : ''}
                        {i.pending > 0 && <> · <span className="pending-dot">sent, waiting for approval</span></>}
                      </span>
                    </span>
                    <Badge s={i.status} />
                    <span className="chev" aria-hidden="true">›</span>
                  </button>
                </li>
              ))}
            </ul>
          </Wrap>
        );
      })}
      {(binder.kept ?? []).length > 0 && (
        <details className="group" data-testid="kept-on-file">
          <summary><h2>No longer needed (kept) <span className="muted">({binder.kept!.length})</span></h2></summary>
          <ul className="list">
            {binder.kept!.map((i) => (
              <li key={i.itemId}>
                <div className="list-row">
                  <span className="grow">
                    <span className="row-title">{i.name}</span>
                    <span className="row-sub">
                      {i.expiresOn ? <>{(i.daysLeft ?? 0) < 0 ? 'Lapsed' : 'Valid to'} {fmt(i.expiresOn)}</> : i.completedOn ? <>Done {fmt(i.completedOn)}</> : 'Sent, waiting for approval'}
                      {i.since && <> · not required since {fmtDay(i.since)}</>}
                    </span>
                  </span>
                  <Badge s="on_file" />
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
      {!items.length && <p className="muted center">Nothing has been assigned to you yet.</p>}
    </div>
  );
}
