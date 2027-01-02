// Pieces the check form screens share: the sign-off steps, the facts that get filed, a form's icon, the finished
// message, and picking the person a new form is for. Styled in check-forms.css.
import { useState, type ReactNode } from 'react';
import './check-forms.css';
import { api, type Me } from '../api';
import { navigate } from '../router';
import type { PilotRow } from '../types';
import { fmtTime, Loading, Modal, useLoad } from '../ui';
import type { Tpl } from './formEdit';

/** A page from a PDF, or a list of questions. */
export function FormIcon({ pdf }: { pdf: boolean }) {
  return (
    <span className={`cf-icon${pdf ? ' pdf' : ''}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d={pdf ? 'M14 3H7a1.5 1.5 0 0 0-1.5 1.5v15A1.5 1.5 0 0 0 7 21h10a1.5 1.5 0 0 0 1.5-1.5V7.5zM14 3v4.5h4.5M9 12.5h6M9 16h4' : 'M9.5 6.5h10M9.5 12h10M9.5 17.5h10M4.5 6.5l.9.9 1.6-1.8M4.5 12l.9.9L7 11.1M4.5 17.5l.9.9L7 16.6'} />
      </svg>
    </span>
  );
}

type FormState = Pick<Tpl, 'status' | 'version' | 'changed'>;
const badgeOf = (t: FormState): [string, string] =>
  t.status === 'retired' ? ['b-on_file', 'Retired'] : !t.version ? ['b-pending', 'Draft'] : t.changed ? ['b-due60', 'Changes not published'] : ['b-current', 'In use'];
/** Whether a form is a draft, in use, changed since, or retired. */
export const StatusOf = ({ t }: { t: FormState }) => { const [c, l] = badgeOf(t); return <span className={`badge ${c}`}>{l}</span>; };

/** The people who sign a form, in order: who has signed and when, whose turn it is, who is still to come. */
export function Steps({ steps, now, signed, you }: { steps: string[]; now: number | null; signed?: { step: number; name: string; at: string }[]; you?: boolean }) {
  return (
    <ol className="cf-steps" aria-label="Sign-off steps">
      {steps.map((n, i) => {
        const s = signed?.find((x) => x.step === i);
        const on = i === now;
        return (
          <li key={i} className={s ? 'done' : on ? 'now' : ''} aria-current={on ? 'step' : undefined}>
            <i aria-hidden="true">{s ? '✓' : i + 1}</i>
            <span><b>{n}</b>{s ? <small>{s.name}, {fmtTime(s.at)}</small> : on ? <small>{you ? 'You' : 'Now'}</small> : null}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** What goes in the binder, one line a fact. A missing one reads "Not filled in". */
export function Facts({ rows }: { rows: ([string, ReactNode, string?] | false | null | undefined)[] }) {
  return <dl className="cf-facts">{rows.map((r) => r && <div key={r[0]} className={r[2]}><dt>{r[0]}</dt><dd>{r[1] ?? <span className="cf-none">Not filled in</span>}</dd></div>)}</dl>;
}

/** A form that has just been signed or sent back. */
export function Done({ text, children, testid }: { text: string; children: ReactNode; testid?: string }) {
  return (
    <section className="card cf-done">
      <svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="22" /><path d="M15 24.5l6.5 6.5L34 18" /></svg>
      <div className="flash ok" role="status" data-testid={testid}>{text}</div>
      <div className="row">{children}</div>
    </section>
  );
}

/** Starting a check form from the Check forms screen: who it is for. */
export function StartForm({ me, onClose }: { me: Me; onClose: () => void }) {
  const p = useLoad(() => api.get<PilotRow[]>('/pilots?status=active'));
  const [q, setQ] = useState('');
  const list = (p.data ?? []).filter((x) => x.user_id !== me.id && x.name.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Modal title="Who is the check for?" onClose={onClose}>
      <input className="cf-search" type="search" autoFocus placeholder="Find a person" aria-label="Find a person" value={q} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && list.length === 1) navigate(`/pilots/${list[0].id}/check`); }} />
      {!p.data ? <Loading error={p.error} /> : (
        <ul className="cf-people">
          {list.map((x) => <li key={x.id}><button type="button" className="list-row cf-form" onClick={() => navigate(`/pilots/${x.id}/check`)}>
            <span className="avatar" aria-hidden="true">{x.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('')}</span><b>{x.name}</b><span className="chev" aria-hidden="true">›</span></button></li>)}
          {!list.length && <li className="muted small">Nobody by that name</li>}
        </ul>
      )}
    </Modal>
  );
}
