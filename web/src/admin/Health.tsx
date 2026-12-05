// Server health: every part of the install checked for real (server/src/setup/health.ts). The setup wizard sends
// IT here when it finishes; it is also the first place to look when something seems wrong.
import { useState } from 'react';
import { api } from '../api';
import { fmtTime, Loading, useAction, useLoad } from '../ui';

interface Check { id: string; label: string; status: 'ok' | 'warn' | 'fail' | 'off'; detail: string; fix?: string }
interface Report { at: string; deep: boolean; beta?: boolean; company: string | null; checks: Check[] }
const ICON = { ok: '✓', warn: '!', fail: '✗', off: '–' };

export function Health() {
  const [deep, setDeep] = useState(true);
  const r = useLoad(() => api.get<Report>(`/admin/health${deep ? '?deep=1' : ''}`), [deep]);
  const { busy, err, run } = useAction();
  const [mail, setMail] = useState<{ ok: boolean; detail: string; to: string } | null>(null);
  const counts = r.data ? { fail: r.data.checks.filter((c) => c.status === 'fail').length, warn: r.data.checks.filter((c) => c.status === 'warn').length } : null;
  return (
    <>
      <div className="row between">
        <div><h1>Server health</h1><div className="muted small">Each line is a real test run now on the server{r.data?.deep ? (r.data.beta ? ', including writing to the backup folder' : ', including writing to SharePoint and the backup folders and asking Microsoft') : ''}.</div></div>
        <div className="row"><button className="btn" disabled={!r.data} onClick={() => { setDeep(true); r.reload(); }}>Run the checks again</button></div>
      </div>
      {!r.data ? <Loading error={r.error}>Running the checks (up to a minute)…</Loading> : <>
        {counts && <div className={`flash ${counts.fail ? 'err' : counts.warn ? 'warn' : 'ok'}`} role="status">
          {counts.fail ? `${counts.fail} problem${counts.fail === 1 ? '' : 's'} to fix${counts.warn ? `, ${counts.warn} to look at` : ''}.` : counts.warn ? `Working. ${counts.warn} thing${counts.warn === 1 ? '' : 's'} to look at.` : 'Everything is green.'} <span className="tiny">Checked {fmtTime(r.data.at)}</span></div>}
        <section className="card col" style={{ gap: 0, padding: 0 }}>
          {r.data.checks.map((c) => (
            <div key={c.id} className="health-row" data-status={c.status}>
              <span className={`health-icon ${c.status}`} aria-label={c.status}>{ICON[c.status]}</span>
              <div className="grow"><b>{c.label}</b><div className="small">{c.detail}</div>{c.fix && c.status !== 'ok' && <div className="small muted">What to do: {c.fix}</div>}
                {c.id === 'email' && c.status !== 'off' && <div className="row" style={{ marginTop: 6 }}><button className="btn small" disabled={busy} onClick={async () => { const t = await run(() => api.post<{ ok: boolean; detail: string; to: string }>('/admin/health/mail-test')); if (t) { setMail(t); r.reload(); } }}>Send a test email to me</button>
                  {mail && <span className={`small ${mail.ok ? 'ok-text' : 'warn-text'}`}>{mail.ok ? `Sent to ${mail.to}.` : mail.detail}</span>}</div>}
              </div>
            </div>
          ))}
        </section>
        {err && <div className="flash err">{err}</div>}
        {!r.data.beta && <div className="tiny muted">To change the server's settings (certificate, Microsoft 365, email, backups), IT runs the setup again on the server: Start menu, "Pilot Binder setup", or <code>.\pb.ps1 reconfigure</code>.</div>}
      </>}
    </>
  );
}
