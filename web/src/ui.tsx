import { useEffect, useState, type ReactNode, type CSSProperties } from 'react';
import { ApiError, type Status } from './api';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const fmt = (d?: string | null) => (d ? `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}` : '—');
/** The day of a timestamp, as the reader's clock has it: a document filed at 7 in the evening was filed today, though
 *  the server's timestamp (UTC) already says tomorrow. A plain date, or a time with no zone, is shown as written. */
export const fmtDay = (d?: string | null) => {
  if (!d) return '—';
  if (!/T.*(Z|[+-]\d{2}:?\d{2})$/.test(d)) return fmt(d.slice(0, 10));
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? fmt(d.slice(0, 10)) : fmt(`${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`);
};
export const fmtTime = (d?: string | null) => (d ? new Date(d).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
/** "Dec 8": a short date, with the year only when it is not this year. Takes a date or a timestamp. */
export const fmtShort = (d?: string | null) => {
  if (!d) return '—';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : (() => { const t = new Date(d); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; })();
  return `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}${day.slice(0, 4) === String(new Date().getFullYear()) ? '' : `, ${day.slice(0, 4)}`}`;
};
export const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const daysText = (n: number | null | undefined) => (n == null ? '' : n === 0 ? 'today' : n > 0 ? `in ${n} day${n === 1 ? '' : 's'}` : `${-n} day${n === -1 ? '' : 's'} ago`);

export const STATUS_LABEL: Record<Status, string> = {
  expired: 'Expired', due30: 'Within 30 days', due60: 'Within 60 days', due90: 'Within 90 days', current: 'Current',
  on_file: 'On file', confirm: 'Rule to confirm', missing: 'Not done', pending: 'Waiting for approval', na: 'Not applicable',
};
export const StatusBadge = ({ s, label }: { s: Status; label?: string }) => <span className={`badge b-${s}`}>{label ?? STATUS_LABEL[s]}</span>;
export const Tag = ({ name, color }: { name: string; color?: string | null }) => <span className="tag"><i style={{ background: color ?? '#969CB3' }} />{name}</span>;

export function errText(e: unknown) {
  // A message the server wrote for people is a whole sentence: show it as it is. A bare check result ("Too small: ...")
  // keeps the field's name in front so it can still be found.
  if (e instanceof ApiError) return e.issues?.length ? `${e.message} ${e.issues.map((i) => /\.$/.test(i.message) ? i.message : `${i.path}: ${i.message}`).join(' ')}` : e.message;
  return (e as Error)?.message ?? String(e);
}

/** Loads data and re-loads on demand. */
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

export function Loading({ error, children }: { error?: string | null; children?: ReactNode }) {
  if (error) return <div className="flash err">{error}</div>;
  return <div className="muted small">{children ?? 'Loading…'}</div>;
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="row between"><h2>{title}</h2><button className="btn small" onClick={onClose}>Close</button></div>
        {children}
      </div>
    </div>
  );
}

/** A message to show on the next page, for actions that end by opening another page (e.g. onboarding opens the binder). */
export const flashNext = (msg: string) => sessionStorage.setItem('pb.flash', msg);
export const takeFlash = () => { const m = sessionStorage.getItem('pb.flash'); sessionStorage.removeItem('pb.flash'); return m; };

export function Flash({ msg, kind = 'ok', onClose }: { msg: string | null; kind?: 'ok' | 'err'; onClose: () => void }) {
  if (!msg) return null;
  return <div className={`flash ${kind}`} role="status"><span>{msg}</span><button className="btn link" onClick={onClose}>Dismiss</button></div>;
}

