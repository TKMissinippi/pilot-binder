import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { fmtTime, Loading, useAction } from '../ui';
import type { FormField } from '../types';
import { FieldInput, SignaturePad, type SignatureHandle } from '../admin/CheckForm';
import { answerPatch } from '../admin/FormPage';

const BAD_LINK = 'This signing link does not work. It may have been cut short when it was copied. Open it again from your email, or ask the person who sent it for a new one.';

/** What the link shows: who it is for until the code is confirmed, then the form itself. */
interface Head { name: string; email: string; template: string; pilot: string; stepName: string; codeSent: boolean; verified: boolean }
interface Full extends Head {
  step: number; steps: { name: string }[]; data: Record<string, unknown>; fields: FormField[]; fromPdf: boolean; grades: string[];
  signatures: { step: number; candidate: boolean; name: string; at: string }[];
}

/** An outside person's signing link: /outside-sign#<token>. No account: a six-digit code emailed to the invited address
 *  confirms it is them, then they fill their step and sign. The token stays in the hash so it never reaches server logs. */
export function OutsideSign() {
  const [token] = useState(() => location.hash.slice(1));
  const [form, setForm] = useState<Head | Full | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [betaCode, setBetaCode] = useState<string | null>(null);
  const [data, setData] = useState<Record<string, unknown>>({});
  const [done, setDone] = useState<string | null>(null);
  const pad = useRef<SignatureHandle>(null);
  const { busy, err, setErr, run } = useAction();

  async function load() {
    try { const f = await api.post<Head | Full>('/outside/form', { token }); setForm(f); if (f.verified) setData({ ...(f as Full).data }); }
    catch (e) {
      if (e instanceof ApiError && e.status === 410) setGone(e.message);
      // A link cut short or changed in copying: the server can't read the token at all.
      else if (e instanceof ApiError && (e.status === 400 || e.status === 404)) setGone(BAD_LINK);
      else setErr((e as Error).message);
    }
  }
  useEffect(() => { if (token) void load(); }, [token]);

  async function sendCode() {
    const r = await run(() => api.post<{ sent: true; betaCode?: string }>('/outside/code', { token }));
    if (r) { setBetaCode(r.betaCode ?? null); setForm((f) => (f ? { ...f, codeSent: true } : f)); }
  }
  async function verify(e: FormEvent) {
    e.preventDefault();
    const r = await run(() => api.post<{ ok: true }>('/outside/verify', { token, code: code.trim() }));
    if (r) await load();
  }
  async function sign() {
    const f = form as Full;
    const sig = pad.current?.data();
    if (!sig) return setErr('Sign in the signature box first.');
    const missing = f.fields.filter((x) => (x.step ?? 0) === f.step && x.required && (data[x.key] == null || data[x.key] === '' || data[x.key] === false));
    if (missing.length) return setErr(`Fill in: ${missing.map((x) => x.label).join(', ')}.`);
    const mine = Object.fromEntries(f.fields.filter((x) => (x.step ?? 0) === f.step).map((x) => [x.key, data[x.key]]));
    const r = await run(() => api.post<{ final: boolean; waitingFor: string | null }>('/outside/sign', { token, data: mine, signature: sig }));
    if (r) {
      history.replaceState(null, '', '/outside-sign');
      setDone(r.final ? `Thank you. Your signature completed the ${f.template}, and it is filed in ${f.pilot}'s binder.` : `Thank you. The ${f.template} now goes to ${r.waitingFor}.`);
    }
  }

  const shell = (body: React.ReactNode, wide = false) => (
    <div className="center-page"><div className="auth-card" style={wide ? { maxWidth: 760, width: '100%' } : undefined}>
      <div className="tiny muted">Missinippi Airways · PTR</div>
      {body}
    </div></div>
  );
  if (done) return shell(<><h1 style={{ fontSize: 22 }}>Signed</h1><div className="flash ok" role="status">{done}</div><p className="small muted" style={{ margin: 0 }}>You can close this page. The link no longer works.</p></>);
  if (!token) return shell(<><h1 style={{ fontSize: 22 }}>Link not working</h1><div className="flash err" role="alert">{BAD_LINK}</div></>);
  if (gone) return shell(<><h1 style={{ fontSize: 22 }}>Link not working</h1><div className="flash err" role="alert">{gone}</div></>);
  if (!form) return shell(<Loading error={err} />);

  if (!form.verified) return shell(<>
    <h1 style={{ fontSize: 22 }}>Sign the {form.template}</h1>
    <p className="small" style={{ margin: 0 }}>Hello {form.name}. You are asked to sign <b>{form.stepName}</b> on the {form.template} for <b>{form.pilot}</b>.</p>
    {err && <div className="flash err" role="alert">{err}</div>}
    <p className="small muted" style={{ margin: 0 }}>To confirm it is you, we email a six-digit code to {form.email}.</p>
    {betaCode && <div className="flash warn" role="status"><span>Beta: no real email is sent. Your code is <b>{betaCode}</b>.</span></div>}
    {form.codeSent ? (
      <form className="col" onSubmit={verify}>
        <label className="field"><span>Code from your email</span><input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus /></label>
        <button className="btn primary" disabled={busy || code.length !== 6}>{busy ? 'Checking…' : 'Continue'}</button>
        <button type="button" className="btn link small" disabled={busy} onClick={sendCode}>Send a new code</button>
      </form>
    ) : <button className="btn primary" disabled={busy} onClick={sendCode}>{busy ? 'Sending…' : 'Email me the code'}</button>}
  </>);

  const f = form as Full;
  return shell(<>
    <h1 style={{ fontSize: 22 }}>{f.template}: {f.pilot}</h1>
    {err && <div className="flash err" role="alert">{err}</div>}
    <ol className="row" aria-label="Sign-off steps" style={{ gap: 18, listStyle: 'none', padding: 0, margin: 0, flexWrap: 'wrap' }}>
      {f.steps.map((x, i) => {
        const signed = f.signatures.find((y) => y.step === i && !y.candidate);
        return <li key={i} className="small" aria-current={i === f.step ? 'step' : undefined}><b>{i + 1}. {x.name}</b>{' '}
          {signed ? <span className="muted">signed by {signed.name}, {fmtTime(signed.at)}</span> : i === f.step ? <span>(now, you)</span> : <span className="muted">(to come)</span>}</li>;
      })}
    </ol>
    {f.fromPdf && <div className="small muted">Answers are printed onto the original form when the last step is signed.</div>}
    {f.steps.slice(0, f.step + 1).map((x, i) => {
      const list = f.fields.filter((y) => !y.copyOf && !y.partOf && (y.step ?? 0) === i);
      if (!list.length) return null;
      const mine = i === f.step;
      return (
        <fieldset key={i} className="col" style={{ gap: 8, border: 0, padding: 0, margin: 0 }} aria-label={`Step ${i + 1}: ${x.name}`}>
          <legend className="small"><b>Step {i + 1}: {x.name}</b> {!mine && <span className="muted">(signed, locked)</span>}</legend>
          {list.map((y) => <FieldInput key={y.key} f={y} grades={f.grades} value={data[y.key]} readOnly={!mine} onChange={(v) => setData({ ...data, ...answerPatch(f.fields, y.key, v) })} />)}
        </fieldset>
      );
    })}
    <div className="col" style={{ gap: 6 }}><span className="small"><b>{f.stepName}: {f.name}</b></span><SignaturePad ref={pad} label="Your signature" /></div>
    <p className="tiny muted" style={{ margin: 0 }}>By signing you confirm the entries above. Your name, email, signature and the time are kept with the form.</p>
    <button className="btn primary" disabled={busy} onClick={sign}>{busy ? 'Signing…' : 'Sign'}</button>
  </>, true);
}
