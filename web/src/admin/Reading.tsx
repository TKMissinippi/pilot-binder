// Required reading, for the office (server/src/routes/reading.ts): the documents people must read and sign, and
// reference manuals in their Library; publishing one; who has read and signed it, page by page; and the staff's
// own reading (My reading). Design: reviews/2026-12-12-required-reading.
import { useEffect, useMemo, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import type { TagInfo } from '../types';
import { jobTags, plural } from '../tags';
import { Flash, Loading, Modal, fmt, fmtDay, fmtTime, todayIso, useAction, useLoad } from '../ui';
import { Reader } from '../reading/Reader';

type Kind = 'sign' | 'reference';
interface Audience { kind: 'everyone' | 'roles' | 'tags' | 'departments'; roles: string[]; tags: number[]; departments?: number[] }
interface DeptInfo { id: number; name: string; people: number; jobs: { id: number; name: string }[] }
interface Depts { departments: DeptInfo[] }
/** The departments a document is for: the ones picked, or the departments of the jobs picked. */
function docDepartments(a: Audience, depts: DeptInfo[]): number[] {
  if (a.kind === 'departments') return a.departments ?? [];
  if (a.kind === 'tags') return depts.filter((d) => d.jobs.some((j) => a.tags.includes(j.id))).map((d) => d.id);
  return [];
}
interface MemoText { to: string; from: string; body: string }
interface Rev { id: number; rev: string; note: string | null; pages: number; resign: boolean; publishedAt: string | null; filename: string | null; memo: MemoText | null }
interface DocSettings { id: number; title: string; kind: Kind; audience: Audience; dueDays: number; remindBefore: number[]; remindEvery: number | null; tellChief: boolean; notCurrent: boolean; status: 'draft' | 'published' | 'archived'; category: Category | null }
interface DocRow extends DocSettings { current: Rev | null; draft: Rev | null; publishedAt: string | null; signed: number; total: number; reading: number; overdue: number; nextDue: string | null; opened: number | null; audienceCount: number | null }
interface ListResp { docs: DocRow[]; totals: { overdue: number; onTime: number; signed30: number; manuals: number } }
type State = 'signed' | 'reading' | 'not_opened' | 'overdue' | 'withdrawn';
interface PersonRow { userId: number; name: string; assignedAt: string; dueOn: string; firstOpened: string | null; pagesSeen: number; pages: number; seconds: number; signedAt: string | null; rev: string; state: State; quick: boolean; daysLate: number }
interface DocDetail extends DocSettings { current: Rev | null; draft: Rev | null; revisions: (Rev & { signed: number })[]; people: PersonRow[]; readers: { userId: number; name: string; pagesSeen: number; seconds: number; firstOpened: string; lastAt: string }[] }

const ROLES: [string, string][] = [['pilot', 'Pilots'], ['training_captain', 'Training captains'], ['chief_pilot', 'Chief pilot'], ['admin', 'Admins']];
const STATE_LABEL: Record<State, string> = { signed: 'Signed', reading: 'Reading', not_opened: 'Not opened', overdue: 'Overdue', withdrawn: 'No longer asked' };
const STATE_CLASS: Record<State, string> = { signed: 'b-current', reading: 'b-pending', not_opened: 'b-na', overdue: 'b-expired', withdrawn: 'b-na' };
export const minutes = (s: number) => (s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);
const daysFrom = (d: string) => Math.round((Date.parse(`${d}T12:00:00`) - Date.now()) / 86_400_000);

function audienceText(a: Audience, tags: TagInfo[] | null, depts?: DeptInfo[] | null) {
  if (a.kind === 'everyone') return ['Everyone'];
  if (a.kind === 'departments') return (a.departments ?? []).map((id) => depts?.find((d) => d.id === id)?.name ?? '…');
  if (a.kind === 'roles') return a.roles.map((r) => ROLES.find((x) => x[0] === r)?.[1] ?? r);
  return a.tags.map((id) => tags?.find((t) => t.id === id)?.name ?? '…');
}

/** `library`: the reference side (Memos and manuals, opened from the staff portal): nothing to sign, so not a training
 *  record. Without it: Required reading, what people must read and sign, which is one. */
export function ReadingPage({ me, path, library = false }: { me: Me; path: string; library?: boolean }) {
  const canManage = me.roles.includes('admin') || me.roles.includes('chief_pilot');
  const parts = path.split('?')[0].split('/').filter(Boolean); // ['reading', id?, sub?]
  if (parts[1] === 'new') return canManage ? <DocForm me={me} /> : null;
  const id = Number(parts[1]);
  if (id && parts[2] === 'edit') return canManage ? <DocForm me={me} id={id} /> : null;
  if (id && parts[2] === 'revision') return canManage ? <DocForm me={me} id={id} revision /> : null;
  if (id) return <DocTrail id={id} canManage={canManage} me={me} />;
  return <ReadingList canManage={canManage} library={library} />;
}

/** The list a document is in: signed ones are Required reading, the rest Memos and manuals. */
const home = (k: Kind) => (k === 'reference' ? { to: '/documents', label: 'Memos and manuals' } : { to: '/reading', label: 'Required reading' });

const CATEGORIES = ['Manual', 'SOP', 'Bulletin', 'Memo', 'Policy', 'Other'] as const;
type Category = (typeof CATEGORIES)[number];

/** A small picture for each kind of document, so the library reads at a glance. */
function DocIcon({ memo, category }: { memo: boolean; category: string | null }) {
  return (
    <span className={`dl-icon c-${(category ?? 'Other').toLowerCase()}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {memo ? <><path d="M4 5h16v14H4z" /><path d="M8 9h8M8 12.5h8M8 16h5" /></> : <><path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z" /><path d="M14 3v5h5" /><path d="M8.5 13h7M8.5 16.5h5" /></>}
      </svg>
    </span>
  );
}

type View = 'all' | 'overdue' | 'draft' | 'archived';
function ReadingList({ canManage, library }: { canManage: boolean; library: boolean }) {
  const list = useLoad(() => api.get<ListResp>('/reading'));
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const depts = useLoad(() => api.get<Depts>('/departments'));
  const [view, setView] = useState<View>('all');
  const [cat, setCat] = useState<Category | ''>('');
  const [dept, setDept] = useState<number | null>(null);
  const [q, setQ] = useState('');
  if (!list.data) return <Loading error={list.error} />;
  const all = list.data.docs.filter((d) => (d.kind === 'reference') === library);
  const is: Record<View, (d: DocRow) => boolean> = {
    all: (d) => d.status !== 'archived',
    overdue: (d) => d.overdue > 0,
    draft: (d) => d.status === 'draft' || !!d.draft,
    archived: (d) => d.status === 'archived',
  };
  const inView = all.filter(is[view]);
  const allDepts = depts.data?.departments ?? [];
  const deptsOf = (d: DocRow) => docDepartments(d.audience, allDepts);
  const usedDepts = allDepts.filter((x) => inView.some((d) => deptsOf(d).includes(x.id)));
  const shown = inView.filter((d) => (!cat || (d.category ?? 'Other') === cat) && (dept == null || deptsOf(d).includes(dept)) && (!q || d.title.toLowerCase().includes(q.toLowerCase())));
  const t = list.data.totals;
  const tile = (k: View, n: number, label: string, tone = '') => (
    <button key={k} className={`dl-tile ${tone} ${view === k ? 'on' : ''}`} aria-pressed={view === k} onClick={() => { setView(k); setCat(''); setDept(null); }}>
      <b>{n}</b><span>{label}</span>
    </button>
  );
  const cats = CATEGORIES.filter((c) => inView.some((d) => (d.category ?? 'Other') === c));
  return (
    <>
      <div className="row between">
        <h1>{library ? 'Memos and manuals' : 'Required reading'}</h1>
        {canManage && <button className="btn primary" onClick={() => navigate(library ? '/reading/new?kind=reference' : '/reading/new')}>+ Add document</button>}
      </div>
      <div className="dl-tiles">
        {tile('all', all.filter(is.all).length, 'All documents')}
        {!library && tile('overdue', t.overdue, t.overdue === 1 ? 'Person overdue' : 'People overdue', t.overdue ? 'bad' : '')}
        {canManage && all.some(is.draft) && tile('draft', all.filter(is.draft).length, 'Drafts')}
      </div>
      <div className="card col">
        <div className="row between">
          <div className="chips">
            <button className={`chip ${!cat ? 'on' : ''}`} onClick={() => setCat('')}>All types</button>
            {cats.map((c) => <button key={c} className={`chip ${cat === c ? 'on' : ''}`} aria-pressed={cat === c} onClick={() => setCat(cat === c ? '' : c)}>{c} <span className="muted">{inView.filter((d) => (d.category ?? 'Other') === c).length}</span></button>)}
          </div>
          <div className="field" style={{ minWidth: 240 }}><input placeholder="Search documents" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search documents" /></div>
        </div>
        {usedDepts.length > 0 && (
          <div className="chips" role="group" aria-label="Department">
            <button className={`chip ${dept == null ? 'on' : ''}`} aria-pressed={dept == null} onClick={() => setDept(null)}>All departments</button>
            {usedDepts.map((x) => <button key={x.id} className={`chip ${dept === x.id ? 'on' : ''}`} aria-pressed={dept === x.id} onClick={() => setDept(dept === x.id ? null : x.id)}>{x.name} <span className="muted">{inView.filter((d) => deptsOf(d).includes(x.id)).length}</span></button>)}
          </div>
        )}
        {!shown.length ? <div className="muted">{all.length ? 'Nothing here.' : canManage ? library ? 'No memos or manuals yet. Add a document or write a memo.' : 'Nothing to read and sign yet. Add a document or write a memo.' : 'Nothing here yet.'}</div> : (
          <div className="dl-list">
            {shown.map((d) => {
              const rev = d.current ?? d.draft;
              const pct = (n: number) => `${d.total ? (100 * n) / d.total : 0}%`;
              return (
                <div key={d.id} className="dl-row click" role="button" tabIndex={0} onClick={() => navigate(`/reading/${d.id}`)} onKeyDown={(e) => { if (e.key === 'Enter') navigate(`/reading/${d.id}`); }}>
                  <DocIcon memo={!!rev?.memo} category={d.category} />
                  <div className="dl-main">
                    <b>{d.title}</b>
                    <div className="small muted">{d.category ?? 'Other'}{rev ? ` · ${rev.rev} · ${rev.pages} page${rev.pages === 1 ? '' : 's'}` : ''}{d.publishedAt ? ` · ${fmtDay(d.publishedAt)}` : ''} · {audienceText(d.audience, tags.data, allDepts).join(', ')}</div>
                  </div>
                  <div className="dl-state">
                    {d.status === 'archived' ? <span className="badge b-na">Archived</span>
                      : d.status === 'draft' ? <span className="badge b-na">Draft</span>
                      : d.kind === 'reference' ? (
                        <>
                          <span className="small muted">Opened by {d.opened ?? 0} of {d.audienceCount ?? 0}</span>
                          {canManage && <button className="btn small" onClick={(e) => { e.stopPropagation(); navigate(`/reading/${d.id}/edit?require=1`); }}>Make required</button>}
                        </>
                      ) : (
                        <>
                          <div className="dl-progress">
                            <div className="progress-bar" style={{ height: 8 }}><i className="p-done" style={{ width: pct(d.signed) }} />{d.reading > 0 && <i className="p-wait" style={{ width: pct(d.reading) }} />}</div>
                            <div className="small"><b>{d.signed} of {d.total}</b> signed</div>
                          </div>
                          {statusBadge(d)}
                        </>
                      )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {all.some(is.archived) && view !== 'archived' && <button className="btn link small" style={{ alignSelf: 'flex-start' }} onClick={() => setView('archived')}>Archived ({all.filter(is.archived).length})</button>}
      </div>
    </>
  );
}

function statusBadge(d: DocRow) {
  if (d.status === 'archived') return <span className="badge b-na">Archived</span>;
  if (d.status === 'draft') return <span className="badge b-na">Draft</span>;
  if (d.kind === 'reference') return <span className="badge b-pending">Nothing to sign</span>;
  if (d.overdue) return <span className="badge b-expired">{d.overdue} overdue</span>;
  if (d.total && d.signed === d.total) return <span className="badge b-current">Complete</span>;
  if (d.nextDue && daysFrom(d.nextDue) <= 7) return <span className="badge b-due30">Due {fmt(d.nextDue)}</span>;
  return <span className="badge b-on_file">{d.nextDue ? `Due ${fmt(d.nextDue)}` : 'On time'}</span>;
}

// ---------- publishing ----------

type Upload = { file: string; pages: number; filename: string; size: number; existing: { id: number; title: string; rev: string } | null };

/** The memo's body as the PDF will set it (server/src/lib/memo.ts): "# " heading, "- " bullet, **bold**, blank line = new paragraph. */
function memoBlocks(body: string) {
  const out: { kind: 'p' | 'h' | 'li'; text: string }[] = [];
  let para: string[] = [];
  const flush = () => { if (para.length) out.push({ kind: 'p', text: para.join(' ') }); para = []; };
  for (const raw of body.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const h = /^#{1,3}\s+(.*)$/.exec(line); const li = /^[-*•]\s+(.*)$/.exec(line);
    if (h) { flush(); out.push({ kind: 'h', text: h[1] }); } else if (li) { flush(); out.push({ kind: 'li', text: li[1] }); } else para.push(line);
  }
  flush();
  return out;
}
const boldRuns = (t: string) => { const parts = t.split('**'); return parts.length % 2 ? parts.map((p, i) => (i % 2 ? <b key={i}>{p}</b> : p)) : t; };

function MemoPaper({ title, rev, memo }: { title: string; rev: string; memo: MemoText }) {
  const blocks = memoBlocks(memo.body);
  return (
    <div className="memo-paper" aria-label="How the memo will look">
      <div className="memo-head"><img src="/missinippi-logo.png" alt="" /><span>MEMO</span></div>
      <dl>
        {memo.to && <><dt>To</dt><dd>{memo.to}</dd></>}
        {memo.from && <><dt>From</dt><dd>{memo.from}</dd></>}
        <dt>Date</dt><dd>{fmt(todayIso())}</dd>
        <dt>Subject</dt><dd><b>{title || 'Subject'}</b></dd>
        <dt>Revision</dt><dd>{rev}</dd>
      </dl>
      <div className="memo-body">
        {!blocks.length ? <p className="muted">Start typing and the memo appears here.</p> : blocks.map((b, i) => b.kind === 'h' ? <h4 key={i}>{boldRuns(b.text)}</h4> : b.kind === 'li' ? <p key={i} className="li">{boldRuns(b.text)}</p> : <p key={i}>{boldRuns(b.text)}</p>)}
      </div>
    </div>
  );
}

function DocForm({ me, id, revision }: { me: Me; id?: number; revision?: boolean }) {
  const existing = useLoad(() => (id ? api.get<DocDetail>(`/reading/${id}`) : Promise.resolve(null)), [id]);
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const depts = useLoad(() => api.get<Depts>('/departments'));
  const [byJob, setByJob] = useState<boolean | null>(null); // By job or By tag, when the audience is tags
  const requireIt = !!id && !revision && new URLSearchParams(location.search).get('require') === '1';
  const [s, setS] = useState<Omit<DocSettings, 'id' | 'status'>>({ title: '', kind: new URLSearchParams(location.search).get('kind') === 'reference' ? 'reference' : 'sign', audience: { kind: 'everyone', roles: [], tags: [] }, dueDays: 14, remindBefore: [7, 2], remindEvery: 3, tellChief: true, notCurrent: true, category: null });
  const [source, setSource] = useState<'pdf' | 'memo' | null>(null);
  const [memo, setMemo] = useState<MemoText>({ to: '', from: me.name, body: '' });
  const [file, setFile] = useState<Upload | null>(null);
  const [rev, setRev] = useState('Rev 1');
  const [note, setNote] = useState('');
  const [showNote, setShowNote] = useState(false);
  const [resign, setResign] = useState(true);
  const [who, setWho] = useState<{ count: number; names: string[] } | null>(null);
  const [showWho, setShowWho] = useState(false);
  const up = useAction();
  const save = useAction();
  const editing = !!id && !revision;
  const d = existing.data;

  useEffect(() => {
    if (!d) return;
    setS({ title: d.title, kind: requireIt ? 'sign' : d.kind, audience: d.audience, dueDays: d.dueDays, remindBefore: d.remindBefore, remindEvery: d.remindEvery, tellChief: d.tellChief, notCurrent: requireIt ? true : d.notCurrent, category: d.category });
    const last = d.current?.rev ?? d.draft?.rev ?? 'Rev 0';
    const n = /(\d+)\s*$/.exec(last);
    if (revision) {
      setRev(n ? last.replace(/(\d+)\s*$/, String(Number(n[1]) + 1)) : `${last} (new)`);
      const m = (d.current ?? d.draft)?.memo;
      if (m) { setSource('memo'); setMemo({ ...m, from: m.from || me.name }); } else setSource('pdf');
    }
  }, [d, revision, requireIt, me.name]);
  useEffect(() => {
    const a = s.audience;
    if ((a.kind === 'roles' && !a.roles.length) || (a.kind === 'tags' && !a.tags.length)) { setWho({ count: 0, names: [] }); return; }
    const t = setTimeout(() => api.post<{ count: number; names: string[] }>('/reading/audience', a).then(setWho, () => setWho(null)), 200);
    return () => clearTimeout(t);
  }, [s.audience]);

  async function pick(f: File | undefined) {
    if (!f) return;
    const r = await up.run(() => { const fd = new FormData(); fd.append('file', f); return api.upload<Upload>('/reading/upload', fd); });
    if (r) { setFile(r); if (!s.title && !id) setS((x) => ({ ...x, title: f.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ') })); }
  }
  // The same PDF already in the library under another document: open that one instead of keeping two.
  const duplicate = file?.existing && file.existing.id !== id ? file.existing : null;
  const sameAsOut = !!file?.existing && file.existing.id === id && revision;
  async function submit(publish: boolean) {
    const settings = { ...s, remindEvery: s.remindEvery || null };
    const r = await save.run(async () => {
      if (editing) { await api.patch(`/reading/${id}`, settings); return { id: id! }; }
      let f = file?.file;
      let m: MemoText | null = null;
      if (source === 'memo') {
        if (!memo.body.trim()) throw new Error('Write the memo first.');
        const made = await api.post<Upload>('/reading/memo', { title: revision ? d!.title : s.title, rev, ...memo });
        f = made.file; m = memo;
      }
      if (!f) throw new Error(revision ? 'Choose the PDF of the new revision.' : 'Choose the PDF first.');
      if (revision) return api.post<{ id: number }>(`/reading/${id}/revision`, { file: f, memo: m, rev, note: note || null, resign, publish });
      return api.post<{ id: number }>('/reading', { ...settings, category: settings.category ?? (source === 'memo' ? 'Memo' : null), revision: { file: f, memo: m, rev, note: note || null }, publish });
    });
    if (r) navigate(`/reading/${r.id}`);
  }
  if (id && !d) return <Loading error={existing.error} />;

  const sign = s.kind === 'sign';
  const pages = file?.pages ?? d?.current?.pages ?? 0;
  const dueDate = (() => { const t = new Date(`${todayIso()}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + s.dueDays); return fmt(t.toISOString().slice(0, 10)); })();
  const count = who?.count ?? 0;
  const setAud = (a: Partial<Audience>) => setS({ ...s, audience: { ...s.audience, ...a } });
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  // By job is a tag audience made only of jobs (Medic, Mechanic...); By tag offers every other tag.
  const deptList = depts.data?.departments ?? [];
  const jobs = jobTags(tags.data ?? []);
  const jobIds = new Set(jobs.map((j) => j.id));
  const jobMode = s.audience.kind === 'tags' && (byJob ?? (jobs.length > 0 && s.audience.tags.length > 0 && s.audience.tags.every((t) => jobIds.has(t))));
  const cats = [...new Set((tags.data ?? []).filter((t) => !jobIds.has(t.id)).map((t) => t.category ?? 'Other'))];
  const mode = s.audience.kind === 'tags' ? (jobMode ? 'jobs' : 'tags') : s.audience.kind;
  const signedBefore = d?.revisions?.[0]?.signed ?? 0;
  const title = requireIt ? 'Make it required reading' : editing ? `${d!.title}: settings` : revision ? `${d!.title}: new revision` : 'Add a document';
  const ready = editing || (source === 'memo' ? !!memo.body.trim() : !!file && !duplicate && !sameAsOut);
  const titled = revision || editing || !!s.title.trim();
  let step = 0;
  const n = () => ++step;

  return (
    <>
      <div>
        <button className="btn link" onClick={() => navigate(id ? `/reading/${id}` : home(s.kind).to)}>‹ {id ? d!.title : home(s.kind).label}</button>
        <h1 style={{ marginTop: 8 }}>{title}</h1>
        {revision && d?.current && <div className="muted">{d.current.rev} is out now{d.kind === 'sign' ? `, signed by ${signedBefore}` : ''}. Nothing changes for readers until you publish.</div>}
      </div>
      <div className="rd-form">
        <div className="col">
          {!editing && (
            <section className="card col">
              <h2><span className="step-n">{n()}</span> {revision ? 'The new revision' : 'What are you adding?'}</h2>
              {!revision && (
                <div className="grid2">
                  <button type="button" className={`dl-kind ${source === 'pdf' ? 'on' : ''}`} aria-pressed={source === 'pdf'} onClick={() => setSource('pdf')}>
                    <DocIcon memo={false} category="Manual" /><span><b>Upload a PDF</b><span className="small muted">A manual, SOP, bulletin or form</span></span>
                  </button>
                  <button type="button" className={`dl-kind ${source === 'memo' ? 'on' : ''}`} aria-pressed={source === 'memo'} onClick={() => { setSource('memo'); setS((x) => ({ ...x, category: x.category ?? 'Memo' })); }}>
                    <DocIcon memo category="Memo" /><span><b>Write a memo</b><span className="small muted">Type it here; it goes out on the letterhead</span></span>
                  </button>
                </div>
              )}
              {source === 'pdf' && (
                <>
                  <label className="rd-drop">
                    <input type="file" accept="application/pdf,.pdf" onChange={(e) => void pick(e.target.files?.[0])} style={{ display: 'none' }} />
                    {file ? <span><b>{file.filename}</b> <span className="muted small">· {file.pages} pages · {file.size < 1048576 ? `${Math.max(1, Math.round(file.size / 1024))} KB` : `${(file.size / 1048576).toFixed(1)} MB`}</span></span>
                      : <span>{up.busy ? 'Checking the file…' : <><b>Choose the PDF</b> <span className="muted small">(up to 40 MB)</span></>}</span>}
                    <span className="btn small">{file ? 'Choose another' : 'Choose file'}</span>
                  </label>
                  {up.err && <div className="flash err">{up.err}</div>}
                  {duplicate && <div className="flash warn" data-testid="duplicate"><span>This PDF is already in the library: <b>{duplicate.title}</b> ({duplicate.rev}). It is kept once.</span><button className="btn small primary" onClick={() => navigate(`/reading/${duplicate.id}`)}>Open it</button></div>}
                  {sameAsOut && <div className="flash warn"><span>That is the file already out. Choose the new revision's PDF.</span></div>}
                </>
              )}
              {source === 'memo' && (
                <div className="memo-edit">
                  <div className="col">
                    {!revision && <label className="field"><span>Subject</span><input value={s.title} onChange={(e) => setS({ ...s, title: e.target.value })} placeholder="Hangar access over the holidays" /></label>}
                    <div className="row">
                      <label className="field grow"><span>To</span><input value={memo.to} onChange={(e) => setMemo({ ...memo, to: e.target.value })} placeholder="All flight crew" /></label>
                      <label className="field grow"><span>From</span><input value={memo.from} onChange={(e) => setMemo({ ...memo, from: e.target.value })} /></label>
                    </div>
                    <label className="field"><span>Memo</span><textarea className="memo-text" value={memo.body} onChange={(e) => setMemo({ ...memo, body: e.target.value })} placeholder={'Write the memo.\n\n# A heading\n- A bullet point\n**Bold words**'} /></label>
                    <div className="tiny muted"><code># </code> heading · <code>- </code> bullet · <code>**bold**</code></div>
                  </div>
                  <MemoPaper title={revision ? d!.title : s.title} rev={rev} memo={memo} />
                </div>
              )}
              {source && (
                <>
                  <div className="row" style={{ alignItems: 'flex-end' }}>
                    {!revision && source === 'pdf' && <label className="field grow"><span>Title</span><input value={s.title} onChange={(e) => setS({ ...s, title: e.target.value })} placeholder="Ops Bulletin 2026-14: Winter de-icing procedures" /></label>}
                    <label className="field" style={{ width: 140 }}><span>Revision</span><input value={rev} onChange={(e) => setRev(e.target.value)} /></label>
                  </div>
                  {!revision && (
                    <div className="dl-line"><span className="dl-label">Type</span>
                      <div className="chips">{CATEGORIES.map((c) => <button key={c} type="button" className={`chip ${s.category === c ? 'on' : ''}`} aria-pressed={s.category === c} onClick={() => setS({ ...s, category: s.category === c ? null : c })}>{c}</button>)}</div>
                    </div>
                  )}
                  {revision || showNote || note ? <label className="field"><span>What changed <span className="hint">(readers see this first)</span></span><textarea value={note} onChange={(e) => setNote(e.target.value)} style={{ minHeight: 56 }} placeholder={revision ? 'Section 4.6 rewritten. New fuel reserve table in 5.2.' : ''} /></label>
                    : <button className="btn link small" style={{ alignSelf: 'flex-start' }} onClick={() => setShowNote(true)}>+ Add a note for readers</button>}
                  {revision && d?.kind === 'sign' && (
                    <label className="check rd-warnbox"><input type="checkbox" checked={resign} onChange={(e) => setResign(e.target.checked)} />
                      <span><b>Ask everyone to sign again</b><br /><span className="small">Off: signatures on {d.current?.rev ?? 'the last revision'} stay good (for a typo fix).</span></span></label>
                  )}
                </>
              )}
            </section>
          )}
          {!revision && (editing || source) && (
            <section className="card col">
              <h2><span className="step-n">{n()}</span> Do people need to read and sign it?</h2>
              <div className="grid2">
                <Choice on={sign} onClick={() => setS({ ...s, kind: 'sign' })} title="Yes, required reading" text="Each person views every page, then signs. You see who has." />
                <Choice on={!sign} onClick={() => setS({ ...s, kind: 'reference' })} title="No, just to read" text="In Memos and manuals, to open any time. Nothing to sign." />
              </div>
            </section>
          )}
          {!revision && (editing || source) && (
            <section className="card col">
              <h2><span className="step-n">{n()}</span> {sign ? 'Who must read it' : 'Who can see it'}</h2>
              <div className="seg">
                {(['everyone', ...(deptList.length ? ['departments'] as const : []), ...(jobs.length ? ['jobs'] as const : []), 'roles', 'tags'] as const).map((k) => <button key={k} className={mode === k ? 'on' : ''} aria-pressed={mode === k}
                  onClick={() => { if (k === 'jobs' || k === 'tags') { setByJob(k === 'jobs'); setAud({ kind: 'tags', tags: s.audience.tags.filter((t) => jobIds.has(t) === (k === 'jobs')) }); } else setAud({ kind: k }); }}>
                  {k === 'everyone' ? 'Everyone' : k === 'departments' ? 'By department' : k === 'jobs' ? 'By job' : k === 'roles' ? 'By role' : 'By tag'}</button>)}
              </div>
              {s.audience.kind === 'roles' && <div className="chips">{ROLES.map(([r, l]) => <button key={r} className={`chip ${s.audience.roles.includes(r) ? 'on' : ''}`} aria-pressed={s.audience.roles.includes(r)} onClick={() => setAud({ roles: toggle(s.audience.roles, r) })}>{l}</button>)}</div>}
              {mode === 'departments' && <div className="chips" role="group" aria-label="Departments">{deptList.map((x) => { const on = (s.audience.departments ?? []).includes(x.id); return <button key={x.id} className={`chip ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => setAud({ departments: toggle(s.audience.departments ?? [], x.id) })}>{x.name} <span className="muted">{x.people}</span></button>; })}</div>}
              {mode === 'jobs' && <div className="chips" role="group" aria-label="Jobs">{jobs.map((t) => <button key={t.id} className={`chip ${s.audience.tags.includes(t.id) ? 'on' : ''}`} aria-pressed={s.audience.tags.includes(t.id)} onClick={() => setAud({ tags: toggle(s.audience.tags, t.id) })}>{plural(t.name)}</button>)}</div>}
              {mode === 'tags' && (tags.data ? cats.map((c) => (
                <div key={c} className="dl-line"><span className="dl-label">{c}</span>
                  <div className="chips">{tags.data!.filter((t) => !jobIds.has(t.id) && (t.category ?? 'Other') === c).map((t) => <button key={t.id} className={`chip ${s.audience.tags.includes(t.id) ? 'on' : ''}`} aria-pressed={s.audience.tags.includes(t.id)} onClick={() => setAud({ tags: toggle(s.audience.tags, t.id) })}>{t.name}</button>)}</div>
                </div>
              )) : <Loading error={tags.error} />)}
              <div className="small"><b>{count} {count === 1 ? 'person' : 'people'}</b> today, and anyone who joins later. {who && who.count > 0 && <button className="btn link small" onClick={() => setShowWho(!showWho)}>{showWho ? 'Hide' : 'Who?'}</button>}</div>
              {showWho && who && <div className="small muted">{who.names.join(', ')}</div>}
            </section>
          )}
          {!revision && sign && (editing || source) && (
            <section className="card col">
              <h2><span className="step-n">{n()}</span> By when</h2>
              <div className="dl-line"><span className="dl-label">Due</span>
                <div className="chips">{[7, 14, 30].map((x) => <button key={x} className={`chip ${s.dueDays === x ? 'on' : ''}`} aria-pressed={s.dueDays === x} onClick={() => setS({ ...s, dueDays: x })}>{x} days</button>)}
                  <span className="row" style={{ gap: 6 }}><input className="inline-input" type="number" min={1} max={365} value={s.dueDays} onChange={(e) => setS({ ...s, dueDays: Math.max(1, Number(e.target.value) || 1) })} style={{ width: 70 }} aria-label="Days to read it" /><span className="small muted">days after they get it · sent today, due {dueDate}</span></span>
                </div>
              </div>
              <div className="dl-line"><span className="dl-label">Remind</span>
                <div className="chips">{[7, 3, 2, 0].map((x) => <button key={x} className={`chip ${s.remindBefore.includes(x) ? 'on' : ''}`} aria-pressed={s.remindBefore.includes(x)} onClick={() => setS({ ...s, remindBefore: toggle(s.remindBefore, x) })}>{x ? `${x} days before` : 'On the day'}</button>)}</div>
              </div>
              <div className="dl-line"><span className="dl-label">If missed</span>
                <div className="chips">{[1, 3, 7].map((x) => <button key={x} className={`chip ${s.remindEvery === x ? 'on' : ''}`} aria-pressed={s.remindEvery === x} onClick={() => setS({ ...s, remindEvery: s.remindEvery === x ? null : x })}>Every {x === 1 ? 'day' : `${x} days`}</button>)}
                  <button className={`chip ${s.tellChief ? 'on' : ''}`} aria-pressed={s.tellChief} onClick={() => setS({ ...s, tellChief: !s.tellChief })}>Tell the chief pilot</button>
                </div>
              </div>
              <div className="dl-line"><span className="dl-label">Overdue</span>
                <div className="grid2 grow">
                  <Choice on={s.notCurrent} onClick={() => setS({ ...s, notCurrent: true })} title="Not current" text="Red in their binder until they sign." />
                  <Choice on={!s.notCurrent} onClick={() => setS({ ...s, notCurrent: false })} title="Only remind" text="Their binder stays as it is." />
                </div>
              </div>
            </section>
          )}
        </div>
        {(editing || revision || source) && <aside className="card col rd-summary">
          <h2>{editing ? 'When you save' : 'When you publish'}</h2>
          <ul className="rd-ticks">
            {editing && !requireIt && d?.status === 'published' && <li>The changes apply straight away. Anyone newly included is told today.</li>}
            {(requireIt || (!editing && !revision)) && <li><b>{count} {count === 1 ? 'person' : 'people'}</b> {sign ? 'are told today, on their phone and by email.' : 'see it in Memos and manuals.'}</li>}
            {!editing && !revision && <li>It is kept once, in {home(s.kind).label}{s.category ? ` under ${s.category}` : ''}.</li>}
            {revision && <li>{d?.kind === 'reference' ? <>Readers see <b>{rev}</b> from now on.</> : resign ? <>Everyone asked is told today and must read <b>{rev}</b> again.</> : <>Signatures on {d?.current?.rev} stay good. Only people who had not signed yet read {rev}.</>}</li>}
            {sign && (!editing || requireIt) && !revision && <li>They read all <b>{source === 'memo' ? 'the' : pages || '…'} pages</b> and sign by <b>{dueDate}</b>.</li>}
            {sign && !revision && <li>Overdue {s.notCurrent ? <>counts as <b>not current</b></> : 'only gets reminders'}.</li>}
            {revision && d?.current && <li>{d.current.rev}{d.kind === 'sign' ? ' and its signatures are' : ' is'} kept for audits.</li>}
          </ul>
          <div className="rd-info">View only: no download, print or copy. Every page opened is logged.</div>
          {save.err && <div className="flash err">{save.err}</div>}
          {editing ? <button className="btn primary" disabled={save.busy || !s.title.trim()} onClick={() => void submit(false)}>{requireIt ? `Make required and tell ${count} ${count === 1 ? 'person' : 'people'}` : 'Save'}</button> : (
            <>
              <button className="btn primary" disabled={save.busy || !ready || !titled} onClick={() => void submit(true)}>{revision ? `Publish ${rev}` : sign ? `Publish and tell ${count} ${count === 1 ? 'person' : 'people'}` : 'Add to the library'}</button>
              <button className="btn" disabled={save.busy || !ready || !titled} onClick={() => void submit(false)}>Save as draft</button>
            </>
          )}
        </aside>}
      </div>
    </>
  );
}

function Choice({ on, onClick, title, text }: { on: boolean; onClick: () => void; title: string; text: string }) {
  return (
    <button type="button" className={`rd-choice ${on ? 'on' : ''}`} aria-pressed={on} onClick={onClick}>
      <span className="rd-radio" aria-hidden="true" />
      <span><b>{title}</b><br /><span className="small muted">{text}</span></span>
    </button>
  );
}

// ---------- one document's trail ----------

function DocTrail({ id, canManage, me }: { id: number; canManage: boolean; me: Me }) {
  const doc = useLoad(() => api.get<DocDetail>(`/reading/${id}`), [id]);
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const depts = useLoad(() => api.get<Depts>('/departments'));
  const [filter, setFilter] = useState<'all' | State>('all');
  const [q, setQ] = useState('');
  const [person, setPerson] = useState<number | null>(null);
  const [preview, setPreview] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const act = useAction();
  const people = doc.data?.people ?? [];
  const counts = useMemo(() => ({ signed: people.filter((p) => p.state === 'signed').length, reading: people.filter((p) => p.state === 'reading').length, not_opened: people.filter((p) => p.state === 'not_opened').length, overdue: people.filter((p) => p.state === 'overdue').length }), [people]);
  if (!doc.data) return <Loading error={doc.error} />;
  const d = doc.data;
  const outstanding = counts.reading + counts.not_opened + counts.overdue;
  const shown = people.filter((p) => (filter === 'all' || p.state === filter) && (!q || p.name.toLowerCase().includes(q.toLowerCase())));
  const cur = d.current ?? d.draft;
  async function remind() { const r = await act.run(() => api.post<{ reminded: number }>(`/reading/${id}/remind`)); if (r) setMsg(`Reminded ${r.reminded} ${r.reminded === 1 ? 'person' : 'people'}, in the app and by email.`); }
  async function publishDraft() { const r = await act.run(() => api.post<{ asked: number }>(`/reading/${id}/publish`)); if (r) { setMsg(`Published. ${r.asked} ${r.asked === 1 ? 'person was' : 'people were'} told.`); doc.reload(); } }
  async function archive(archived: boolean) { if (await act.run(() => api.post(`/reading/${id}/archive`, { archived }))) { setMsg(archived ? 'Archived. Nobody is asked to read it any more; signatures stay on file.' : 'Back in use.'); doc.reload(); } }
  return (
    <>
      <div>
        <button className="btn link" onClick={() => navigate(home(d.kind).to)}>‹ {home(d.kind).label}</button>
        <div className="row between" style={{ marginTop: 8, alignItems: 'flex-start' }}>
          <div>
            <h1>{d.title}</h1>
            <div className="muted">{cur ? `${cur.rev} · ${cur.pages} pages` : ''}{d.current?.publishedAt ? ` · published ${fmtDay(d.current.publishedAt)}` : ' · not published yet'} · for {audienceText(d.audience, tags.data, depts.data?.departments).join(', ')}{d.kind === 'sign' ? ` · due ${d.dueDays} days after a person gets it` : ' · library only'}</div>
          </div>
          <div className="row">
            {cur && <button className="btn" onClick={() => setPreview(true)}>Read it</button>}
            {canManage && d.kind === 'sign' && d.status === 'published' && outstanding > 0 && <button className="btn" disabled={act.busy} onClick={() => void remind()}>Remind the {outstanding} outstanding</button>}
            <a className="btn primary" href={`/api/reading/${id}/export`}>Export for audit (PDF)</a>
          </div>
        </div>
      </div>
      <Flash msg={msg} onClose={() => setMsg(null)} />
      {act.err && <div className="flash err">{act.err}</div>}
      {d.draft && canManage && <div className="flash warn"><span>{d.draft.rev} is saved as a draft and nobody has it yet.</span><button className="btn small primary" disabled={act.busy} onClick={() => void publishDraft()}>Publish {d.draft.rev}</button></div>}
      {d.status === 'archived' && <div className="flash warn"><span>Archived: nobody is asked to read it. Signatures stay on file.</span>{canManage && <button className="btn small" onClick={() => void archive(false)}>Put back in use</button>}</div>}
      {d.kind === 'sign' ? (
        <>
          <div className="kpis">
            {([['signed', 'Signed', 'var(--ok)'], ['reading', 'Reading', 'var(--info)'], ['not_opened', 'Not opened', 'var(--ink)'], ['overdue', 'Overdue', 'var(--bad)']] as const).map(([k, l, c]) => (
              <div key={k} className={`kpi ${filter === k ? 'sel' : ''}`} onClick={() => setFilter(filter === k ? 'all' : k)}><b style={{ color: c }}>{counts[k]}</b><span>{l}</span></div>
            ))}
          </div>
          <div className="card col">
            <div className="row between">
              <div className="chips">{(['all', 'signed', 'reading', 'not_opened', 'overdue'] as const).map((k) => <button key={k} className={`chip ${filter === k ? 'on' : ''}`} onClick={() => setFilter(k)}>{k === 'all' ? `Everyone (${people.length})` : `${STATE_LABEL[k]} (${counts[k as keyof typeof counts]})`}</button>)}</div>
              <div className="field" style={{ minWidth: 220 }}><input placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search people" /></div>
            </div>
            {!shown.length ? <div className="muted">{people.length ? 'Nobody here.' : d.status === 'draft' ? 'Nobody has it yet: it is not published.' : 'Nobody is asked to read it.'}</div> : (
              <div style={{ overflowX: 'auto' }}>
                <table className="list">
                  <thead><tr><th>Person</th><th>Got it</th><th>First opened</th><th>Pages seen</th><th>Time reading</th><th>Signed</th><th>Status</th></tr></thead>
                  <tbody>
                    {shown.map((p) => (
                      <tr key={p.userId} className="click" onClick={() => setPerson(p.userId)}>
                        <td><b>{p.name}</b></td>
                        <td className="small">{fmtDay(p.assignedAt)}<div className="muted">due {fmt(p.dueOn)}</div></td>
                        <td className="small">{p.firstOpened ? fmtTime(p.firstOpened) : <span className="muted">Not yet</span>}</td>
                        <td className="small">{p.pagesSeen} of {p.pages}</td>
                        <td className="small">{p.seconds ? minutes(p.seconds) : '—'}{p.quick && <div><span className="badge b-due30" title="Under 5 seconds a page on average">Quick read</span></div>}</td>
                        <td className="small">{p.signedAt ? <>{fmtTime(p.signedAt)}<div className="muted">{p.rev}{p.daysLate ? ` · ${p.daysLate} day${p.daysLate === 1 ? '' : 's'} late` : ''}</div></> : <span className="muted">—</span>}</td>
                        <td><span className={`badge ${STATE_CLASS[p.state]}`}>{STATE_LABEL[p.state]}{p.state === 'overdue' ? ` · ${p.daysLate} day${p.daysLate === 1 ? '' : 's'}` : ''}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="small muted">Pick a person to see every page they opened and when.</div>
          </div>
        </>
      ) : (
        <div className="card col">
          <h2>Who has opened it</h2>
          {!d.readers.length ? <div className="muted">Nobody has opened it yet.</div> : (
            <table className="list"><thead><tr><th>Person</th><th>First opened</th><th>Last opened</th><th>Pages seen</th><th>Time reading</th></tr></thead>
              <tbody>{d.readers.map((r) => <tr key={r.userId} className="click" onClick={() => setPerson(r.userId)}><td><b>{r.name}</b></td><td className="small">{fmtTime(r.firstOpened)}</td><td className="small">{fmtTime(r.lastAt)}</td><td className="small">{r.pagesSeen} of {d.current?.pages ?? '?'}</td><td className="small">{minutes(r.seconds)}</td></tr>)}</tbody>
            </table>
          )}
        </div>
      )}
      <div className="card col">
        <h2>Revisions</h2>
        {!d.revisions.length ? <div className="muted">Not published yet.</div> : (
          <table className="list"><thead><tr><th>Revision</th><th>Published</th><th>Pages</th><th>Everyone signed again</th><th>Signatures</th><th>What changed</th></tr></thead>
            <tbody>{d.revisions.map((r) => <tr key={r.id}><td><b>{r.rev}</b></td><td className="small">{r.publishedAt ? fmtDay(r.publishedAt) : '—'}</td><td className="small">{r.pages}</td><td className="small">{d.kind === 'reference' || r.id === d.revisions[d.revisions.length - 1].id ? '—' : r.resign ? 'Yes' : 'No, signatures kept'}</td><td className="small">{d.kind === 'reference' ? '—' : r.signed}</td><td className="small">{r.note ?? ''}</td></tr>)}</tbody>
          </table>
        )}
        {canManage && (
          <div className="row">
            {d.kind === 'reference' && d.status !== 'archived' && <button className="btn primary" onClick={() => navigate(`/reading/${id}/edit?require=1`)}>Make it required reading</button>}
            <button className="btn" onClick={() => navigate(`/reading/${id}/revision`)}>{cur?.memo ? 'Write a new revision' : 'Upload a new revision'}</button>
            <button className="btn" onClick={() => navigate(`/reading/${id}/edit`)}>Change who, when and reminders</button>
            {d.status !== 'archived' && <button className="btn danger" disabled={act.busy} onClick={() => void archive(true)}>Archive</button>}
          </div>
        )}
      </div>
      {person != null && <PersonTimeline docId={id} userId={person} onClose={() => setPerson(null)} />}
      {preview && cur && <Reader api={api} revisionId={cur.id} onClose={() => setPreview(false)} />}
      {me.role === 'auditor' && <div className="small muted">Read only.</div>}
    </>
  );
}

interface Timeline {
  doc: { id: number; title: string }; person: { id: number; name: string }; summary: PersonRow | null;
  signature: { at: string; statement: string; sha256: string; rev: string; png: string | null } | null;
  events: { at: string; kind: string; text: string; rev?: string; page?: number; seconds?: number; device?: string | null }[];
}
function PersonTimeline({ docId, userId, onClose }: { docId: number; userId: number; onClose: () => void }) {
  const t = useLoad(() => api.get<Timeline>(`/reading/${docId}/people/${userId}`), [docId, userId]);
  return (
    <Modal title={t.data ? `${t.data.person.name}: ${t.data.doc.title}` : 'Loading…'} onClose={onClose} wide>
      {!t.data ? <Loading error={t.error} /> : (
        <div className="rd-tl">
          <div className="col">
            {t.data.summary && (
              <div className="col" style={{ gap: 6 }}>
                <span className={`badge ${STATE_CLASS[t.data.summary.state]}`} style={{ alignSelf: 'flex-start' }}>{STATE_LABEL[t.data.summary.state]}</span>
                <div className="small">Got it {fmtDay(t.data.summary.assignedAt)}, due {fmt(t.data.summary.dueOn)}</div>
                <div className="small">{t.data.summary.pagesSeen} of {t.data.summary.pages} pages seen{t.data.summary.seconds ? ` · ${minutes(t.data.summary.seconds)} reading` : ''}{t.data.summary.quick ? ' · quick read' : ''}</div>
              </div>
            )}
            {t.data.signature ? (
              <div className="card col" style={{ padding: 14, gap: 8 }}>
                <b>Signed {fmtTime(t.data.signature.at)}</b>
                <div className="small">{t.data.signature.statement}</div>
                {t.data.signature.png && <img src={t.data.signature.png} alt="Signature" style={{ maxWidth: '100%', maxHeight: 110, border: '1px solid var(--line)', borderRadius: 8, background: '#fff' }} />}
                <div className="tiny muted">Signature check: {t.data.signature.sha256.slice(0, 16)}</div>
              </div>
            ) : <div className="muted small">Not signed yet.</div>}
          </div>
          <ol className="rd-events">
            {t.data.events.map((e, i) => (
              <li key={i} className={`k-${e.kind}`}>
                <span className="small muted">{fmtTime(e.at)}</span>
                <span>{e.kind === 'page' ? <>Page {e.page} <span className="muted">· {e.seconds ? minutes(e.seconds) : 'flicked past'}{e.device ? ` · ${e.device}` : ''}{e.rev ? ` · ${e.rev}` : ''}</span></> : e.text}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </Modal>
  );
}

// ---------- the staff's own reading (office app) ----------

interface Mine {
  toSign: { docId: number; revisionId: number; title: string; rev: string; note: string | null; pages: number; dueOn: string; daysLeft: number; overdue: boolean; seen: number }[];
  library: { docId: number; revisionId: number; title: string; rev: string; pages: number }[];
  signed: { docId: number; revisionId: number; title: string; rev: string; pages: number; signedAt: string; canOpen: boolean }[];
}
export function MyReading() {
  const mine = useLoad(() => api.get<Mine>('/my/reading'));
  const [open, setOpen] = useState<number | null>(null);
  if (!mine.data) return <Loading error={mine.error} />;
  const m = mine.data;
  return (
    <>
      <div><h1>My reading</h1><div className="muted">Documents you are asked to read and sign, and the memos and manuals to open any time.</div></div>
      <div className="card col">
        <h2>To read and sign</h2>
        {!m.toSign.length ? <div className="muted">Nothing to sign. You are up to date.</div> : m.toSign.map((d) => (
          <button key={d.revisionId} className="rd-item" onClick={() => setOpen(d.revisionId)}>
            <span><b>{d.title}</b><br /><span className="small muted">{d.rev} · {d.pages} pages{d.seen ? ` · ${d.seen} seen` : ''}</span></span>
            <span className={`badge ${d.overdue ? 'b-expired' : d.daysLeft <= 7 ? 'b-due30' : 'b-on_file'}`}>{d.overdue ? `Overdue since ${fmt(d.dueOn)}` : `Due ${fmt(d.dueOn)}`}</span>
          </button>
        ))}
      </div>
      <div className="card col">
        <h2>Memos and manuals</h2>
        {!m.library.length ? <div className="muted">None yet.</div> : m.library.map((d) => (
          <button key={d.revisionId} className="rd-item" onClick={() => setOpen(d.revisionId)}><span><b>{d.title}</b><br /><span className="small muted">{d.rev} · {d.pages} pages</span></span><span className="small muted">Open any time</span></button>
        ))}
      </div>
      {m.signed.length > 0 && (
        <div className="card col">
          <h2>Signed by you</h2>
          {m.signed.map((d) => <button key={`${d.revisionId}`} className="rd-item" disabled={!d.canOpen} onClick={() => setOpen(d.revisionId)}><span><b>{d.title}</b><br /><span className="small muted">{d.rev}</span></span><span className="badge b-current">Signed {fmtDay(d.signedAt)}</span></button>)}
        </div>
      )}
      {open != null && <Reader api={api} revisionId={open} onClose={() => { setOpen(null); mine.reload(); }} onOpen={(r) => setOpen(r)} />}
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
  if (!d.userId) return <div className="card muted">This pilot has no account, so nothing is asked of them.</div>;
  return (
    <div className="col">
      {d.notCurrent.length > 0 && <div className="flash err"><span><b>Not current:</b> overdue on {d.notCurrent.join(', ')}.</span></div>}
      <div className="card col">
        <h2>To read and sign</h2>
        {!d.toSign.length ? <div className="muted">Nothing outstanding.</div> : (
          <table className="list"><thead><tr><th>Document</th><th>Due</th><th>Pages seen</th><th>Status</th></tr></thead>
            <tbody>{d.toSign.map((x) => <tr key={x.revisionId} className="click" onClick={() => navigate(`/reading/${x.docId}`)}><td><b>{x.title}</b><div className="small muted">{x.rev}</div></td><td className="small">{fmt(x.dueOn)}</td><td className="small">{x.seen} of {x.pages}</td><td><span className={`badge ${x.overdue ? 'b-expired' : x.seen ? 'b-pending' : 'b-na'}`}>{x.overdue ? `Overdue · ${-x.daysLeft} day${x.daysLeft === -1 ? '' : 's'}` : x.seen ? 'Reading' : 'Not opened'}</span></td></tr>)}</tbody>
          </table>
        )}
      </div>
      <div className="card col">
        <h2>Signed</h2>
        {!d.signed.length ? <div className="muted">Nothing signed yet.</div> : (
          <table className="list"><thead><tr><th>Document</th><th>Signed</th><th>Pages</th><th>Time reading</th><th /></tr></thead>
            <tbody>{d.signed.map((x) => <tr key={x.revisionId} className="click" onClick={() => navigate(`/reading/${x.docId}`)}><td><b>{x.title}</b><div className="small muted">{x.rev}</div></td><td className="small">{fmtTime(x.signedAt)}</td><td className="small">{x.pagesSeen} of {x.pages}</td><td className="small">{minutes(x.seconds)}</td><td>{x.daysLate ? <span className="badge b-due30">{x.daysLate} day{x.daysLate === 1 ? '' : 's'} late</span> : <span className="badge b-current">On time</span>}</td></tr>)}</tbody>
          </table>
        )}
      </div>
      <div className="card col">
        <h2>In their library</h2>
        {!d.library.length ? <div className="muted">None.</div> : <div className="chips">{d.library.map((x) => <span key={x.revisionId} className="tag">{x.title} · {x.rev}</span>)}</div>}
      </div>
    </div>
  );
}
