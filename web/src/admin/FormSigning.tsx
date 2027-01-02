// Forms to sign: check forms waiting at a sign-off step for this person (for example a Chief Pilot countersign), and
// the screen to fill and sign that step, or send the form back one step with a reason.
import { useEffect, useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { fmt, fmtDay, fmtShort, fmtTime, HowWorkedOut, Loading, Modal, useAction, useLoad } from '../ui';
import type { ExpiryCalc, FormField } from '../types';
import { Done, Facts, FormIcon, StartForm, Steps } from './formParts';
import { FieldInput, SignaturePad, Signer, dateField, type SignatureHandle } from './formInputs';
import { formResult, hasOwnResult } from '../../../server/src/lib/formRules';
import { GradeButton, answerPatch } from './FormPage';

interface Row { id: number; template: string; version: number; pilot: string; pilotId: number; step: number; stepName: string; steps: number; sentBack: string | null; startedAt: string; outside?: boolean }
interface Sub {
  id: number; pilotId: number; pilot: string; template: { id: number; version: number; name: string; item_id: number | null; fields: FormField[]; fromPdf: boolean };
  steps: { name: string }[]; step: number | null; sentBack: string | null; data: Record<string, unknown>; status: string;
  signatures: { step: number; candidate: boolean; name: string; at: string }[];
  history: { step: number; candidate: number; name: string; signed_at: string; withdrawn_at: string | null; withdrawn_reason: string | null; withdrawn_by: string | null }[];
  prefill: Record<string, string>; canSign: boolean; why: string | null; canSendBack: boolean;
  outside: boolean; canBringOutsider: boolean;
  /** Emailed signing links are on (the server has a signing address, and email). Off: sign in person only. */
  canEmailLink: boolean;
  invite: { name: string; email: string; sentAt: string; expiresAt: string; codeSentAt: string | null } | null;
}

export function FormSigning({ me, path }: { me: Me; path: string }) {
  const m = path.match(/^\/signing\/(\d+)/);
  return m ? <SignStep key={m[1]} me={me} id={Number(m[1])} /> : <Inbox me={me} />;
}

function Inbox({ me }: { me: Me }) {
  const q = useLoad(() => api.get<{ toSign: Row[]; waiting: Row[] }>('/forms/inbox'));
  const [starting, setStarting] = useState(false);
  const table = (rows: Row[], label: string, open: boolean) => (
    <table className="list cf-table" aria-label={label}>
      <thead><tr><th>Form</th><th>Signatures</th><th>Started</th>{open && <th className="end"><span className="sr">Open</span></th>}</tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.id} className={open ? 'click' : undefined} onClick={open ? () => navigate(`/signing/${r.id}`) : undefined}>
          <td className="cf-what">{open ? <a href={`/signing/${r.id}`} onClick={(e) => { e.preventDefault(); e.stopPropagation(); navigate(`/signing/${r.id}`); }}>{r.template}</a> : <b>{r.template}</b>}<span>{r.pilot}</span></td>
          <td><span className="cf-dots" aria-hidden="true">{Array.from({ length: r.steps }, (_, i) => <i key={i} className={i < r.step ? 'done' : i === r.step ? 'now' : ''} />)}</span>
            {r.stepName} <span className="muted small">{r.step + 1} of {r.steps}</span>
            {r.outside && <div className="small muted">Signed by someone without a login</div>}
            {r.sentBack && <div className="small cf-bad">Sent back. {r.sentBack}</div>}</td>
          <td className="small">{fmtShort(r.startedAt)}</td>
          {open && <td className="end"><span className="chev" aria-hidden="true">›</span></td>}
        </tr>
      ))}</tbody>
    </table>
  );
  return (
    <div className="cf col">
      <div className="cf-head"><h1>Forms to sign</h1><button className="btn primary" onClick={() => setStarting(true)}>Start a check form</button></div>
      {!q.data ? <Loading error={q.error} /> : <>
        <section className="card">
          {q.data.toSign.length ? table(q.data.toSign, 'Waiting for you', true) : <div className="cf-empty"><FormIcon pdf /><b>Nothing to sign</b></div>}
        </section>
        {q.data.waiting.length > 0 && <section className="card">
          <h2>With someone else</h2>
          {table(q.data.waiting, 'Waiting for someone else', false)}
        </section>}
      </>}
      {starting && <StartForm me={me} onClose={() => setStarting(false)} />}
    </div>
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
  const problemAt = useRef<HTMLDivElement>(null);
  useEffect(() => { if (err || sigErr) problemAt.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [err, sigErr]);
  // A form sent back keeps the date of the check as it was typed: "today" is only for a date still empty.
  useEffect(() => {
    if (!s.data) return;
    const kept = s.data.data, d = dateField(s.data.template.fields);
    setData({ ...kept, ...s.data.prefill, ...(d && kept[d.key] ? { [d.key]: kept[d.key] } : {}) });
  }, [s.data]);
  const sub = s.data;
  const fields = sub?.template.fields ?? [];
  const all = { ...(sub?.data ?? {}), ...data };
  const df = dateField(fields);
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
    if (!sig) { setSigErr(outsideHere ? `${out.name.trim()} has not signed yet` : 'You have not signed yet'); return; }
    if (candidateBox?.required && !cand) { setSigErr(`${sub!.pilot} has not signed yet`); return; }
    setSigErr(null);
    const mine = Object.fromEntries(fields.filter((f) => (f.step ?? 0) === step && f.type !== 'signature').map((f) => [f.key, data[f.key]]));
    const r = await run(() => api.post<{ final: boolean; waitingFor: string | null; recordId: number | null; expiresOn: string | null; approved?: boolean }>(`/forms/submissions/${id}/sign`, { step, data: mine, signature: sig, candidateSignature: cand, ...(outsideHere ? { outsider: { name: out.name.trim(), email: out.email.trim() } } : {}) }));
    if (!r) return;
    if (!r.final) setDone(`Signed. Now with ${r.waitingFor}.`);
    else if (r.recordId) setDone(`${r.approved ? 'Signed and approved.' : 'Signed. Waiting for approval.'}${r.expiresOn ? ` New expiry ${fmt(r.expiresOn)}.` : ''}`);
    else setDone('Signed, locked and filed. Not passed, so the expiry was not changed.');
  }
  async function sendBack() {
    if (!back?.trim()) return;
    const r = await run(() => api.post<{ waitingFor: string }>(`/forms/submissions/${id}/send-back`, { reason: back }));
    if (r) setDone(`Sent back to ${r.waitingFor}, with your reason.`);
  }
  async function invite() {
    setSigErr(null);
    if (out.name.trim().length < 2 || !/^\S+@\S+\.\S+$/.test(out.email.trim())) { setSigErr('Type their name and email address.'); return; }
    const r = await run(() => api.post<{ emailed: boolean; why?: string; link?: string }>(`/forms/submissions/${id}/invite`, { name: out.name.trim(), email: out.email.trim() }));
    if (r) { setInvited(r); s.reload(); }
  }

  if (done) return <div className="cf"><Done text={done}><button className="btn primary" onClick={() => navigate('/signing')}>Back to forms to sign</button><button className="btn" onClick={() => navigate(`/pilots/${sub.pilotId}`)}>Open {sub.pilot}'s binder</button></Done></div>;
  const canSign = step != null && (sub.canSign || outsideHere);
  const go = last ? 'Sign and file' : step != null ? `Sign and send to ${sub.steps[step + 1].name}` : '';
  return (
    <div className="cf col">
      <button className="btn link cf-back" onClick={() => navigate('/signing')}>‹ Forms to sign</button>
      <div className="cf-head"><h1>{sub.template.name}: {sub.pilot}</h1></div>
      {sub.sentBack && step != null && <div className="flash warn" role="status">Sent back. {sub.sentBack}</div>}
      <div className="cf-grid">
        <section className="card col cf-setup"><Steps steps={sub.steps.map((x) => x.name)} now={step} you={sub.canSign} signed={sub.signatures.filter((x) => !x.candidate)} /></section>

        <div className="cf-main col">
          {sub.steps.map((x, i) => {
            const list = fields.filter((f) => f.type !== 'signature' && !f.copyOf && !f.partOf && (f.step ?? 0) === i);
            const editable = i === step && canSign;
            if (!list.length || (i > (step ?? sub.steps.length) && !editable)) return null;
            // The step it waits at, for someone who can't fill it in: shown once there is something in it.
            if (i === step && !editable && !list.some((f) => all[f.key] != null && all[f.key] !== '' && all[f.key] !== false)) return null;
            return (
              <section key={i} className="card" role="group" aria-label={`Step ${i + 1}: ${x.name}`}>
                <div className="cf-list-bar"><h2>{x.name}</h2>
                  {editable && <GradeButton fields={fields} step={i} grades={g.data!.grades} data={{ ...all, ...data }} onPatch={(p) => setData((d) => ({ ...d, ...p }))} />}</div>
                <div className={`cf-list${editable ? '' : ' read'}`}>
                  {list.map((f) => <FieldInput key={f.key} f={f} grades={g.data!.grades} value={editable ? data[f.key] : all[f.key]} readOnly={!editable} onChange={(v) => setData({ ...data, ...answerPatch(fields, f.key, v) })} />)}
                </div>
              </section>
            );
          })}

          {step != null && sub.outside && sub.canBringOutsider && !inPerson && (
            <section className="card col" role="region" aria-label="Outside signer">
              <h2>{sub.steps[step].name}</h2>
              {sub.invite && <div className="flash ok" role="status"><span>Sent to {sub.invite.name} ({sub.invite.email}), {fmtTime(sub.invite.sentAt)}<br />{sub.invite.codeSentAt ? `Opened ${fmtTime(sub.invite.codeSentAt)}` : 'Not opened yet'}. The link works until {fmtDay(sub.invite.expiresAt)}.</span></div>}
              {invited && !invited.emailed && invited.link && (
                <div className="flash warn" role="status"><div className="col grow" style={{ gap: 6 }}>
                  <span>{invited.why}. Send them this link yourself. It works once, and their code still goes to their email.</span>
                  <div className="row" style={{ gap: 8 }}><input readOnly value={invited.link} aria-label="Signing link" className="cf-search grow" onFocus={(e) => e.target.select()} /><button className="btn small" onClick={() => navigator.clipboard?.writeText(invited.link!)}>Copy</button></div>
                </div></div>
              )}
              {sub.canEmailLink && <div className="cf-two">
                <label className="field"><span>Name</span><input value={out.name} maxLength={120} onChange={(e) => setOut({ ...out, name: e.target.value })} /></label>
                <label className="field"><span>Email</span><input type="email" value={out.email} maxLength={200} onChange={(e) => setOut({ ...out, email: e.target.value })} /></label>
              </div>}
              {sigErr && <div className="flash err" role="alert">{sigErr}</div>}
              <div className="row">
                {sub.canEmailLink && <button className="btn primary" disabled={busy} onClick={invite}>{sub.invite ? 'Send a new link' : 'Email a signing link'}</button>}
                <button className={`btn${sub.canEmailLink ? '' : ' primary'}`} disabled={busy} onClick={() => { setSigErr(null); setInPerson(true); }}>Sign in person</button>
              </div>
            </section>
          )}

          {canSign && step != null && <section className={`card cf-sigs${candidateBox && !outsideHere ? ' two' : ''}`} aria-label="Signatures">
            {outsideHere ? <>
              <div className="cf-two">
                <label className="field"><span>Name of the person signing</span><input value={out.name} maxLength={120} onChange={(e) => setOut({ ...out, name: e.target.value })} /></label>
                <label className="field"><span>Email, optional</span><input type="email" value={out.email} maxLength={200} onChange={(e) => setOut({ ...out, email: e.target.value })} /></label>
              </div>
              <div className="cf-sig"><Signer role={`${sub.steps[step].name}, witnessed by ${me.name}`} name={out.name.trim() || 'Name not filled in'} /><SignaturePad ref={signer} label="Outside person's signature" /></div>
            </> : <>
              <div className="cf-sig"><Signer role={sub.steps[step].name} name={me.name} /><SignaturePad ref={signer} label="Your signature" /></div>
              {candidateBox && <div className="cf-sig"><Signer role={candidateBox.required ? 'Pilot' : 'Pilot, optional'} name={sub.pilot} /><SignaturePad ref={candidate} label="Candidate signature" /></div>}
            </>}
          </section>}

          {sub.history.some((h) => h.withdrawn_at) && <section className="card"><h2>History</h2>
            <ul className="cf-history">{sub.history.map((h, i) => <li key={i}><b>{h.name}</b> signed {sub.steps[h.step]?.name}{h.candidate ? ', as the pilot' : ''}<time>{fmtTime(h.signed_at)}</time>
              {h.withdrawn_at && <div className="cf-bad">Sent back by {h.withdrawn_by}: {h.withdrawn_reason}<time>{fmtTime(h.withdrawn_at)}</time></div>}</li>)}</ul>
          </section>}
        </div>

        <section className="card col cf-finish" aria-label="What gets filed">
          {last && <Facts rows={[
            ['Check date', date ? fmt(date) : null],
            ['Result', res === 'pass' ? 'Pass' : res === 'fail' ? 'Not passed' : null],
            res === 'pass' && calc && ['New expiry', <b>{calc.expiresOn ? fmt(calc.expiresOn) : 'None'}</b>],
            res === 'fail' && ['New expiry', 'No change'],
            res === 'pass' && sub.steps.length > 1 && ['Approval', sub.outside ? 'Goes to the approval queue' : 'Approved when you sign'],
          ]} />}
          {last && res === 'pass' && calc && calc.steps.length > 0 && <HowWorkedOut steps={calc.steps} />}
          {(err || (sigErr && canSign)) && back == null && <div className="flash err" role="alert" ref={problemAt}>{err ?? sigErr}</div>}
          {canSign ? <button className="btn primary cf-go" disabled={busy} onClick={sign}>{busy ? 'Signing…' : go}</button>
            : step == null ? <b>Complete</b> : !(sub.outside && sub.canBringOutsider) ? <div className="small muted">{sub.why}</div> : null}
          {outsideHere && <button className="btn" onClick={() => setInPerson(false)}>Cancel</button>}
          {step != null && sub.canSendBack && !outsideHere && <button className="btn" disabled={busy} onClick={() => { setSigErr(null); setBack(''); }}>Send back to {sub.steps[step - 1].name}</button>}
        </section>
      </div>
      {back != null && step != null && <Modal title={`Send back to ${sub.steps[step - 1].name}`} onClose={() => setBack(null)}>
        <label className="field"><span>What needs fixing</span><textarea autoFocus value={back} maxLength={500} onChange={(e) => setBack(e.target.value)} /></label>
        {err && <div className="flash err" role="alert">{err}</div>}
        <div className="row cf-end"><button className="btn" onClick={() => setBack(null)}>Cancel</button><button className="btn danger" disabled={busy || !back.trim()} onClick={sendBack}>Send back</button></div>
      </Modal>}
    </div>
  );
}
