// The first screen: how the pilot stands, what is theirs to do (one list, most pressing first), what is running out,
// what is booked, and what the office is checking. Every item in the binder is on the Binder tab.
import { useState, type ReactNode } from 'react';
import type { BinderItem, FormToSign, MyBinder, Sent } from '../api';
import { InstallCard } from '../../../web/src/install/InstallGuide';
import { cameBack, navigate } from '../router';
import { Chev, Tile, type IconName } from '../icons';
import type { MyReading } from './Reading';
import { BookedTraining, bookedFor, type Booked } from './Booked';
import { SentRow, doneKeys, needsYou } from './Sent';
import { BrandLockup, DateLeaf, ItemChip, Ring, daysUntil, dueText, fmt, fmtWhen, tone } from '../ui';

const office = (i: BinderItem) => i.by === 'office';
const n = (c: number, one: string, many = `${one}s`) => `${c} ${c === 1 ? one : many}`;

/** The one line that says how they stand, by the worst thing in the binder. */
export function headline(b: MyBinder): string {
  const c = (s: BinderItem['status']) => b.items.filter((i) => i.status === s).length;
  if (c('expired')) return `${n(c('expired'), 'item')} expired`;
  if (b.readingOverdue?.length) return `${n(b.readingOverdue.length, 'document')} overdue`;
  if (b.overall === 'missing') return `${n(c('missing'), 'item')} missing`;
  if (b.overall === 'due30') return `${n(c('due30'), 'item')} due in 30 days`;
  return b.overall === 'pending' ? 'Waiting for approval' : 'Current';
}

type Todo = { key: string; icon: IconName; tone: 'navy' | 'bad' | 'warn'; title: string; line: ReactNode; chip?: { t: string; tone: string }; to: string; by: string; percent?: number; testid?: string; itemId?: number | null };

/** Everything waiting on the pilot, most pressing first: sent back, then by the day it is due, then no date. */
export function todos(b: MyBinder, sent: Sent[], reading: MyReading['toSign'], toSign: FormToSign[]): Todo[] {
  const out: Todo[] = [];
  const done = doneKeys();
  const seen = new Set<number>();
  const chip = (d: string) => { const x = daysUntil(d); return { t: x < 0 ? `${-x} day${x === -1 ? '' : 's'} late` : dueText(d), tone: x < 0 ? 'bad' : x <= 14 ? 'warn' : 'grey' }; };
  for (const e of sent.filter((x) => needsYou(x, done))) {
    if (e.itemId) seen.add(e.itemId);
    out.push({ key: e.key, icon: 'back', tone: 'bad', title: e.item, line: e.reason ?? 'No reason given', chip: { t: 'Sent back', tone: 'bad' }, to: `/sent/${e.key}`, by: '0', itemId: e.itemId, testid: 'sent-back-alert' });
  }
  for (const i of b.items.filter((x) => x.course?.enrolled && x.status !== 'na')) {
    const c = i.course!;
    seen.add(i.itemId);
    out.push({ key: `c${i.itemId}`, icon: 'course', tone: 'navy', title: c.name, line: `Online course, ${c.percent > 0 ? `${c.percent}% done` : 'not started'}`, chip: c.dueOn ? chip(c.dueOn) : undefined, to: `/item/${i.itemId}`, itemId: i.itemId, by: c.dueOn ?? '8', percent: c.percent, testid: 'course-to-do' });
  }
  for (const d of reading) out.push({ key: `d${d.revisionId}`, icon: 'read', tone: 'navy', title: d.title, line: `Read and sign, ${d.seen ? `${d.seen} of ${d.pages} pages read` : n(d.pages, 'page')}`, chip: chip(d.dueOn), to: `/read/${d.revisionId}`, by: d.dueOn, testid: 'to-read' });
  for (const f of toSign) out.push({ key: `f${f.id}`, icon: 'sign', tone: 'navy', title: f.template, line: f.sentBack ? 'Sent back to you to sign again' : 'Needs your signature', to: `/sign/${f.id}`, by: '1', testid: 'form-to-sign' });
  for (const i of b.items) {
    if (office(i) || i.pending > 0 || seen.has(i.itemId) || !b.canUpload) continue;
    if (i.status === 'expired' || i.status === 'due30') out.push({ key: `i${i.itemId}`, icon: 'scan', tone: i.status === 'expired' ? 'bad' : 'warn', title: i.name, line: `${i.status === 'expired' ? 'Expired' : 'Expires'} ${fmt(i.expiresOn)}`, chip: i.status === 'expired' ? { t: 'Expired', tone: 'bad' } : { t: `${i.daysLeft} days`.replace(/^1 days/, '1 day'), tone: 'warn' }, to: `/item/${i.itemId}`, itemId: i.itemId, by: i.expiresOn! });
    else if (i.status === 'missing') out.push({ key: `i${i.itemId}`, icon: 'scan', tone: 'navy', title: i.name, line: i.newDueBy ? `New, due by ${fmt(i.newDueBy)}` : 'Not on file', chip: { t: 'Missing', tone: 'bad' }, to: `/item/${i.itemId}`, itemId: i.itemId, by: i.newDueBy ?? '9' });
  }
  return out.sort((x, y) => x.by.localeCompare(y.by));
}

