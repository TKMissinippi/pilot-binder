import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { useAction } from '../ui';

/** Invite and reset links: /welcome#<token>. The token stays in the hash so it never reaches server logs. */
export function Welcome() {
  const [token] = useState(() => location.hash.slice(1));
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [done, setDone] = useState<null | 'invite' | 'reset'>(null);
  const { busy, err, setErr, run } = useAction();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pw !== pw2) return setErr('The two passwords are different.');
    const r = await run(() => api.post<{ kind: 'invite' | 'reset'; stage: 'password' | 'full' | null; enrolNeeded?: boolean; pilot?: boolean }>('/auth/redeem', { token, password: pw }));
    if (!r) return;
    history.replaceState(null, '', '/welcome');
    // Signed in by setting the password: straight on to the binder, or to the two-step step if it is on.
    if (r.stage === 'full') { location.replace(r.pilot ? '/pilot/' : '/'); return; }
    if (r.stage === 'password') { navigate(`/signin?step=${r.enrolNeeded ? 'enrol' : 'code'}`); return; }
    setDone(r.kind);
  }

  return (
    <div className="center-page">
      <div className="auth-card">
        <h1 style={{ fontSize: 22 }}>Set your password</h1>
        {!token && !done && <div className="flash err">This link is incomplete. Open it again from your email, or ask for a new one on the sign-in page.</div>}
        {done ? (
          <>
            {done === 'reset'
              ? <div className="flash ok">Your password is changed. You have been signed out everywhere. Sign in with your new password.</div>
              : <div className="flash ok">Your password is set.</div>}
            <button className="btn primary" onClick={() => navigate('/signin')}>Sign in</button>
          </>
        ) : token && (
          <form className="col" onSubmit={submit}>
            {err && <div className="flash err" role="alert">{err}</div>}
            {err?.startsWith('This link has expired') && <button type="button" className="btn" onClick={() => navigate('/forgot')}>Email me a new link</button>}
            <p className="small muted" style={{ margin: 0 }}>Use at least 12 characters. A short sentence is easy to remember and hard to guess.</p>
            <label className="field"><span>New password</span><input type="password" autoComplete="new-password" required minLength={10} value={pw} onChange={(e) => setPw(e.target.value)} /></label>
            <label className="field"><span>Type it again</span><input type="password" autoComplete="new-password" required value={pw2} onChange={(e) => setPw2(e.target.value)} /></label>
            <button className="btn primary" disabled={busy}>Set password</button>
          </form>
        )}
      </div>
    </div>
  );
}
