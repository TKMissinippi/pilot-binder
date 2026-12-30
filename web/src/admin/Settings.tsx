import { useEffect, useState } from 'react';
import type React from 'react';
import { navigate } from '../router';
import { api, type Me } from '../api';
import { fmtTime, Loading, Modal, useAction, useLoad } from '../ui';
import { Said, useUnsaved } from './adminKit';

interface S { renewalWindowDays: number; autoSync: boolean; pilotsCanSeeDocs: boolean; pilotsCurrencyOnly: boolean; pilotsCanUpload: boolean; pilotsCanEditProfile: boolean; idleMinutes: number; absoluteHours: number; maxFailedAttempts: number; minPasswordLength: number; twoStepStaff: boolean; twoStepPilots: boolean; selfServiceReset: boolean; reminderHour: number; backupHour: number; backupKeepDays: number; backupEveryHours: number; backupKeepMonths: number; retentionNote: string; staffPortalUrl: string; emailApproversQueue: boolean; emailSendersResults: boolean }
interface Sharing { who: string[]; wide: string[] }
interface Storage { kind: string; check: { ok: boolean; detail?: string }; sharing?: Sharing | null; recordsCopy?: { folder: string; last: { at: string; ok: boolean; files: string[]; error?: string; sharing: Sharing | null } | null } | null; counts: { state: string; n: number }[]; stuck: { id: number; filename: string; attempts: number; last_error: string }[]; lastReconcile: any; text: { on: boolean; counts: Record<string, number>; failed: { id: number; filename: string; last_error: string | null }[] }; issues: { id: number; kind: string; filename: string | null; pilot_name: string | null; detail: string | null; created_at: string }[] }

type Tone = 'warn' | 'bad' | null;
type K = keyof S;
/** One setting: a switch, a number with its unit, an hour of the day, or a short list to pick from. */
type Row =
  | { kind: 'switch'; k: K; label: string; help?: string; invert?: boolean }
  | { kind: 'number'; k: K; label: string; help?: string; min: number; max: number; unit: string }
  | { kind: 'hour'; k: K; label: string; help?: string }
  | { kind: 'pick'; k: K; label: string; help?: string; options: [number, string][] };
interface Block { title?: string; rows: Row[] }

