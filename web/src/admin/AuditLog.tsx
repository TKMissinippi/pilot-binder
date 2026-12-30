import { useEffect, useState } from 'react';
import { api } from '../api';
import { fmtDay, Loading, useAction, useLoad } from '../ui';
import { Ico } from './adminKit';

interface Entry { id: number; at: string; actor_label: string; action: string; entity: string | null; entity_id: string | null; detail: string | null; ip: string | null; text?: string; details?: string[] }

interface Check {
  ok: boolean; checked: number; brokenAt?: number; reason?: string;
  sealsLost?: { upTo: number; count: number; signedOffAt: number };
  /** For an admin, when the only problem is a lost audit key: the entries it sealed. */
  lostKey?: { upTo: number; count: number; confirmWith: 'password' | 'code' | null };
}

// What each filter takes in: the start of the stored action names, so every kind of entry is under one of them.
const KINDS: [string, string][] = [
  ['auth.,security.,audit.', 'Sign-ins'], ['record.,item.,import.', 'Records'], ['document.,auditpack.,report.,binder.flipped', 'Documents'],
  ['form.,form_template.,backscan.', 'Check forms'], ['reading.', 'Reading'], ['pilot.,profile.', 'Pilots'], ['user.,person.,access.', 'Users'], ['tag.,department.', 'Tags'],
  ['training.,training_setup.,validity_rule.,item_kind.,binder.layout,aerostudies.', 'Training'], ['calendar.,rotations.', 'Schedule'],
  ['settings.,golive.,move.,reminder,mail.,push.,health.,update.,beta.', 'Settings'], ['storage.', 'Storage'], ['backup.,system.,restore.', 'Backups'], ['recover.', 'Brought back']];
const PAGE = 100;
const timeOf = (at: string) => new Date(at).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });

