// Sent for approval: everything the pilot sent for the office to check, and what came of it. Waiting, approved
// (with who approved it and the date it is now valid to), or sent back with the reviewer's reason and what to do
// next. Never the document: this is part of how current the pilot is, so it shows the same for everyone.
import { useState } from 'react';
import type { BinderItem, MyBinder, Sent } from '../api';
import { navigate } from '../router';
import { Header, fmt, fmtWhen } from '../ui';

export const RESULT_TEXT: Record<Sent['result'], string> = { waiting: 'Waiting for approval', approved: 'Approved', sent_back: 'Sent back' };
const RESULT_TONE: Record<Sent['result'], 'info' | 'ok' | 'bad'> = { waiting: 'info', approved: 'ok', sent_back: 'bad' };
const RESULT_MARK: Record<Sent['result'], string> = { waiting: '…', approved: '✓', sent_back: '↩' };
/** Colour is never the only signal: a symbol and a word as well. */
export const ResultChip = ({ r }: { r: Sent['result'] }) => <span className={`badge t-${RESULT_TONE[r]}`}>{RESULT_MARK[r]} {r === 'waiting' ? 'Waiting' : RESULT_TEXT[r]}</span>;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "today", "yesterday" or "Dec 6" (with the year when it is not this one). */
export function dayText(isoTime: string) {
  const d = new Date(isoTime), now = new Date();
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86_400_000);
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${d.getFullYear() === now.getFullYear() ? '' : `, ${d.getFullYear()}`}`;
}

// "Nothing more to send" on something sent back: remembered on this phone, so it stops asking.
const DONE_KEY = 'pb.pilot.sentDone';
export const doneKeys = (): string[] => { try { return JSON.parse(localStorage.getItem(DONE_KEY) ?? '[]') as string[]; } catch { return []; } };
const markDone = (key: string) => { try { localStorage.setItem(DONE_KEY, JSON.stringify([...new Set([...doneKeys(), key])].slice(-200))); } catch { /* private mode */ } };
/** Sent back, and still waiting for the pilot to do something about it. */
export const needsYou = (e: Sent, done = doneKeys()) => e.result === 'sent_back' && !e.sentAgain && !done.includes(e.key);

/** One line under the item's name: where it stands, in a few words. */
export function sentLine(e: Sent) {
  if (e.result === 'waiting') return `Sent ${dayText(e.sentAt)}. Someone in the office is checking it.`;
  const who = e.decidedBy ? ` by ${e.decidedBy}` : '';
  if (e.result === 'approved') return `Approved ${dayText(e.decidedAt ?? e.sentAt)}${who}`;
  return `Sent back ${dayText(e.decidedAt ?? e.sentAt)}${who}`;
}

export function SentRow({ e, selected }: { e: Sent; selected?: boolean }) {
  return (
    <button className={`list-row ${selected ? 'selected' : ''}`} aria-current={selected ? 'true' : undefined} data-result={e.result} onClick={() => navigate(`/sent/${e.key}`)}>
      <span className="grow">
        <span className="row-title">{e.item}</span>
        <span className="row-sub">{sentLine(e)}</span>
        {e.result === 'sent_back' && e.reason && !e.sentAgain && <span className="reason clamp">{e.reason}</span>}
        {e.result === 'sent_back' && e.sentAgain && <span className="row-sub">You have sent it again since.</span>}
      </span>
      <ResultChip r={e.result} />
      <span className="chev" aria-hidden="true">›</span>
    </button>
  );
}

const GROUPS: { id: string; title: string; note: string; folded?: boolean; test: (e: Sent, done: string[]) => boolean }[] = [
  { id: 'needs', title: 'Sent back: needs you', note: 'These were not filed. Read why, fix it and send it again.', test: (e, d) => needsYou(e, d) },
  { id: 'waiting', title: 'Waiting for approval', note: 'Nothing for you to do. You get the result here as soon as someone has checked it.', test: (e) => e.result === 'waiting' },
  { id: 'approved', title: 'Approved', note: 'Filed in your binder in the last 90 days.', test: (e) => e.result === 'approved' },
  { id: 'earlier', title: 'Sent back earlier', folded: true, note: 'Already dealt with: sent again, or nothing more was needed.', test: (e) => e.result === 'sent_back' },
];

export function SentScreen({ sent, selected, embedded }: { sent: Sent[] | null; selected?: string; embedded?: boolean }) {
  const done = doneKeys();
  const shown = new Set<string>();
  return (
    <div className="screen">
      <Header title="Sent for approval" back={embedded ? undefined : () => navigate('/')} />
      {!sent ? <p className="muted center">The results show here when you are connected.</p> : !sent.length ? (
        <p className="muted center" data-testid="sent-empty">Nothing sent yet. When you scan and send a document, you can follow it here until it is approved.</p>
      ) : GROUPS.map((g) => {
        const list = sent.filter((e) => !shown.has(e.key) && g.test(e, done));
        list.forEach((e) => shown.add(e.key));
        if (!list.length) return null;
        const Wrap = g.folded ? 'details' : 'section';
        const title = <h2>{g.title} <span className="muted">({list.length})</span></h2>;
        return (
          <Wrap key={g.id} className="group" data-testid={`sent-${g.id}`} {...(g.folded && list.some((e) => e.key === selected) ? { open: true } : {})}>
            {g.folded ? <summary>{title}</summary> : title}
            <p className="group-note">{g.note}</p>
            <ul className="list">{list.map((e) => <li key={e.key}><SentRow e={e} selected={selected === e.key} /></li>)}</ul>
          </Wrap>
        );
      })}
    </div>
  );
}

/** Whether the pilot can send this item again themselves (the office files checks and company training). */
const canResend = (binder: MyBinder, e: Sent): BinderItem | undefined =>
  binder.canUpload && e.kind === 'record' && e.how === 'upload' ? binder.items.find((i) => i.itemId === e.itemId && i.by !== 'office' && i.status !== 'na') : undefined;

export function SentDetail({ sent, binder, id, embedded, onChange }: { sent: Sent[] | null; binder: MyBinder; id: string; embedded?: boolean; onChange?: () => void }) {
  const [, bump] = useState(0);
  const back = embedded ? undefined : () => (history.length > 1 ? history.back() : navigate('/sent'));
  const e = sent?.find((x) => x.key === id);
  if (!e) return <div className="screen"><Header title="Sent for approval" back={back} /><p className="muted center" data-testid="sent-missing">{sent ? 'This is no longer in your list. It shows what you sent in the last 90 days.' : 'The result shows here when you are connected.'}</p>{!embedded && <button className="btn block" onClick={() => navigate('/sent')}>See everything you sent</button>}</div>;
  const tone = RESULT_TONE[e.result];
  const again = canResend(binder, e);
  const open = needsYou(e);
  const filed = e.kind === 'detail' ? 'Your details were updated' : 'Filed in your binder';
  return (
    <div className="screen" data-testid="sent-detail">
      <Header title={e.item} back={back} />
      <section className={`hero small t-${tone}`} aria-label="Result">
        <div className="hero-title" data-testid="sent-result"><span aria-hidden="true">{RESULT_MARK[e.result]} </span>{RESULT_TEXT[e.result]}</div>
        <div className="hero-next">
          {e.result === 'waiting' && <>Someone in the office checks it. Nothing for you to do.</>}
          {e.result === 'approved' && (e.kind === 'detail' ? <>Your {e.item.toLowerCase()} was changed. Dates that depend on it were worked out again.</>
            : e.expiresOn ? <>{filed}. Valid to <b>{fmt(e.expiresOn)}</b>.</> : <>{filed}. It does not expire.</>)}
          {e.result === 'sent_back' && (e.sentAgain ? <>It was not filed. You have sent it again since.</> : <>It was not filed. {e.kind === 'detail' ? 'Nothing in your binder changed.' : 'Your binder still shows what was on file before.'}</>)}
        </div>
      </section>
      {e.result === 'sent_back' && (
        <section className="card why" data-testid="sent-reason">
          <h2>Why it was sent back</h2>
          <p className="why-text">{e.reason ?? 'No reason was written down. Ask the office.'}</p>
          <p className="muted small">{e.decidedBy ?? 'The office'}, {fmtWhen(e.decidedAt ?? e.sentAt)}</p>
        </section>
      )}
      {e.result === 'approved' && e.note && <p className="item-description" data-testid="sent-note">Note from {e.decidedBy ?? 'the office'}: {e.note}</p>}
      {e.result === 'approved' && e.replaced && <p className="muted small">A newer one has been filed since, so this one is kept as history.</p>}
      <ol className="sent-steps" aria-label="What happened">
        <li className="s-done"><b>You sent it</b><span>{fmtWhen(e.sentAt)}{e.completedOn ? ` · dated ${fmt(e.completedOn)}` : ''}</span></li>
        {e.result === 'waiting'
          ? <li className="s-now"><b>Being checked</b><span>Waiting for someone in the office.</span></li>
          : <li className="s-done"><b>Checked by {e.decidedBy ?? 'the office'}</b><span>{fmtWhen(e.decidedAt ?? e.sentAt)}</span></li>}
        {e.result === 'waiting' && <li><b>{filed}</b><span>Once it is approved.</span></li>}
        {e.result === 'approved' && <li className="s-done"><b>{filed}</b><span>{e.kind === 'detail' ? 'Done.' : e.expiresOn ? `Valid to ${fmt(e.expiresOn)}.` : 'No expiry.'}</span></li>}
        {e.result === 'sent_back' && <li className={e.sentAgain ? 's-done' : 's-stop'}><b>{e.sentAgain ? 'Sent again' : 'Not filed'}</b><span>{e.sentAgain ? 'Look for the newer one in your list.' : again ? 'Fix it and send it again.' : e.kind === 'detail' ? 'Change it again in My info if it is still wrong.' : 'The office files this one. Talk to them about what is needed.'}</span></li>}
      </ol>
      {open && again && <button className="btn primary block big" onClick={() => navigate(`/scan?item=${e.itemId}`)}>Scan and send it again</button>}
      {open && e.kind === 'detail' && <button className="btn primary block big" onClick={() => navigate('/me')}>Open My info</button>}
      {e.itemId != null && binder.items.some((i) => i.itemId === e.itemId) && <button className="btn block" onClick={() => navigate(`/item/${e.itemId}`)}>See this item in your binder</button>}
      {open && <button className="btn ghost block" onClick={() => { markDone(e.key); bump((n) => n + 1); onChange?.(); }}>Nothing more to send</button>}
    </div>
  );
}
