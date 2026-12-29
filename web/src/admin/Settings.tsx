import { useState } from 'react';
import type React from 'react';
import { navigate } from '../router';
import { api, type Me } from '../api';
import { fmtTime, Flash, Help, Loading, useAction, useLoad } from '../ui';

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
      { kind: 'number', k: 'maxFailedAttempts', label: 'Lock after failed sign-ins', min: 3, max: 20, unit: 'tries' },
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
  if (!w && !p) return 'Fill in both boxes first: where the two copies are kept, and who can get to them. The grey text is only an example.';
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
      <div className="small">Two copies, kept off the server. Key: <b>{k.data.fingerprint}</b><Help>One key unlocks the data and every backup. Keep two copies away from this server: one in the password vault that two people can open, one sealed offline. Once a year, ask IT to check both copies still match this key.</Help></div>
      <details className="how"><summary>For IT: how to check a copy</summary><div className="tiny muted">On the server, open PowerShell as administrator, go to the install's app\deploy\windows folder (usually <code>cd C:\PilotBinder\app\deploy\windows</code>), then run <code>.\pb.cmd key-check --key-file &lt;copy&gt;</code> and compare the fingerprint. The copy can be master.key or the file setup downloaded, as it is.</div></details>
      {c ? <div className="small">{stale ? <span style={{ color: 'var(--bad)' }}>Confirmed for an older key. </span> : null}Last confirmed {fmtTime(c.at)} by {c.by}: {c.where} ({c.people}).</div>
        : <div className="small" style={{ color: 'var(--bad)' }}>Not confirmed yet.</div>}
      {err && <div className="flash err">{err}</div>}
      {missing && <div className="flash err">{missing}</div>}
      <label className="field"><span className="small">Where the copies are</span><input value={whereNow} onChange={(e) => { setWhere(e.target.value); setMissing(null); }} placeholder='e.g. the vault entry "PTR master key", and a sealed envelope in the office safe' /></label>
      <label className="field"><span className="small">Who can get to them</span><input value={peopleNow} onChange={(e) => { setPeople(e.target.value); setMissing(null); }} placeholder="e.g. the Director of Flight Operations and the IT manager" /></label>
      <div><button className="btn primary" disabled={busy} onClick={async () => {
        const gap = keyCopiesGap(whereNow, peopleNow);
        if (gap) { setMissing(gap); return; }
        const r = await run(() => api.post('/key-copies', { where: whereNow.trim(), people: peopleNow.trim() })); if (r) { k.reload(); onSaved(); }
      }}>I checked both copies</button></div>
    </section>
  );
}

export function Settings({ path }: { me: Me; path: string }) {
  const s = useLoad(() => api.get<S>('/settings'));
  const st = useLoad(() => api.get<Storage>('/storage'));
  const k = useLoad(() => api.get<KeyCopiesData>('/key-copies'));
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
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
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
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
            <KeyCopies k={k} onSaved={() => setFlash('Saved. The dashboard will remind you to check the copies again in a year.')} />
          </>}
          {section.id === 'portal' && (
            <section className="card col">
              <h2>Staff portal</h2>
              <PortalAddress value={d.staffPortalUrl} onSave={(v) => save({ staffPortalUrl: v })} />
            </section>
          )}
          {section.id === 'storage' && <>
            <section className="card col">
              <div className="row between"><h2>Document storage</h2>
                <button className="btn" disabled={busy} onClick={async () => { const r = await run(() => api.post('/storage/reconcile')); if (r) { setFlash('Check finished.'); st.reload(); } }}>Check now</button></div>
              {!st.data ? <Loading error={st.error} /> : <>
                <div className="small">Storage: {st.data.kind === 'sharepoint' ? 'SharePoint, with a copy on the server' : 'this server (encrypted)'} · {st.data.check.ok ? 'working' : <span style={{ color: 'var(--bad)' }}>not working{st.data.check.detail ? `: ${st.data.check.detail}` : ''}</span>}</div>
                <div className="small">{st.data.counts.map((c) => `${c.n} ${c.state === 'stored' ? 'stored' : 'waiting to copy'}`).join(', ') || 'No documents yet.'}{st.data.lastReconcile && ` · Last check ${fmtTime(st.data.lastReconcile.at)}`}</div>
                <div className="small">{textLine(st.data.text)}
                  {st.data.text.failed.length > 0 && <> <button className="btn link small" disabled={busy} onClick={async () => { const r = await run(() => api.post<{ documents: number }>('/storage/text/retry')); if (r) { setFlash(`Reading ${r.documents} documents again.`); st.reload(); } }}>Read again</button></>}</div>
                {st.data.kind === 'sharepoint' && <SharingLine label="Binder library" s={st.data.sharing} />}
                {st.data.recordsCopy && <div className="small">Records copy in SharePoint ("{st.data.recordsCopy.folder}": expiry dates, training history, bookings and audit log, every night) · {
                  !st.data.recordsCopy.last ? 'not made yet' : st.data.recordsCopy.last.ok ? `last made ${fmtTime(st.data.recordsCopy.last.at)}` : <span style={{ color: 'var(--bad)' }}>failed {fmtTime(st.data.recordsCopy.last.at)}: {st.data.recordsCopy.last.error}</span>}
                  {' '}<button className="btn link small" disabled={busy} onClick={async () => { const r = await run(() => api.post<{ ok: boolean; error?: string }>('/storage/records-copy')); if (r) { setFlash(r.ok ? 'Records copied to SharePoint.' : `The records copy failed: ${r.error}`); st.reload(); } }}>Copy now</button>
                  {st.data.recordsCopy.last && <SharingLine label="Records folder" s={st.data.recordsCopy.last.sharing} />}</div>}
                {st.data.stuck.length > 0 && <div className="flash err">{st.data.stuck.length} documents keep failing to copy: {st.data.stuck.map((x) => `${x.filename} (${x.last_error})`).join('; ')}</div>}
                {st.data.issues.length > 0 && (
                  <table className="list"><thead><tr><th>Issue</th><th>Document</th><th>Found</th><th /></tr></thead>
                    <tbody>{st.data.issues.map((i) => <tr key={i.id}><td className="small">{i.kind.replace(/_/g, ' ')}<div className="tiny muted">{i.detail}</div></td><td className="small">{i.filename ?? '—'}{i.pilot_name && <div className="tiny muted">{i.pilot_name}</div>}</td><td className="small">{fmtTime(i.created_at)}</td>
                      <td><button className="btn small" onClick={async () => { const note = window.prompt('What did you do about it?'); if (note && await run(() => api.post(`/storage/issues/${i.id}/resolve`, { note }))) st.reload(); }}>Mark resolved</button></td></tr>)}</tbody>
                  </table>
                )}
              </>}
            </section>
            <section className="card col">
              <h2>Records retention note</h2>
              <RetentionNote value={d.retentionNote} onSave={(v) => save({ retentionNote: v })} />
            </section>
          </>}
        </div>
      </div>
    </div>
  );
}

