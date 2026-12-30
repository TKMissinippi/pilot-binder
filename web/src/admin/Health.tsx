// Server health: every part of the install checked for real (server/src/setup/health.ts). The setup wizard sends
// IT here when it finishes; it is also the first place to look when something seems wrong.
import { useState } from 'react';
import { api } from '../api';
import { CopyForIt, fmtTime, Loading, useAction, useLoad } from '../ui';
import { Ico, Said } from './adminKit';

interface Check { id: string; label: string; status: 'ok' | 'warn' | 'fail' | 'off'; detail: string; fix?: string }
interface Report { at: string; deep: boolean; beta?: boolean; company: string | null; checks: Check[] }
// What needs a look first.
const ORDER = { fail: 0, warn: 1, ok: 2, off: 3 };
const TONE = { ok: '', warn: 'warn', fail: 'bad', off: 'off' };

export function Health() {
  const [deep, setDeep] = useState(true);
  const r = useLoad(() => api.get<Report>(`/admin/health${deep ? '?deep=1' : ''}`), [deep]);
  const { busy, err, setErr, run } = useAction();
  const [mail, setMail] = useState<{ ok: boolean; detail: string; to: string } | null>(null);
  const counts = r.data ? { fail: r.data.checks.filter((c) => c.status === 'fail').length, warn: r.data.checks.filter((c) => c.status === 'warn').length } : null;
  return (
    <>
      <h1>Server health</h1>
      <Said err={err} onErr={() => setErr(null)} />
      {!r.data ? <Loading error={r.error}>Running the checks (up to a minute)…</Loading> : <>
        <section className="card adm-card"><div className="adm-state">
          <span className={`adm-seal ${counts!.fail ? 'bad' : counts!.warn ? 'warn' : ''}`}><Ico d={counts!.fail || counts!.warn ? 'alert' : 'check'} size={22} /></span>
          <div className="grow" role="status"><b>{counts!.fail ? `${counts!.fail} ${counts!.fail === 1 ? 'problem' : 'problems'} to fix` : counts!.warn ? `Working, ${counts!.warn} to look at` : 'Everything works'}</b><span>Checked {fmtTime(r.data.at)}</span></div>
          <button className="btn" onClick={() => { r.setData(null); setDeep(true); r.reload(); }}>Check again</button>
        </div></section>
        <section className="card adm-card" style={{ paddingTop: 0 }}>
          {[...r.data.checks].sort((a, b) => ORDER[a.status] - ORDER[b.status]).map((c) => (
            <div key={c.id} className="adm-check" data-status={c.status}>
              <i className={TONE[c.status]} role="img" aria-label={c.status}>{c.status === 'ok' ? <Ico d="check" size={15} /> : c.status === 'off' ? '–' : '!'}</i>
              <div className="col" style={{ gap: 2 }}><b>{c.label}</b><div className="small muted">{c.detail}</div>{c.fix && c.status !== 'ok' && <div className="small">{c.fix}</div>}
                {c.id === 'email' && mail && mail.detail !== c.detail && <span className={`small ${mail.ok ? 'ok-text' : 'warn-text'}`}>{mail.ok ? `Sent to ${mail.to}.` : mail.detail}</span>}</div>
              {c.id === 'email' && c.status !== 'off' && <div className="act"><button className="btn small" disabled={busy} onClick={async () => { const t = await run(() => api.post<{ ok: boolean; detail: string; to: string }>('/admin/health/mail-test')); if (t) { setMail(t); r.reload(); } }}>Send a test email</button></div>}
            </div>
          ))}
        </section>
        {!r.data.beta && <div><CopyForIt text={'Please change a PTR server setting for me (certificate, Microsoft 365, email or backups). On the server, run the setup again: Start menu, "PTR setup", or .\\pb.cmd reconfigure.'} /></div>}
      </>}
    </>
  );
}
