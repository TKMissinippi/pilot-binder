// One document: who has signed it (or opened it), its settings and revisions, and everything one person did with it.
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { Flash, Loading, Modal, fmt, fmtDay, fmtShort, fmtTime, takeFlash, useAction, useLoad } from '../ui';
import { Reader } from '../reading/Reader';
import { DocIcon, RemindButton, audienceNames, count, docPath, home, initials, minutes, persons, useAudienceNames, type DocDetail, type PersonRow, type State } from './readingShared';

const STATE_LABEL: Record<State, string> = { signed: 'Signed', reading: 'Reading', not_opened: 'Not opened', overdue: 'Late', withdrawn: 'No longer asked' };
const STATE_CLASS: Record<State, string> = { signed: 'b-current', reading: 'b-pending', not_opened: 'b-na', overdue: 'b-expired', withdrawn: 'b-na' };
const ORDER: State[] = ['overdue', 'not_opened', 'reading', 'signed'];

/** "7 and 2 days before, then every 3 days". */
export function remindText(before: number[], every: number | null) {
  const days = [...before].sort((a, b) => b - a);
  const ahead = days.filter((x) => x > 0);
  const parts = [ahead.length ? `${ahead.join(' and ')} ${ahead.length === 1 && ahead[0] === 1 ? 'day' : 'days'} before` : '', days.includes(0) ? 'on the day' : ''].filter(Boolean);
  const late = every ? `every ${every === 1 ? 'day' : `${every} days`} once late` : '';
  return [...parts, late].filter(Boolean).join(', ').replace(/^./, (c) => c.toUpperCase()) || 'None';
}

