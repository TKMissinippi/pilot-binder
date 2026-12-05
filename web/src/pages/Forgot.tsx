import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { useAction, useLoad } from '../ui';

type Cfg = { local: boolean; microsoft: boolean; forgot: 'email' | 'beta' | 'off'; microsoftReset: string };

/** "Forgot password?": asks for a one-time reset link by email. The answer never says whether the account exists. */
export function Forgot() {
  const cfg = useLoad(() => api.get<Cfg>('/auth/config'));
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const { busy, err, run } = useAction();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await run(() => api.post('/auth/forgot', { email }));
    if (r) setSent(true);
  }

  const off = cfg.data && cfg.data.forgot === 'off';
  return (
    <div className="center-page">
      <div className="auth-card">
        <div className="col" style={{ alignItems: 'center', gap: 6 }}><img src="/missinippi-logo.png" alt="Missinippi Airways" style={{ width: '100%', maxWidth: 300, height: 'auto' }} /></div>
        <h1 style={{ fontSize: 22 }}>Reset your password</h1>
        {err && <div className="flash err" role="alert">{err}</div>}
        {off && <p className="small" style={{ margin: 0 }}>Ask Flight Ops to send you a reset link.</p>}
        {!off && cfg.data && (sent ? (
          <div className="col" role="status">
            <div className="flash ok">Check your email.</div>
            <p className="small" style={{ margin: 0 }}>If that address has a Pilot Binder account, a link is on its way. It works once, for 30 minutes.</p>
            <p className="small muted" style={{ margin: 0 }}>Nothing after a few minutes? Check your junk folder, then call Flight Ops.</p>
            {cfg.data.forgot === 'beta' && <p className="small flash" style={{ margin: 0 }}>This beta sends no real email. If the account exists, the message is in Reminders, under Email log.</p>}
          </div>
        ) : (
          <form className="col" onSubmit={submit}>
            <p className="small" style={{ margin: 0 }}>Enter the email you use for Pilot Binder. We'll email you a link to set a new password.</p>
            <label className="field"><span>Email</span><input type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <button className="btn primary" disabled={busy}>{busy ? 'Sending…' : 'Email me a link'}</button>
          </form>
        ))}
        {cfg.data?.microsoft && <MicrosoftLine url={cfg.data.microsoftReset} />}
        <button type="button" className="btn link" onClick={() => navigate('/signin')}>Back to sign in</button>
      </div>
    </div>
  );
}

export function MicrosoftLine({ url }: { url: string }) {
  return <p className="muted tiny" style={{ margin: 0 }}>Sign in with Microsoft? Your password is your Microsoft work password. Reset it at <a href={url} target="_blank" rel="noreferrer">aka.ms/sspr</a> or ask IT.</p>;
}