// The page is cut by subject, one section on screen at a time (/settings/<id>). To add a setting, add a row to its section.
const SECTIONS = [
  { id: 'pilots', label: 'Pilots', about: '' },
  { id: 'signing-in', label: 'Signing in', about: '' },
  { id: 'training', label: 'Training and reminders', about: '' },
  { id: 'backups', label: 'Backups and master key', about: '' },
  { id: 'storage', label: 'Storage and records', about: '' },
  { id: 'portal', label: 'Staff portal', about: '' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

const BLOCKS: Partial<Record<SectionId, Block[]>> = {
  pilots: [{ rows: [
    // The setting is "pilots see only how current they are"; said the other way round, as what pilots can do.
    { kind: 'switch', k: 'pilotsCurrencyOnly', invert: true, label: 'Pilots can open their filed documents' },
    { kind: 'switch', k: 'pilotsCanUpload', label: 'Pilots can send documents from their phone' },
    { kind: 'switch', k: 'pilotsCanEditProfile', label: 'Pilots can edit their personal details', help: 'Date of birth and licence need approval' },
  ] }],
  'signing-in': [
    { title: 'Two-step sign-in', rows: [
      { kind: 'switch', k: 'twoStepStaff', label: 'Two-step sign-in for staff' },
      { kind: 'switch', k: 'twoStepPilots', label: 'Two-step sign-in for pilots' },
    ] },
    { title: 'Passwords', rows: [
      { kind: 'switch', k: 'selfServiceReset', label: 'Let people reset their own password by email' },
      { kind: 'number', k: 'minPasswordLength', label: 'Shortest password', min: 10, max: 128, unit: 'characters' },
      { kind: 'number', k: 'maxFailedAttempts', label: 'Wrong passwords allowed from one place', min: 3, max: 20, unit: 'tries' },
    ] },
    { title: 'Sessions', rows: [
      { kind: 'number', k: 'idleMinutes', label: 'Sign out after idle', min: 5, max: 240, unit: 'minutes' },
      { kind: 'number', k: 'absoluteHours', label: 'Longest session', min: 1, max: 72, unit: 'hours' },
    ] },
  ],
  training: [{ rows: [
    { kind: 'switch', k: 'autoSync', label: 'Update binders when tags change' },
    { kind: 'number', k: 'renewalWindowDays', label: 'Early renewal keeps the date', min: 0, max: 365, unit: 'days' },
    // The reminder hour and the approval emails are on Reminders, with everything else people are told.
  ] }],
  backups: [{ title: 'Schedule', rows: [
    { kind: 'hour', k: 'backupHour', label: 'Nightly backup at' },
    { kind: 'pick', k: 'backupEveryHours', label: 'Extra backup during the day', options: [[0, 'None'], ...[1, 2, 3, 4, 6, 8, 12].map((h): [number, string] => [h, h === 1 ? 'Every hour' : `Every ${h} hours`])] },
    { kind: 'number', k: 'backupKeepDays', label: 'Keep daily backups', min: 7, max: 3650, unit: 'days' },
    { kind: 'number', k: 'backupKeepMonths', label: 'Keep one backup a month for', min: 0, max: 240, unit: 'months' },
  ] }],
};
const hourLabel = (h: number) => (h === 0 ? 'Midnight' : h === 12 ? 'Noon' : `${h % 12}:00 ${h < 12 ? 'a.m.' : 'p.m.'}`);
interface KeyCopiesData { fingerprint: string; confirmed: { where: string; people: string; at: string; by: string; fingerprint: string } | null }

/** What is missing before the master key copies can be confirmed, in plain words, or null when both boxes are filled in. */
export function keyCopiesGap(where: string, people: string): string | null {
  const w = where.trim().length >= 3, p = people.trim().length >= 3;
  if (!w && !p) return 'Fill in both boxes first: where the two copies are kept, and who can get to them.';
  if (!w) return 'Fill in where the two copies are kept first.';
  if (!p) return 'Fill in who can get to the copies first, for example two job titles.';
  return null;
}

/** Where the master key's copies are kept, and who can get to them (docs/DISASTER-RECOVERY.md). The key itself never shows here. */
function KeyCopies({ k, onSaved }: { k: { data: KeyCopiesData | null; error: string | null; reload: () => void }; onSaved: () => void }) {
  const [where, setWhere] = useState<string | null>(null);
  const [people, setPeople] = useState<string | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  if (!k.data) return <section className="card"><Loading error={k.error} /></section>;
  const c = k.data.confirmed;
  const stale = c && c.fingerprint !== k.data.fingerprint;
  const whereNow = where ?? c?.where ?? '';
  const peopleNow = people ?? c?.people ?? '';
  return (
    <section className="card col">
      <h2>Master key copies</h2>
      <div className="adm-lines">
        <div className="adm-line"><span>This server's key</span><b>{k.data.fingerprint}</b></div>
        <div className="adm-line"><span>{c ? `Last confirmed ${fmtTime(c.at)} by ${c.by}: ${c.where} (${c.people})` : 'Not confirmed yet'}</span>{(!c || stale) && <span className="badge b-expired">{stale ? 'Older key' : 'To do'}</span>}</div>
      </div>
      <div className="small">Keep two copies away from this server: one in the password vault, one sealed offline. Check them once a year. Without the key, the data and every backup are lost.</div>
      {err && <div className="flash err">{err}</div>}
      {missing && <div className="flash err">{missing}</div>}
      <label className="field"><span className="small">Where the copies are</span><input value={whereNow} onChange={(e) => { setWhere(e.target.value); setMissing(null); }} placeholder='Vault entry "PTR master key", sealed envelope in the office safe' /></label>
      <label className="field"><span className="small">Who can get to them</span><input value={peopleNow} onChange={(e) => { setPeople(e.target.value); setMissing(null); }} placeholder="Director of Flight Operations, IT manager" /></label>
      <div><button className="btn primary" disabled={busy} onClick={async () => {
        const gap = keyCopiesGap(whereNow, peopleNow);
        if (gap) { setMissing(gap); return; }
        const r = await run(() => api.post('/key-copies', { where: whereNow.trim(), people: peopleNow.trim() })); if (r) { k.reload(); onSaved(); }
      }}>I checked both copies</button></div>
      <details className="how"><summary>For IT: how to check a copy</summary><div className="small muted">On the server, open PowerShell as administrator in the install's app\deploy\windows folder (usually <code>cd C:\PilotBinder\app\deploy\windows</code>). Run <code>.\pb.cmd key-check --key-file &lt;copy&gt;</code> and compare the fingerprint.</div></details>
    </section>
  );
}

export function Settings({ path }: { me: Me; path: string }) {
  const s = useLoad(() => api.get<S>('/settings'));
  const st = useLoad(() => api.get<Storage>('/storage'));
  const k = useLoad(() => api.get<KeyCopiesData>('/key-copies'));
  const [flash, setFlash] = useState<string | null>(null);
  const [fixing, setFixing] = useState<Storage['issues'][number] | null>(null);
  const { busy, err, setErr, run } = useAction();
  // "Saved." belongs to the section it was said in.
  useEffect(() => { setFlash(null); setErr(null); }, [path]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!s.data) return <Loading error={s.error} />;
  const d = s.data;
  const save = async (patch: Partial<S>) => { const r = await run(() => api.patch<S>('/settings', patch)); if (r) { s.setData(r); setFlash('Saved.'); } };
  // /settings shows the first section (on a phone: the list of sections); /settings/<id> shows that one.
  const picked = SECTIONS.find((x) => x.id === path.split('/')[2]);
  const section = picked ?? SECTIONS[0];
  // What needs a look, said on the section's own line in the list.
  const storageBad = st.data ? !st.data.check.ok || st.data.stuck.length > 0 || st.data.issues.length > 0 : false;
  const notes: Partial<Record<SectionId, { text: string; tone: Tone }>> = {
    ...(d.twoStepStaff ? {} : { 'signing-in': { text: 'Two-step sign-in is off for staff', tone: 'warn' as Tone } }),
    ...(k.data && (!k.data.confirmed || k.data.confirmed.fingerprint !== k.data.fingerprint) ? { backups: { text: 'Master key copies to confirm', tone: 'bad' as Tone } } : {}),
    ...(storageBad ? { storage: { text: 'Document storage needs a look', tone: 'bad' as Tone } } : {}),
  };
  const row = (r: Row) => {
    const text = <span className="set-text"><b>{r.label}</b>{r.help && <span className="small muted">{r.help}</span>}</span>;
    if (r.kind === 'switch') return <label key={r.k} className="set-row">{text}<input type="checkbox" role="switch" className="switch" checked={!!d[r.k] !== !!r.invert} disabled={busy} onChange={(e) => save({ [r.k]: e.target.checked !== !!r.invert } as Partial<S>)} /></label>;
    if (r.kind === 'number') return <NumberField key={r.k} text={text} label={r.label} unit={r.unit} min={r.min} max={r.max} value={d[r.k] as number} onSave={(v) => save({ [r.k]: v } as Partial<S>)} />;
    const options: [number, string][] = r.kind === 'hour' ? Array.from({ length: 24 }, (_, h): [number, string] => [h, hourLabel(h)]) : r.options.some(([v]) => v === d[r.k]) ? r.options : [...r.options, [d[r.k] as number, `Every ${d[r.k]} hours`]];
    return <label key={r.k} className="set-row">{text}<select className="set-input" value={d[r.k] as number} disabled={busy} onChange={(e) => save({ [r.k]: Number(e.target.value) } as Partial<S>)}>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>;
  };
  return (
    <div className={`settings${picked ? ' in-section' : ''}`}>
      <div className="set-head"><h1>Admin settings</h1></div>
      <button className="btn link set-back" onClick={() => navigate('/settings')}>‹ All settings</button>
      <h1 className="set-title">{section.label}</h1>
      <Said msg={flash} onClose={() => setFlash(null)} err={err} onErr={() => setErr(null)} />
      <div className="set-layout">
        <nav className="card set-nav" aria-label="Settings sections">
          {SECTIONS.map((x) => {
            const n = notes[x.id];
            return (
              <button key={x.id} className={x.id === section.id ? 'on' : ''} aria-current={x.id === section.id ? 'page' : undefined} onClick={() => navigate(`/settings/${x.id}`)}>
                <span className="set-text"><b>{x.label}</b><span className={`small ${n ? `set-note ${n.tone}` : 'muted'}`}>{n?.text}</span></span>
                {n && <span className={`dot ${n.tone}`} aria-hidden="true" />}
                <span className="chev" aria-hidden="true">›</span>
              </button>
            );
          })}
        </nav>
        <div className="set-panel col" style={{ gap: 20 }}>
          {(BLOCKS[section.id] ?? []).map((b, i) => (
            <section key={b.title ?? i} className="card set-card" aria-label={b.title ?? section.label}>
              <h2>{b.title ?? section.label}</h2>
              {b.rows.map(row)}
            </section>
          ))}
          {section.id === 'backups' && <>
            <KeyCopies k={k} onSaved={() => setFlash('Saved. PTR reminds you again in a year.')} />
          </>}
          {section.id === 'portal' && (
            <section className="card col">
              <h2>Staff portal</h2>
              <PortalAddress value={d.staffPortalUrl} onSave={(v) => save({ staffPortalUrl: v })} />
            </section>
          )}
          {section.id === 'storage' && <>
            <section className="card adm-card">
              <div className="adm-head"><h2>Document storage</h2>
                <button className="btn small" disabled={busy} onClick={async () => { const r = await run(() => api.post('/storage/reconcile')); if (r) { setFlash('Check finished.'); st.reload(); } }}>Check now</button></div>
              {!st.data ? <div className="adm-empty"><Loading error={st.error} /></div> : <>
                <div className="adm-lines">
                  <Line label="Kept in" bad={!st.data.check.ok} note={st.data.check.ok ? st.data.lastReconcile && `Last checked ${fmtTime(st.data.lastReconcile.at)}` : st.data.check.detail} testid="storage-state">{st.data.kind === 'sharepoint' ? 'SharePoint, with a copy on the server' : 'This server, encrypted'} · {st.data.check.ok ? 'working' : 'not working'}</Line>
                  <Line label="Documents">{st.data.counts.map((c) => `${c.n} ${c.state === 'stored' ? 'stored' : 'waiting to copy'}`).join(', ') || 'None yet'}</Line>
                  <Line label="Searchable text" note={textNote(st.data.text)}>{st.data.text.counts.done ?? 0} read{st.data.text.failed.length > 0 && <> <button className="adm-quiet" disabled={busy} onClick={async () => { const r = await run(() => api.post<{ documents: number }>('/storage/text/retry')); if (r) { setFlash(`Reading ${r.documents} documents again.`); st.reload(); } }}>Read again</button></>}</Line>
                  {st.data.kind === 'sharepoint' && <SharingLine label="Binder library" s={st.data.sharing} />}
                  {st.data.recordsCopy && <>
                    <Line label={`Nightly records copy ("${st.data.recordsCopy.folder}")`} bad={st.data.recordsCopy.last?.ok === false} note={st.data.recordsCopy.last?.error ?? 'Expiry dates, training history, bookings and audit log'}>
                      {!st.data.recordsCopy.last ? 'Not made yet' : `${st.data.recordsCopy.last.ok ? 'Made' : 'Failed'} ${fmtTime(st.data.recordsCopy.last.at)}`} <button className="adm-quiet" disabled={busy} onClick={async () => { const r = await run(() => api.post<{ ok: boolean; error?: string }>('/storage/records-copy')); if (r) { setFlash(r.ok ? 'Records copied to SharePoint.' : `The records copy failed: ${r.error}`); st.reload(); } }}>Copy now</button></Line>
                    {st.data.recordsCopy.last && <SharingLine label="Records folder" s={st.data.recordsCopy.last.sharing} />}</>}
                  {st.data.stuck.map((x) => <Line key={x.id} label={x.filename} bad note={x.last_error}>Keeps failing to copy</Line>)}
                  {st.data.issues.map((i) => <Line key={i.id} label={`${i.filename ?? 'A document'}${i.pilot_name ? `, ${i.pilot_name}` : ''}`} bad note={[i.kind.replace(/_/g, ' '), i.detail, fmtTime(i.created_at)].filter(Boolean).join(' · ')}><button className="adm-quiet" onClick={() => setFixing(i)}>Mark resolved</button></Line>)}
                </div>
              </>}
            </section>
            <section className="card col">
              <h2>How long records are kept</h2>
              <RetentionNote value={d.retentionNote} onSave={(v) => save({ retentionNote: v })} />
            </section>
          </>}
        </div>
      </div>
      {fixing && <Resolve issue={fixing} onClose={() => setFixing(null)} onDone={() => { setFixing(null); st.reload(); }} />}
    </div>
  );
}

function Line({ label, note, bad, testid, children }: { label: string; note?: React.ReactNode; bad?: boolean; testid?: string; children: React.ReactNode }) {
  return <div className="adm-line" data-testid={testid}><span>{label}{note && <span className={`sub${bad ? ' bad' : ''}`}>{note}</span>}</span><span>{children}</span></div>;
}

/** Who a SharePoint folder is shared with: it should be the office's admins only (docs/SHAREPOINT.md). */
function SharingLine({ label, s }: { label: string; s: Sharing | null | undefined }) {
  if (!s) return <Line label={`${label} shared with`} note="Check in SharePoint that only the office's admins can open it">PTR can't see</Line>;
  return <Line label={`${label} shared with`} bad={s.wide.length > 0} note={s.wide.length > 0 && `Shared too widely: ${s.wide.join(', ')}. Ask IT to remove that.`}>{s.who.join(', ') || 'Nobody listed'}</Line>;
}

function Resolve({ issue, onClose, onDone }: { issue: Storage['issues'][number]; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState('');
  const { busy, err, run } = useAction();
  return (
    <Modal title={issue.filename ?? 'Mark resolved'} onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      <form className="col" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api.post(`/storage/issues/${issue.id}/resolve`, { note: note.trim() }))) onDone(); }}>
        <label className="field"><span>What did you do about it?</span><input autoFocus value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row"><button className="btn primary" disabled={busy || !note.trim()}>Mark resolved</button><button type="button" className="btn" onClick={onClose}>Cancel</button></div>
      </form>
    </Modal>
  );
}

