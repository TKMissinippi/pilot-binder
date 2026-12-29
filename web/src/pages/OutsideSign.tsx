import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { fmtTime, Loading, useAction } from '../ui';
import type { FormField } from '../types';
import { FieldInput, SignaturePad, Signer, type SignatureHandle } from '../admin/CheckForm';
import { Steps } from '../admin/formParts';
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
  // The right link pasted over a broken one in the same tab changes only what follows the #: open it as a new page.
  useEffect(() => { const on = () => location.reload(); window.addEventListener('hashchange', on); return () => window.removeEventListener('hashchange', on); }, []);
  const [form, setForm] = useState<Head | Full | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [betaCode, setBetaCode] = useState<string | null>(null);
  const [data, setData] = useState<Record<string, unknown>>({});
  const [done, setDone] = useState<string | null>(null);
  const [resent, setResent] = useState(false);
  const pad = useRef<SignatureHandle>(null);
  const { busy, err, setErr, run } = useAction();

  async function load() {
    try { const f = await api.post<Head | Full>('/outside/form', { token }); setForm(f); if (f.verified) setData((d) => ({ ...(f as Full).data, ...d })); }
    catch (e) {
      if (e instanceof ApiError && e.status === 410) setGone(e.message);
      // A link cut short or changed in copying: the server can't read the token at all.
      else if (e instanceof ApiError && (e.status === 400 || e.status === 404)) setGone(BAD_LINK);
      else setErr((e as Error).message);
    }
  }
  useEffect(() => { if (token) void load(); }, [token]);

  async function sendCode() {
    setResent(false);
    const r = await run(() => api.post<{ sent: true; betaCode?: string }>('/outside/code', { token }));
    if (r) { setResent(!!form && !form.verified && form.codeSent); setCode(''); setBetaCode(r.betaCode ?? null); setForm((f) => (f ? { ...f, codeSent: true } : f)); }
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
    const r = await run(() => api.post<{ final: boolean; waitingFor: string | null }>('/outside/sign', { token, data: mine, signature: sig }).catch((e) => {
      // Half an hour after the code it has to be confirmed again. What is filled in stays.
      if (e instanceof ApiError && e.status === 401) { setCode(''); setForm({ ...f, verified: false, codeSent: false }); }
      throw e;
    }));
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
    {resent && !betaCode && !err && <div className="flash ok" role="status">New code sent.</div>}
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
    <Steps steps={f.steps.map((x) => x.name)} now={f.step} you signed={f.signatures.filter((x) => !x.candidate)} />
    {f.steps.slice(0, f.step + 1).map((x, i) => {
      const list = f.fields.filter((y) => !y.copyOf && !y.partOf && y.type !== 'signature' && (y.step ?? 0) === i);
      if (!list.length) return null;
      const mine = i === f.step;
      return (
        <section key={i} role="group" aria-label={`Step ${i + 1}: ${x.name}`}>
          <h2 className="cf-sub">{x.name}</h2><div className={`cf-list${mine ? '' : ' read'}`}>
          {list.map((y) => <FieldInput key={y.key} f={y} grades={f.grades} value={data[y.key]} readOnly={!mine} onChange={(v) => setData({ ...data, ...answerPatch(f.fields, y.key, v) })} />)}</div>
        </section>
      );
    })}
    <div className="cf-sig"><Signer role={f.stepName} name={f.name} /><SignaturePad ref={pad} label="Your signature" /></div>
    <p className="tiny muted" style={{ margin: 0 }}>By signing you confirm the entries above. Your name, email, signature and the time are kept with the form.</p>
    {err && <div className="flash err" role="alert">{err}</div>}
    <button className="btn primary" disabled={busy} onClick={sign}>{busy ? 'Signing…' : 'Sign'}</button>
  </>, true);
}