const FIRST = 6;
let wasAll = false; // "Show all" was open: it still is on coming Back

export function StatusScreen({ binder, name, sent, toSign = [], reading = [], booked = [], hasDraft, offlineSince }: { binder: MyBinder; name: string; sent: Sent[]; toSign?: FormToSign[]; reading?: MyReading['toSign']; booked?: Booked[]; hasDraft: boolean; offlineSince: string | null }) {
  const [all, setAll] = useState(cameBack && wasAll);
  wasAll = all;
  const items = binder.items;
  const count = (f: (i: BinderItem) => boolean) => items.filter(f).length;
  const todo = todos(binder, sent, offlineSince ? [] : reading, offlineSince ? [] : toSign);
  // Running out within 90 days, or already out, and not in the list above: what the office or a training captain does,
  // and what the pilot has a while for.
  const listed = new Set(todo.map((t) => t.itemId));
  const running = items.filter((i) => i.daysLeft != null && i.daysLeft <= 90 && i.status !== 'na' && !listed.has(i.itemId)).sort((a, b) => a.daysLeft! - b.daysLeft!);
  const officeMissing = count((i) => i.status === 'missing' && !i.pending && !listed.has(i.itemId));
  const next = items.filter((i) => i.daysLeft != null && i.daysLeft > 0).sort((a, b) => a.daysLeft! - b.daysLeft!)[0];
  // Waiting first, then what was approved in the last two weeks. What was sent back is in the list above.
  const checking = [...sent.filter((e) => e.result === 'waiting'), ...sent.filter((e) => e.result === 'approved' && Date.now() - Date.parse(e.decidedAt ?? e.sentAt) < 14 * 86_400_000)].slice(0, 3);
  const expired = items.filter((i) => i.status === 'expired');
  const counts: [string, number, string][] = [
    ['Expired', expired.length, 'expired'], ['Missing', count((i) => i.status === 'missing'), 'missing'],
    ['30 days', count((i) => i.status === 'due30'), 'due30'], ['Waiting', count((i) => i.pending > 0), 'waiting'],
  ];
  return (
    <div className="screen status">
      <div className="brand">
        <BrandLockup className="brand-logo" />
        <button className="avatar" onClick={() => navigate('/me')} aria-label={`${name}, my info`}>{name.split(' ').map((x) => x[0]).slice(0, 2).join('')}</button>
      </div>
      {offlineSince && <div className="flash warn" role="status">Offline. Dates from {fmtWhen(offlineSince)}.</div>}
      <section className={`hero t-${tone(binder.overall)}`} aria-label="Overall status" data-tour="overall">
        <div className="hero-top">
          <div className="grow">
            <p className="hero-who">{name}</p>
            <h2 className="hero-title" data-testid="overall">{headline(binder)}</h2>
            <p className="hero-next">
              {binder.readingOverdue?.length && !expired.length ? <>Sign {binder.readingOverdue.join(', ')}</>
                : expired.length === 1 ? <>{expired[0].name}, {fmt(expired[0].expiresOn)}</>
                : next ? <>Next to expire: {next.name}, {fmt(next.expiresOn)}</> : null}
            </p>
          </div>
          {binder.progress && <Ring p={binder.progress} />}
        </div>
        <div className="hero-counts">
          {counts.map(([label, c, show]) => (
            <button key={show} className={c ? `on c-${show}` : ''} data-tour={show === 'waiting' ? 'waiting' : undefined} onClick={() => navigate(`/binder?show=${show}`)}>
              <b>{c}</b><span>{label}</span>
            </button>
          ))}
        </div>
      </section>
      <div className="cols">
        <div className="stack">
          <section className="group" data-testid="todo">
            <h2>To do {todo.length + (hasDraft && !offlineSince ? 1 : 0) > 0 && <span className="count">{todo.length + (hasDraft && !offlineSince ? 1 : 0)}</span>}</h2>
            <ul className="list">
              {hasDraft && !offlineSince && (
                <li><button className="list-row" data-testid="unsent" onClick={() => navigate('/scan')}>
                  <Tile i="scan" tone="info" /><span className="grow"><span className="row-title">Scan not sent</span><span className="row-sub">Saved on this phone</span></span><Chev />
                </button></li>
              )}
              {(all ? todo : todo.slice(0, FIRST)).map((t) => (
                <li key={t.key}><button className="list-row" data-testid={t.testid} onClick={() => navigate(t.to)}>
                  <Tile i={t.icon} tone={t.tone} />
                  <span className="grow">
                    <span className="row-title">{t.title}</span>
                    <span className="row-sub clamp">{t.line}</span>
                    {!!t.percent && <span className="course-bar" role="img" aria-label={`${t.percent}% done`}><i style={{ width: `${t.percent}%` }} /></span>}
                  </span>
                  {t.chip && <span className={`badge t-${t.chip.tone}`}>{t.chip.t}</span>}<Chev />
                </button></li>
              ))}
              {!all && todo.length > FIRST && <li><button className="list-row more" onClick={() => setAll(true)}><span className="grow">Show all {todo.length}</span></button></li>}
              {!todo.length && !(hasDraft && !offlineSince) && <li className="list-none"><Tile i="check" tone="ok" />{items.length ? 'Nothing to do' : 'Nothing has been assigned to you yet'}</li>}
            </ul>
          </section>
          {!offlineSince && <InstallCard app="My Binder" />}
        </div>
        <div className="stack">
          {!offlineSince && <BookedTraining list={booked} />}
          {running.length > 0 && (
            <section className="group" data-testid="running-out">
              <h2>Expiring in 90 days</h2>
              <ul className="list">
                {running.slice(0, 5).map((i) => {
                  const on = bookedFor(booked, i.itemId);
                  return (
                    <li key={i.itemId}><button className="list-row" onClick={() => navigate(`/item/${i.itemId}`)}>
                      <DateLeaf d={i.expiresOn!} />
                      <span className="grow"><span className="row-title">{i.name}</span><span className="row-sub">{i.pending ? 'Renewal waiting for approval' : on ? `Booked ${fmt(on.startsOn)}` : office(i) ? 'The office arranges this' : 'You send this'}</span></span>
                      <ItemChip i={i} /><Chev />
                    </button></li>
                  );
                })}
                {running.length > 5 && <li><button className="list-row more" onClick={() => navigate('/binder?show=due')}><span className="grow">Show all {running.length}</span></button></li>}
              </ul>
            </section>
          )}
          {officeMissing > 0 && (
            <button className="card row-card" data-testid="office-missing" onClick={() => navigate('/binder?show=missing')}>
              <Tile i="file" tone="grey" /><span className="grow"><span className="row-title">{n(officeMissing, 'missing item')} for the office to file</span></span><Chev />
            </button>
          )}
          {sent.length > 0 && (
            <section className="group" data-testid="sent-summary">
              <div className="group-head"><h2>Sent for approval</h2><button className="btn link" onClick={() => navigate('/sent')}>See all</button></div>
              {checking.length > 0 && <ul className="list">{checking.map((e) => <li key={e.key}><SentRow e={e} /></li>)}</ul>}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
