import { useState } from 'react';
import { api, type Me } from '../api';
import { fmtTime, Flash, Loading, useAction, useLoad } from '../ui';

interface S { renewalWindowDays: number; autoSync: boolean; pilotsCanSeeDocs: boolean; pilotsCurrencyOnly: boolean; pilotsCanUpload: boolean; pilotsCanEditProfile: boolean; idleMinutes: number; absoluteHours: number; maxFailedAttempts: number; minPasswordLength: number; twoStepStaff: boolean; twoStepPilots: boolean; selfServiceReset: boolean; reminderHour: number; backupHour: number; backupKeepDays: number; backupEveryHours: number; backupKeepMonths: number; retentionNote: string }
interface Storage { kind: string; check: { ok: boolean; detail?: string }; counts: { state: string; n: number }[]; stuck: { id: number; filename: string; attempts: number; last_error: string }[]; lastReconcile: any; text: { on: boolean; counts: Record<string, number>; failed: { id: number; filename: string; last_error: string | null }[] }; issues: { id: number; kind: string; filename: string | null; pilot_name: string | null; detail: string | null; created_at: string }[] }

const SWITCHES: [keyof S, string, string][] = [
  ['autoSync', 'Auto-sync training when tags change', 'On: assign and archive straight away. Off: preview first, then sync from the binder.'],
  ['pilotsCurrencyOnly', 'Pilots see only how current they are', 'On: a pilot sees the status and dates of each item, and can still send documents for approval and sign forms they are asked to. They cannot open documents, their personal details or anything else in their binder. Off: they also open the documents they send and their own details.'],
  ['pilotsCanUpload', 'Pilots can send documents from their phone', 'Uploads go to the approval queue.'],
  ['pilotsCanEditProfile', 'Pilots can edit their personal details', 'Date of birth, licence type and single-pilot flying still need approval. Only while "Pilots see only how current they are" is off.'],
  ['twoStepStaff', 'Two-step sign-in for staff', 'Admins, chief pilots, training captains and auditors.'],
  ['twoStepPilots', 'Two-step sign-in for pilots', ''],
  ['selfServiceReset', 'Let people reset their own password by email', '"Forgot password?" on the sign-in page emails a link that works once, for 30 minutes. Needs email set up. Microsoft sign-ins reset with Microsoft.'],
];
const NUMBERS: [keyof S, string, number, number][] = [
  ['idleMinutes', 'Sign out after idle (minutes)', 5, 240], ['absoluteHours', 'Longest session (hours)', 1, 72], ['maxFailedAttempts', 'Lock after failed sign-ins', 3, 20],
  ['minPasswordLength', 'Shortest password', 10, 128], ['renewalWindowDays', 'Renew early without losing time (days)', 0, 365], ['reminderHour', 'Send reminders at (hour)', 0, 23],
  ['backupHour', 'Nightly backup at (hour)', 0, 23], ['backupKeepDays', 'Keep daily backups (days)', 7, 3650],
  ['backupEveryHours', 'Extra backup during the day, every (hours, 0 = none)', 0, 12], ['backupKeepMonths', 'Keep one backup a month for (months)', 0, 240],
];

/** What is missing before the master key copies can be confirmed, in plain words, or null when both boxes are filled in. */
export function keyCopiesGap(where: string, people: string): string | null {
  const w = where.trim().length >= 3, p = people.trim().length >= 3;
  if (!w && !p) return 'Fill in both boxes first: where the two copies are kept, and who can get to them. The grey text is only an example.';
  if (!w) return 'Fill in where the two copies are kept first.';
  if (!p) return 'Fill in who can get to the copies first, for example two job titles.';
  return null;
}

/** Where the master key's copies are kept, and who can get to them (docs/DISASTER-RECOVERY.md). The key itself never shows here. */
function KeyCopies({ onSaved }: { onSaved: () => void }) {
  const k = useLoad(() => api.get<{ fingerprint: string; confirmed: { where: string; people: string; at: string; by: string; fingerprint: string } | null }>('/key-copies'));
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
      <div className="small">One key unlocks the data and every backup. Keep two copies away from this server: one in the password vault that two people can open, one sealed offline. Once a year, ask IT to check both copies still match this key: <b>{k.data.fingerprint}</b>.</div>
      <details className="how"><summary>For IT: how to check a copy</summary><div className="tiny muted">On the server, open PowerShell as administrator, go to the install's app\deploy\windows folder (usually <code>cd C:\PilotBinder\app\deploy\windows</code>), then run <code>.\pb.cmd key-check --key-file &lt;copy&gt;</code> and compare the fingerprint. The copy can be master.key or the file setup downloaded, as it is.</div></details>
      {c ? <div className="small">{stale ? <span style={{ color: 'var(--bad)' }}>Confirmed for an older key. </span> : null}Last confirmed {fmtTime(c.at)} by {c.by}: {c.where} ({c.people}).</div>
        : <div className="small" style={{ color: 'var(--bad)' }}>Not confirmed yet.</div>}
      {err && <div className="flash err">{err}</div>}
      {missing && <div className="flash err">{missing}</div>}
      <label className="field"><span className="small">Where the copies are</span><input value={whereNow} onChange={(e) => { setWhere(e.target.value); setMissing(null); }} placeholder="Type where they are kept" />
        <span className="hint">For example: the vault entry "Pilot Binder master key", and a sealed envelope in the office safe.</span></label>
      <label className="field"><span className="small">Who can get to them</span><input value={peopleNow} onChange={(e) => { setPeople(e.target.value); setMissing(null); }} placeholder="Type who can open them" />
        <span className="hint">For example: the Director of Flight Operations and the IT manager.</span></label>
      <div><button className="btn primary" disabled={busy} onClick={async () => {
        const gap = keyCopiesGap(whereNow, peopleNow);
        if (gap) { setMissing(gap); return; }
        const r = await run(() => api.post('/key-copies', { where: whereNow.trim(), people: peopleNow.trim() })); if (r) { k.reload(); onSaved(); }
      }}>I checked both copies</button></div>
    </section>
  );
}

