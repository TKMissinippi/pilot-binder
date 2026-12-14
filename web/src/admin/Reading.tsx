// Required reading, for the office (server/src/routes/reading.ts): the documents people must read and sign, and
// reference manuals in their Library; publishing one; who has read and signed it, page by page; and the staff's
// own reading (My reading). Design: reviews/2026-12-12-required-reading.
import { useEffect, useMemo, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import type { TagInfo } from '../types';
import { jobTags, plural } from '../tags';
import { Flash, Loading, Modal, fmt, fmtTime, useAction, useLoad } from '../ui';
import { Reader } from '../reading/Reader';

type Kind = 'sign' | 'reference';
interface Audience { kind: 'everyone' | 'roles' | 'tags'; roles: string[]; tags: number[] }
interface Rev { id: number; rev: string; note: string | null; pages: number; resign: boolean; publishedAt: string | null; filename: string | null }
interface DocSettings { id: number; title: string; kind: Kind; audience: Audience; dueDays: number; remindBefore: number[]; remindEvery: number | null; tellChief: boolean; notCurrent: boolean; status: 'draft' | 'published' | 'archived' }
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

function audienceText(a: Audience, tags: TagInfo[] | null) {
  if (a.kind === 'everyone') return ['Everyone'];
  if (a.kind === 'roles') return a.roles.map((r) => ROLES.find((x) => x[0] === r)?.[1] ?? r);
  return a.tags.map((id) => tags?.find((t) => t.id === id)?.name ?? '…');
}

export function ReadingPage({ me, path }: { me: Me; path: string }) {
  const canManage = me.roles.includes('admin') || me.roles.includes('chief_pilot');
  const parts = path.split('?')[0].split('/').filter(Boolean); // ['reading', id?, sub?]
  if (parts[1] === 'new') return canManage ? <DocForm /> : null;
  const id = Number(parts[1]);
  if (id && parts[2] === 'edit') return canManage ? <DocForm id={id} /> : null;
  if (id && parts[2] === 'revision') return canManage ? <DocForm id={id} revision /> : null;
  if (id) return <DocTrail id={id} canManage={canManage} me={me} />;
  return <ReadingList canManage={canManage} />;
}

function ReadingList({ canManage }: { canManage: boolean }) {
  const list = useLoad(() => api.get<ListResp>('/reading'));
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const [filter, setFilter] = useState<'all' | 'sign' | 'overdue' | 'reference' | 'complete' | 'draft'>('all');
  const [q, setQ] = useState('');
  if (!list.data) return <Loading error={list.error} />;
  const docs = list.data.docs.filter((d) => d.status !== 'archived' || filter === 'all');
  const is = {
    sign: (d: DocRow) => d.status === 'published' && d.kind === 'sign' && d.signed < d.total,
    overdue: (d: DocRow) => d.overdue > 0, reference: (d: DocRow) => d.kind === 'reference', complete: (d: DocRow) => d.kind === 'sign' && d.status === 'published' && d.total > 0 && d.signed === d.total,
    draft: (d: DocRow) => d.status === 'draft' || !!d.draft,
  };
  const shown = docs.filter((d) => (filter === 'all' || is[filter](d)) && (!q || d.title.toLowerCase().includes(q.toLowerCase())));
  const t = list.data.totals;
  const chip = (k: typeof filter, label: string) => <button className={`chip ${filter === k ? 'on' : ''}`} onClick={() => setFilter(k)}>{label} ({k === 'all' ? docs.length : docs.filter(is[k]).length})</button>;
  return (
    <>
      <div className="row between">
        <div><h1>Required reading</h1><div className="muted">Documents people must open, read and sign. You see who has, and who has not.</div></div>
        {canManage && <button className="btn primary" onClick={() => navigate('/reading/new')}>Publish a document</button>}
      </div>
      <div className="kpis">
        <div className="kpi" onClick={() => setFilter('overdue')}><b style={{ color: 'var(--bad)' }}>{t.overdue}</b><span>Overdue signatures</span></div>
        <div className="kpi" onClick={() => setFilter('sign')}><b style={{ color: 'var(--warn)' }}>{t.onTime}</b><span>Still to sign, on time</span></div>
        <div className="kpi" onClick={() => setFilter('complete')}><b style={{ color: 'var(--ok)' }}>{t.signed30}</b><span>Signed in the last 30 days</span></div>
        <div className="kpi" onClick={() => setFilter('reference')}><b>{t.manuals}</b><span>Manuals in the Library</span></div>
      </div>
      <div className="card col">
        <div className="row between">
          <div className="chips">{chip('all', 'All')}{chip('sign', 'To sign')}{chip('overdue', 'Overdue')}{chip('reference', 'Reference only')}{chip('complete', 'Complete')}{canManage && chip('draft', 'Draft')}</div>
          <div className="field" style={{ minWidth: 240 }}><input placeholder="Search documents" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search documents" /></div>
        </div>
        {!shown.length ? <div className="muted">{list.data.docs.length ? 'Nothing here.' : canManage ? 'Nothing published yet. Publish a document to ask people to read and sign it.' : 'Nothing published yet.'}</div> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="list">
              <thead><tr><th>Document</th><th>For</th><th>Due</th><th>Signed</th><th>Status</th><th /></tr></thead>
              <tbody>
                {shown.map((d) => {
                  const rev = d.current ?? d.draft;
                  const pct = (n: number) => `${d.total ? (100 * n) / d.total : 0}%`;
                  return (
                    <tr key={d.id} className="click" onClick={() => navigate(`/reading/${d.id}`)}>
                      <td><b>{d.title}</b><div className="small muted">{rev ? `${rev.rev} · ${rev.pages} page${rev.pages === 1 ? '' : 's'}` : ''}{d.publishedAt ? ` · published ${fmt(d.publishedAt.slice(0, 10))}` : ' · not published yet'}{d.draft && d.current ? ` · ${d.draft.rev} waiting to publish` : ''}</div></td>
                      <td><div className="chips">{audienceText(d.audience, tags.data).map((x) => <span key={x} className="tag">{x}</span>)}</div></td>
                      <td>{d.kind === 'reference' ? <span className="muted">No due date</span> : d.status === 'draft' ? <span className="muted">{d.dueDays} days</span> : d.nextDue ? <>{fmt(d.nextDue)}{d.overdue > 0 ? <div className="small" style={{ color: 'var(--bad)', fontWeight: 600 }}>{d.overdue} {d.overdue === 1 ? 'person' : 'people'} overdue</div> : <div className="small muted">in {daysFrom(d.nextDue)} days</div>}</> : <span className="muted">—</span>}</td>
                      <td style={{ minWidth: 170 }}>{d.kind === 'reference' ? <span className="small">No sign-off<div className="muted">Opened by {d.opened ?? 0} of {d.audienceCount ?? 0}</div></span> : d.status === 'draft' ? <span className="muted small">Nobody has it yet</span> : (
                        <>
                          <div className="progress-bar" style={{ height: 8 }}><i className="p-done" style={{ width: pct(d.signed) }} />{d.reading > 0 && <i className="p-wait" style={{ width: pct(d.reading) }} />}</div>
                          <div className="small"><b>{d.signed} of {d.total}</b> signed{d.reading ? ` · ${d.reading} reading` : ''}</div>
                        </>
                      )}</td>
                      <td>{statusBadge(d)}</td>
                      <td><button className="btn small" onClick={(e) => { e.stopPropagation(); navigate(`/reading/${d.id}`); }}>Open</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="small muted">Readers can't download, print or copy. Every page carries their name and the time, in case of a screenshot.</div>
      </div>
    </>
  );
}

function statusBadge(d: DocRow) {
  if (d.status === 'archived') return <span className="badge b-na">Archived</span>;
  if (d.status === 'draft') return <span className="badge b-na">Draft</span>;
  if (d.kind === 'reference') return <span className="badge b-pending">Reference only</span>;
  if (d.overdue) return <div><span className="badge b-expired">{d.overdue} overdue</span>{d.notCurrent && <div className="tiny muted">Overdue shows as not current</div>}</div>;
  if (d.total && d.signed === d.total) return <span className="badge b-current">Complete</span>;
  if (d.nextDue && daysFrom(d.nextDue) <= 7) return <span className="badge b-due30">Due soon</span>;
  return <span className="badge b-on_file">On time</span>;
}

// ---------- publishing ----------

function DocForm({ id, revision }: { id?: number; revision?: boolean }) {
  const existing = useLoad(() => (id ? api.get<DocDetail>(`/reading/${id}`) : Promise.resolve(null)), [id]);
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const [byJob, setByJob] = useState<boolean | null>(null); // By job or By tag, when the audience is tags
  const [s, setS] = useState<Omit<DocSettings, 'id' | 'status'>>({ title: '', kind: 'sign', audience: { kind: 'everyone', roles: [], tags: [] }, dueDays: 14, remindBefore: [7, 2], remindEvery: 3, tellChief: true, notCurrent: true });
  const [file, setFile] = useState<{ file: string; pages: number; filename: string; size: number } | null>(null);
  const [rev, setRev] = useState('Rev 1');
  const [note, setNote] = useState('');
  const [resign, setResign] = useState(true);
  const [who, setWho] = useState<{ count: number; names: string[] } | null>(null);
  const [showWho, setShowWho] = useState(false);
  const up = useAction();
  const save = useAction();
  const editing = !!id && !revision;
  const d = existing.data;

  useEffect(() => {
    if (!d) return;
    setS({ title: d.title, kind: d.kind, audience: d.audience, dueDays: d.dueDays, remindBefore: d.remindBefore, remindEvery: d.remindEvery, tellChief: d.tellChief, notCurrent: d.notCurrent });
    const last = d.current?.rev ?? d.draft?.rev ?? 'Rev 0';
    const n = /(\d+)\s*$/.exec(last);
    if (revision) setRev(n ? last.replace(/(\d+)\s*$/, String(Number(n[1]) + 1)) : `${last} (new)`);
  }, [d, revision]);
  useEffect(() => {
    if (revision) return;
    const a = s.audience;
    if ((a.kind === 'roles' && !a.roles.length) || (a.kind === 'tags' && !a.tags.length)) { setWho({ count: 0, names: [] }); return; }
    const t = setTimeout(() => api.post<{ count: number; names: string[] }>('/reading/audience', a).then(setWho, () => setWho(null)), 200);
    return () => clearTimeout(t);
  }, [s.audience, revision]);

  async function pick(f: File | undefined) {
    if (!f) return;
    const r = await up.run(() => { const fd = new FormData(); fd.append('file', f); return api.upload<{ file: string; pages: number; filename: string; size: number }>('/reading/upload', fd); });
    if (r) { setFile(r); if (!s.title && !id) setS((x) => ({ ...x, title: f.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ') })); }
  }
  async function submit(publish: boolean) {
    const settings = { ...s, remindEvery: s.remindEvery || null };
    const r = await save.run(async () => {
      if (editing) { await api.patch(`/reading/${id}`, settings); return { id: id! }; }
      if (revision) {
        if (!file) throw new Error('Choose the PDF of the new revision.');
        return api.post<{ id: number }>(`/reading/${id}/revision`, { file: file.file, rev, note: note || null, resign, publish });
      }
      if (!file) throw new Error('Choose the PDF first.');
      return api.post<{ id: number }>('/reading', { ...settings, revision: { file: file.file, rev, note: note || null }, publish });
    });
    if (r) navigate(`/reading/${r.id}`);
  }
  if (id && !d) return <Loading error={existing.error} />;

  const sign = s.kind === 'sign';
  const pages = file?.pages ?? d?.current?.pages ?? 0;
  const dueDate = (() => { const t = new Date(); t.setDate(t.getDate() + s.dueDays); return fmt(t.toISOString().slice(0, 10)); })();
  const count = who?.count ?? 0;
  const setAud = (a: Partial<Audience>) => setS({ ...s, audience: { ...s.audience, ...a } });
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  // By job is a tag audience made only of jobs (Medic, Mechanic...); By tag offers every other tag.
  const jobs = jobTags(tags.data ?? []);
  const jobIds = new Set(jobs.map((j) => j.id));
  const jobMode = s.audience.kind === 'tags' && (byJob ?? (jobs.length > 0 && s.audience.tags.length > 0 && s.audience.tags.every((t) => jobIds.has(t))));
  const cats = [...new Set((tags.data ?? []).filter((t) => !jobIds.has(t.id)).map((t) => t.category ?? 'Other'))];
  const mode = s.audience.kind === 'tags' ? (jobMode ? 'jobs' : 'tags') : s.audience.kind;
  const signedBefore = d?.revisions?.[0]?.signed ?? 0;
  const title = editing ? `${d!.title}: settings` : revision ? `${d!.title}: new revision` : 'Publish a document';

  return (
    <>
      <div>
        <button className="btn link" onClick={() => navigate(id ? `/reading/${id}` : '/reading')}>‹ {id ? d!.title : 'Required reading'}</button>
        <h1 style={{ marginTop: 8 }}>{title}</h1>
        {revision && d?.current && <div className="muted">{d.current.rev} is out now, signed by {signedBefore}. Nothing changes for readers until you publish.</div>}
      </div>
      <div className="rd-form">
        <div className="col">
          {!editing && (
            <section className="card col">
              <h2><span className="step-n">1</span> The document</h2>
              <label className="rd-drop">
                <input type="file" accept="application/pdf,.pdf" onChange={(e) => void pick(e.target.files?.[0])} style={{ display: 'none' }} />
                {file ? <span><b>{file.filename}</b> <span className="muted small">· {file.pages} pages · {file.size < 1048576 ? `${Math.max(1, Math.round(file.size / 1024))} KB` : `${(file.size / 1048576).toFixed(1)} MB`}{revision && d?.current?.filename ? ` · replaces "${d.current.filename}"` : ''}</span></span>
                  : <span>{up.busy ? 'Checking the file…' : <><b>Choose the PDF</b> <span className="muted small">(up to 40 MB)</span></>}</span>}
                <span className="btn small">{file ? 'Choose another PDF' : 'Choose file'}</span>
              </label>
              {up.err && <div className="flash err">{up.err}</div>}
              <div className="row" style={{ alignItems: 'flex-end' }}>
                {!revision && <label className="field grow"><span>Title</span><input value={s.title} onChange={(e) => setS({ ...s, title: e.target.value })} placeholder="Ops Bulletin 2026-14: Winter de-icing procedures" /></label>}
                <label className="field" style={{ width: 160 }}><span>Revision</span><input value={rev} onChange={(e) => setRev(e.target.value)} /></label>
              </div>
              <label className="field"><span>What changed <span className="hint">(readers see this first)</span></span><textarea value={note} onChange={(e) => setNote(e.target.value)} style={{ minHeight: 60 }} placeholder={revision ? 'Section 4.6 rewritten. New fuel reserve table in 5.2.' : 'Optional'} /></label>
              {!revision && (
                <div className="grid2">
                  <Choice on={sign} onClick={() => setS({ ...s, kind: 'sign' })} title="Must read and sign" text="Each person views every page, then signs." />
                  <Choice on={!sign} onClick={() => setS({ ...s, kind: 'reference' })} title="Reference only, no sign-off" text="Sits in their Library to open any time." />
                </div>
              )}
              {revision && d?.kind === 'sign' && (
                <label className="check rd-warnbox"><input type="checkbox" checked={resign} onChange={(e) => setResign(e.target.checked)} />
                  <span><b>Ask everyone to sign again</b><br /><span className="small">On: everyone reads and signs {rev}. Off: signatures on {d.current?.rev ?? 'the last revision'} stay good (for a typo fix).</span></span></label>
              )}
            </section>
          )}
          {!revision && (
            <section className="card col">
              <h2><span className="step-n">{editing ? 1 : 2}</span> Who must read it</h2>
              <div className="seg">
                {(['everyone', ...(jobs.length ? ['jobs'] as const : []), 'roles', 'tags'] as const).map((k) => <button key={k} className={mode === k ? 'on' : ''} aria-pressed={mode === k}
                  onClick={() => { if (k === 'jobs' || k === 'tags') { setByJob(k === 'jobs'); setAud({ kind: 'tags', tags: s.audience.tags.filter((t) => jobIds.has(t) === (k === 'jobs')) }); } else setAud({ kind: k }); }}>
                  {k === 'everyone' ? 'Everyone' : k === 'jobs' ? 'By job' : k === 'roles' ? 'By role' : 'By tag'}</button>)}
              </div>
              {s.audience.kind === 'roles' && <div className="chips">{ROLES.map(([r, l]) => <button key={r} className={`chip ${s.audience.roles.includes(r) ? 'on' : ''}`} aria-pressed={s.audience.roles.includes(r)} onClick={() => setAud({ roles: toggle(s.audience.roles, r) })}>{l}</button>)}</div>}
              {mode === 'jobs' && <div className="chips" role="group" aria-label="Jobs">{jobs.map((t) => <button key={t.id} className={`chip ${s.audience.tags.includes(t.id) ? 'on' : ''}`} aria-pressed={s.audience.tags.includes(t.id)} onClick={() => setAud({ tags: toggle(s.audience.tags, t.id) })}>{plural(t.name)}</button>)}</div>}
              {mode === 'tags' && (tags.data ? cats.map((c) => (
                <div key={c} className="col" style={{ gap: 6 }}>
                  <span className="tiny muted" style={{ fontWeight: 600 }}>{c}</span>
                  <div className="chips">{tags.data!.filter((t) => !jobIds.has(t.id) && (t.category ?? 'Other') === c).map((t) => <button key={t.id} className={`chip ${s.audience.tags.includes(t.id) ? 'on' : ''}`} aria-pressed={s.audience.tags.includes(t.id)} onClick={() => setAud({ tags: toggle(s.audience.tags, t.id) })}>{t.name}</button>)}</div>
                </div>
              )) : <Loading error={tags.error} />)}
              {mode === 'tags' && <div className="small muted">Anyone holding any one of these tags.</div>}
              {mode === 'jobs' && <div className="small muted">Anyone with any one of these jobs. Every pilot counts as a pilot.</div>}
              <div className="small"><b>{count} {count === 1 ? 'person' : 'people'} today.</b> Anyone who joins later gets it too. {who && who.count > 0 && <button className="btn link small" onClick={() => setShowWho(!showWho)}>{showWho ? 'Hide the list' : 'See the list'}</button>}</div>
              {showWho && who && <div className="small muted">{who.names.join(', ')}</div>}
            </section>
          )}
          {!revision && sign && (
            <section className="card col">
              <h2><span className="step-n">{editing ? 2 : 3}</span> Due date and reminders</h2>
              <div className="row"><span>Due</span><input className="inline-input" type="number" min={1} max={365} value={s.dueDays} onChange={(e) => setS({ ...s, dueDays: Math.max(1, Number(e.target.value) || 1) })} style={{ width: 80 }} aria-label="Days to read it" /><span>days after a person gets it.</span><span className="small muted">Publish today and that is {dueDate}.</span></div>
              <div className="col" style={{ gap: 6 }}>
                <span className="small" style={{ fontWeight: 600 }}>Remind before it is due</span>
                <div className="chips">{[7, 3, 2, 0].map((n) => <button key={n} className={`chip ${s.remindBefore.includes(n) ? 'on' : ''}`} aria-pressed={s.remindBefore.includes(n)} onClick={() => setS({ ...s, remindBefore: toggle(s.remindBefore, n) })}>{n ? `${n} days before` : 'On the day'}</button>)}</div>
              </div>
              <div className="row"><span className="small">After it is missed, remind every</span><input className="inline-input" type="number" min={1} max={60} value={s.remindEvery ?? ''} onChange={(e) => setS({ ...s, remindEvery: e.target.value ? Math.max(1, Number(e.target.value)) : null })} style={{ width: 70 }} aria-label="Days between reminders once overdue" /><span className="small">days</span></div>
              <label className="check"><input type="checkbox" checked={s.tellChief} onChange={(e) => setS({ ...s, tellChief: e.target.checked })} /><span>Tell the chief pilot when someone goes overdue</span></label>
            </section>
          )}
          {!revision && sign && (
            <section className="card col">
              <h2><span className="step-n">{editing ? 3 : 4}</span> When someone is overdue</h2>
              <div className="grid2">
                <Choice on={!s.notCurrent} onClick={() => setS({ ...s, notCurrent: false })} title="Only remind" text="They keep getting reminders. Their binder stays as it is." />
                <Choice on={s.notCurrent} onClick={() => setS({ ...s, notCurrent: true })} title="Count as not current" text="Shows red in their binder and on Crew currency, like an expired item, until they sign." />
              </div>
            </section>
          )}
        </div>
        <aside className="card col rd-summary">
          <h2>{editing ? 'When you save' : 'When you publish'}</h2>
          <ul className="rd-ticks">
            {editing && d?.status === 'published' && <li>The changes apply straight away. Anyone newly included is told today.</li>}
            {!editing && !revision && <li><b>{count} {count === 1 ? 'person' : 'people'}</b> {sign ? 'are told today, on their phone and by email.' : 'see it in their Library.'}</li>}
            {revision && <li>{resign ? <>Everyone asked is told today and must read <b>{rev}</b> again.</> : <>Signatures on {d?.current?.rev} stay good. Only people who had not signed yet read {rev}.</>}</li>}
            {sign && !editing && <li>They read all <b>{pages || '…'} pages</b> and sign{!revision ? <> by <b>{dueDate}</b></> : ''}.</li>}
            {sign && !revision && <li>Reminders {s.remindBefore.length ? `${[...s.remindBefore].sort((a, b) => b - a).map((n) => (n ? `${n}` : 'on the day')).join(' and ')}${s.remindBefore.some((n) => n) ? ' days before' : ''}` : 'none before'}{s.remindEvery ? `, then every ${s.remindEvery} days` : ''}.</li>}
            {sign && !revision && <li>Overdue {s.notCurrent ? <>counts as <b>not current</b></> : 'only gets reminders'}.</li>}
            {revision && d?.current && <li>{d.current.rev} and its signatures are kept for audits.</li>}
          </ul>
          <div className="rd-info">View only: no download, print or copy. Each page shows the reader's name and the time.</div>
          {save.err && <div className="flash err">{save.err}</div>}
          {editing ? <button className="btn primary" disabled={save.busy || !s.title.trim()} onClick={() => void submit(false)}>Save</button> : (
            <>
              <button className="btn primary" disabled={save.busy || !file || (!revision && !s.title.trim())} onClick={() => void submit(true)}>{revision ? `Publish ${rev}` : sign ? `Publish and tell ${count} ${count === 1 ? 'person' : 'people'}` : 'Publish to the Library'}</button>
              <button className="btn" disabled={save.busy || !file || (!revision && !s.title.trim())} onClick={() => void submit(false)}>Save as draft</button>
            </>
          )}
        </aside>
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
        <button className="btn link" onClick={() => navigate('/reading')}>‹ Required reading</button>
        <div className="row between" style={{ marginTop: 8, alignItems: 'flex-start' }}>
          <div>
            <h1>{d.title}</h1>
            <div className="muted">{cur ? `${cur.rev} · ${cur.pages} pages` : ''}{d.current?.publishedAt ? ` · published ${fmt(d.current.publishedAt.slice(0, 10))}` : ' · not published yet'} · for {audienceText(d.audience, tags.data).join(', ')}{d.kind === 'sign' ? ` · due ${d.dueDays} days after a person gets it` : ' · reference only'}</div>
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
                        <td className="small">{fmt(p.assignedAt.slice(0, 10))}<div className="muted">due {fmt(p.dueOn)}</div></td>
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
            <tbody>{d.revisions.map((r) => <tr key={r.id}><td><b>{r.rev}</b></td><td className="small">{r.publishedAt ? fmt(r.publishedAt.slice(0, 10)) : '—'}</td><td className="small">{r.pages}</td><td className="small">{d.kind === 'reference' || r.id === d.revisions[d.revisions.length - 1].id ? '—' : r.resign ? 'Yes' : 'No, signatures kept'}</td><td className="small">{d.kind === 'reference' ? '—' : r.signed}</td><td className="small">{r.note ?? ''}</td></tr>)}</tbody>
          </table>
        )}
        {canManage && (
          <div className="row">
            <button className="btn" onClick={() => navigate(`/reading/${id}/revision`)}>Upload a new revision</button>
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
                <div className="small">Got it {fmt(t.data.summary.assignedAt.slice(0, 10))}, due {fmt(t.data.summary.dueOn)}</div>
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
      <div><h1>My reading</h1><div className="muted">Documents you are asked to read and sign, and manuals to open any time.</div></div>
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
        <h2>Manuals</h2>
        {!m.library.length ? <div className="muted">None yet.</div> : m.library.map((d) => (
          <button key={d.revisionId} className="rd-item" onClick={() => setOpen(d.revisionId)}><span><b>{d.title}</b><br /><span className="small muted">{d.rev} · {d.pages} pages</span></span><span className="small muted">Open any time</span></button>
        ))}
      </div>
      {m.signed.length > 0 && (
        <div className="card col">
          <h2>Signed by you</h2>
          {m.signed.map((d) => <button key={`${d.revisionId}`} className="rd-item" disabled={!d.canOpen} onClick={() => setOpen(d.revisionId)}><span><b>{d.title}</b><br /><span className="small muted">{d.rev}</span></span><span className="badge b-current">Signed {fmt(d.signedAt.slice(0, 10))}</span></button>)}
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
        <h2>Manuals in their Library</h2>
        {!d.library.length ? <div className="muted">None.</div> : <div className="chips">{d.library.map((x) => <span key={x.revisionId} className="tag">{x.title} · {x.rev}</span>)}</div>}
      </div>
    </div>
  );
}
