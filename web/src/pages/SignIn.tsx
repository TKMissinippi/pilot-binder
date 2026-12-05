import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useAction, useLoad } from '../ui';
import { navigate } from '../router';
import { MicrosoftLine } from './Forgot';

type Step = 'password' | 'enrol' | 'code';

export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const cfg = useLoad(() => api.get<{ local: boolean; microsoft: boolean; forgot: 'email' | 'beta' | 'off'; microsoftReset: string }>('/auth/config'));
  const [step, setStep] = useState<Step>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [enrol, setEnrol] = useState<{ secret: string; qr: string } | null>(null);
  const { busy, err, setErr, run } = useAction();

  useEffect(() => {
    const e = new URLSearchParams(location.search).get('error');
    if (e) setErr(e);
  }, [setErr]);

  async function submitPassword(ev: FormEvent) {
    ev.preventDefault();
    const r = await run(() => api.post<{ stage: 'password' | 'full'; enrolNeeded: boolean }>('/auth/signin', { email, password }));
    if (!r) return;
    setPassword('');
    if (r.stage === 'full') return onSignedIn();
    if (r.enrolNeeded) {
      const e = await run(() => api.get<{ secret: string; qr: string }>('/auth/enrol'));
      if (e) { setEnrol(e); setStep('enrol'); }
    } else setStep('code');
  }
  async function submitCode(ev: FormEvent) {
    ev.preventDefault();
    const r = await run(() => api.post('/auth/code', { code }));
    if (r) onSignedIn();
  }

  return (
    <div className="center-page">
      <div className="auth-card">
        <div className="col" style={{ alignItems: 'center', gap: 6 }}><img src="/missinippi-logo.png" alt="Missinippi Airways" style={{ width: '100%', maxWidth: 300, height: 'auto' }} /><h1 style={{ fontSize: 20 }}>Pilot Binder</h1><div className="muted small">Flight Operations</div></div>
        {err && <div className="flash err" role="alert">{err}</div>}

        {step === 'password' && (
          <>
            {cfg.data?.microsoft && (
              <a className="btn primary" href={`/api/auth/entra/start?returnTo=${encodeURIComponent('/')}`}>Sign in with Microsoft</a>
            )}
            {cfg.data?.local && (
              <form className="col" onSubmit={submitPassword}>
                {cfg.data.microsoft && <div className="muted small" style={{ textAlign: 'center' }}>or with your email and password</div>}
                <label className="field"><span>Email</span><input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
                <label className="field"><span>Password</span><input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
                <button className="btn primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
              </form>
            )}
            {cfg.data && cfg.data.local && cfg.data.forgot !== 'off'
              ? <a className="small" href="/forgot" style={{ alignSelf: 'center' }} onClick={(e) => { e.preventDefault(); navigate('/forgot'); }}>Forgot password?</a>
              : <p className="muted tiny" style={{ margin: 0 }}>Forgot your password or locked out? Ask Flight Ops to send you a reset link.</p>}
            {cfg.data?.microsoft && cfg.data.local && <MicrosoftLine url={cfg.data.microsoftReset} />}
          </>
        )}

        {step === 'enrol' && enrol && (
          <form className="col" onSubmit={submitCode}>
            <h2>Set up two-step sign-in</h2>
            <p className="small" style={{ margin: 0 }}>Scan this with an authenticator app (Microsoft Authenticator, Google Authenticator or similar), then type the six-digit code it shows.</p>
            <img src={enrol.qr} width={220} height={220} alt="QR code for your authenticator app" style={{ alignSelf: 'center' }} />
            <details className="small"><summary>Can't scan?</summary><p>Enter this key by hand: <code style={{ wordBreak: 'break-all' }}>{enrol.secret}</code></p></details>
            <CodeInput code={code} setCode={setCode} />
            <button className="btn primary" disabled={busy || code.length !== 6}>Turn on and sign in</button>
          </form>
        )}

        {step === 'code' && (
          <form className="col" onSubmit={submitCode}>
            <h2>Enter your code</h2>
            <p className="small" style={{ margin: 0 }}>Open your authenticator app and type the six-digit code for Pilot Binder.</p>
            <CodeInput code={code} setCode={setCode} />
            <button className="btn primary" disabled={busy || code.length !== 6}>Sign in</button>
            <button type="button" className="btn link" onClick={() => { setStep('password'); setCode(''); }}>Start again</button>
          </form>
        )}
      </div>
    </div>
  );
}

function CodeInput({ code, setCode }: { code: string; setCode: (s: string) => void }) {
  return (
    <label className="field"><span>Six-digit code</span>
      <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} style={{ letterSpacing: '0.3em', fontSize: 22 }} />
    </label>
  );
}
