// Adding a document in two steps (the document, then who reads it and by when), a new revision (the first step only)
// and changing a document's settings (the second step only).
import { useEffect, useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { jobTags, plural } from '../tags';
import { Loading, flashNext, fmt, todayIso, useAction, useLoad } from '../ui';
import { CATEGORIES, DocIcon, ROLES, count, docPath, home, persons, useAudienceNames, type Audience, type DocDetail, type DocSettings, type MemoText } from './readingShared';
import { remindText } from './ReadingDoc';

type Upload = { file: string; pages: number; filename: string; size?: number; existing: { id: number; title: string; rev: string } | null };
const fileSize = (n: number) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

export function ReadingForm({ me, id, revision }: { me: Me; id?: number; revision?: boolean }) {
  const query = new URLSearchParams(location.search);
  const existing = useLoad(() => (id ? api.get<DocDetail>(`/reading/${id}`) : Promise.resolve(null)), [id]);
  const requireIt = !!id && !revision && query.get('require') === '1';
  const editing = !!id && !revision;
  const [step, setStep] = useState<1 | 2>(editing ? 2 : 1);
  const [s, setS] = useState<Omit<DocSettings, 'id' | 'status'>>({ title: '', kind: query.get('kind') === 'reference' ? 'reference' : 'sign', audience: { kind: 'everyone', roles: [], tags: [] }, dueDays: 14, remindBefore: [7, 2], remindEvery: 3, tellChief: true, notCurrent: true, category: null });
  const [source, setSource] = useState<'pdf' | 'memo' | null>(null);
  const [memo, setMemo] = useState<MemoText>({ to: '', from: me.name, body: '' });
  const [file, setFile] = useState<Upload | null>(null);
  const [rev, setRev] = useState('Rev 1');
  const [note, setNote] = useState('');
  const [resign, setResign] = useState(true);
  const [who, setWho] = useState<{ count: number; names: string[] } | null>(null);
  const up = useAction();
  const save = useAction();
  const d = existing.data;

  useEffect(() => {
    if (!d) return;
    setS({ title: d.title, kind: requireIt ? 'sign' : d.kind, audience: d.audience, dueDays: d.dueDays, remindBefore: d.remindBefore, remindEvery: d.remindEvery, tellChief: d.tellChief, notCurrent: requireIt ? true : d.notCurrent, category: d.category });
    if (!revision) return;
    // A draft is carried on with as it was left; otherwise the next revision starts from the last one.
    const m = (d.draft ?? d.current)?.memo;
    if (m) { setSource('memo'); setMemo({ ...m, from: m.from || me.name }); } else setSource('pdf');
    if (d.draft) {
      setRev(d.draft.rev); setNote(d.draft.note ?? ''); setResign(d.draft.resign);
      if (!m) setFile({ file: d.draft.file, pages: d.draft.pages, filename: d.draft.filename ?? d.title, existing: null });
      return;
    }
    const last = d.current?.rev ?? 'Rev 0';
    const n = /(\d+)\s*$/.exec(last);
    setRev(n ? last.replace(/(\d+)\s*$/, String(Number(n[1]) + 1)) : `${last} (new)`);
  }, [d, revision, requireIt, me.name]);
  const a = s.audience;
  const nobody = (a.kind === 'roles' && !a.roles.length) || (a.kind === 'tags' && !a.tags.length) || (a.kind === 'departments' && !a.departments?.length);
  useEffect(() => {
    if (nobody) { setWho({ count: 0, names: [] }); return; }
    const t = setTimeout(() => api.post<{ count: number; names: string[] }>('/reading/audience', a).then(setWho, () => setWho(null)), 200);
    return () => clearTimeout(t);
  }, [a, nobody]);
  useEffect(() => { window.scrollTo(0, 0); }, [step]);
  if (id && !d) return <Loading error={existing.error} />;

  async function pick(f: File | undefined) {
    if (!f) return;
    const r = await up.run(() => { const fd = new FormData(); fd.append('file', f); return api.upload<Upload>('/reading/upload', fd); });
    if (r) { setFile(r); if (!s.title && !id) setS((x) => ({ ...x, title: f.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ') })); }
  }
  // The same PDF already in the library under another document: open that one instead of keeping two.
  const duplicate = file?.existing && file.existing.id !== id ? file.existing : null;
  const sameAsOut = !!file?.existing && file.existing.id === id && !!revision && !!d?.current && file.file === d.current.file;
  const sign = s.kind === 'sign';
  const n = who?.count ?? 0;
  const ready = !!s.title.trim() && (editing || (!!rev.trim() && (source === 'memo' ? !!memo.body.trim() : !!file && !duplicate && !sameAsOut)));

  async function submit(publish: boolean) {
    const r = await save.run(async () => {
      if (editing) { await api.patch(`/reading/${id}`, s); return { id: id! } as { id: number; asked?: number }; }
      let f = file?.file;
      const m = source === 'memo' ? memo : null;
      if (m) f = (await api.post<Upload>('/reading/memo', { title: revision ? d!.title : s.title, rev, ...m })).file;
      if (revision) return api.post<{ id: number; asked?: number }>(`/reading/${id}/revision`, { file: f, memo: m, rev, note: note || null, resign, publish });
      return api.post<{ id: number; asked?: number }>('/reading', { ...s, category: s.category ?? (m ? 'Memo' : null), revision: { file: f, memo: m, rev, note: note || null }, publish });
    });
    if (!r) return;
    flashNext(editing ? 'Saved.' : !publish ? 'Draft saved.' : r.asked ? `Published. ${persons(r.asked)} notified.` : 'Published.');
    navigate(docPath(r.id, revision ? d!.kind : s.kind));
  }

  const heading = requireIt ? 'Make it required reading' : editing ? 'Settings' : revision ? (d!.draft ? 'Edit draft' : 'New revision') : 'Add document';
  const back = id ? { to: docPath(id, d!.kind), label: d!.title } : home(s.kind);
  const drafts = <button className="btn" disabled={save.busy || !ready || (nobody && !revision)} onClick={() => void submit(false)}>Save draft</button>;
  const error = save.err && <div className="flash err">{save.err}</div>;

  return (
    <>
      <button className="btn link" onClick={() => navigate(back.to)}>‹ {back.label}</button>
      <h1>{heading}</h1>
      {!id && (
        <ol className="dl-steps">
          <li className={step === 1 ? 'on' : 'done'} aria-current={step === 1 ? 'step' : undefined}><button onClick={() => setStep(1)}><i>{step === 1 ? '1' : '✓'}</i>Document</button></li>
          <li className={step === 2 ? 'on' : ''} aria-current={step === 2 ? 'step' : undefined}><button disabled={!ready} onClick={() => setStep(2)}><i>2</i>{sign ? 'People and due date' : 'People'}</button></li>
        </ol>
      )}
      {step === 1 && (
        <>
          {!revision && (
            <div className="dl-kinds" role="group" aria-label="What to add">
              <button type="button" className={`dl-kind ${source === 'pdf' ? 'on' : ''}`} aria-pressed={source === 'pdf'} onClick={() => { setSource('pdf'); setS((x) => ({ ...x, category: x.category === 'Memo' ? null : x.category })); }}><DocIcon /><b>Upload a PDF</b></button>
              <button type="button" className={`dl-kind ${source === 'memo' ? 'on' : ''}`} aria-pressed={source === 'memo'} onClick={() => { setSource('memo'); setS((x) => ({ ...x, category: x.category ?? 'Memo' })); }}><DocIcon memo /><b>Write a memo</b></button>
            </div>
          )}
          {source && (
            <section className="card col dl-form">
              {source === 'pdf' && (
                <>
                  <label className={`dl-drop${up.busy ? ' busy' : ''}`} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void pick(e.dataTransfer.files[0]); }}>
                    <input type="file" className="sr" accept="application/pdf,.pdf" onChange={(e) => void pick(e.target.files?.[0])} />
                    {up.busy ? <span>Checking the file…</span> : file ? <span className="grow"><b>{file.filename}</b><span className="small muted">{count(file.pages, 'page')}{file.size ? ` · ${fileSize(file.size)}` : ''}</span></span> : <span className="grow"><b>Drop a PDF here</b><span className="small muted">Up to 40 MB</span></span>}
                    <span className="btn small">{file ? 'Replace' : 'Choose file'}</span>
                  </label>
                  {up.err && <div className="flash err">{up.err}</div>}
                  {duplicate && <div className="flash warn" data-testid="duplicate"><span>This PDF is already here as <b>{duplicate.title}</b> ({duplicate.rev}).</span><button className="btn small primary" onClick={() => navigate(`/reading/${duplicate.id}`)}>Open it</button></div>}
                  {sameAsOut && <div className="flash warn"><span>This is the same file as {d?.current?.rev ?? 'the last revision'}.</span></div>}
                </>
              )}
              <div className="dl-line3">
                {!revision && <label className="field grow"><span>{source === 'memo' ? 'Subject' : 'Title'}</span><input value={s.title} onChange={(e) => setS({ ...s, title: e.target.value })} /></label>}
                <TypePick value={s.category} hidden={!!revision} onChange={(category) => setS({ ...s, category })} />
                <label className="field dl-rev"><span>Revision</span><input value={rev} onChange={(e) => setRev(e.target.value)} /></label>
              </div>
              {source === 'memo' && <MemoEditor title={revision ? d!.title : s.title} rev={rev} memo={memo} onChange={setMemo} />}
              {revision && d?.current && <label className="field"><span>What changed</span><textarea value={note} onChange={(e) => setNote(e.target.value)} style={{ minHeight: 64 }} /></label>}
              {revision && d?.kind === 'sign' && d.current && (
                <div className="dl-pair" role="group" aria-label="Signatures">
                  <Choice on={resign} onClick={() => setResign(true)} title="Everyone signs again" />
                  <Choice on={!resign} onClick={() => setResign(false)} title={`Keep ${d.current.rev} signatures`} text="For small corrections" />
                </div>
              )}
              {error}
              <div className="dl-foot">
                {revision ? <>{drafts}<button className="btn primary" disabled={save.busy || !ready} onClick={() => void submit(true)}>Publish {rev}</button></>
                  : <button className="btn primary" disabled={!ready} onClick={() => setStep(2)}>Continue</button>}
              </div>
            </section>
          )}
        </>
      )}
      {step === 2 && (
        <section className="card dl-form dl-set">
          {editing && !requireIt && (
            <Line label="Title"><div className="dl-line3"><label className="field grow"><span className="sr">Title</span><input value={s.title} onChange={(e) => setS({ ...s, title: e.target.value })} /></label><TypePick bare value={s.category} onChange={(category) => setS({ ...s, category })} /></div></Line>
          )}
          {!requireIt && (
            <Line label="Signature">
              <div className="dl-pair" role="group" aria-label="Signature">
                <Choice on={sign} onClick={() => setS({ ...s, kind: 'sign' })} title="Read and sign" text="Listed in Required reading" />
                <Choice on={!sign} onClick={() => setS({ ...s, kind: 'reference' })} title="No signature" text="Listed in Memos and manuals" />
              </div>
            </Line>
          )}
          <Line label="For"><AudiencePick value={a} onChange={(audience) => setS({ ...s, audience })} who={who} /></Line>
          {sign && (
            <>
              <Line label="Due">
                <div className="chips">
                  {[7, 14, 30].map((x) => <button key={x} className={`chip ${s.dueDays === x ? 'on' : ''}`} aria-pressed={s.dueDays === x} onClick={() => setS({ ...s, dueDays: x })}>{x} days</button>)}
                  <label className="dl-days"><DaysInput value={s.dueDays} onChange={(dueDays) => setS({ ...s, dueDays })} /> days after it is sent</label>
                </div>
              </Line>
              <Line label="Reminders">
                <details className="dl-more">
                  <summary><span>{remindText(s.remindBefore, s.remindEvery)}</span><span className="btn link">Change</span></summary>
                  <div className="col">
                    <div className="dl-sub"><span className="small muted">Before</span><div className="chips">{[7, 3, 2, 0].map((x) => <button key={x} className={`chip ${s.remindBefore.includes(x) ? 'on' : ''}`} aria-pressed={s.remindBefore.includes(x)} onClick={() => setS({ ...s, remindBefore: toggle(s.remindBefore, x) })}>{x ? `${x} days` : 'On the day'}</button>)}</div></div>
                    <div className="dl-sub"><span className="small muted">Once late</span><div className="chips">{[1, 3, 7].map((x) => <button key={x} className={`chip ${s.remindEvery === x ? 'on' : ''}`} aria-pressed={s.remindEvery === x} onClick={() => setS({ ...s, remindEvery: s.remindEvery === x ? null : x })}>Every {x === 1 ? 'day' : `${x} days`}</button>)}</div></div>
                  </div>
                </details>
              </Line>
              <Line label="If late">
                <div className="col" style={{ gap: 10 }}>
                  <label className="check"><input type="checkbox" checked={s.notCurrent} onChange={(e) => setS({ ...s, notCurrent: e.target.checked })} /><span>Mark them not current</span></label>
                  <label className="check"><input type="checkbox" checked={s.tellChief} onChange={(e) => setS({ ...s, tellChief: e.target.checked })} /><span>Tell the chief pilot</span></label>
                </div>
              </Line>
            </>
          )}
          {error}
          <div className="dl-foot">
            <span className="small muted grow">{nobody ? 'Pick who it is for.' : sign && !editing ? `Sent to ${persons(n)} today, due ${dueDate(s.dueDays)}` : requireIt ? `Sent to ${persons(n)} today, due ${dueDate(s.dueDays)}` : ''}</span>
            {editing ? <button className="btn primary" disabled={save.busy || !ready || nobody} onClick={() => void submit(false)}>{requireIt ? 'Make required' : 'Save'}</button> : (
              <>
                {drafts}
                <button className="btn primary" disabled={save.busy || !ready || nobody} onClick={() => void submit(true)}>{sign ? `Publish to ${persons(n)}` : 'Publish'}</button>
              </>
            )}
          </div>
        </section>
      )}
    </>
  );
}

const dueDate = (days: number) => { const t = new Date(`${todayIso()}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + days); return fmt(t.toISOString().slice(0, 10)); };

/** Days typed freely: emptied while typing, it goes back to the last good number on leaving. */
function DaysInput({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  return <input className="inline-input" type="number" inputMode="numeric" min={1} max={365} value={text ?? value} aria-label="Days to read it" onBlur={() => setText(null)}
    onChange={(e) => { setText(e.target.value); const n = Math.round(Number(e.target.value)); if (n >= 1) onChange(Math.min(365, n)); }} />;
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="dl-line"><span className="dl-label">{label}</span><div className="dl-line-body">{children}</div></div>;
}

function Choice({ on, onClick, title, text }: { on: boolean; onClick: () => void; title: string; text?: string }) {
  return (
    <button type="button" className={`dl-choice ${on ? 'on' : ''}`} aria-pressed={on} onClick={onClick}>
      <span className="dl-radio" aria-hidden="true" /><span><b>{title}</b>{text && <span className="small muted">{text}</span>}</span>
    </button>
  );
}

function TypePick({ value, onChange, hidden, bare }: { value: DocSettings['category']; onChange: (c: DocSettings['category']) => void; hidden?: boolean; bare?: boolean }) {
  if (hidden) return null;
  return (
    <label className="field dl-type"><span className={bare ? 'sr' : undefined}>Type</span>
      <select value={value ?? ''} onChange={(e) => onChange((e.target.value || null) as DocSettings['category'])}><option value="">Choose…</option>{CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select>
    </label>
  );
}

/** Everyone, or by department, job, role or tag. A job is a tag too: By tag offers every tag that is not a job. */
function AudiencePick({ value: a, onChange, who }: { value: Audience; onChange: (a: Audience) => void; who: { count: number; names: string[] } | null }) {
  const { tags, tagsError, depts } = useAudienceNames();
  const [byJob, setByJob] = useState<boolean | null>(null);
  const jobs = jobTags(tags ?? []);
  const jobIds = new Set(jobs.map((j) => j.id));
  const jobMode = a.kind === 'tags' && (byJob ?? (jobs.length > 0 && a.tags.length > 0 && a.tags.every((t) => jobIds.has(t))));
  const mode = a.kind === 'tags' ? (jobMode ? 'jobs' : 'tags') : a.kind;
  const others = (tags ?? []).filter((t) => !jobIds.has(t.id));
  const modes: [typeof mode, string][] = [['everyone', 'Everyone'], ...(depts.length ? [['departments', 'Department']] as [typeof mode, string][] : []), ...(jobs.length ? [['jobs', 'Job']] as [typeof mode, string][] : []), ['roles', 'Role'], ['tags', 'Tag']];
  const chip = (key: string | number, on: boolean, label: string, flip: () => void) => <button key={key} className={`chip ${on ? 'on' : ''}`} aria-pressed={on} onClick={flip}>{label}</button>;
  const flipTag = (id: number) => () => onChange({ ...a, tags: toggle(a.tags, id) });
  return (
    <div className="col">
      <div className="seg" role="group" aria-label="For">
        {modes.map(([k, l]) => <button key={k} aria-pressed={mode === k} onClick={() => {
          if (k === 'jobs' || k === 'tags') { setByJob(k === 'jobs'); onChange({ ...a, kind: 'tags', tags: a.tags.filter((t) => jobIds.has(t) === (k === 'jobs')) }); } else onChange({ ...a, kind: k });
        }}>{l}</button>)}
      </div>
      {mode === 'departments' && <div className="chips" role="group" aria-label="Departments">{depts.map((x) => chip(x.id, (a.departments ?? []).includes(x.id), x.name, () => onChange({ ...a, departments: toggle(a.departments ?? [], x.id) })))}</div>}
      {mode === 'jobs' && <div className="chips" role="group" aria-label="Jobs">{jobs.map((t) => chip(t.id, a.tags.includes(t.id), plural(t.name), flipTag(t.id)))}</div>}
      {mode === 'roles' && <div className="chips" role="group" aria-label="Roles">{ROLES.map(([r, l]) => chip(r, a.roles.includes(r), l, () => onChange({ ...a, roles: toggle(a.roles, r) })))}</div>}
      {mode === 'tags' && (tags ? [...new Set(others.map((t) => t.category ?? 'Other'))].map((c) => (
        <div key={c} className="dl-sub"><span className="small muted">{c}</span><div className="chips">{others.filter((t) => (t.category ?? 'Other') === c).map((t) => chip(t.id, a.tags.includes(t.id), t.name, flipTag(t.id)))}</div></div>
      )) : <Loading error={tagsError} />)}
      {who && who.count > 0 && <details className="dl-names"><summary className="small">{persons(who.count)}</summary><div className="small muted">{who.names.join(', ')}</div></details>}
    </div>
  );
}

// ---------- a memo ----------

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

/** The memo typed on the left, on the company's letterhead on the right. */
function MemoEditor({ title, rev, memo, onChange }: { title: string; rev: string; memo: MemoText; onChange: (m: MemoText) => void }) {
  const text = useRef<HTMLTextAreaElement>(null);
  const put = (body: string, from: number, to: number) => {
    onChange({ ...memo, body });
    requestAnimationFrame(() => { text.current?.focus(); text.current?.setSelectionRange(from, to); });
  };
  const bold = () => {
    const { selectionStart: i, selectionEnd: j } = text.current!;
    const b = memo.body;
    if (i >= 2 && b.slice(i - 2, i) === '**' && b.slice(j, j + 2) === '**') put(b.slice(0, i - 2) + b.slice(i, j) + b.slice(j + 2), i - 2, j - 2);
    else put(`${b.slice(0, i)}**${b.slice(i, j)}**${b.slice(j)}`, i + 2, j + 2);
  };
  /** Starts every selected line with the mark, or takes it off when they all have it. */
  const lines = (mark: string) => {
    const { selectionStart: i, selectionEnd: j } = text.current!;
    const from = memo.body.lastIndexOf('\n', i - 1) + 1;
    const end = memo.body.indexOf('\n', j); const to = end < 0 ? memo.body.length : end;
    const was = memo.body.slice(from, to).split('\n');
    const all = was.every((l) => l.startsWith(mark));
    const now = was.map((l) => (all ? l.slice(mark.length) : mark + l.replace(/^(#{1,3}|[-*•])\s+/, ''))).join('\n');
    put(memo.body.slice(0, from) + now + memo.body.slice(to), was.length > 1 ? from : from + now.length, from + now.length);
  };
  const blocks = memoBlocks(memo.body);
  return (
    <div className="memo-edit">
      <div className="col">
        <div className="split">
          <label className="field"><span>To</span><input value={memo.to} onChange={(e) => onChange({ ...memo, to: e.target.value })} /></label>
          <label className="field"><span>From</span><input value={memo.from} onChange={(e) => onChange({ ...memo, from: e.target.value })} /></label>
        </div>
        <div className="field">
          <label htmlFor="memo-text"><span>Memo</span></label>
          <div className="memo-box">
            <div className="memo-tools" role="toolbar" aria-label="Formatting">
              <button type="button" className="btn small" onClick={bold}><b>Bold</b></button>
              <button type="button" className="btn small" onClick={() => lines('# ')}>Heading</button>
              <button type="button" className="btn small" onClick={() => lines('- ')}>Bullets</button>
            </div>
            <textarea id="memo-text" ref={text} value={memo.body} onChange={(e) => onChange({ ...memo, body: e.target.value })}
              onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); bold(); } }} />
          </div>
        </div>
      </div>
      <div className="memo-desk">
        <div className="memo-paper" role="img" aria-label="Preview of the memo">
          <div className="memo-head"><img src="/missinippi-logo.png" alt="" /><span>MEMO</span></div>
          <dl>
            {memo.to && <><dt>To</dt><dd>{memo.to}</dd></>}
            {memo.from && <><dt>From</dt><dd>{memo.from}</dd></>}
            <dt>Date</dt><dd>{fmt(todayIso())}</dd>
            <dt>Subject</dt><dd><b>{title}</b></dd>
            <dt>Revision</dt><dd>{rev}</dd>
          </dl>
          <div className="memo-body">
            {blocks.map((b, i) => b.kind === 'h' ? <h4 key={i}>{boldRuns(b.text)}</h4> : <p key={i} className={b.kind === 'li' ? 'li' : undefined}>{boldRuns(b.text)}</p>)}
          </div>
        </div>
      </div>
    </div>
  );
}
