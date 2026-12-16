import { useEffect, useState, type ReactNode, type CSSProperties } from 'react';
import { ApiError, type Status } from './api';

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
  expired: 'Expired', due30: 'Expiring within 30 days', due60: 'Due within 60 days', due90: 'Valid, due within 90 days', current: 'Valid',
  on_file: 'On file', confirm: 'Being checked', missing: 'Missing', pending: 'Waiting for approval', na: 'Not needed',
};
// Colour is never the only signal: each badge also has a symbol and a word.
export const SHORT_LABEL: Record<Status, string> = {
  expired: '✕ Expired', due30: '! Expiring soon', due60: '! Due in 60 days', due90: '✓ Valid', current: '✓ Valid', on_file: '✓ On file', confirm: '… Checking', missing: '✕ Missing', pending: '… Pending', na: '– Not needed',
};
/** Traffic-light group a status belongs to. */
export const tone = (s: Status): 'bad' | 'warn' | 'ok' | 'info' | 'grey' =>
  s === 'expired' || s === 'missing' ? 'bad' : s === 'due30' || s === 'due60' ? 'warn' : s === 'current' || s === 'due90' ? 'ok' : s === 'pending' || s === 'confirm' ? 'info' : 'grey';

export const Badge = ({ s }: { s: Status }) => <span className={`badge t-${tone(s)}`}>{SHORT_LABEL[s]}</span>;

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

export function Header({ title, back, right }: { title: string; back?: () => void; right?: ReactNode }) {
  return (
    <header className="top">
      {back ? <button className="icon-btn" onClick={back} aria-label="Back">‹</button> : <span className="icon-spacer" />}
      <h1>{title}</h1>
      {right ?? <span className="icon-spacer" />}
    </header>
  );
}

/** "9 of 67 on file" with a bar: on file and sent, waiting for approval. */
export function Progress({ p }: { p: { total: number; done: number; waiting: number } }) {
  if (!p.total) return null;
  const pct = (n: number) => `${(100 * n) / p.total}%`;
  return (
    <div className="bprog" data-testid="progress">
      {/* How many are waiting is counted once, beside this bar on the status card (renewals included), so the two
          numbers can't disagree. The blue part of the bar is the new items among them. */}
      <div className="progress-text"><b>{p.done} of {p.total}</b> on file</div>
      <div className="progress-bar" role="progressbar" aria-label={`${p.done} of ${p.total} on file`} aria-valuemin={0} aria-valuemax={p.total} aria-valuenow={p.done}>
        <i className="p-done" style={{ width: pct(p.done) }} />{p.waiting > 0 && <i className="p-wait" style={{ width: pct(p.waiting) }} />}
      </div>
    </div>
  );
}

/** Days from today to a date (negative: past). */
export const daysUntil = (d: string) => Math.round((Date.parse(`${d}T12:00:00`) - Date.parse(`${todayIso()}T12:00:00`)) / 86_400_000);
/** "5 days left", "due today", "3 days late": how a course deadline is said everywhere. */
export function dueText(d: string) {
  const n = daysUntil(d);
  return n === 0 ? 'due today' : n > 0 ? `${n} day${n === 1 ? '' : 's'} left` : `${-n} day${n === -1 ? '' : 's'} late`;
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
