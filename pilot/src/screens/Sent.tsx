// Sent for approval: everything the pilot sent for the office to check, and what came of it. Waiting, approved
// (with who approved it and the date it is now valid to), or sent back with the reviewer's reason and what to do
// next. Never the document: this is part of how current the pilot is, so it shows the same for everyone.
import { useState } from 'react';
import type { BinderItem, MyBinder, Sent } from '../api';
import { navigate } from '../router';
import { Chev, Icon, type IconName } from '../icons';
import { Header, fmt, fmtWhen } from '../ui';

export const RESULT_TEXT: Record<Sent['result'], string> = { waiting: 'Waiting for approval', approved: 'Approved', sent_back: 'Sent back' };
const RESULT_TONE: Record<Sent['result'], 'info' | 'ok' | 'bad'> = { waiting: 'info', approved: 'ok', sent_back: 'bad' };
const RESULT_ICON: Record<Sent['result'], IconName> = { waiting: 'clock', approved: 'check', sent_back: 'back' };
/** Colour is never the only signal: a word as well. */
export const ResultChip = ({ r }: { r: Sent['result'] }) => <span className={`badge t-${RESULT_TONE[r]}`}>{r === 'waiting' ? 'Waiting' : RESULT_TEXT[r]}</span>;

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
  if (e.result === 'waiting') return `Sent ${dayText(e.sentAt)}`;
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
        {e.result === 'sent_back' && e.sentAgain && <span className="row-sub">Sent again since</span>}
      </span>
      <ResultChip r={e.result} />
      <Chev />
    </button>
  );
}

const GROUPS: { id: string; title: string; note?: string; folded?: boolean; test: (e: Sent, done: string[]) => boolean }[] = [
  { id: 'needs', title: 'Sent back', test: (e, d) => needsYou(e, d) },
  { id: 'waiting', title: 'Waiting for approval', test: (e) => e.result === 'waiting' },
  { id: 'approved', title: 'Approved', note: 'Last 90 days', test: (e) => e.result === 'approved' },
  { id: 'earlier', title: 'Sent back earlier', folded: true, test: (e) => e.result === 'sent_back' },
];

export function SentScreen({ sent, selected, embedded }: { sent: Sent[] | null; selected?: string; embedded?: boolean }) {
  const done = doneKeys();
  const shown = new Set<string>();
  return (
    <div className="screen">
      <Header title="Sent for approval" back={embedded ? undefined : () => navigate('/')} />
      {!sent ? <p className="none">Shown when you are connected</p> : !sent.length ? (
        <p className="none" data-testid="sent-empty">Nothing sent yet</p>
      ) : GROUPS.map((g) => {
        const list = sent.filter((e) => !shown.has(e.key) && g.test(e, done));
        list.forEach((e) => shown.add(e.key));
        if (!list.length) return null;
        const Wrap = g.folded ? 'details' : 'section';
        const title = <h2>{g.title} <span className="count">{list.length}</span></h2>;
        return (
          <Wrap key={g.id} className="group" data-testid={`sent-${g.id}`} {...(g.folded && list.some((e) => e.key === selected) ? { open: true } : {})}>
            {g.folded ? <summary>{title}</summary> : title}
            {g.note && <p className="group-note">{g.note}</p>}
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
  if (!e) return <div className="screen"><Header title="Sent for approval" back={back} /><p className="none" data-testid="sent-missing">{sent ? 'No longer in your list, which goes back 90 days' : 'Shown when you are connected'}</p>{!embedded && <button className="btn block" onClick={() => navigate('/sent')}>See everything you sent</button>}</div>;
  const tone = RESULT_TONE[e.result];
  const again = canResend(binder, e);
  const open = needsYou(e);
  const filed = e.kind === 'detail' ? 'Your details were updated' : 'Filed in your binder';
  return (
    <div className="screen item" data-testid="sent-detail">
      <Header title={embedded ? e.item : 'Sent for approval'} back={back} />
      <section className={`plate t-${tone}`} aria-label="Result">
        {!embedded && <h2 className="plate-name">{e.item}</h2>}
        <p className="plate-state" data-testid="sent-result"><span className="mark"><Icon i={RESULT_ICON[e.result]} w={2.4} /></span>{RESULT_TEXT[e.result]}</p>
        {e.result === 'approved' && e.kind === 'record' && <p className="plate-days">{e.expiresOn ? `Valid to ${fmt(e.expiresOn)}` : 'No expiry'}</p>}
        {e.result === 'sent_back' && e.sentAgain && <p className="plate-days">Sent again since</p>}
      </section>
      {e.result === 'sent_back' && (
        <section className="card why" data-testid="sent-reason">
          <h2>Reason</h2>
          <p className="why-text">{e.reason ?? 'No reason given. Ask the office.'}</p>
          <p className="muted small">{e.decidedBy ?? 'The office'}, {fmtWhen(e.decidedAt ?? e.sentAt)}</p>
        </section>
      )}
      {e.result === 'approved' && e.note && <p className="item-description" data-testid="sent-note">Note from {e.decidedBy ?? 'the office'}: {e.note}</p>}
      {e.result === 'approved' && e.replaced && <p className="muted small">Replaced by a newer one</p>}
      <ol className="sent-steps" aria-label="What happened">
        <li className="s-done"><b>You sent it</b><span>{fmtWhen(e.sentAt)}{e.completedOn ? `, dated ${fmt(e.completedOn)}` : ''}</span></li>
        {e.result === 'waiting'
          ? <li className="s-now"><b>Being checked</b><span>By the office</span></li>
          : <li className="s-done"><b>Checked by {e.decidedBy ?? 'the office'}</b><span>{fmtWhen(e.decidedAt ?? e.sentAt)}</span></li>}
        {e.result === 'waiting' && <li><b>{filed}</b><span>Once approved</span></li>}
        {e.result === 'approved' && <li className="s-done"><b>{filed}</b><span>{e.kind === 'detail' ? fmtWhen(e.decidedAt ?? e.sentAt) : e.expiresOn ? `Valid to ${fmt(e.expiresOn)}` : 'No expiry'}</span></li>}
        {e.result === 'sent_back' && <li className={e.sentAgain ? 's-done' : 's-stop'}><b>{e.sentAgain ? 'Sent again' : 'Not filed'}</b><span>{e.sentAgain ? 'The newer one is in your list' : again ? 'The binder keeps what was on file before' : e.kind === 'detail' ? 'Your details did not change' : 'The office files this one. Ask them what is needed.'}</span></li>}
      </ol>
      {e.itemId != null && binder.items.some((i) => i.itemId === e.itemId) && <button className="btn block" onClick={() => navigate(`/item/${e.itemId}`)}>See it in the binder</button>}
      {open && <button className="btn ghost block" onClick={() => { markDone(e.key); bump((n) => n + 1); onChange?.(); }}>Nothing more to send</button>}
      {open && (again || e.kind === 'detail') && (
        <div className="actions">
          {again ? <button className="btn primary block big" onClick={() => navigate(`/scan?item=${e.itemId}`)}>Scan and send again</button>
            : <button className="btn primary block big" onClick={() => navigate('/me')}>Open My info</button>}
        </div>
      )}
    </div>
  );
}
