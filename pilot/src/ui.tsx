import { useEffect, useState, type ReactNode, type CSSProperties } from 'react';
import { ApiError, type BinderItem, type Status } from './api';
import { Icon } from './icons';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const fmt = (d?: string | null) => (d ? `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}` : '—');
/** The day of a timestamp on this phone's clock: something signed at 7 in the evening was signed today, though the
 *  server's timestamp (UTC) already says tomorrow. A plain date is shown as written. */
export const fmtDay = (d?: string | null) => {
  if (!d) return '—';
  if (!/T.*(Z|[+-]\d{2}:?\d{2})$/.test(d)) return fmt(d.slice(0, 10));
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? fmt(d.slice(0, 10)) : fmt(`${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`);
};
export const fmtWhen = (d: string) => new Date(d).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' });
/** "Dec 11": a short date, with the year only when it is not this year. */
export const fmtShort = (d: string) => { const t = new Date(d); return `${MONTHS[t.getMonth()]} ${t.getDate()}${t.getFullYear() === new Date().getFullYear() ? '' : `, ${t.getFullYear()}`}`; };
export const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export function daysText(n: number | null | undefined) {
  if (n == null) return '';
  if (n === 0) return 'Expired today'; // the date shown is the first day it is no longer valid (server: statusFor)
  if (n < 0) return `Expired ${-n} day${n === -1 ? '' : 's'} ago`;
  return `${n} day${n === 1 ? '' : 's'} left`;
}

export const STATUS_LABEL: Record<Status, string> = {
  expired: 'Expired', due30: 'Expires soon', due60: 'Valid', due90: 'Valid', current: 'Valid',
  on_file: 'On file', confirm: 'Being checked', missing: 'Not on file', pending: 'Waiting for approval', na: 'Not needed',
};
/** Traffic-light group a status belongs to. */
export const tone = (s: Status): 'bad' | 'warn' | 'ok' | 'info' | 'grey' =>
  s === 'expired' || s === 'missing' ? 'bad' : s === 'due30' || s === 'due60' ? 'warn' : s === 'current' || s === 'due90' ? 'ok' : s === 'pending' || s === 'confirm' ? 'info' : 'grey';

/** What a list says at the end of an item's row. Colour is never the only signal: it is always words as well. Items with
 *  nothing coming up say nothing, so the ones that do stand out. */
export function ItemChip({ i }: { i: BinderItem }) {
  const t = i.status === 'missing' ? 'Missing' : i.status === 'expired' ? 'Expired' : i.status === 'confirm' ? 'Being checked' : i.status === 'pending' ? 'Waiting'
    : i.daysLeft != null && i.daysLeft <= 90 && i.status !== 'na' ? `${i.daysLeft} day${i.daysLeft === 1 ? '' : 's'}` : null;
  return t ? <span className={`badge t-${tone(i.status)}`}>{t}</span> : null;
}
/** The line under an item's name: its date, or who files it. */
export const itemLine = (i: BinderItem) =>
  i.status === 'na' ? 'Not needed for you'
    : i.expiresOn ? `${(i.daysLeft ?? 0) > 0 ? 'Valid to' : 'Expired'} ${fmt(i.expiresOn)}`
    : i.newDueBy ? `Due by ${fmt(i.newDueBy)}`
    : i.status === 'missing' ? (i.by === 'office' ? 'The office files this' : 'You send this')
    : i.completedOn ? `Done ${fmt(i.completedOn)}, no expiry` : 'No expiry';

export function errText(e: unknown) {
  if (e instanceof ApiError) return e.issues?.length ? `${e.message} ${e.issues.map((i) => i.message).join('; ')}` : e.message;
  return (e as Error)?.message ?? String(e);
}

export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    fn().then((d) => live && setData(d), (e) => live && setError(errText(e)));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { data, error, reload: () => setN((x) => x + 1), setData };
}

export function Loading({ error, onRetry }: { error?: string | null; onRetry?: () => void }) {
  if (error) return <div className="flash err" role="alert"><span>{error}</span>{onRetry && <button className="btn small" onClick={onRetry}>Try again</button>}</div>;
  return <div className="loading" aria-busy="true"><span className="spinner" /> Loading…</div>;
}

/** The top of a screen. A tab's own screen has a large title on the left; a screen opened from another has Back and a
 *  small title in the middle. */
export function Header({ title, back, right }: { title: string; back?: () => void; right?: ReactNode }) {
  return (
    <header className={`top ${back ? 'pushed' : 'root'}`}>
      {back && <button className="icon-btn" onClick={back} aria-label="Back"><Icon i="left" w={2.2} /></button>}
      <h1>{title}</h1>
      {right ?? (back ? <span className="icon-spacer" /> : null)}
    </header>
  );
}

/** How much of the binder is on file, as a ring: green for filed, blue for sent and waiting. */
export function Ring({ p }: { p: { total: number; done: number; waiting: number } }) {
  if (!p.total) return null;
  const R = 34, C = 2 * Math.PI * R;
  const arc = (n: number, from: number) => ({ strokeDasharray: `${(C * n) / p.total} ${C}`, strokeDashoffset: -(C * from) / p.total, ['--c' as string]: `${C}` });
  return (
    <div className="ring" data-testid="progress">
      <svg viewBox="0 0 80 80" role="img" aria-label={`${p.done} of ${p.total} on file`}>
        <circle className="ring-track" cx="40" cy="40" r={R} />
        <circle className="ring-done" cx="40" cy="40" r={R} style={arc(p.done, 0)} />
        {p.waiting > 0 && <circle className="ring-wait" cx="40" cy="40" r={R} style={arc(p.waiting, p.done)} />}
      </svg>
      <p><b>{p.done}</b> <span>of {p.total} on file</span></p>
    </div>
  );
}

/** Days from today to a date (negative: past). */
export const daysUntil = (d: string) => Math.round((Date.parse(`${d}T12:00:00`) - Date.parse(`${todayIso()}T12:00:00`)) / 86_400_000);
/** "5 days left", "due today", "3 days late": how a course deadline is said everywhere. */
export function dueText(d: string) {
  const n = daysUntil(d);
  return n === 0 ? 'Due today' : n > 0 ? `${n} day${n === 1 ? '' : 's'} left` : `${-n} day${n === -1 ? '' : 's'} late`;
}

/** The Missinippi Airways logo with "PTR, Flight Operations" set under the name, as on emails. Built from the logo and
 *  live text (not one picture), so PTR stays sharp and readable at any size; very small, only PTR shows. */
export function BrandLockup({ className, style }: { className?: string; style?: CSSProperties }) {
  return (
    <div className={`lockup${className ? ` ${className}` : ''}`} style={style} role="img" aria-label="Missinippi Airways, PTR Flight Operations">
      <img src="/pilot/missinippi-logo-600.png" alt="" />
      <div className="lockup-ptr" aria-hidden="true"><b>PTR</b><span>Flight Operations</span></div>
    </div>
  );
}

/** A day as a small calendar leaf. */
export const DateLeaf = ({ d }: { d: string }) => <span className="leaf" aria-hidden="true"><i>{MONTHS[Number(d.slice(5, 7)) - 1]}</i><b>{Number(d.slice(8, 10))}</b></span>;
