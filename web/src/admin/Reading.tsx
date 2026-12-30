// Required reading, for the office (server/src/routes/reading.ts): the lists (ReadingList), one document (ReadingDoc),
// adding and changing one (ReadingForm), and here the staff's own reading and the Required reading tab of a binder.
import { useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { Loading, fmtShort, useLoad } from '../ui';
import { Reader } from '../reading/Reader';
import { DocIcon, count, minutes } from './readingShared';
import { ReadingList } from './ReadingList';
import { ReadingDoc } from './ReadingDoc';
import { ReadingForm } from './ReadingForm';
import './reading.css';

/** `library`: the reference side (Memos and manuals, under Company in the menu): nothing to sign, so not a training
 *  record. Without it: Required reading, what people must read and sign, which is one. */
export function ReadingPage({ me, path, library = false }: { me: Me; path: string; library?: boolean }) {
  const canManage = me.roles.includes('admin') || me.roles.includes('chief_pilot');
  const parts = path.split('?')[0].split('/').filter(Boolean); // ['reading', id?, sub?]
  if (parts[1] === 'new') return canManage ? <ReadingForm me={me} /> : null;
  const id = Number(parts[1]);
  if (id && parts[2] === 'edit') return canManage ? <ReadingForm key="edit" me={me} id={id} /> : null;
  if (id && parts[2] === 'revision') return canManage ? <ReadingForm key="revision" me={me} id={id} revision /> : null;
  if (id) return <ReadingDoc key={id} id={id} canManage={canManage} />;
  return <ReadingList canManage={canManage} library={library} />;
}

// ---------- the staff's own reading (office app) ----------

interface Mine {
  toSign: { docId: number; revisionId: number; title: string; category: string | null; rev: string; note: string | null; pages: number; dueOn: string; daysLeft: number; overdue: boolean; seen: number }[];
  library: { docId: number; revisionId: number; title: string; rev: string; pages: number; category?: string | null }[];
  signed: { docId: number; revisionId: number; title: string; category: string | null; rev: string; pages: number; signedAt: string; canOpen: boolean }[];
}

const DueBadge = ({ d }: { d: Mine['toSign'][number] }) => <span className={`badge ${d.overdue ? 'b-expired' : d.daysLeft <= 7 ? 'b-due30' : 'b-na'}`}>{d.overdue ? `${count(-d.daysLeft, 'day')} late` : `Due ${fmtShort(d.dueOn)}`}</span>;

function Item({ title, sub, end, memo, onOpen, disabled, bar }: { title: string; sub: string; end?: React.ReactNode; memo?: boolean; onOpen: () => void; disabled?: boolean; bar?: number }) {
  return (
    <button className="dl-item" disabled={disabled} onClick={onOpen}>
      <DocIcon memo={memo} />
      <span className="dl-main"><b>{title}</b><span className="small muted">{sub}</span>{!!bar && <span className="progress-bar" aria-hidden="true"><i className="p-done" style={{ width: `${bar}%` }} /></span>}</span>
      {end}
      {!disabled && <span className="chev" aria-hidden="true">›</span>}
    </button>
  );
}

export function MyReading() {
  const mine = useLoad(() => api.get<Mine>('/my/reading'));
  const [open, setOpen] = useState<number | null>(null);
  if (!mine.data) return <Loading error={mine.error} />;
  const m = mine.data;
  return (
    <>
      <h1>{m.toSign.length ? 'My reading' : 'Memos and manuals'}</h1>
      {m.toSign.length > 0 && (
        <div className="card dl-card">
          <h2 className="dl-card-head">To sign</h2>
          {m.toSign.map((d) => <Item key={d.revisionId} memo={d.category === 'Memo'} title={d.title} sub={`${d.rev} · ${d.seen ? `${d.seen} of ${count(d.pages, 'page')} read` : count(d.pages, 'page')}`} bar={(100 * d.seen) / d.pages} end={<DueBadge d={d} />} onOpen={() => setOpen(d.revisionId)} />)}
        </div>
      )}
      <div className="card dl-card">
        {m.toSign.length > 0 && <h2 className="dl-card-head">Memos and manuals</h2>}
        {!m.library.length ? <div className="dl-empty">None yet.</div> : m.library.map((d) => <Item key={d.revisionId} memo={d.category === 'Memo'} title={d.title} sub={`${d.category ? `${d.category} · ` : ''}${d.rev} · ${count(d.pages, 'page')}`} onOpen={() => setOpen(d.revisionId)} />)}
      </div>
      {m.signed.length > 0 && (
        <div className="card dl-card">
          <h2 className="dl-card-head">Signed</h2>
          {m.signed.map((d) => <Item key={d.revisionId} memo={d.category === 'Memo'} disabled={!d.canOpen} title={d.title} sub={d.rev} end={<span className="dl-when ok-text small">✓ {fmtShort(d.signedAt)}</span>} onOpen={() => setOpen(d.revisionId)} />)}
        </div>
      )}
      {open != null && <Reader key={open} api={api} revisionId={open} onClose={() => { setOpen(null); mine.reload(); }} onOpen={(r) => setOpen(r)} />}
    </>
  );
}

// ---------- in a person's binder ----------

interface BinderReading {
  userId: number | null; notCurrent: string[];
  toSign: Mine['toSign'];
  signed: (Mine['signed'][number] & { seconds: number; pagesSeen: number; dueOn: string; daysLate: number })[];
  library: Mine['library'];
}
export function BinderReadingSection({ pilotId }: { pilotId: number }) {
  const r = useLoad(() => api.get<BinderReading>(`/pilots/${pilotId}/reading`), [pilotId]);
  if (!r.data) return <Loading error={r.error} />;
  const d = r.data;
  if (!d.userId) return <div className="card muted">No sign-in for this person, so no required reading.</div>;
  return (
    <div className="col">
      {d.notCurrent.length > 0 && <div className="flash err"><span><b>Not current:</b> {d.notCurrent.join(', ')} not signed.</span></div>}
      <div className="card dl-card">
        <h2 className="dl-card-head">To sign</h2>
        {!d.toSign.length ? <div className="dl-empty">Nothing to sign.</div> : d.toSign.map((x) => <Item key={x.revisionId} memo={x.category === 'Memo'} title={x.title} sub={`${x.rev} · ${x.seen ? `${x.seen} of ${count(x.pages, 'page')} read` : 'Not opened'}`} end={<DueBadge d={x} />} onOpen={() => navigate(`/reading/${x.docId}`)} />)}
      </div>
      <div className="card dl-card">
        <h2 className="dl-card-head">Signed</h2>
        {!d.signed.length ? <div className="dl-empty">Nothing signed yet.</div> : d.signed.map((x) => <Item key={x.revisionId} memo={x.category === 'Memo'} title={x.title} sub={`${x.rev} · ${count(x.pages, 'page')} in ${minutes(x.seconds)}`} end={<span className="dl-when small"><span className="ok-text">✓ {fmtShort(x.signedAt)}</span>{x.daysLate > 0 && <span className="muted"> · {count(x.daysLate, 'day')} late</span>}</span>} onOpen={() => navigate(`/reading/${x.docId}`)} />)}
      </div>
      {d.library.length > 0 && (
        <div className="card dl-card">
          <h2 className="dl-card-head">Memos and manuals</h2>
          {d.library.map((x) => <Item key={x.revisionId} memo={x.category === 'Memo'} title={x.title} sub={`${x.rev} · ${count(x.pages, 'page')}`} onOpen={() => navigate(`/documents/${x.docId}`)} />)}
        </div>
      )}
    </div>
  );
}
