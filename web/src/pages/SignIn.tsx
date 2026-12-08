import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useAction, useLoad } from '../ui';
import { navigate } from '../router';
import { MicrosoftLine } from './Forgot';

type Step = 'password' | 'enrol' | 'code';
const MICROSOFT_START = `/api/auth/entra/start?returnTo=${encodeURIComponent('/')}`;
/** Set when someone signs out in this tab (web/src/App.tsx, pilot/src/main.tsx), so the sign-in page waits for them. */
export const SIGNED_OUT = 'pb-signed-out';
const signedOutHere = () => { try { return sessionStorage.getItem(SIGNED_OUT) === '1'; } catch { return false; } };

export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const cfg = useLoad(() => api.get<{ local: boolean; microsoft: boolean; breakGlass?: boolean; forgot: 'email' | 'beta' | 'off'; microsoftReset: string }>('/auth/config'));
  // ?step=enrol or ?step=code: signed in already by setting a password from an invite, with two-step still to do.
  const [step, setStep] = useState<Step>(() => { const s = new URLSearchParams(location.search).get('step'); return s === 'code' ? 'code' : 'password'; });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [enrol, setEnrol] = useState<{ secret: string; qr: string; uri: string } | null>(null);
  const { busy, err, setErr, run } = useAction();

  // Microsoft accounts only: go straight to Microsoft. Someone already signed in there (the company's application
  // proxy asks first) comes back signed in, so they sign in once. Not after an error, or after signing out here.
  const microsoftOnly = !!cfg.data?.microsoft && !cfg.data.local;
  // The administrator's emergency sign-in, for when Microsoft is down (/signin?admin): password and authenticator code.
  const [emergency, setEmergency] = useState(() => new URLSearchParams(location.search).has('admin'));
  const auto = microsoftOnly && !emergency && !new URLSearchParams(location.search).get('error') && !signedOutHere();
  useEffect(() => { if (auto) location.assign(MICROSOFT_START); }, [auto]);

  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const e = q.get('error');
    if (e) setErr(e);
    if (q.get('step') === 'enrol') {
      api.get<{ secret: string; qr: string; uri: string }>('/auth/enrol').then((x) => { setEnrol(x); setStep('enrol'); }, () => setStep('password'));
    }
  }, [setErr]);

  async function submitPassword(ev: FormEvent) {
    ev.preventDefault();
    const r = await run(() => api.post<{ stage: 'password' | 'full'; enrolNeeded: boolean }>('/auth/signin', { email, password, ...(microsoftOnly ? { breakGlass: true } : {}) }));
    if (!r) return;
    setPassword('');
    if (r.stage === 'full') return onSignedIn();
    if (r.enrolNeeded) {
      const e = await run(() => api.get<{ secret: string; qr: string; uri: string }>('/auth/enrol'));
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
        <div className="col" style={{ alignItems: 'center', gap: 6 }}><img src="/missinippi-logo.png" alt="Missinippi Airways" style={{ width: '100%', maxWidth: 300, height: 'auto' }} /><h1 style={{ fontSize: 20 }}>PTR</h1><div className="muted small">Flight Operations</div></div>
        {err && <div className="flash err" role="alert">{err}</div>}

        {step === 'password' && (
          <>
            {auto && <div className="muted small" style={{ textAlign: 'center' }} role="status">Signing you in with your company Microsoft account…</div>}
            {cfg.data?.microsoft && !auto && (
              <a className="btn primary" href={MICROSOFT_START} onClick={() => sessionStorage.removeItem(SIGNED_OUT)}>Sign in with Microsoft</a>
            )}
            {microsoftOnly && !auto && !emergency && <p className="muted tiny" style={{ margin: 0, textAlign: 'center' }}>Use your company Microsoft account (the one for your work email).</p>}
            {microsoftOnly && !auto && !emergency && cfg.data?.breakGlass && <button type="button" className="btn link tiny" style={{ alignSelf: 'center' }} onClick={() => setEmergency(true)}>Administrator emergency sign-in</button>}
            {(cfg.data?.local || (microsoftOnly && emergency)) && (
              <form className="col" onSubmit={submitPassword}>
                {microsoftOnly && <div className="muted small" style={{ textAlign: 'center' }}>Administrator emergency sign-in, for when Microsoft sign-in is down. Every use alerts the other admins.</div>}
                {cfg.data?.microsoft && !microsoftOnly && <div className="muted small" style={{ textAlign: 'center' }}>or with your email and password</div>}
                <label className="field"><span>Email</span><input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
                <label className="field"><span>Password</span><input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
                <button className="btn primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
              </form>
            )}
            {cfg.data && cfg.data.local && cfg.data.forgot !== 'off'
              ? <a className="small" href="/forgot" style={{ alignSelf: 'center' }} onClick={(e) => { e.preventDefault(); navigate('/forgot'); }}>Forgot password?</a>
              : !microsoftOnly && <p className="muted tiny" style={{ margin: 0 }}>Forgot your password or locked out? Ask Flight Ops to send you a reset link.</p>}
            {cfg.data?.microsoft && <MicrosoftLine url={cfg.data.microsoftReset} />}
          </>
        )}

        {step === 'enrol' && enrol && (
          <form className="col" onSubmit={submitCode}>
            <h2>Set up two-step sign-in</h2>
            <p className="small" style={{ margin: 0 }}>You need an authenticator app (Microsoft Authenticator, Google Authenticator or similar). Add PTR to it, then type the six-digit code it shows.</p>
            {/* On a phone the QR code can't be scanned by the same phone: the otpauth link opens the authenticator app
                with the account filled in. */}
            <div className="col" style={{ gap: 6 }}>
              <b className="small">On this phone</b>
              <a className="btn" href={enrol.uri} data-testid="otpauth">Open in authenticator app</a>
              <span className="tiny muted">Then come back here and type the code.</span>
            </div>
            <div className="col" style={{ gap: 6, alignItems: 'center' }}>
              <b className="small" style={{ alignSelf: 'flex-start' }}>On a computer, or with another phone</b>
              <img src={enrol.qr} width={200} height={200} alt="QR code for your authenticator app" />
            </div>
            <details className="small"><summary>Neither works?</summary><p>Add an account by hand with this key: <code style={{ wordBreak: 'break-all' }}>{enrol.secret}</code>
              {' '}<button type="button" className="btn link small" onClick={() => navigator.clipboard?.writeText(enrol.secret)}>Copy</button></p></details>
            <CodeInput code={code} setCode={setCode} />
            <button className="btn primary" disabled={busy || code.length !== 6}>Turn on and sign in</button>
          </form>
        )}

        {step === 'code' && (
          <form className="col" onSubmit={submitCode}>
            <h2>Enter your code</h2>
            <p className="small" style={{ margin: 0 }}>Open your authenticator app and type the six-digit code for PTR (it may be listed as Pilot Binder if you added it before the name changed).</p>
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