/** The tamper-evident log: every sign-in, change, approval and document view, chained so edits show. */
export function AuditLog() {
  const [action, setAction] = useState('');
  // One more than a page is asked for, to know if there is anything older.
  const page = (before?: number) => api.get<Entry[]>(`/audit?limit=${PAGE + 1}${before ? `&before=${before}` : ''}${action ? `&action=${encodeURIComponent(action)}` : ''}`).then((r) => ({ action, rows: r.slice(0, PAGE), more: r.length > PAGE }));
  const list = useLoad(() => page(), [action]);
  const shown = list.data?.action === action ? list.data : null;
  const rows = shown?.rows ?? null;
  const [check, setCheck] = useState<Check | null>(null);
  const { busy, err, run } = useAction();
  const older = useAction();
  // The chain is checked as the page opens, so a problem (and, for a lost audit key, the sign-off) is in front of the
  // admin at once instead of behind a button.
  const verify = async () => setCheck((await run(() => api.get<Check>('/audit/verify'))) ?? null);
  useEffect(() => { void verify(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  async function more() {
    const r = await older.run(() => page(rows![rows!.length - 1].id));
    // Another filter may have been picked meanwhile: its entries are left alone.
    if (r) list.setData((now) => (now?.action === r.action ? { ...r, rows: [...now.rows, ...r.rows] } : now));
  }
  const days = [...new Set((rows ?? []).map((r) => fmtDay(r.at)))];
  return (
    <>
      <h1>Audit log</h1>
      <section className="card adm-card">
        <div className="adm-state">
          <span className={`adm-seal ${check && !check.ok ? 'bad' : !check ? 'warn' : ''}`}><Ico d={!check || !check.ok ? 'alert' : 'check'} size={22} /></span>
          <div className="grow" role="status">{!check ? (err && !busy ? <><b>Not checked</b><span>{err}</span></> : <b>Checking…</b>) : check.ok
            ? <><b>Nothing altered</b><span>{check.checked.toLocaleString('en-CA')} entries checked{check.sealsLost && `. The seals of entries up to ${check.sealsLost.upTo} were lost, signed off in entry ${check.sealsLost.signedOffAt}`}</span></>
            : check.lostKey
              ? <><b>The check fails at entry {check.brokenAt}</b><span>The audit key that sealed the first {check.lostKey.count === 1 ? 'entry' : `${check.lostKey.count} entries`} is lost, so backups fail too. No entry has been changed. Sign it off below.</span></>
              : <><b>The chain breaks at entry {check.brokenAt}</b><span>{check.reason && `${check.reason} `}Tell your security team.</span></>}</div>
          <button className="btn" disabled={busy} onClick={verify}>Check again</button>
        </div>
      </section>
      {check?.lostKey && <LostKey k={check.lostKey} done={verify} />}
      <section className="card adm-card">
        <div className="adm-bar"><div className="chips" role="group" aria-label="Kind">
          {([['', 'Everything'], ...KINDS] as [string, string][]).map(([v, l]) => <button key={v} type="button" className={`chip ${action === v ? 'on' : ''}`} aria-pressed={action === v} onClick={() => setAction(v)}>{l}</button>)}
        </div></div>
        {!rows ? <div className="adm-empty"><Loading error={list.error} /></div> : days.map((day) => (
          <div key={day}><div className="adm-day">{day}</div>
            {rows.filter((r) => fmtDay(r.at) === day).map((r) => (
              // The entry in plain words; opened, its details, then the stored entry for IT or an investigation.
              <details key={r.id} className="adm-log"><summary><time dateTime={r.at}>{timeOf(r.at)}</time><span>{r.text ?? `${r.actor_label}: ${r.action}`}</span><Ico d="right" size={15} /></summary>
                <div>
                  {r.details?.length ? <ul>{r.details.map((l, i) => <li key={i}>{l}</li>)}</ul> : null}
                  <div>Entry {r.id}{r.ip ? ` · from ${r.ip}` : ''} · {r.action}{r.entity ? ` · ${r.entity} ${r.entity_id ?? ''}` : ''}</div>{r.detail && <details className="adm-raw"><summary>As stored</summary><code>{r.detail}</code></details>}
                </div></details>
            ))}</div>
        ))}
        {rows && !rows.length && <div className="adm-empty">Nothing of this kind yet.</div>}
        {older.err && <div style={{ padding: '12px 20px 0' }}><div className="flash err" role="alert">{older.err}</div></div>}
        {shown?.more && <div style={{ padding: '12px 20px', borderTop: '1px solid var(--line)' }}><button className="btn" disabled={older.busy} onClick={more}>Show older</button></div>}
      </section>
    </>
  );
}

/** Signing off a lost audit key. Only offered when every entry still matches its hash and only the oldest seals fail:
 *  the sign-off is a new, sealed entry that says what happened; nothing earlier is changed. */
function LostKey({ k, done }: { k: NonNullable<Check['lostKey']>; done: () => void }) {
  const [why, setWhy] = useState('');
  const [secret, setSecret] = useState('');
  const { busy, err: error, run } = useAction();
  async function signOff() {
    const r = await run(() => api.post('/audit/seals-lost', { why, ...(k.confirmWith === 'code' ? { code: secret } : { password: secret }) }));
    if (r) done();
  }
  return (
    <section className="card col">
      <h2>Was the audit key lost?</h2>
      <p style={{ margin: 0 }}>No entry has been changed. Only the seals of the first {k.count === 1 ? 'entry' : `${k.count} entries`} (up to entry {k.upTo}) cannot be checked, and every newer entry is sealed with the current key.</p>
      <p style={{ margin: 0 }}>If you know the key was lost, sign it off. Your reason is added to the log. If you don't know why the seals fail, don't sign: follow the incident response plan.</p>
      <label className="field"><span>What happened to the key</span>
        <textarea rows={2} value={why} onChange={(e) => setWhy(e.target.value)} /></label>
      {k.confirmWith ? (
        <label className="field"><span>{k.confirmWith === 'password' ? 'Your admin password, to confirm' : 'The 6-digit code from your authenticator app, to confirm'}</span>
          <input type={k.confirmWith === 'password' ? 'password' : 'text'} inputMode={k.confirmWith === 'code' ? 'numeric' : undefined} autoComplete={k.confirmWith === 'password' ? 'current-password' : 'one-time-code'} value={secret} onChange={(e) => setSecret(e.target.value)} /></label>
      ) : <p className="muted">Your account has no password or authenticator code to confirm with. Set up two-step sign-in first.</p>}
      {error && <div className="flash err">{error}</div>}
      <div><button className="btn danger" disabled={busy || !k.confirmWith || why.trim().length < 10 || !secret} onClick={signOff}>Sign off the lost key</button></div>
    </section>
  );
}