/** Who a SharePoint folder is shared with: it should be the office's admins only (docs/SHAREPOINT.md). */
function SharingLine({ label, s }: { label: string; s: Sharing | null | undefined }) {
  if (!s) return <div className="small muted">{label}: PTR can't see who it is shared with. Check in SharePoint that only the office's admins can open it.</div>;
  return <div className="small">{label} shared with: {s.who.join(', ') || 'nobody listed'}
    {s.wide.length > 0 && <div className="flash err">Shared more widely than the office's admins ({s.wide.join(', ')}). Ask IT to remove that sharing.</div>}</div>;
}

function NumberField({ text, label, unit, value, min, max, onSave }: { text: React.ReactNode; label: string; unit: string; value: number; min: number; max: number; onSave: (v: number) => void }) {
  const [v, setV] = useState(String(value));
  const [bad, setBad] = useState(false);
  return (
    <label className="set-row">{text}
      <span className="set-num"><input className="set-input" type="number" aria-label={`${label} (${unit})`} aria-invalid={bad} min={min} max={max} value={v} onChange={(e) => { setV(e.target.value); setBad(false); }}
        onBlur={() => { const n = Number(v); if (n === value) return; if (v !== '' && Number.isInteger(n) && n >= min && n <= max) onSave(n); else setBad(true); }} />
        <span className="small muted">{unit}</span>
        {bad && <span className="tiny set-range">From {min} to {max}. <button type="button" className="btn link tiny" onClick={() => { setV(String(value)); setBad(false); }}>Put back {value}</button></span>}
      </span>
    </label>
  );
}
/** Where the staff portal on the company website is. PTR's Staff portal page and the phone app link to it. */
function PortalAddress({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  return (
    <form className="col" onSubmit={(e) => { e.preventDefault(); onSave(v.trim()); }}>
      <label className="field"><span>Web address</span><input type="url" value={v} placeholder="https://missinippiair.ca/portal" onChange={(e) => setV(e.target.value)} />
        <span className="hint">People reach it from PTR's Staff portal page and from My info on the phone. Leave it empty until the portal is online.</span></label>
      <div><button className="btn primary" disabled={v.trim() === value}>Save</button></div>
    </form>
  );
}

function RetentionNote({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  return <><textarea value={v} onChange={(e) => setV(e.target.value)} placeholder="e.g. Keep offboarded pilots' records at least 5 years for Transport Canada." style={{ minHeight: 80, padding: 10, borderRadius: 8, border: '1px solid #CBCFDC' }} /><div><button className="btn small" disabled={v === value} onClick={() => onSave(v)}>Save note</button></div></>;
}

/** "Text read in 120 documents, 3 waiting, 2 with no text found." */
function textLine(t: { on: boolean; counts: Record<string, number>; failed: { filename: string; last_error: string | null }[] }) {
  const c = t.counts;
  const parts = [`Text read in ${(c.done ?? 0)} document${c.done === 1 ? '' : 's'}`];
  if (c.pending) parts.push(`${c.pending} waiting`);
  if (c.no_text) parts.push(`${c.no_text} with no text found`);
  if (c.failed) parts.push(`${c.failed} could not be read (${t.failed.slice(0, 3).map((f) => f.filename).join(', ')}${c.failed > 3 ? '…' : ''})`);
  return `${parts.join(', ')}.${t.on ? '' : ' Reading new documents is turned off on this server (ask IT).'}`;
}
