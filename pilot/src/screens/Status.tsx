import { useState } from 'react';
import type { BinderItem, FormToSign, MyBinder, Status, Submission } from '../api';
import { isIos, isStandalone } from '../push';
import { navigate } from '../router';
import { FormsToSign } from './Sign';
import { Badge, Progress, STATUS_LABEL, daysText, fmt, fmtWhen, tone } from '../ui';

// What the pilot can do something about comes first. Items nobody has filed yet are split by who files them: the
// pilot sends their licence, medical and outside certificates; checks, company training and flight training are
// filed by the office or a training captain, so they sit in their own folded group with nothing to send.
const office = (i: BinderItem) => i.by === 'office';
const GROUPS: { title: string; note?: string; folded?: boolean; test: (i: BinderItem) => boolean }[] = [
  { title: 'Needs attention', test: (i) => i.status === 'expired' || i.status === 'due30' },
  { title: 'You send these', note: 'Scan each one and send it. Someone in the office checks it.', test: (i) => i.status === 'missing' && !office(i) },
  { title: 'Coming up', test: (i) => i.status === 'due60' || i.status === 'due90' },
  // Sent and waiting stays in view even when the item is still current, so "Current" can stay folded.
  { title: 'Being checked', test: (i) => i.status === 'pending' || i.status === 'confirm' || i.pending > 0 },
  { title: 'The office or your training captain does these', folded: true, note: 'Checks, company courses and flight training. Nothing for you to send: they are filed after you complete them.', test: (i) => i.status === 'missing' && office(i) },
  { title: 'Current', folded: true, note: 'Everything here is up to date. Tap an item to see its dates.', test: (i) => i.status === 'current' || i.status === 'on_file' || i.status === 'na' },
];

const HEADLINE: Partial<Record<Status, string>> = {
  expired: 'Something has expired', missing: 'Something is missing', due30: 'Something expires within 30 days',
  pending: 'Waiting for approval', due60: 'All current, renewals coming up', due90: 'All current', current: 'All current', on_file: 'All current', confirm: 'All current',
};

const SUB_TEXT: Record<Submission['status'], string> = { pending: 'Waiting for approval', approved: 'Approved', rejected: 'Not accepted', superseded: 'Replaced' };

export function StatusScreen({ binder, name, subs, toSign = [], hasDraft, offlineSince, selected }: { binder: MyBinder; name: string; subs: Submission[]; toSign?: FormToSign[]; hasDraft: boolean; offlineSince: string | null; selected?: number }) {
  const [installHidden, setInstallHidden] = useState(() => localStorage.getItem('pb.pilot.installTip') === 'hidden');
  const showInstall = isIos() && !isStandalone() && !installHidden;
  // Recent: anything not accepted in the last 60 days stays visible until it is re-sent and approved.
  const recent = subs.filter((x) => Date.now() - Date.parse(x.sentAt) < 60 * 86_400_000 && x.status !== 'superseded').slice(0, 5);
  const items = binder.items;
  const next = items.filter((i) => i.daysLeft != null && i.daysLeft >= 0).sort((a, b) => a.daysLeft! - b.daysLeft!)[0];
  const n = (f: (i: BinderItem) => boolean) => items.filter(f).length;
  const shown = new Set<number>();
  return (
    <div className="screen">
      <div className="brand"><img src="/pilot/missinippi-mark-128.png" alt="" /><span>Missinippi Airways · My Binder</span></div>
      {offlineSince && <div className="flash warn" role="status">No connection. Showing your dates as of {fmtWhen(offlineSince)}</div>}
      {hasDraft && !offlineSince && (
        <button className="flash info as-button" onClick={() => navigate('/scan')}>You have a scan that was not sent yet. <b>Finish sending ›</b></button>
      )}
      <section className={`hero t-${tone(binder.overall)}`} style={{ marginTop: 0 }} aria-label="Overall status">
        <div className="hero-hi">Hi {name.split(' ')[0]}</div>
        <div className="hero-title" data-testid="overall">{HEADLINE[binder.overall] ?? STATUS_LABEL[binder.overall]}</div>
        {next && <div className="hero-next">Next: <b>{next.name}</b> on {fmt(next.expiresOn)} ({daysText(next.daysLeft).toLowerCase()})</div>}
        {binder.progress && binder.progress.done < binder.progress.total && <Progress p={binder.progress} />}
        <div className="hero-counts">
          <span><b>{n((i) => i.status === 'expired')}</b> expired</span>
          <span><b>{n((i) => i.status === 'missing' && !office(i))}</b> to send</span>
          <span><b>{n((i) => i.status === 'due30')}</b> due in 30 days</span>
          <span><b>{n((i) => i.pending > 0)}</b> waiting</span>
        </div>
      </section>
      {!offlineSince && <FormsToSign list={toSign} />}
      {binder.canUpload && !offlineSince && (
        <button className="btn primary block big" onClick={() => navigate('/scan')}>Scan and send a document</button>
      )}
      {showInstall && (
        <section className="card tip">
          <h2>Add My Binder to your Home Screen</h2>
          <p className="small">Tap the Share button <span aria-hidden="true">⎋</span> in Safari, then <b>Add to Home Screen</b>. Open it from there to get reminders on your phone.</p>
          <button className="btn small" onClick={() => { localStorage.setItem('pb.pilot.installTip', 'hidden'); setInstallHidden(true); }}>Got it</button>
        </section>
      )}
      {recent.length > 0 && (
        <section className="group">
          <h2>Recently sent</h2>
          <ul className="list">
            {recent.map((x) => (
              <li key={x.id} className="sent-row">
                <span className="grow">
                  <span className="row-title">{x.item}</span>
                  <span className="row-sub">Sent {fmtWhen(x.sentAt)} · <span className={`sent-${x.status}`}>{SUB_TEXT[x.status]}</span></span>
                  {x.status === 'rejected' && x.decisionNote && <span className="reason">Reason: {x.decisionNote}</span>}
                </span>
                {x.status === 'rejected' && binder.canUpload && !items.some((i) => i.itemId === x.itemId && office(i)) && <button className="btn small" onClick={() => navigate(`/scan?item=${x.itemId}`)}>Send again</button>}
              </li>
            ))}
          </ul>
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
                      <span className="row-title">{i.name}</span>
                      <span className="row-sub">
                        {i.status === 'na' ? 'Not needed for you' : i.expiresOn ? <>Expires {fmt(i.expiresOn)} · {daysText(i.daysLeft)}</> : i.newDueBy ? <>New, due by {fmt(i.newDueBy)}</> : i.status === 'missing' ? 'Nothing on file yet' : 'No expiry'}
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
          <summary><h2>Kept on file <span className="muted">({binder.kept!.length})</span></h2></summary>
          <p className="group-note">No longer required for your current position. Nothing was deleted: these records stay in your binder.</p>
          <ul className="list">
            {binder.kept!.map((i) => (
              <li key={i.itemId}>
                <div className="list-row">
                  <span className="grow">
                    <span className="row-title">{i.name}</span>
                    <span className="row-sub">
                      {i.expiresOn ? <>{(i.daysLeft ?? 0) < 0 ? 'Lapsed' : 'Valid to'} {fmt(i.expiresOn)}</> : i.completedOn ? <>Done {fmt(i.completedOn)}</> : 'Sent, waiting for approval'}
                      {i.since && <> · not required since {fmt(i.since.slice(0, 10))}</>}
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
