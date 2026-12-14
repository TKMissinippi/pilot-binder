// Required reading on the phone: what the pilot must read and sign, manuals to open any time, and what they signed.
// The reader itself is shared with the office app (web/src/reading/Reader.tsx).
import { navigate } from '../router';
import { Header, fmt, dueText } from '../ui';

export interface MyReading {
  toSign: { docId: number; revisionId: number; title: string; rev: string; note: string | null; pages: number; dueOn: string; daysLeft: number; overdue: boolean; seen: number }[];
  library: { docId: number; revisionId: number; title: string; rev: string; pages: number; category?: string | null }[];
  signed: { docId: number; revisionId: number; title: string; rev: string; pages: number; signedAt: string; canOpen: boolean }[];
}

/** The "Documents to read" list, on the Status screen and at the top of the Library. */
export function ToRead({ list, title = 'Documents to read' }: { list: MyReading['toSign']; title?: string }) {
  if (!list.length) return null;
  return (
    <section className="group" data-testid="to-read">
      <h2>{title} <span className="muted">({list.length})</span></h2>
      <p className="group-note">Read every page, then sign. Your name is on each page while you read.</p>
      <ul className="list">
        {list.map((d) => (
          <li key={d.revisionId}>
            <button className="list-row" onClick={() => navigate(`/read/${d.revisionId}`)}>
              <span className="grow">
                <span className="row-title">{d.title}</span>
                <span className="row-sub">{d.rev} · {d.pages} page{d.pages === 1 ? '' : 's'}{d.seen ? ` · ${d.seen} read` : ''} · due {fmt(d.dueOn)}</span>
              </span>
              <span className={`badge t-${d.overdue ? 'bad' : d.daysLeft <= 7 ? 'warn' : 'grey'}`}>{dueText(d.dueOn).replace(/^./, (c) => c.toUpperCase())}</span>
              <span className="chev" aria-hidden="true">›</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ReadingScreen({ reading }: { reading: MyReading | null }) {
  return (
    <div className="screen">
      <Header title="Library" />
      {!reading ? <div className="loading"><span className="spinner" /> Loading…</div> : (
        <>
          {reading.toSign.length ? <ToRead list={reading.toSign} title="To read and sign" /> : <div className="flash ok">Nothing to sign. You are up to date.</div>}
          <section className="group">
            <h2>Documents</h2>
            <p className="group-note">Open any time. Nothing to sign.</p>
            {!reading.library.length ? <p className="muted small">None yet.</p> : (
              <ul className="list">
                {reading.library.map((d) => (
                  <li key={d.revisionId}><button className="list-row" onClick={() => navigate(`/read/${d.revisionId}`)}>
                    <span className="grow"><span className="row-title">{d.title}</span><span className="row-sub">{d.category ? `${d.category} · ` : ''}{d.rev} · {d.pages} page{d.pages === 1 ? '' : 's'}</span></span><span className="chev" aria-hidden="true">›</span>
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
                    <span className="grow"><span className="row-title">{d.title}</span><span className="row-sub">{d.rev} · signed {fmt(d.signedAt.slice(0, 10))}</span></span><span className="badge t-ok">✓ Signed</span>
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
