// Required reading (what people must read and sign, and who is late) and Memos and manuals (nothing to sign).
import { useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { Loading, fmtShort, fmtDay, useLoad } from '../ui';
import { Reader } from '../reading/Reader';
import { CATEGORIES, DocIcon, RemindButton, SHELF, audienceNames, count, daysFrom, docDepartments, docPath, initials, shortList, useAudienceNames, type Category, type DocRow, type LateRow, type ListResp } from './readingShared';

const typeOf = (d: DocRow): Category => d.category ?? 'Other';

export function ReadingList({ canManage, library }: { canManage: boolean; library: boolean }) {
  const list = useLoad(() => api.get<ListResp>('/reading'));
  const names = useAudienceNames();
  const [picked, setView] = useState('all');
  const [type, setType] = useState('');
  const [dept, setDept] = useState(0);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  if (!list.data) return <Loading error={list.error} />;
  const all = list.data.docs.filter((d) => (d.kind === 'reference') === library);
  const late = library ? [] : list.data.late;
  const live = all.filter((d) => d.status !== 'archived');
  const drafts = live.filter((d) => d.status === 'draft' || d.draft);
  const archived = all.filter((d) => d.status === 'archived');
  // Memos and manuals: a tab for each kind there is. Required reading: the documents, and the people who are late.
  const shelves = CATEGORIES.filter((c) => live.some((d) => typeOf(d) === c));
  const tabs: { key: string; label: string; n?: number; bad?: boolean }[] = [
    { key: 'all', label: library ? 'All' : 'Documents', n: live.length },
    ...(library && shelves.length > 1 ? shelves.map((c) => ({ key: c, label: SHELF[c], n: live.filter((d) => typeOf(d) === c).length })) : []),
    ...(late.length ? [{ key: 'late', label: 'Late', n: new Set(late.map((l) => l.userId)).size, bad: true }] : []),
    ...(canManage && drafts.length ? [{ key: 'draft', label: 'Drafts', n: drafts.length }] : []),
    ...(archived.length ? [{ key: 'archived', label: 'Archived', n: archived.length }] : []),
  ];
  const view = tabs.some((t) => t.key === picked) ? picked : 'all';
  const inView = view === 'draft' ? drafts : view === 'archived' ? archived : view === 'all' ? live : live.filter((d) => typeOf(d) === view);
  const types = library ? [] : CATEGORIES.filter((c) => inView.some((d) => typeOf(d) === c));
  const usedDepts = names.depts.filter((x) => inView.some((d) => docDepartments(d.audience, names.depts).includes(x.id)));
  const shown = inView.filter((d) => (!type || !types.includes(type as Category) || typeOf(d) === type)
    && (!usedDepts.some((x) => x.id === dept) || docDepartments(d.audience, names.depts).includes(dept))
    && (!q || d.title.toLowerCase().includes(q.trim().toLowerCase())));
  // Required reading: late first, then what is due next, then what everyone has signed.
  const rank = (d: DocRow) => (d.status !== 'published' ? 3 : d.overdue ? 0 : d.total > d.signed ? 1 : 2);
  const sorted = library ? [...shown].sort((a, b) => (b.publishedAt ?? '9').localeCompare(a.publishedAt ?? '9')) : [...shown].sort((a, b) => rank(a) - rank(b) || (a.nextDue ?? '9').localeCompare(b.nextDue ?? '9'));
  const groups: [string | null, DocRow[]][] = library && view === 'all' && shelves.length > 1 ? shelves.map((c): [string, DocRow[]] => [SHELF[c], sorted.filter((d) => typeOf(d) === c)]).filter(([, l]) => l.length) : [[null, sorted]];
  const row = (d: DocRow) => <Row key={d.id} d={d} library={library} who={shortList(audienceNames(d.audience, names.tags, names.depts))} onRead={d.current ? () => setOpen(d.current!.id) : undefined} />;

  return (
    <>
      <div className="row between">
        <h1>{library ? 'Memos and manuals' : 'Required reading'}</h1>
        {canManage && <button className="btn primary" onClick={() => navigate(library ? '/documents/new?kind=reference' : '/reading/new')}>Add document</button>}
      </div>
      {tabs.length > 1 && (
        <div className="tabs" role="tablist" aria-label="Show">
          {tabs.map((t) => <button key={t.key} role="tab" aria-selected={view === t.key} className={view === t.key ? 'on' : ''} onClick={() => setView(t.key)}>{t.label}<span className={`dl-n${t.bad ? ' bad' : ''}`}>{t.n}</span></button>)}
        </div>
      )}
      {view === 'late' ? <Late rows={late} canManage={canManage} onReminded={() => list.reload()} /> : (
        <div className="card dl-card">
          {all.length > 0 && (
            <div className="dl-filters">
              <input type="search" className="dl-search" placeholder="Search" aria-label="Search documents" value={q} onChange={(e) => setQ(e.target.value)} />
              {types.length > 1 && <select aria-label="Type" value={type} onChange={(e) => setType(e.target.value)}><option value="">All types</option>{types.map((c) => <option key={c} value={c}>{SHELF[c]}</option>)}</select>}
              {usedDepts.length > 0 && <select aria-label="Department" value={dept} onChange={(e) => setDept(Number(e.target.value))}><option value={0}>All departments</option>{usedDepts.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}
            </div>
          )}
          {!sorted.length ? (
            <div className="dl-empty">{all.length ? 'No documents match.' : library ? 'No memos or manuals yet.' : 'No required reading yet.'}</div>
          ) : (
            <div className={`dl-list${library ? ' lib' : ''}`} key={view}>
              <div className="dl-row dl-head" aria-hidden="true"><span /><span>Document</span><span>For</span>{library ? <><span>Published</span><span>Opened by</span></> : <><span>Due</span><span>Signed</span></>}<span /></div>
              {groups.map(([g, l]) => g ? <section key={g} aria-label={g}><h2 className="dl-shelf">{g}</h2>{l.map(row)}</section> : l.map(row))}
            </div>
          )}
        </div>
      )}
      {open != null && <Reader api={api} revisionId={open} onClose={() => { setOpen(null); list.reload(); }} />}
    </>
  );
}

function Row({ d, library, who, onRead }: { d: DocRow; library: boolean; who: string; onRead?: () => void }) {
  const rev = d.current ?? d.draft;
  const off = d.status !== 'published';
  const done = d.total > 0 && d.signed === d.total;
  const soon = d.nextDue && daysFrom(d.nextDue) <= 7;
  return (
    <div className="dl-row">
      <DocIcon category={d.category} memo={d.category === 'Memo' || !!rev?.memo} />
      <div className="dl-main">
        <button className="dl-open" onClick={() => navigate(docPath(d.id, d.kind))}>{d.title}</button>
        <div className="small muted">{library ? '' : `${typeOf(d)} · `}{rev ? `${rev.rev} · ${count(rev.pages, 'page')}` : ''}{d.draft && d.current ? ` · ${d.draft.rev} in draft` : ''}</div>
      </div>
      <span className="dl-who small">{who}</span>
      {off ? <span className="dl-date"><span className="badge b-na">{d.status === 'draft' ? 'Draft' : 'Archived'}</span></span>
        : library ? <span className="dl-date small">{fmtDay(d.publishedAt)}</span>
        : <span className="dl-date">{d.overdue ? <span className="badge b-expired">{d.overdue} late</span> : done ? <span className="badge b-current">All signed</span> : d.nextDue ? <span className={soon ? 'badge b-due30' : 'small'}>{fmtShort(d.nextDue)}</span> : <span className="small muted">Nobody asked</span>}</span>}
      {library ? <span className="dl-signed small">{off ? '' : `${d.opened ?? 0} of ${d.audienceCount ?? 0}`}</span> : (
        <span className="dl-signed">{d.total > 0 && !off && <>
          <span className="progress-bar" aria-hidden="true"><i className="p-done" style={{ width: `${(100 * d.signed) / d.total}%` }} /></span>
          <span className="small num">{d.signed} of {d.total}</span>
        </>}</span>
      )}
      {library && onRead ? <button className="btn small dl-read" onClick={onRead} aria-label={`Read ${d.title}`}>Read</button> : <span className="chev" aria-hidden="true">›</span>}
    </div>
  );
}

/** Everyone past their due date, a person at a time, with what they owe. */
function Late({ rows, canManage, onReminded }: { rows: LateRow[]; canManage: boolean; onReminded: () => void }) {
  const people = [...new Set(rows.map((r) => r.userId))].map((id) => rows.filter((r) => r.userId === id));
  return (
    <div className="card dl-card dl-late">
      {people.map((mine) => (
        <section key={mine[0].userId} className="dl-late-person" aria-label={mine[0].name}>
          <span className="avatar" aria-hidden="true">{initials(mine[0].name)}</span>
          <div className="grow">
            <div className="dl-late-name"><b>{mine[0].name}</b>{mine.some((r) => r.notCurrent) && <span className="badge b-expired">Not current</span>}</div>
            {mine.map((r) => (
              <div key={r.docId} className="dl-late-doc">
                <div className="dl-main">
                  <button className="btn link" onClick={() => navigate(`/reading/${r.docId}`)}>{r.title}</button>
                  <div className="small muted">{r.pagesSeen ? `${r.pagesSeen} of ${count(r.pages, 'page')} read` : 'Not opened'}{r.remindedAt ? ` · last reminded ${fmtShort(r.remindedAt)}` : ''}</div>
                </div>
                <span className="dl-late-days">{count(r.daysLate, 'day')} late</span>
                {canManage && <RemindButton docId={r.docId} userId={r.userId} onSent={onReminded} />}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