export function Settings({ me }: { me: Me }) {
  const s = useLoad(() => api.get<S>('/settings'));
  const st = useLoad(() => api.get<Storage>('/storage'));
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  if (!s.data) return <Loading error={s.error} />;
  const save = async (patch: Partial<S>) => { const r = await run(() => api.patch<S>('/settings', patch)); if (r) { s.setData(r); setFlash('Saved.'); } };
  return (
    <>
      <div><h1>Admin settings</h1><div className="muted small">Every change is recorded in the audit log.</div></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <div className="row" style={{ alignItems: 'flex-start', gap: 20 }}>
        <section className="card col" style={{ flex: '1 1 380px' }}>
          <h2>What people can do</h2>
          {SWITCHES.map(([k, label, note]) => (
            <label key={k} className="check" style={{ justifyContent: 'space-between', borderTop: '1px solid var(--soft)', paddingTop: 10 }}>
              <span><b style={{ fontWeight: 500 }}>{label}</b>{note && <span className="tiny muted" style={{ display: 'block' }}>{note}</span>}</span>
              <input type="checkbox" role="switch" checked={!!s.data![k]} disabled={busy} onChange={(e) => save({ [k]: e.target.checked } as Partial<S>)} />
            </label>
          ))}
        </section>
        <section className="card col" style={{ flex: '1 1 380px' }}>
          <h2>Security and schedule</h2>
          <div className="split">{NUMBERS.map(([k, label, min, max]) => <NumberField key={k} label={label} min={min} max={max} value={s.data![k] as number} onSave={(v) => save({ [k]: v } as Partial<S>)} />)}</div>
        </section>
      </div>
      <section className="card col">
        <div className="row between"><h2>Document storage</h2>
          <button className="btn" disabled={busy} onClick={async () => { const r = await run(() => api.post('/storage/reconcile')); if (r) { setFlash('Check finished.'); st.reload(); } }}>Check now</button></div>
        {!st.data ? <Loading error={st.error} /> : <>
          <div className="small">Stored in <b>{st.data.kind === 'sharepoint' ? 'SharePoint, with a copy on the server' : 'this server (encrypted)'}</b>. Connection: {st.data.check.ok ? 'working' : <span style={{ color: 'var(--bad)' }}>not working{st.data.check.detail ? `: ${st.data.check.detail}` : ''}</span>}.</div>
          <div className="small">{st.data.counts.map((c) => `${c.n} ${c.state === 'stored' ? 'stored' : 'waiting to copy'}`).join(', ') || 'No documents yet.'}{st.data.lastReconcile && ` · Last check ${fmtTime(st.data.lastReconcile.at)}`}</div>
          <div className="small">{textLine(st.data.text)}
            {st.data.text.failed.length > 0 && <> <button className="btn link small" disabled={busy} onClick={async () => { const r = await run(() => api.post<{ documents: number }>('/storage/text/retry')); if (r) { setFlash(`Reading ${r.documents} documents again.`); st.reload(); } }}>Read again</button></>}</div>
          {st.data.stuck.length > 0 && <div className="flash err">{st.data.stuck.length} documents keep failing to copy: {st.data.stuck.map((x) => `${x.filename} (${x.last_error})`).join('; ')}</div>}
          {st.data.issues.length > 0 && (
            <table className="list"><thead><tr><th>Issue</th><th>Document</th><th>Found</th><th /></tr></thead>
              <tbody>{st.data.issues.map((i) => <tr key={i.id}><td className="small">{i.kind.replace(/_/g, ' ')}<div className="tiny muted">{i.detail}</div></td><td className="small">{i.filename ?? '—'}{i.pilot_name && <div className="tiny muted">{i.pilot_name}</div>}</td><td className="small">{fmtTime(i.created_at)}</td>
                <td><button className="btn small" onClick={async () => { const note = window.prompt('What did you do about it?'); if (note && await run(() => api.post(`/storage/issues/${i.id}/resolve`, { note }))) st.reload(); }}>Mark resolved</button></td></tr>)}</tbody>
            </table>
          )}
        </>}
      </section>
      <KeyCopies onSaved={() => setFlash('Saved. The dashboard will remind you to check the copies again in a year.')} />
      <section className="card col">
        <h2>Records retention note</h2>
        <RetentionNote value={s.data.retentionNote} onSave={(v) => save({ retentionNote: v })} />
        <div className="tiny muted">Signed in as {me.name}. Backups and restores are run by IT on the server.</div>
      </section>
    </>
  );
}

function NumberField({ label, value, min, max, onSave }: { label: string; value: number; min: number; max: number; onSave: (v: number) => void }) {
  const [v, setV] = useState(String(value));
  return (
    <label className="field"><span className="small">{label}</span>
      <input type="number" min={min} max={max} value={v} onChange={(e) => setV(e.target.value)} onBlur={() => { const n = Number(v); if (n !== value && n >= min && n <= max) onSave(n); else setV(String(value)); }} />
    </label>
  );
}
function RetentionNote({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  return <><textarea value={v} onChange={(e) => setV(e.target.value)} placeholder="e.g. Keep offboarded pilots' records at least 5 years for Transport Canada." style={{ minHeight: 80, padding: 10, borderRadius: 8, border: '1px solid #C9CFD8' }} /><div><button className="btn small" disabled={v === value} onClick={() => onSave(v)}>Save note</button></div></>;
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
