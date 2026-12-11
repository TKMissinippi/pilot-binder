// Forms to sign: check forms waiting at a sign-off step for this person (for example a Chief Pilot countersign), and
// the screen to fill and sign that step, or send the form back one step with a reason.
import { useEffect, useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { fmt, fmtTime, HowWorkedOut, Loading, useAction, useLoad } from '../ui';
import type { ExpiryCalc, FormField } from '../types';
import { FieldInput, SignaturePad, dateField, resultField, type SignatureHandle } from './CheckForm';
import { formResult, hasOwnResult } from '../../../server/src/lib/formRules';
import { answerPatch } from './FormPage';

interface Row { id: number; template: string; version: number; pilot: string; pilotId: number; step: number; stepName: string; steps: number; sentBack: string | null; startedAt: string; outside?: boolean }
interface Sub {
  id: number; pilotId: number; pilot: string; template: { id: number; version: number; name: string; item_id: number | null; fields: FormField[]; fromPdf: boolean };
  steps: { name: string }[]; step: number | null; sentBack: string | null; data: Record<string, unknown>; status: string;
  signatures: { step: number; candidate: boolean; name: string; at: string }[];
  history: { step: number; candidate: number; name: string; signed_at: string; withdrawn_at: string | null; withdrawn_reason: string | null; withdrawn_by: string | null }[];
  prefill: Record<string, string>; canSign: boolean; why: string | null; canSendBack: boolean;
  outside: boolean; canBringOutsider: boolean; emailWorks: boolean;
  invite: { name: string; email: string; sentAt: string; expiresAt: string; codeSentAt: string | null } | null;
}

export function FormSigning({ me, path }: { me: Me; path: string }) {
  const m = path.match(/^\/signing\/(\d+)/);
  return m ? <SignStep me={me} id={Number(m[1])} /> : <Inbox />;
}

function Inbox() {
  const q = useLoad(() => api.get<{ toSign: Row[]; waiting: Row[] }>('/forms/inbox'));
  if (!q.data) return <Loading error={q.error} />;
  const table = (rows: Row[], label: string, open: boolean) => (
    <table className="list" aria-label={label}>
      <thead><tr><th>Form</th><th>Pilot</th><th>Step</th><th>Started</th></tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.id} className={open ? 'click' : undefined} onClick={open ? () => navigate(`/signing/${r.id}`) : undefined}>
          <td>{open ? <a href={`/signing/${r.id}`} onClick={(e) => { e.preventDefault(); navigate(`/signing/${r.id}`); }}><b>{r.template}</b></a> : <b>{r.template}</b>}<div className="tiny muted">version {r.version}</div></td>
          <td>{r.pilot}</td>
          <td>{r.step + 1} of {r.steps}: {r.stepName}{r.outside && <div className="tiny muted">An outside person signs: invite them, or have them sign here in person.</div>}{r.sentBack && <div className="tiny" style={{ color: 'var(--bad)' }}>Sent back. {r.sentBack}</div>}</td>
          <td className="small">{fmtTime(r.startedAt)}</td>
        </tr>
      ))}</tbody>
    </table>
  );
  return (
    <>
      <h1>Forms to sign</h1>
      <section className="card col">
        <h2>Waiting for you ({q.data.toSign.length})</h2>
        {q.data.toSign.length ? table(q.data.toSign, 'Waiting for you', true) : <p className="small muted">Nothing to sign. Forms with more than one sign-off step show here when it is your turn.</p>}
      </section>
      {q.data.waiting.length > 0 && (
        <section className="card col">
          <h2>Waiting for someone else ({q.data.waiting.length})</h2>
          <p className="small muted" style={{ margin: 0 }}>Forms you started or signed, waiting at a later step.</p>
          {table(q.data.waiting, 'Waiting for someone else', false)}
        </section>
      )}
    </>
  );
}