export function ReadingDoc({ id, canManage }: { id: number; canManage: boolean }) {
  const doc = useLoad(() => api.get<DocDetail>(`/reading/${id}`), [id]);
  const names = useAudienceNames();
  const [filter, setFilter] = useState<'all' | State>('all');
  const [q, setQ] = useState('');
  const [person, setPerson] = useState<number | null>(null);
  const [reading, setReading] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [msg, setMsg] = useState<string | null>(takeFlash);
  const menu = useRef<HTMLDetailsElement>(null);
  const act = useAction();
  // Opened by a link to the other list (a notice, or its kind was changed since): moved under its own list.
  const here = doc.data && docPath(id, doc.data.kind);
  useEffect(() => { if (here && location.pathname !== here) { history.replaceState(null, '', here); navigate(here); } }, [here]);
  if (!doc.data) return <Loading error={doc.error} />;
  const d = doc.data;
  const cur = d.current ?? d.draft;
  const sign = d.kind === 'sign';
  const n = (s: State) => d.people.filter((p) => p.state === s).length;
  const outstanding = d.people.length - n('signed') - n('withdrawn');
  const states = ORDER.filter((s) => n(s) > 0);
  const on = filter !== 'all' && !states.includes(filter) ? 'all' : filter;
  const shown = d.people.filter((p) => (on === 'all' || p.state === on) && (!q || p.name.toLowerCase().includes(q.trim().toLowerCase())))
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.name.localeCompare(b.name));

  async function publishDraft() { const r = await act.run(() => api.post<{ asked: number }>(`/reading/${id}/publish`)); if (r) { setMsg(sign ? `Published. ${persons(r.asked)} notified.` : 'Published.'); doc.reload(); } }
  async function archive(archived: boolean) { if (await act.run(() => api.post(`/reading/${id}/archive`, { archived }))) { setArchiving(false); setMsg(archived ? null : 'Back in use.'); doc.reload(); } }
  const at = docPath(id, d.kind);
  const revise = d.draft ? 'Edit draft' : 'New revision';
  const go = (to: string) => () => { if (menu.current) menu.current.open = false; navigate(to); };

  return (
    <>
      <button className="btn link" onClick={() => navigate(home(d.kind).to)}>‹ {home(d.kind).label}</button>
      <div className="dl-title">
        <DocIcon category={d.category} memo={d.category === 'Memo' || !!cur?.memo} />
        <div className="grow">
          <h1>{d.title}</h1>
          <div className="muted">{[d.category, cur?.rev, cur && count(cur.pages, 'page'), d.current?.publishedAt && `Published ${fmtDay(d.current.publishedAt)}`].filter(Boolean).join(' · ')}</div>
        </div>
        <div className="row dl-actions">
          {canManage && sign && d.status === 'published' && outstanding > 0 && <RemindButton docId={id} className="btn primary" label={`Remind ${persons(outstanding)}`} onSent={() => doc.reload()} />}
          {cur && <button className={`btn${sign && outstanding ? '' : ' primary'}`} onClick={() => setReading(true)}>Read</button>}
          {!canManage && <a className="btn" href={`/api/reading/${id}/export`}>Export audit PDF</a>}
          {canManage && <details className="more-menu" ref={menu} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false; }}>
            <summary className="btn" role="button">More</summary>
            <div className="menu">
              <a href={`/api/reading/${id}/export`} onClick={() => { if (menu.current) menu.current.open = false; }}>Export audit PDF</a>
              <button onClick={go(`${at}/revision`)}>{revise}</button>
              {!sign && d.status !== 'archived' && <button onClick={go(`${at}/edit?require=1`)}>Make it required reading</button>}
              <button onClick={go(`${at}/edit`)}>Settings</button>
              {d.status !== 'archived' && <button onClick={() => { if (menu.current) menu.current.open = false; setArchiving(true); }}>Archive</button>}
            </div>
          </details>}
        </div>
      </div>
      <Flash msg={msg} onClose={() => setMsg(null)} />
      {act.err && <div className="flash err">{act.err}</div>}
      {d.draft && canManage && d.status !== 'archived' && <div className="flash warn"><span><b>{d.draft.rev}</b> is a draft. Nobody has been asked to read it.</span><span className="row dl-draft"><button className="btn small" onClick={() => navigate(`${at}/revision`)}>Edit</button><button className="btn small primary" disabled={act.busy} onClick={() => void publishDraft()}>Publish {d.draft.rev}</button></span></div>}
      {d.status === 'archived' && <div className="flash warn"><span>Archived. Signatures stay on file.</span>{canManage && <button className="btn small" disabled={act.busy} onClick={() => void archive(false)}>Put back in use</button>}</div>}
      <div className="dl-page">
        <div className="card dl-card">
          {sign ? (
            <>
              {d.people.length > 0 && (
                <div className="dl-tally">
                  <div className="dl-tally-top"><b className="num">{n('signed')} of {d.people.length}</b> signed</div>
                  <div className="dl-stack" aria-hidden="true">{(['signed', 'reading', 'not_opened', 'overdue'] as State[]).filter((s) => n(s)).map((s) => <i key={s} className={`s-${s}`} style={{ flexGrow: n(s) }} />)}</div>
                </div>
              )}
              {d.people.length > 0 && (
                <div className="dl-filters">
                  <div className="chips grow" role="group" aria-label="Status">
                    <button className={`chip ${on === 'all' ? 'on' : ''}`} aria-pressed={on === 'all'} onClick={() => setFilter('all')}>Everyone</button>
                    {states.map((s) => <button key={s} className={`chip ${on === s ? 'on' : ''}`} aria-pressed={on === s} onClick={() => setFilter(on === s ? 'all' : s)}><i className={`dl-dot s-${s}`} aria-hidden="true" />{STATE_LABEL[s]} {n(s)}</button>)}
                  </div>
                  {d.people.length > 8 && <input type="search" className="dl-search" placeholder="Search" aria-label="Search people" value={q} onChange={(e) => setQ(e.target.value)} />}
                </div>
              )}
              {!shown.length ? <div className="dl-empty">{d.people.length ? 'Nobody matches.' : d.status === 'draft' ? 'Not published yet.' : d.status === 'archived' ? 'Nobody signed it.' : 'Nobody has been asked to read it.'}</div>
                : <div className="dl-people" key={on}>{shown.map((p) => <PersonLine key={p.userId} p={p} docId={id} canRemind={canManage && d.status === 'published'} onReminded={() => doc.reload()} onOpen={() => setPerson(p.userId)} />)}</div>}
            </>
          ) : (
            <>
              <h2 className="dl-card-head">{d.readers.length ? `Opened by ${persons(d.readers.length)}` : 'Opened by'}</h2>
              {!d.readers.length ? <div className="dl-empty">Nobody has opened it yet.</div> : (
                <div className="dl-people">{d.readers.map((r) => (
                  <div key={r.userId} className="dl-person">
                    <span className="avatar" aria-hidden="true">{initials(r.name)}</span>
                    <div className="dl-main"><button className="dl-open" onClick={() => setPerson(r.userId)}>{r.name}</button><div className="small muted">{r.pagesSeen} of {count(d.current?.pages ?? 0, 'page')} · {minutes(r.seconds)}</div></div>
                    <span className="small muted">{fmtShort(r.lastAt)}</span>
                    <span className="chev" aria-hidden="true">›</span>
                  </div>
                ))}</div>
              )}
            </>
          )}
        </div>
        <aside className="col">
          <div className="card col">
            <div className="row between"><h2>Settings</h2>{canManage && <button className="btn link small" onClick={() => navigate(`${at}/edit`)}>Change</button>}</div>
            <dl className="dl-facts">
              <dt>For</dt><dd>{audienceNames(d.audience, names.tags, names.depts).join(', ')}</dd>
              {sign ? <>
                <dt>Due</dt><dd>{count(d.dueDays, 'day')} after it is sent</dd>
                <dt>Reminders</dt><dd>{remindText(d.remindBefore, d.remindEvery)}</dd>
                <dt>If late</dt><dd>{[d.notCurrent ? 'Not current' : 'Stays current', d.tellChief && 'chief pilot told'].filter(Boolean).join(', ')}</dd>
              </> : <><dt>To sign</dt><dd>No</dd></>}
            </dl>
          </div>
          <div className="card col">
            <div className="row between"><h2>Revisions</h2>{canManage && <button className="btn link small" onClick={() => navigate(`${at}/revision`)}>{revise}</button>}</div>
            {!d.revisions.length ? <div className="small muted">None published.</div> : (
              <ol className="dl-revs">
                {d.revisions.map((r, i) => (
                  <li key={r.id}>
                    <div className="row between"><b>{r.rev}</b><span className="small muted">{fmtDay(r.publishedAt)}</span></div>
                    {r.note && <div className="small">{r.note}</div>}
                    <div className="small muted">{count(r.pages, 'page')}{sign ? ` · ${r.signed} signed` : ''}{sign && i < d.revisions.length - 1 ? (r.resign ? ' · signed again' : ' · earlier signatures kept') : ''}</div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </aside>
      </div>
      {person != null && <PersonTimeline docId={id} userId={person} onClose={() => setPerson(null)} />}
      {reading && cur && <Reader api={api} revisionId={cur.id} onClose={() => { setReading(false); doc.reload(); }} />}
      {archiving && (
        <Modal title={`Archive ${d.title}?`} onClose={() => setArchiving(false)}>
          <div>{sign ? 'Nobody will be asked to read it any more. Signatures stay on file.' : 'It leaves Memos and manuals. You can put it back from Archived.'}</div>
          <div className="row"><button className="btn danger" disabled={act.busy} onClick={() => void archive(true)}>Archive</button><button className="btn" onClick={() => setArchiving(false)}>Cancel</button></div>
        </Modal>
      )}
    </>
  );
}

function PersonLine({ p, docId, canRemind, onReminded, onOpen }: { p: PersonRow; docId: number; canRemind: boolean; onReminded: () => void; onOpen: () => void }) {
  const signed = p.state === 'signed';
  return (
    <div className={`dl-person${signed ? '' : ' open'}`}>
      <span className="avatar" aria-hidden="true">{initials(p.name)}</span>
      <div className="dl-main">
        <button className="dl-open" onClick={onOpen}>{p.name}</button>
        <div className="small muted">{signed ? `${p.rev} · ${minutes(p.seconds)} reading` : [p.pagesSeen ? `${p.pagesSeen} of ${count(p.pages, 'page')}` : p.state === 'overdue' && 'Not opened', `due ${fmtShort(p.dueOn)}`, p.remindedAt && `reminded ${fmtShort(p.remindedAt)}`].filter(Boolean).join(' · ').replace(/^./, (c) => c.toUpperCase())}</div>
      </div>
      {p.quick && <span className="badge b-due30" title="Under 5 seconds a page">Quick read</span>}
      {signed ? <span className="dl-when small"><span className="ok-text">✓ {fmtShort(p.signedAt)}</span>{p.daysLate > 0 && <span className="muted"> · {count(p.daysLate, 'day')} late</span>}</span>
        : <span className={`badge ${STATE_CLASS[p.state]}`}>{p.state === 'overdue' ? `${count(p.daysLate, 'day')} late` : STATE_LABEL[p.state]}</span>}
      {canRemind && !signed ? <RemindButton docId={docId} userId={p.userId} onSent={onReminded} /> : <span className="chev" aria-hidden="true">›</span>}
    </div>
  );
}

interface Event { at: string; kind: string; text: string; rev?: string; page?: number; seconds?: number; device?: string | null }
interface Timeline {
  doc: { id: number; title: string }; person: { id: number; name: string }; summary: PersonRow | null;
  signature: { at: string; statement: string; sha256: string; rev: string; png: string | null } | null;
  events: Event[];
}
type Sitting = { at: string; kind: 'sitting'; pages: Event[]; seconds: number };
/** Pages opened one after another on the same screen are one sitting: "Read pages 1 to 4, 3 min". */
function sittings(events: Event[]): (Event | Sitting)[] {
  const out: (Event | Sitting)[] = [];
  for (const e of events) {
    const last = out.at(-1);
    const prev = last && 'pages' in last ? last.pages.at(-1)! : null;
    if (e.kind === 'page' && prev && prev.device === e.device && prev.rev === e.rev && Date.parse(e.at) - Date.parse(prev.at) < 30 * 60_000) { (last as Sitting).pages.push(e); (last as Sitting).seconds += e.seconds ?? 0; }
    else out.push(e.kind === 'page' ? { at: e.at, kind: 'sitting', pages: [e], seconds: e.seconds ?? 0 } : e);
  }
  return out;
}
/** "1 to 4, 7" from the pages opened. */
function pageRange(pages: number[]) {
  const l = [...new Set(pages)].sort((a, b) => a - b);
  const runs: number[][] = [];
  for (const p of l) { const r = runs.at(-1); if (r && r[r.length - 1] === p - 1) r.push(p); else runs.push([p]); }
  return `page${l.length === 1 ? '' : 's'} ${runs.map((r) => (r.length === 1 ? r[0] : `${r[0]} to ${r[r.length - 1]}`)).join(', ')}`;
}

function PersonTimeline({ docId, userId, onClose }: { docId: number; userId: number; onClose: () => void }) {
  const t = useLoad(() => api.get<Timeline>(`/reading/${docId}/people/${userId}`), [docId, userId]);
  const s = t.data?.summary;
  return (
    <Modal title={t.data?.person.name ?? 'Loading…'} onClose={onClose} wide>
      {!t.data ? <Loading error={t.error} /> : (
        <>
          <div className="muted">{t.data.doc.title}</div>
          <div className="dl-tl">
            <div className="col">
              {s && (
                <dl className="dl-facts">
                  <dt>Status</dt><dd><span className={`badge ${STATE_CLASS[s.state]}`}>{STATE_LABEL[s.state]}</span></dd>
                  <dt>Sent</dt><dd>{fmtDay(s.assignedAt)}</dd>
                  <dt>Due</dt><dd>{fmt(s.dueOn)}{s.daysLate ? ` (${count(s.daysLate, 'day')} late)` : ''}</dd>
                  <dt>Pages</dt><dd>{s.pagesSeen} of {s.pages}</dd>
                  <dt>Time</dt><dd>{s.seconds ? minutes(s.seconds) : 'None'}{s.quick ? ' (quick read)' : ''}</dd>
                </dl>
              )}
              {t.data.signature && (
                <figure className="dl-sig">
                  {t.data.signature.png && <img src={t.data.signature.png} alt={`Signature of ${t.data.person.name}`} />}
                  <figcaption className="small"><b>Signed {fmtTime(t.data.signature.at)}</b><br />{t.data.signature.statement}<br /><span className="muted">Signature ID {t.data.signature.sha256.slice(0, 16)}</span></figcaption>
                </figure>
              )}
            </div>
            <ol className="dl-events">
              {!t.data.events.length && <li><span>Nothing yet.</span></li>}
              {sittings(t.data.events).map((e, i) => 'pages' in e ? (
                <li key={i} className="k-page">
                  <time className="small muted">{fmtTime(e.at)}</time>
                  <details><summary>Opened {pageRange(e.pages.map((p) => p.page!))} <span className="muted">· {minutes(e.seconds)}{e.pages[0].device ? ` · ${e.pages[0].device}` : ''}{e.pages[0].rev ? ` · ${e.pages[0].rev}` : ''}</span></summary>
                    <ul>{e.pages.map((p, j) => <li key={j} className="small"><span>Page {p.page}</span><span className="muted">{new Date(p.at).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' })}</span><span className="muted">{p.seconds ? minutes(p.seconds) : 'Skipped past'}</span></li>)}</ul>
                  </details>
                </li>
              ) : (
                <li key={i} className={`k-${e.kind}`}><time className="small muted">{fmtTime(e.at)}</time><span>{e.kind === 'signed' ? `Signed ${e.rev ?? ''}` : e.text}</span></li>
              ))}
            </ol>
          </div>
        </>
      )}
    </Modal>
  );
}