/** Runs an async action with a busy flag and an error message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function run<T>(f: () => Promise<T>): Promise<T | undefined> {
    setBusy(true); setErr(null);
    try { return await f(); } catch (e) { setErr(errText(e)); return undefined; } finally { setBusy(false); }
  }
  return { busy, err, setErr, run };
}

export const ROLE_LABEL: Record<string, string> = { admin: 'Admin', chief_pilot: 'Chief Pilot', training_captain: 'Training Captain', pilot: 'Staff', auditor: 'Auditor' };

/** "9 of 67 on file" with a bar: on file (green) and sent, waiting for approval (blue). */
export function ProgressBar({ p, compact, label = 'on file' }: { p: { total: number; done: number; waiting: number; na?: number }; compact?: boolean; label?: string }) {
  if (!p.total) return null;
  const pct = (n: number) => `${(100 * n) / p.total}%`;
  const text = `${p.done} of ${p.total} ${label}`;
  return (
    <div className={`progress ${compact ? 'compact' : ''}`}>
      <div className="progress-bar" role="progressbar" aria-label={text} aria-valuemin={0} aria-valuemax={p.total} aria-valuenow={p.done}>
        <i className="p-done" style={{ width: pct(p.done) }} />
        {p.waiting > 0 && <i className="p-wait" style={{ width: pct(p.waiting) }} />}
      </div>
      {!compact && (
        <div className="small progress-text">
          <b>{text}</b>{p.waiting > 0 && <span className="muted"> · {p.waiting} waiting for approval</span>}
          {(p.na ?? 0) > 0 && <span className="muted"> · {p.na} not applicable</span>}
        </div>
      )}
    </div>
  );
}

/** The working behind an expiry date, folded away: most people only need the date. The audit pack prints it in full. */
export function HowWorkedOut({ steps, text }: { steps?: string[]; text?: string | null }) {
  // A stored record keeps its steps as one text, a line each: show them as steps, not one run-on paragraph.
  const list = steps?.length ? steps : text ? text.split('\n').filter((l) => l.trim()) : [];
  if (!list.length) return null;
  return (
    <details className="how">
      <summary>How?</summary>
      {list.length === 1 ? <div className="small muted">{list[0]}</div> : <ol className="steps">{list.map((s) => <li key={s}>{s}</li>)}</ol>}
    </details>
  );
}

/** How-to text folded behind a small "?" beside a title or heading, so the page itself stays labels only. */
/** Slides an opened help text sideways so all of it is on the screen, however near the edge its "?" is. */
function keepOnScreen(e: { currentTarget: HTMLDetailsElement }) {
  const pop = e.currentTarget.querySelector<HTMLElement>('.help-pop');
  if (!pop || !e.currentTarget.open) return;
  pop.style.translate = '';
  const r = pop.getBoundingClientRect();
  const zoom = r.width / pop.offsetWidth || 1; // a big monitor shows the whole page larger (styles.css)
  const over = Math.max(0, r.right - (document.documentElement.clientWidth - 12));
  const by = over > 0 ? -Math.min(over, Math.max(0, r.left - 12)) : Math.max(0, 12 - r.left);
  if (by) pop.style.translate = `${by / zoom}px 0`;
}
export function Help({ children, label = 'Help' }: { children: ReactNode; label?: string }) {
  return (
    <details className="help-q" onToggle={keepOnScreen}>
      <summary aria-label={label} title={label}>?</summary>
      <div className="help-pop small">{children}</div>
    </details>
  );
}

/** A button that copies a ready-written message for IT, for steps someone has to do on the server. */
export function CopyForIt({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return <button className="btn small" onClick={async () => { try { await navigator.clipboard.writeText(text); setCopied(true); } catch { setCopied(false); } }}>{copied ? 'Copied' : 'Copy a message for IT'}</button>;
}

/** Profile field names as people read them ("dob" is "date of birth"). */
export const FIELD_LABEL: Record<string, string> = {
  dob: 'date of birth', licenceType: 'licence type', singlePilotPax: 'single-pilot with passengers', licenceNumber: 'licence number', base: 'home base',
  phone: 'mobile phone', email: 'personal email', address: 'home address', emergencyName: 'emergency contact', emergencyPhone: 'emergency phone', passportNumber: 'passport number', name: 'name',
};
export const fieldLabel = (k: string) => FIELD_LABEL[k] ?? k.replace(/([A-Z])/g, ' $1').toLowerCase();

/** The Missinippi Airways logo with "PTR, Flight Operations" set under the name, as on emails. Built from the logo and
 *  live text (not one picture), so PTR stays sharp and readable at any size; very small, only PTR shows. */
export function BrandLockup({ className, style }: { className?: string; style?: CSSProperties }) {
  return (
    <div className={`lockup${className ? ` ${className}` : ''}`} style={style} role="img" aria-label="Missinippi Airways, PTR Flight Operations">
      <img src="/missinippi-logo.png" alt="" />
      <div className="lockup-ptr" aria-hidden="true"><b>PTR</b><span>Flight Operations</span></div>
    </div>
  );
}
