// Sent for approval: everything this person sent for someone else to check, on any binder, and what came of it.
// Records entered by hand, signed check forms, pages filed from a paper binder (back-scan) and scans from their own
// phone. Waiting, approved (by whom, and the new expiry), or sent back with the reviewer's reason. The approval
// queue is the other side of the same desk: this page is for the person who sent it in.
import { useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { fmt, fmtTime, Loading, useLoad } from '../ui';

export interface SentEntry {
  key: string; kind: 'record' | 'detail'; how: 'upload' | 'form' | 'paper' | 'entry' | 'detail';
  item: string; itemId: number | null; pilotId: number; pilot: string; own: boolean; result: 'waiting' | 'approved' | 'sent_back';
  sentAt: string; decidedAt: string | null; decidedBy: string | null; reason: string | null; note: string | null;
  completedOn: string | null; expiresOn: string | null; replaced: boolean; sentAgain: boolean;
}
type Result = SentEntry['result'];
const TEXT: Record<Result, string> = { waiting: 'Waiting for approval', approved: 'Approved', sent_back: 'Sent back' };
const MARK: Record<Result, string> = { waiting: '…', approved: '✓', sent_back: '↩' };
const HOW: Record<SentEntry['how'], string> = { upload: 'Sent from your phone', form: 'Signed check form', paper: 'From a paper binder (back-scan)', entry: 'Entered by you', detail: 'Change to a personal detail' };
const Chip = ({ r }: { r: Result }) => <span className={`badge sent-${r}`}>{MARK[r]} {r === 'waiting' ? 'Waiting' : TEXT[r]}</span>;

// "Nothing more to do" on something sent back: remembered in this browser, so the menu stops counting it.
const DONE_KEY = 'pb.sentDone';
export const sentDone = (): string[] => { try { return JSON.parse(localStorage.getItem(DONE_KEY) ?? '[]') as string[]; } catch { return []; } };
const markDone = (key: string) => { try { localStorage.setItem(DONE_KEY, JSON.stringify([...new Set([...sentDone(), key])].slice(-300))); } catch { /* private mode */ } };
/** Sent back and still waiting for the sender to do something about it. */
export const needsYou = (e: SentEntry, done = sentDone()) => e.result === 'sent_back' && !e.sentAgain && !done.includes(e.key);

const GROUPS: { id: string; title: string; note: string; test: (e: SentEntry, done: string[]) => boolean }[] = [
  { id: 'needs', title: 'Sent back: needs you', note: 'Not filed. Read the reason, then enter it again or talk to the reviewer.', test: (e, d) => needsYou(e, d) },
  { id: 'waiting', title: 'Waiting for approval', note: 'Nothing for you to do until someone has checked them.', test: (e) => e.result === 'waiting' },
  { id: 'approved', title: 'Approved', note: 'Filed in the binder in the last 90 days.', test: (e) => e.result === 'approved' },
  { id: 'earlier', title: 'Sent back earlier', note: 'Already dealt with: entered again, or nothing more was needed.', test: (e) => e.result === 'sent_back' },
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
  const n = (id: string) => all.filter((e) => GROUPS.find((g) => g.id === id)!.test(e, done) && (id !== 'earlier' || !needsYou(e, done))).length;
  const shown = new Set<string>();
  function pick(key: string) {
    navigate(`/sent/${key}`);
    // On a phone the result opens below the whole list: bring it into view.
    requestAnimationFrame(() => { const el = detail.current; if (el && el.getBoundingClientRect().top > window.innerHeight - 160) el.scrollIntoView({ block: 'start', behavior: 'smooth' }); });
  }
  return (
    <>
      <div><h1>Sent for approval</h1><div className="muted small">What you sent for someone else to check, and what came of it. It keeps the last 90 days.</div></div>
      {all.length === 0 ? <div className="card muted" data-testid="sent-empty">You have not sent anything for approval yet. Records you enter, check forms you sign and pages you file from a paper binder show here until they are approved.</div> : (
        <>
          <div className="sent-tiles" role="list">
            {(['needs', 'waiting', 'approved'] as const).map((id) => (
              <a key={id} role="listitem" className={`sent-tile t-${id}${n(id) ? '' : ' none'}`} href={`#sent-${id}`} data-testid={`sent-tile-${id}`}>
                <b>{n(id)}</b><span>{id === 'needs' ? 'sent back, need you' : id === 'waiting' ? 'waiting for approval' : 'approved'}</span>
              </a>
            ))}
          </div>
          <div className="panes list-detail">
            <section className="card col">
              {GROUPS.map((g) => {
                const list = all.filter((e) => !shown.has(e.key) && g.test(e, done));
                list.forEach((e) => shown.add(e.key));
                if (!list.length) return null;
                const rows = list.map((e) => (
                  <div key={e.key} className={`queue-row${sel?.key === e.key ? ' on' : ''}`}>
                    <button onClick={() => pick(e.key)} aria-current={sel?.key === e.key ? 'true' : undefined} data-result={e.result}>
                      <div className="row between" style={{ gap: 8, flexWrap: 'nowrap', alignItems: 'flex-start' }}><span><b>{e.own ? 'Your own binder' : e.pilot}</b> · {e.item}</span><Chip r={e.result} /></div>
                      <div className="tiny muted">{line(e)}</div>
                      {g.id === 'needs' && e.reason && <div className="small sent-reason-line">{e.reason}</div>}
                    </button>
                  </div>
                ));
                return g.id === 'earlier'
                  ? <details key={g.id} id={`sent-${g.id}`}><summary><b>{g.title} ({list.length})</b></summary><div className="tiny muted" style={{ margin: '4px 0' }}>{g.note}</div>{rows}</details>
                  : <div key={g.id} id={`sent-${g.id}`} data-testid={`sent-${g.id}`}><h2>{g.title} ({list.length})</h2><div className="tiny muted" style={{ margin: '2px 0 6px' }}>{g.note}</div>{rows}</div>;
              })}
            </section>
            {sel ? <Detail key={sel.key} e={sel} me={me} innerRef={detail} onDone={() => { markDone(sel.key); bump((x) => x + 1); onChange?.(); }} />
              : <section className="card muted" ref={detail} data-testid="sent-missing">That one is no longer in your list. It keeps what you sent in the last 90 days.</section>}
          </div>
        </>
      )}
    </>
  );
}

function line(e: SentEntry) {
  const how = HOW[e.how];
  if (e.result === 'waiting') return `${how} · sent ${fmtTime(e.sentAt)}`;
  return `${how} · ${e.result === 'approved' ? 'approved' : 'sent back'} ${fmtTime(e.decidedAt)}${e.decidedBy ? ` by ${e.decidedBy}` : ''}`;
}

function Detail({ e, me, innerRef, onDone }: { e: SentEntry; me: Me; innerRef: React.RefObject<HTMLElement | null>; onDone: () => void }) {
  const open = needsYou(e);
  const filed = e.kind === 'detail' ? 'Details updated' : `Filed in ${e.own ? 'your' : `${e.pilot}'s`} binder`;
  const binder = e.itemId != null ? `/pilots/${e.pilotId}?item=${e.itemId}` : `/pilots/${e.pilotId}`;
  return (
    <section className="card col" style={{ scrollMarginTop: 12 }} ref={innerRef} data-testid="sent-detail">
      <div>
        <h2>{e.item}</h2>
        <div className="small muted">{e.own ? 'Your own binder' : e.pilot} · {HOW[e.how]}{e.completedOn ? ` · dated ${fmt(e.completedOn)}` : ''}</div>
      </div>
      <div className={`sent-result r-${e.result}`} data-testid="sent-result">
        <b><span aria-hidden="true">{MARK[e.result]} </span>{TEXT[e.result]}</b>
        <span>
          {e.result === 'waiting' && 'Nobody has checked it yet. Nothing for you to do.'}
          {e.result === 'approved' && (e.kind === 'detail' ? 'The change was made.' : e.expiresOn ? `${filed}. Valid to ${fmt(e.expiresOn)}.` : `${filed}. It does not expire.`)}
          {e.result === 'sent_back' && (e.sentAgain ? 'It was not filed. It has been entered again since.' : 'It was not filed. The binder still shows what was on file before.')}
        </span>
      </div>
      {e.result === 'sent_back' && (
        <div className="sent-why" data-testid="sent-reason">
          <div className="tiny muted">Why it was sent back</div>
          <div className="sent-why-text">{e.reason ?? 'No reason was written down. Ask the reviewer.'}</div>
          <div className="tiny muted">{e.decidedBy ?? 'The reviewer'}, {fmtTime(e.decidedAt)}</div>
        </div>
      )}
      {e.result === 'approved' && e.note && <div className="small" data-testid="sent-note">Note from {e.decidedBy ?? 'the reviewer'}: {e.note}</div>}
      {e.result === 'approved' && e.replaced && <div className="small muted">A newer record has been filed since, so this one is kept as history.</div>}
      <ol className="sent-steps" aria-label="What happened">
        <li className="done"><b>You sent it</b><span>{fmtTime(e.sentAt)}</span></li>
        {e.result === 'waiting' ? <li className="now"><b>Being checked</b><span>Waiting in the approval queue.</span></li>
          : <li className="done"><b>Checked by {e.decidedBy ?? 'the reviewer'}</b><span>{fmtTime(e.decidedAt)}</span></li>}
        {e.result === 'waiting' && <li><b>{filed}</b><span>Once it is approved.</span></li>}
        {e.result === 'approved' && <li className="done"><b>{filed}</b><span>{e.kind === 'detail' ? 'Done.' : e.expiresOn ? `Valid to ${fmt(e.expiresOn)}.` : 'No expiry.'}</span></li>}
        {e.result === 'sent_back' && <li className={e.sentAgain ? 'done' : 'stop'}><b>{e.sentAgain ? 'Entered again' : 'Not filed'}</b><span>{e.sentAgain ? 'Look for the newer one in this list.' : 'Enter it again with the fix.'}</span></li>}
      </ol>
      <div className="row">
        {open && e.kind === 'record' && e.own && <a className="btn primary" href={`/pilot/scan?item=${e.itemId}`}>Scan and send it again</a>}
        {open && e.kind === 'record' && !e.own && <button className="btn primary" onClick={() => navigate(binder)}>Open the binder to enter it again</button>}
        {!(open && e.kind === 'record') && !e.own && <button className="btn" onClick={() => navigate(binder)}>Open {e.pilot}'s binder</button>}
        {e.own && !(open && e.kind === 'record') && me.pilotId != null && <a className="btn" href="/pilot/">Open your own binder</a>}
        {open && <button className="btn link" onClick={onDone}>Nothing more to do</button>}
      </div>
    </section>
  );
}
