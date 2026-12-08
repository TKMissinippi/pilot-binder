// Admin tools > Go-live checklist (server/src/lib/golive.ts): what must be true before real pilot records go in.
// Items the app can see are checked live; work done outside the app is recorded here by the person who did it.
import { useState } from 'react';
import { api } from '../api';
import { fmtTime, Loading, todayIso, useAction, useLoad } from '../ui';

type Status = 'done' | 'todo' | 'due' | 'na';
interface Recorded { at: string; by: string; note?: string; date?: string; hours?: number; company?: string; fixed?: boolean }
interface Item { id: string; group: string; label: string; why: string; status: Status; detail: string; kind: 'auto' | 'record' | 'key'; who: 'it' | 'office'; steps?: string[]; askIt?: string; record?: Recorded | null }
interface KeyInfo { fingerprint: string; confirmed: { where: string; people: string; at: string; by: string; second?: { at: string; by: string } } | null; canBeSecond: boolean }
interface Data { version: string; items: Item[]; summary: { done: number; total: number; readyForRealRecords: boolean }; canRecord: boolean; key: KeyInfo }

const ICON: Record<Status, [string, string]> = { done: ['ok', '✓'], todo: ['warn', '!'], due: ['fail', '!'], na: ['off', '–'] };
const WORD: Record<Status, string> = { done: 'Done', todo: 'To do', due: 'Needs doing again', na: 'Not needed' };

export function GoLive() {
  const d = useLoad(() => api.get<Data>('/go-live'));
  const [flash, setFlash] = useState<string | null>(null);
  if (!d.data) return <><h1>Go-live checklist</h1><Loading error={d.error} /></>;
  const { items, summary } = d.data;
  const groups = [...new Set(items.map((i) => i.group))];
  const saved = (msg: string) => { setFlash(msg); d.reload(); };
  return (
    <>
      <div><h1>Go-live checklist</h1><div className="muted small">What must be in place before real pilot records go in. Items marked <b>IT</b> need someone on the server: copy the message for them.</div></div>
      <div className={`flash ${summary.readyForRealRecords ? 'ok' : 'warn'}`} role="status">
        {summary.readyForRealRecords ? 'Everything is done. The binder is ready for real pilot records.' : `${summary.done} of ${summary.total} done.`}
        <span className="tiny"> Version {d.data.version} installed.</span>
      </div>
      {flash && <div className="flash ok" role="status">{flash}</div>}
      {groups.map((g) => (
        <section key={g} className="card col" style={{ gap: 0, padding: 0 }}>
          <h2 style={{ padding: '14px 20px 0', margin: 0 }}>{g}</h2>
          {items.filter((i) => i.group === g).map((i) => <Row key={i.id} i={i} data={d.data!} onSaved={saved} />)}
        </section>
      ))}
    </>
  );
}