function NumberField({ text, label, unit, value, min, max, onSave }: { text: React.ReactNode; label: string; unit: string; value: number; min: number; max: number; onSave: (v: number) => void }) {
  const [v, setV] = useState(String(value));
  const [bad, setBad] = useState(false);
  return (
    <label className="set-row">{text}
      <span className="set-num"><input className="set-input" type="number" aria-label={`${label} (${unit})`} aria-invalid={bad} min={min} max={max} value={v} onChange={(e) => { setV(e.target.value); setBad(false); }}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        onBlur={() => { const n = Number(v); if (n === value) return; if (v !== '' && Number.isInteger(n) && n >= min && n <= max) onSave(n); else setBad(true); }} />
        <span className="small muted">{unit}</span>
        {bad && <span className="tiny set-range">From {min} to {max}. <button type="button" className="btn link tiny" onClick={() => { setV(String(value)); setBad(false); }}>Put back {value}</button></span>}
      </span>
    </label>
  );
}
/** Where the staff portal on the company website is. PTR's menu and the phone app link back to it. */
function PortalAddress({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  useUnsaved(v.trim() !== value);
  return (
    <form className="col" onSubmit={(e) => { e.preventDefault(); onSave(v.trim()); }}>
      <label className="field"><span>Web address</span><input type="url" value={v} placeholder="https://missinippiair.ca/portal" onChange={(e) => setV(e.target.value)} />
        <span className="hint">Adds a link back to the portal in PTR's menu and on the phone.</span></label>
      <div><button className="btn primary" disabled={v.trim() === value}>Save</button></div>
    </form>
  );
}

function RetentionNote({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  useUnsaved(v !== value);
  return <><label className="field"><span className="sr-only">How long records are kept</span><textarea value={v} onChange={(e) => setV(e.target.value)} placeholder="Offboarded pilots' records: 5 years" /></label><div><button className="btn primary" disabled={v === value} onClick={() => onSave(v)}>Save note</button></div></>;
}

/** What is left to read, or couldn't be: "3 waiting, 2 with no text found". */
function textNote(t: Storage['text']) {
  const c = t.counts;
  return [c.pending && `${c.pending} waiting`, c.no_text && `${c.no_text} with no text found`, c.failed && `${c.failed} could not be read (${t.failed.slice(0, 3).map((f) => f.filename).join(', ')}${c.failed > 3 ? '…' : ''})`,
    !t.on && 'turned off on this server (ask IT)'].filter(Boolean).join(', ');
}
