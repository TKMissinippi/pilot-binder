// Sent for approval: everything this person sent for someone else to check, on any binder, and what came of it.
// Records entered by hand, signed check forms, pages filed from a paper binder (back-scan) and scans from their own
// phone. Waiting, approved (by whom, and the new expiry), or sent back with the reviewer's reason. The approval
// queue is the other side of the same desk: this page is for the person who sent it in.
import { useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { fmt, fmtShort, fmtTime, Loading, useLoad } from '../ui';
import { initials } from './reviewParts';

export interface SentEntry {
  key: string; kind: 'record' | 'detail'; how: 'upload' | 'form' | 'paper' | 'entry' | 'detail';
  item: string; itemId: number | null; pilotId: number; pilot: string; own: boolean; result: 'waiting' | 'approved' | 'sent_back';
  sentAt: string; decidedAt: string | null; decidedBy: string | null; reason: string | null; note: string | null;
  completedOn: string | null; expiresOn: string | null; replaced: boolean; sentAgain: boolean;
}
type Result = SentEntry['result'];
const TEXT: Record<Result, string> = { waiting: 'Waiting for approval', approved: 'Approved', sent_back: 'Sent back' };
const HOW: Record<SentEntry['how'], string> = { upload: 'Sent from your phone', form: 'Signed check form', paper: 'From a paper binder (back-scan)', entry: 'Entered by you', detail: 'Change to a personal detail' };

// "Nothing more to do" on something sent back: remembered in this browser, so the menu stops counting it.
const DONE_KEY = 'pb.sentDone';
export const sentDone = (): string[] => { try { return JSON.parse(localStorage.getItem(DONE_KEY) ?? '[]') as string[]; } catch { return []; } };
const markDone = (key: string) => { try { localStorage.setItem(DONE_KEY, JSON.stringify([...new Set([...sentDone(), key])].slice(-300))); } catch { /* private mode */ } };
/** Sent back and still waiting for the sender to do something about it. */
export const needsYou = (e: SentEntry, done = sentDone()) => e.result === 'sent_back' && !e.sentAgain && !done.includes(e.key);

const GROUPS: { id: string; title: string; test: (e: SentEntry, done: string[]) => boolean }[] = [
  { id: 'needs', title: 'Sent back', test: (e, d) => needsYou(e, d) },
  { id: 'waiting', title: 'Waiting for approval', test: (e) => e.result === 'waiting' },
  { id: 'approved', title: 'Approved', test: (e) => e.result === 'approved' },
  { id: 'earlier', title: 'Sent back earlier', test: (e) => e.result === 'sent_back' },
];

export function Sent({ me, path, onChange }: { me: Me; path: string; onChange?: () => void }) {
  const q = useLoad(() => api.get<{ entries: SentEntry[] }>('/my/sent'));
  const [, bump] = useState(0);
  const detail = useRef<HTMLElement>(null);
  const openKey = path.match(/^\/sent\/([rc]\d+)/)?.[1] ?? null;
  if (!q.data) return <><h1>Sent for approval</h1><Loading error={q.error} /></>;
  const all = q.data.entries;
  const done = sentDone();
  const firstOpen = all.find((e) => needsYou(e, done)) ?? all[0] ?? null;
  // A link from a notice opens its own entry; otherwise the first thing that needs this person.
  const sel = (openKey ? all.find((e) => e.key === openKey) : null) ?? (openKey ? null : firstOpen);
  const shown = new Set<string>();
  function pick(key: string) {
    navigate(`/sent/${key}`);
    requestAnimationFrame(() => { const el = detail.current; if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start' }); });
  }
  return (
    <div className="ap" data-open={!!openKey}>
      <h1>Sent for approval</h1>
      {all.length === 0 ? <div className="card ap-none" data-testid="sent-empty">Nothing sent in the last 90 days</div> : (
        <div className="ap-desk">
          <section className="card ap-list" aria-label="Sent in the last 90 days">
            <div className="ap-rows">
              {GROUPS.map((g) => {
                const list = all.filter((e) => !shown.has(e.key) && g.test(e, done));
                list.forEach((e) => shown.add(e.key));
                if (!list.length) return null;
                const rows = list.map((e) => (
                  <div key={e.key} className={`ap-row${sel?.key === e.key ? ' on' : ''}`}>
                    <button onClick={() => pick(e.key)} aria-current={sel?.key === e.key ? 'true' : undefined} data-result={e.result}>
                      <span className="avatar" aria-hidden="true">{initials(e.pilot)}</span>
                      <span className="ap-row-text">
                        <span className="ap-row-item">{e.item}</span>
                        <span className="ap-row-sub">{e.own ? 'Your own binder' : e.pilot} · {fmtShort(e.decidedAt ?? e.sentAt)}</span>
                        {g.id === 'needs' && e.reason && <span className="sent-reason-line">{e.reason}</span>}
                      </span>
                    </button>
                  </div>
                ));
                const head = <><i className={`ap-dot d-${g.id}`} />{g.title}<span className="muted">{list.length}</span></>;
                return g.id === 'earlier'
                  ? <details key={g.id} id={`sent-${g.id}`} className="ap-person"><summary className="ap-group">{head}</summary>{rows}</details>
                  : <div key={g.id} id={`sent-${g.id}`} className="ap-person" data-testid={`sent-${g.id}`}><h2 className="ap-group">{head}</h2>{rows}</div>;
              })}
            </div>
          </section>
          {sel ? <Detail key={sel.key} e={sel} me={me} innerRef={detail} onDone={() => { markDone(sel.key); bump((x) => x + 1); onChange?.(); }} />
            : <section className="card ap-review sent-view muted" ref={detail} data-testid="sent-missing"><button className="ap-backto" onClick={() => navigate('/sent')}>‹ All</button>This one was sent more than 90 days ago.</section>}
        </div>
      )}
    </div>
  );
}

function Detail({ e, me, innerRef, onDone }: { e: SentEntry; me: Me; innerRef: React.RefObject<HTMLElement | null>; onDone: () => void }) {
  const open = needsYou(e);
  const filed = e.kind === 'detail' ? 'Details updated' : `Filed in ${e.own ? 'your' : `${e.pilot}'s`} binder`;
  const binder = e.itemId != null ? `/pilots/${e.pilotId}?item=${e.itemId}` : `/pilots/${e.pilotId}`;
  return (
    <section className="card ap-review sent-view" ref={innerRef} data-testid="sent-detail">
      <button className="ap-backto" onClick={() => navigate('/sent')}>‹ All</button>
      <div>
        <h2>{e.item}</h2>
        <div className="small muted">{e.own ? 'Your own binder' : e.pilot} · {HOW[e.how]}{e.completedOn ? ` · dated ${fmt(e.completedOn)}` : ''}</div>
      </div>
      <div className={`sent-result r-${e.result}`} data-testid="sent-result">
        <b>{TEXT[e.result]}</b>
        {e.result !== 'waiting' && <span>
          {e.result === 'approved' && (e.kind === 'detail' ? 'The change was made' : e.expiresOn ? `Valid to ${fmt(e.expiresOn)}` : 'Does not expire')}
          {e.result === 'sent_back' && (e.sentAgain ? 'Not filed. Entered again since.' : 'Not filed')}
        </span>}
      </div>
      {e.result === 'sent_back' && (
        <div className="sent-why" data-testid="sent-reason">
          <div className="tiny muted">Reason</div>
          <div className="sent-why-text">{e.reason ?? 'No reason given'}</div>
          <div className="tiny muted">{e.decidedBy ?? 'The reviewer'}, {fmtTime(e.decidedAt)}</div>
        </div>
      )}
      {e.result === 'approved' && e.note && <div className="small" data-testid="sent-note">Note from {e.decidedBy ?? 'the reviewer'}: {e.note}</div>}
      {e.result === 'approved' && e.replaced && <div className="small muted">A newer record has been filed since. This one is kept as history.</div>}
      <ol className="sent-steps" aria-label="What happened">
        <li className="done"><b>You sent it</b><span>{fmtTime(e.sentAt)}</span></li>
        {e.result === 'waiting' ? <li className="now"><b>Waiting for approval</b></li>
          : <li className={e.result === 'approved' ? 'done' : 'stop'}><b>{e.result === 'approved' ? 'Approved' : 'Sent back'} by {e.decidedBy ?? 'the reviewer'}</b><span>{fmtTime(e.decidedAt)}</span></li>}
        {e.result === 'approved' && <li className="done"><b>{filed}</b></li>}
        {e.sentAgain && <li className="done"><b>Entered again</b></li>}
      </ol>
      <div className="row">
        {open && e.kind === 'record' && e.own && <a className="btn primary" href={`/pilot/scan?item=${e.itemId}`}>Scan and send it again</a>}
        {open && e.kind === 'record' && !e.own && <button className="btn primary" onClick={() => navigate(binder)}>Enter it again</button>}
        {!(open && e.kind === 'record') && !e.own && <button className="btn" onClick={() => navigate(binder)}>Open {e.pilot}'s binder</button>}
        {e.own && !(open && e.kind === 'record') && me.pilotId != null && <a className="btn" href="/pilot/">Open your own binder</a>}
        {open && <button className="btn link" onClick={onDone}>Mark as done</button>}
      </div>
    </section>
  );
}