function Row({ i, data, onSaved }: { i: Item; data: Data; onSaved: (msg: string) => void }) {
  const [open, setOpen] = useState(false);
  const { busy, err, run } = useAction();
  const [copied, setCopied] = useState(false);
  const [cls, icon] = ICON[i.status];
  return (
    <div className="health-row" data-status={i.status} data-item={i.id}>
      <span className={`health-icon ${cls}`} aria-label={WORD[i.status]}>{icon}</span>
      <div className="grow col" style={{ gap: 6 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}><b>{i.label}</b>{i.who === 'it' && <span className="badge">IT</span>}<span className="tiny muted">{WORD[i.status]}</span></div>
        <div className="small">{i.detail}</div>
        {i.status !== 'done' && i.status !== 'na' && <div className="small muted">{i.group.startsWith('Try') ? 'How' : 'Why'}: {i.why}</div>}
        {i.steps && i.status !== 'done' && <details><summary className="small">How to do it</summary><ol className="small" style={{ margin: '6px 0 0', paddingLeft: 20, display: 'grid', gap: 4 }}>{i.steps.map((s, n) => <li key={n}>{s}</li>)}</ol></details>}
        {i.askIt && i.status !== 'done' && i.status !== 'na' && <div className="row" style={{ gap: 8 }}>
          <button className="btn small" onClick={async () => { try { await navigator.clipboard.writeText(i.askIt!); setCopied(true); } catch { setCopied(false); } }}>{copied ? 'Copied' : 'Copy a message for IT'}</button>
          <details><summary className="tiny muted">Show it</summary><p className="small" style={{ margin: '6px 0 0' }}>{i.askIt}</p></details>
        </div>}
        {i.id === 'two-step' && i.status === 'todo' && data.canRecord && <div><button className="btn small primary" disabled={busy} onClick={async () => { if (await run(() => api.patch('/settings', { twoStepStaff: true }))) onSaved('Two-step sign-in is on. Each staff member sets up an authenticator app at their next sign-in.'); }}>Turn it on</button></div>}
        {i.kind === 'key' && <KeyCheck k={data.key} canRecord={data.canRecord} onSaved={onSaved} />}
        {i.id === 'pentest' && data.canRecord && <div><a className="btn small" href="/api/go-live/pentest-scope" download>Download the scope document for the testers</a></div>}
        {i.kind === 'record' && data.canRecord && (open
          ? <RecordForm i={i} onDone={(m) => { setOpen(false); onSaved(m); }} onCancel={() => setOpen(false)} />
          : <div className="row" style={{ gap: 8 }}>
            <button className={`btn small ${i.status === 'done' ? '' : 'primary'}`} onClick={() => setOpen(true)}>{i.status === 'done' ? 'Record it again' : i.group.startsWith('Try') ? 'It works' : 'Record it'}</button>
            {i.record && <button className="btn small link" disabled={busy} onClick={async () => { if (await run(() => api.del(`/go-live/${i.id}`))) onSaved(`"${i.label}" is back to to-do.`); }}>Undo</button>}
          </div>)}
        {err && <div className="flash err">{err}</div>}
      </div>
    </div>
  );
}

function RecordForm({ i, onDone, onCancel }: { i: Item; onDone: (msg: string) => void; onCancel: () => void }) {
  const [date, setDate] = useState(todayIso());
  const [note, setNote] = useState('');
  const [hours, setHours] = useState('');
  const [company, setCompany] = useState('');
  const [fixed, setFixed] = useState<boolean | null>(null);
  const { busy, err, run } = useAction();
  const drill = i.id === 'drill', pen = i.id === 'pentest';
  const save = async () => {
    const body = { date, note: note.trim() || undefined, ...(drill && hours ? { hours: Number(hours) } : {}), ...(pen ? { company: company.trim(), fixed: fixed ?? undefined } : {}) };
    if (await run(() => api.post(`/go-live/${i.id}`, body))) onDone(`Recorded: ${i.label}.`);
  };
  return (
    <div className="setup-box col" style={{ gap: 8 }}>
      <label className="field" style={{ maxWidth: 200 }}><span className="small">Date</span><input type="date" max={todayIso()} value={date} onChange={(e) => setDate(e.target.value)} /></label>
      {drill && <label className="field" style={{ maxWidth: 200 }}><span className="small">How long it took (hours)</span><input type="number" min={0} step={0.5} value={hours} onChange={(e) => setHours(e.target.value)} /></label>}
      {pen && <>
        <label className="field"><span className="small">Company that did the test</span><input value={company} onChange={(e) => setCompany(e.target.value)} /></label>
        <div className="small">Are the serious findings fixed?</div>
        <div className="row" style={{ gap: 16 }}>
          <label className="check"><input type="radio" checked={fixed === true} onChange={() => setFixed(true)} /> Yes, or there were none</label>
          <label className="check"><input type="radio" checked={fixed === false} onChange={() => setFixed(false)} /> Not yet</label>
        </div>
      </>}
      <label className="field"><span className="small">{drill ? 'What happened (backup used, anything that went wrong)' : 'Note (optional)'}</span><input value={note} onChange={(e) => setNote(e.target.value)} /></label>
      {err && <div className="flash err">{err}</div>}
      <div className="row" style={{ gap: 8 }}><button className="btn small primary" disabled={busy} onClick={save}>Save</button><button className="btn small" onClick={onCancel}>Cancel</button></div>
    </div>
  );
}

function KeyCheck({ k, canRecord, onSaved }: { k: KeyInfo; canRecord: boolean; onSaved: (msg: string) => void }) {
  const { busy, err, run } = useAction();
  const c = k.confirmed;
  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="small">This server's key fingerprint: <b>{k.fingerprint}</b>. A stored copy must show the same.</div>
      {c && <div className="small">Copies: {c.where} ({c.people}). Confirmed by {c.by}, {fmtTime(c.at)}{c.second ? `; checked by ${c.second.by}, ${fmtTime(c.second.at)}` : ''}.</div>}
      {!c && canRecord && <div><a className="btn small primary" href="/settings/backups">Confirm the copies in Admin settings</a></div>}
      {k.canBeSecond && <div><button className="btn small primary" disabled={busy} onClick={async () => { if (await run(() => api.post('/key-copies/second'))) onSaved('Thank you. The master key copies are now checked by two people.'); }}>I am the second person: I checked them</button></div>}
      {err && <div className="flash err">{err}</div>}
    </div>
  );
}
