// Required reading on the phone: what the pilot must read and sign, manuals to open any time, and what they signed.
// The reader itself is shared with the office app (web/src/reading/Reader.tsx).
import { useState } from 'react';
import { navigate } from '../router';
import { Chev, Tile } from '../icons';
import { Header, dueText, fmtDay } from '../ui';

export interface MyReading {
  toSign: { docId: number; revisionId: number; title: string; rev: string; note: string | null; pages: number; dueOn: string; daysLeft: number; overdue: boolean; seen: number }[];
  library: { docId: number; revisionId: number; title: string; rev: string; pages: number; category?: string | null; departments?: string[] }[];
  signed: { docId: number; revisionId: number; title: string; rev: string; pages: number; signedAt: string; canOpen: boolean }[];
  /** The memo board: memos meant for this person, current (published) or past (archived), newest first. */
  memos?: { docId: number; revisionId: number; title: string; rev: string; pages: number; publishedAt: string | null; current: boolean; state: 'sign' | 'signed' | 'read'; departments?: string[] }[];
}

/** Who a document was sent to: its departments, or everyone. */
const EVERYONE = 'Everyone';
const sentTo = (d: { departments?: string[] }) => (d.departments?.length ? d.departments : [EVERYONE]);

/** Chips to narrow a list by department. Shown only when the list holds more than one choice. */
function useDepartmentFilter<T extends { departments?: string[] }>(list: T[], label: string) {
  const [pick, setPick] = useState<string | null>(null);
  const names = [...new Set(list.flatMap(sentTo))].sort((a, b) => +(a === EVERYONE) - +(b === EVERYONE) || a.localeCompare(b));
  const on = pick && names.includes(pick) ? pick : null;
  const chips = names.length < 2 ? null : (
    <div className="chips" role="group" aria-label={label}>
      <button className="chip" aria-pressed={!on} onClick={() => setPick(null)}>All</button>
      {names.map((n) => <button key={n} className="chip" aria-pressed={on === n} onClick={() => setPick(on === n ? null : n)}>{n}</button>)}
    </div>
  );
  return { chips, shown: on ? list.filter((d) => sentTo(d).includes(on)) : list };
}

const MEMO_BADGE = { sign: { cls: 't-warn', text: 'To sign' }, signed: { cls: 't-ok', text: 'Signed' }, read: { cls: 't-grey', text: 'Read only' } } as const;

/** Memos for this person: Current (still in force) and Past (archived by the office), tap to read. */
export function MemoBoard({ memos }: { memos: NonNullable<MyReading['memos']> }) {
  const [past, setPast] = useState(false);
  const dept = useDepartmentFilter(memos, 'Memos by department');
  const shown = dept.shown.filter((m) => m.current !== past);
  const counts = { current: memos.filter((m) => m.current).length, past: memos.filter((m) => !m.current).length };
  return (
    <section className="group" data-testid="memo-board">
      <h2>Memos</h2>
      <div className="seg" role="group" aria-label="Current or past memos">
        <button aria-pressed={!past} onClick={() => setPast(false)} data-testid="memos-current">Current ({counts.current})</button>
        <button aria-pressed={past} onClick={() => setPast(true)} data-testid="memos-past">Past ({counts.past})</button>
      </div>
      {dept.chips}
      {!shown.length ? <p className="muted small">{past ? 'No past memos' : 'No current memos'}</p> : (
        <ul className="list">
          {shown.map((m) => (
            <li key={m.revisionId}><button className="list-row" onClick={() => navigate(`/read/${m.revisionId}`)}>
              <span className="grow"><span className="row-title">{m.title}</span><span className="row-sub">{[m.publishedAt ? fmtDay(m.publishedAt) : m.rev, ...(m.departments ?? [])].join(', ')}</span></span>
              <span className={`badge ${MEMO_BADGE[m.state].cls}`}>{MEMO_BADGE[m.state].text}</span>
              <Chev />
            </button></li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function ReadingScreen({ reading, offline }: { reading: MyReading | null; offline?: boolean }) {
  // Memos have their own board above; the rest of the library is listed here.
  const dept = useDepartmentFilter(reading ? reading.library.filter((d) => d.category !== 'Memo' || !reading.memos) : [], 'Documents by department');
  const docs = dept.shown;
  const pages = (n: number) => `${n} page${n === 1 ? '' : 's'}`;
  return (
    <div className="screen">
      <Header title="Memos and manuals" back={() => navigate('/me')} />
      {!reading && offline ? <p className="none">Shown when you are connected</p> : !reading ? <div className="loading"><span className="spinner" /> Loading…</div> : (
        <>
          {reading.toSign.length > 0 && (
            <section className="group" data-testid="to-read">
              <h2>To read and sign <span className="count">{reading.toSign.length}</span></h2>
              <ul className="list">
                {reading.toSign.map((d) => (
                  <li key={d.revisionId}><button className="list-row" onClick={() => navigate(`/read/${d.revisionId}`)}>
                    <Tile i="sign" tone={d.overdue ? 'bad' : 'navy'} />
                    <span className="grow"><span className="row-title">{d.title}</span><span className="row-sub">{d.rev}, {d.seen ? `${d.seen} of ${pages(d.pages)} read` : pages(d.pages)}</span>
                      {d.seen > 0 && <span className="course-bar"><i style={{ width: `${(100 * d.seen) / d.pages}%` }} /></span>}</span>
                    <span className={`badge t-${d.overdue ? 'bad' : d.daysLeft <= 7 ? 'warn' : 'grey'}`}>{dueText(d.dueOn)}</span><Chev />
                  </button></li>
                ))}
              </ul>
            </section>
          )}
          {reading.memos && reading.memos.length > 0 && <MemoBoard memos={reading.memos} />}
          <section className="group">
            <h2>Manuals</h2>
            {dept.chips}
            {!docs.length ? <p className="none">None</p> : (
              <ul className="list">
                {docs.map((d) => (
                  <li key={d.revisionId}><button className="list-row" onClick={() => navigate(`/read/${d.revisionId}`)}>
                    <Tile i="read" tone="grey" /><span className="grow"><span className="row-title">{d.title}</span><span className="row-sub">{d.rev}, {pages(d.pages)}</span></span><Chev />
                  </button></li>
                ))}
              </ul>
            )}
          </section>
          {reading.signed.length > 0 && (
            <section className="group">
              <h2>Signed by you</h2>
              <ul className="list">
                {reading.signed.map((d) => (
                  <li key={d.revisionId}><button className="list-row" disabled={!d.canOpen} onClick={() => navigate(`/read/${d.revisionId}`)}>
                    <Tile i="check" tone="ok" /><span className="grow"><span className="row-title">{d.title}</span><span className="row-sub">{d.rev}, signed {fmtDay(d.signedAt)}</span></span>{d.canOpen && <Chev />}
                  </button></li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}