function SignStep({ me, id }: { me: Me; id: number }) {
  const s = useLoad(() => api.get<Sub>(`/forms/submissions/${id}`), [id]);
  const g = useLoad(() => api.get<{ grades: string[] }>('/forms/templates'));
  const [data, setData] = useState<Record<string, unknown>>({});
  const [calc, setCalc] = useState<ExpiryCalc | null>(null);
  const [sigErr, setSigErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [back, setBack] = useState<string | null>(null);
  const [inPerson, setInPerson] = useState(false);
  const [out, setOut] = useState({ name: '', email: '' });
  const [invited, setInvited] = useState<{ emailed: boolean; why?: string; link?: string } | null>(null);
  const signer = useRef<SignatureHandle>(null);
  const candidate = useRef<SignatureHandle>(null);
  const { busy, err, run } = useAction();
  useEffect(() => { if (s.data) setData({ ...s.data.data, ...s.data.prefill }); }, [s.data]);
  const sub = s.data;
  const fields = sub?.template.fields ?? [];
  const all = { ...(sub?.data ?? {}), ...data };
  const df = dateField(fields), rf = resultField(fields);
  const date = df && /^\d{4}-\d{2}-\d{2}$/.test(String(all[df.key] ?? '')) ? String(all[df.key]) : (all.completedOn as string | undefined) ?? '';
  // The form's own result: a pass or fail question, or a Passed and a Failed box (radio buttons of the PDF included),
  // read the same way the server reads it when the last step is signed.
  const own = hasOwnResult(fields);
  const res = own ? formResult(fields, all) : (all.result as 'pass' | 'fail' | undefined) ?? null;
  const itemId = (all.itemId as number | null | undefined) ?? sub?.template.item_id ?? null;
  useEffect(() => {
    setCalc(null);
    if (!sub || !itemId || !date || res !== 'pass') return;
    const h = setTimeout(() => { api.post<ExpiryCalc>('/records/preview', { pilotId: sub.pilotId, itemId, completedOn: date }).then(setCalc, () => setCalc(null)); }, 250);
    return () => clearTimeout(h);
  }, [sub?.pilotId, itemId, date, res]);
  if (!sub || !g.data) return <Loading error={s.error ?? g.error} />;
  const step = sub.step;
  const last = step != null && step === sub.steps.length - 1;
  const candidateBox = fields.find((f) => f.type === 'signature' && f.signer === 'candidate' && (f.step ?? 0) === step);

  const outsideHere = !!(sub.outside && sub.canBringOutsider && inPerson);
  async function sign() {
    const sig = signer.current?.data();
    if (outsideHere && out.name.trim().length < 2) { setSigErr('Type the name of the person signing.'); return; }
    const cand = candidate.current?.data() ?? null;
    if (!sig) { setSigErr(outsideHere ? `${out.name.trim()} signs in the signature box first.` : 'Sign in your signature box first.'); return; }
    if (candidateBox?.required && !cand) { setSigErr(`This step needs ${sub!.pilot}'s signature too.`); return; }
    setSigErr(null);
    const mine = Object.fromEntries(fields.filter((f) => (f.step ?? 0) === step && f.type !== 'signature').map((f) => [f.key, data[f.key]]));
    const r = await run(() => api.post<{ final: boolean; waitingFor: string | null; recordId: number | null; expiresOn: string | null; approved?: boolean }>(`/forms/submissions/${id}/sign`, { step, data: mine, signature: sig, candidateSignature: cand, ...(outsideHere ? { outsider: { name: out.name.trim(), email: out.email.trim() } } : {}) }));
    if (!r) return;
    if (!r.final) setDone(`Signed. The form now waits for ${r.waitingFor}.`);
    else if (r.recordId) setDone(`Signed and locked. The PDF is filed in ${sub!.pilot}'s binder${r.expiresOn ? ` with a new expiry of ${fmt(r.expiresOn)}` : ''}. ${r.approved ? 'Your countersignature approved the record.' : 'The record is waiting for a second person to approve it.'}`);
    else setDone('Signed, locked and filed. Not passed, so the expiry was not changed.');
  }
  async function sendBack() {
    if (!back?.trim()) { setSigErr('Say why it is being sent back.'); return; }
    const r = await run(() => api.post<{ waitingFor: string }>(`/forms/submissions/${id}/send-back`, { reason: back }));
    if (r) setDone(`Sent back to ${r.waitingFor}, with your reason.`);
  }
  async function invite() {
    setSigErr(null);
    if (out.name.trim().length < 2 || !/^\S+@\S+\.\S+$/.test(out.email.trim())) { setSigErr('Type their name and email address.'); return; }
    const r = await run(() => api.post<{ emailed: boolean; why?: string; link?: string }>(`/forms/submissions/${id}/invite`, { name: out.name.trim(), email: out.email.trim() }));
    if (r) { setInvited(r); s.reload(); }
  }

  if (done) return <section className="card col"><div className="flash ok">{done}</div><div className="row"><button className="btn primary" onClick={() => navigate('/signing')}>Back to forms to sign</button><button className="btn" onClick={() => navigate(`/pilots/${sub.pilotId}`)}>Open {sub.pilot}'s binder</button></div></section>;
  return (
    <>
      <button className="btn link" onClick={() => navigate('/signing')}>‹ Forms to sign</button>
      <h1>{sub.template.name}: {sub.pilot}</h1>
      {(err || sigErr) && <div className="flash err" role="alert">{err ?? sigErr}</div>}
      {sub.sentBack && step != null && <div className="flash warn" role="status">Sent back to this step. {sub.sentBack}</div>}
      <section className="card col">
        <ol className="row" aria-label="Sign-off steps" style={{ gap: 18, listStyle: 'none', padding: 0, margin: 0, flexWrap: 'wrap' }}>
          {sub.steps.map((x, i) => {
            const signed = sub.signatures.find((y) => y.step === i && !y.candidate);
            return <li key={i} className="small" aria-current={i === step ? 'step' : undefined}><b>{i + 1}. {x.name}</b>{' '}
              {signed ? <span className="muted">signed by {signed.name}, {fmtTime(signed.at)}</span> : i === step ? <span>(now{sub.canSign ? ', you' : ''})</span> : <span className="muted">(to come)</span>}</li>;
          })}
        </ol>
        {sub.template.fromPdf && <div className="small muted">Answers are printed onto the original form (version {sub.template.version}) when the last step is signed.</div>}
        {sub.steps.map((x, i) => {
          const list = fields.filter((f) => f.type !== 'signature' && !f.copyOf && !f.partOf && (f.step ?? 0) === i);
          if (!list.length) return null;
          const editable = i === step && (sub.canSign || outsideHere);
          return (
            <fieldset key={i} className="col" style={{ gap: 8, border: 0, padding: 0, margin: 0 }} aria-label={`Step ${i + 1}: ${x.name}`}>
              <legend className="small"><b>Step {i + 1}: {x.name}</b> {!editable && <span className="muted">{i < (step ?? sub.steps.length) ? '(signed, locked)' : '(to come)'}</span>}</legend>
              {list.map((f) => <FieldInput key={f.key} f={f} grades={g.data!.grades} value={editable ? data[f.key] : all[f.key]} readOnly={!editable} onChange={(v) => setData({ ...data, ...answerPatch(fields, f.key, v) })} />)}
            </fieldset>
          );
        })}
        {last && (
          <div className="card" style={{ padding: 14, background: '#F8F9FB' }} role="region" aria-label="What gets filed">
            <b className="small">What gets filed when {sub.outside ? 'they sign' : 'you sign'}</b>
            <ul className="small" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              <li>Pilot: {sub.pilot}</li>
              <li>Date of the check: {date ? fmt(date) : <i>not filled in yet</i>}{df && <> (from “{df.label}”)</>}</li>
              <li>Result: {res === 'pass' ? 'Pass' : res === 'fail' ? 'Not passed' : <i>not filled in yet</i>}{rf ? <> (from “{rf.label}”)</> : own && <> (from the form's own boxes)</>}</li>
              {res === 'pass' && calc && <li><b>New expiry: {calc.expiresOn ? fmt(calc.expiresOn) : 'none'}</b></li>}
              {res === 'fail' && <li>Not passed: the form is filed, the expiry does not change.</li>}
              {res === 'pass' && sub.steps.length > 1 && (sub.outside
                ? <li>An outside signature does not approve the record: it waits in the approval queue for a second person.</li>
                : <li>Your signature also approves the record.</li>)}
            </ul>
            {res === 'pass' && calc && calc.steps.length > 0 && <HowWorkedOut steps={calc.steps} />}
          </div>
        )}
        {step != null && sub.outside && sub.canBringOutsider && !inPerson && (
          <div className="col" style={{ gap: 10 }} role="region" aria-label="Outside signer">
            <div className="small">Step {step + 1} ({sub.steps[step].name}) is signed by someone without a login. Email them a one-time link, or have them sign here in person.</div>
            {sub.invite && <div className="flash ok" role="status"><span>Invitation for {sub.invite.name} ({sub.invite.email}), sent {fmtTime(sub.invite.sentAt)}; the link works until {fmtTime(sub.invite.expiresAt)}. {sub.invite.codeSentAt ? `They opened it and asked for their code (${fmtTime(sub.invite.codeSentAt)}).` : 'They have not opened it yet.'} Sending a new one cancels this link.</span></div>}
            {invited && !invited.emailed && invited.link && (
              <div className="flash warn" role="status"><div className="col grow" style={{ gap: 6 }}>
                <span>{invited.why}. Pass this link on yourself; it works once, for this form only, and the six-digit code still goes to their email.</span>
                <div className="row" style={{ gap: 8 }}><input readOnly value={invited.link} aria-label="Signing link" style={{ flex: 1 }} onFocus={(e) => e.target.select()} /><button className="btn small" onClick={() => navigator.clipboard?.writeText(invited.link!)}>Copy</button></div>
              </div></div>
            )}
            {invited?.emailed && <div className="flash ok" role="status">Emailed. They get a code at the same address when they open the link.</div>}
            <div className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <label className="field"><span>Their name</span><input value={out.name} maxLength={120} onChange={(e) => setOut({ ...out, name: e.target.value })} placeholder="e.g. J. Inspector" /></label>
              <label className="field grow"><span>Their email</span><input type="email" value={out.email} maxLength={200} onChange={(e) => setOut({ ...out, email: e.target.value })} placeholder="name@example.com" /></label>
              {sub.emailWorks && <button className="btn primary" disabled={busy} onClick={invite}>{sub.invite ? 'Send a new link' : 'Email a signing link'}</button>}
              <button className="btn" disabled={busy} onClick={() => { setSigErr(null); setInPerson(true); }}>They sign here in person</button>
            </div>
            {!sub.emailWorks && <div className="small muted">Email is not set up, so they can only sign here in person.</div>}
          </div>
        )}
        {step != null && outsideHere ? (
          <>
            <div className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <label className="field"><span>Name of the person signing</span><input value={out.name} maxLength={120} onChange={(e) => setOut({ ...out, name: e.target.value })} /></label>
              <label className="field grow"><span>Their email (optional, for the record)</span><input type="email" value={out.email} maxLength={200} onChange={(e) => setOut({ ...out, email: e.target.value })} /></label>
            </div>
            <div className="col" style={{ gap: 6 }}><span className="small"><b>{sub.steps[step].name}: {out.name.trim() || 'the outside person'}</b> <span className="muted">(signing in person; you are recorded as the witness)</span></span><SignaturePad ref={signer} label="Outside person's signature" /></div>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn primary" disabled={busy} onClick={sign}>{busy ? 'Signing…' : last ? 'Sign and file' : `Sign and send to ${sub.steps[step + 1].name}`}</button>
              <button className="btn link" onClick={() => setInPerson(false)}>Cancel</button>
            </div>
          </>
        ) : step != null && sub.canSign ? (
          <>
            <div className={candidateBox ? 'split' : 'sign-one'}>
              <div className="col" style={{ gap: 6 }}><span className="small"><b>{sub.steps[step].name}: {me.name}</b></span><SignaturePad ref={signer} label="Your signature" /></div>
              {candidateBox && <div className="col" style={{ gap: 6 }}><span className="small"><b>Candidate: {sub.pilot}</b> {candidateBox.required ? '(required on this step)' : '(optional)'}</span><SignaturePad ref={candidate} label="Candidate signature" /></div>}
            </div>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn primary" disabled={busy} onClick={sign}>{busy ? 'Signing…' : last ? 'Sign and file' : `Sign and send to ${sub.steps[step + 1].name}`}</button>
              {sub.canSendBack && back == null && <button className="btn" disabled={busy} onClick={() => setBack('')}>Send back to {sub.steps[step - 1].name}</button>}
            </div>
            {back != null && (
              <div className="col" style={{ gap: 6 }}>
                <label className="field"><span>Why it is being sent back</span><textarea value={back} maxLength={500} onChange={(e) => setBack(e.target.value)} placeholder="e.g. The aircraft registration is wrong" /></label>
                <div className="row" style={{ gap: 8 }}><button className="btn danger" disabled={busy} onClick={sendBack}>Send back</button><button className="btn link" onClick={() => setBack(null)}>Cancel</button></div>
              </div>
            )}
          </>
        ) : step != null && sub.outside && sub.canBringOutsider ? null : step != null ? <div className="small muted">{sub.why}</div> : <div className="small muted">This form is complete.</div>}
        {step != null && !sub.canSign && sub.canSendBack && !outsideHere && (back == null
          ? <div><button className="btn" disabled={busy} onClick={() => setBack('')}>Send back to {sub.steps[step - 1].name}</button></div>
          : <div className="col" style={{ gap: 6 }}>
            <label className="field"><span>Why it is being sent back</span><textarea value={back} maxLength={500} onChange={(e) => setBack(e.target.value)} placeholder="e.g. The aircraft registration is wrong" /></label>
            <div className="row" style={{ gap: 8 }}><button className="btn danger" disabled={busy} onClick={sendBack}>Send back</button><button className="btn link" onClick={() => setBack(null)}>Cancel</button></div>
          </div>)}
      </section>
      {sub.history.some((h) => h.withdrawn_at) && (
        <section className="card col">
          <h2>History</h2>
          <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
            {sub.history.map((h, i) => <li key={i}>Step {h.step + 1}{h.candidate ? ' (pilot, in person)' : ''}: {h.name} signed {fmtTime(h.signed_at)}{h.withdrawn_at && <>; sent back by {h.withdrawn_by} {fmtTime(h.withdrawn_at)}: {h.withdrawn_reason}</>}</li>)}
          </ul>
        </section>
      )}
    </>
  );
}
