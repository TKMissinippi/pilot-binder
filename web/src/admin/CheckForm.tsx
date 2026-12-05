import { useEffect, useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import type { Binder, ExpiryCalc, FormField, FormTemplate } from '../types';
import { Loading, useAction, useLoad, todayIso, fmt } from '../ui';

// The same rules the server uses to read a filled form: its own date of the check and its own pass or fail question.
const PASS = /^(pass|passed|satisfactory|sat|competent|yes)\b/i;
const FAIL = /^(fail|failed|not passed|unsatisfactory|unsat|not yet competent|nyc|no)\b/i;
export const resultField = (fields: FormField[]) => fields.find((f) => f.type === 'select' && f.options?.some((o) => PASS.test(o)) && f.options.some((o) => FAIL.test(o)));
export const resultOf = (v: unknown): 'pass' | 'fail' | null => (typeof v !== 'string' || !v ? null : PASS.test(v) ? 'pass' : FAIL.test(v) ? 'fail' : null);
export const dateField = (fields: FormField[]) => fields.find((f) => f.type === 'date' && f.bind === 'today');

/** PPC, line check and ground sign-off forms, filled and signed on a tablet. Pass creates a record for approval. */
export function CheckForm({ me, pilotId }: { me: Me; pilotId: number }) {
  const t = useLoad(() => api.get<{ grades: string[]; templates: FormTemplate[] }>('/forms/templates'));
  const b = useLoad(() => api.get<Binder>(`/pilots/${pilotId}`));
  const [tid, setTid] = useState<number | null>(null);
  const [data, setData] = useState<Record<string, unknown>>({});
  const [itemId, setItemId] = useState<number | null>(null);
  const [completedOn, setCompletedOn] = useState(todayIso());
  const [result, setResult] = useState<'pass' | 'fail'>('pass');
  const examiner = useRef<SignatureHandle>(null);
  const candidate = useRef<SignatureHandle>(null);
  const { busy, err, run } = useAction();
  const [sigErr, setSigErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [calc, setCalc] = useState<ExpiryCalc | null>(null);
  const tpl = t.data?.templates.find((x) => x.id === tid) ?? null;
  // When the form has its own date and result questions, those are what gets filed: no second date or result to fill in.
  const df = tpl ? dateField(tpl.fields) : undefined;
  const rf = tpl ? resultField(tpl.fields) : undefined;
  // A form with sign-off steps: this screen fills and signs the first one; later steps' answers come later.
  const steps = tpl?.steps ?? [];
  const multi = steps.length > 1;
  const later = (f?: FormField) => !!f && (f.step ?? 0) > 0;
  const date = df ? (/^\d{4}-\d{2}-\d{2}$/.test(String(data[df.key] ?? '')) ? String(data[df.key]) : '') : completedOn;
  const res = rf ? resultOf(data[rf.key]) : result;
  const fileTo = itemId ?? tpl?.item_id ?? null;
  useEffect(() => {
    setCalc(null);
    if (!fileTo || !date || res !== 'pass') return;
    const h = setTimeout(() => { api.post<ExpiryCalc>('/records/preview', { pilotId, itemId: fileTo, completedOn: date }).then(setCalc, () => setCalc(null)); }, 250);
    return () => clearTimeout(h);
  }, [pilotId, fileTo, date, res]);
  if (!t.data || !b.data) return <Loading error={t.error ?? b.error} />;
  const items = b.data.sections.flatMap((s) => s.items).filter((i) => i.assignment === 'active');
  const itemName = items.find((i) => i.itemId === fileTo)?.name ?? null;
  const candidateBox = tpl?.fields.find((f) => f.type === 'signature' && f.signer === 'candidate' && (f.step ?? 0) === 0);
  const candidateRequired = !!candidateBox?.required;
  const showCandidate = !multi || !!candidateBox;
  // Picking a form fills in what it can by itself: the pilot's details, the examiner, today's date.
  async function pick(id: number | null) {
    setTid(id); setData({});
    setItemId(t.data!.templates.find((x) => x.id === id)?.item_id ?? null);
    if (!id) return;
    const r = await api.get<{ values: Record<string, string> }>(`/forms/templates/${id}/prefill?pilotId=${pilotId}`).catch(() => null);
    if (r) setData((d) => ({ ...r.values, ...d }));
  }

  async function submit() {
    const sig = examiner.current?.data();
    const cand = candidate.current?.data() ?? null;
    if (!sig) { setSigErr('Sign in the examiner box first.'); return; }
    if (candidateRequired && !cand) { setSigErr(`This form needs ${b.data!.name}'s signature too.`); return; }
    setSigErr(null);
    const r = await run(() => api.post<{ recordId: number | null; expiresOn?: string | null; final: boolean; waitingFor: string | null; approved?: boolean }>('/forms/submissions', { templateId: tpl!.id, version: tpl!.version, pilotId, itemId: fileTo,
      ...(df ? {} : { completedOn }), ...(rf ? {} : { result }), data, examinerSignature: sig, candidateSignature: showCandidate ? cand : null }));
    if (r && !r.final) { setDone(`Step 1 signed and locked. The form now waits for ${r.waitingFor}, who will find it under Forms to sign. It is filed in the binder when the last step is signed.`); return; }
    if (r) setDone(r.recordId
      ? `Signed and locked. The PDF is filed in the binder${itemName ? ` under ${itemName}` : ''}${r.expiresOn ? `, with a new expiry of ${fmt(r.expiresOn)}` : ''}. The record is waiting for a second person to approve it.`
      : 'Signed, locked and filed. Not passed, so the expiry was not changed.');
  }

  if (done) return <section className="card col"><div className="flash ok">{done}</div><div className="row"><button className="btn primary" onClick={() => navigate(`/pilots/${pilotId}`)}>Back to binder</button></div></section>;
  return (
    <>
      <button className="btn link" onClick={() => navigate(`/pilots/${pilotId}`)}>‹ Back to {b.data.name}</button>
      <h1>Check form: {b.data.name}</h1>
      {(err || sigErr) && <div className="flash err" role="alert">{err ?? sigErr}</div>}
      <section className="card col">
        <label className="field"><span>Form</span><select value={tid ?? ''} onChange={(e) => { const id = Number(e.target.value) || null; void pick(id); }}>
          <option value="">Pick a form</option>{t.data.templates.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
        {tpl && <>
          <div className="split">
            {!df && <label className="field"><span>Date</span><input type="date" value={completedOn} onChange={(e) => setCompletedOn(e.target.value)} /></label>}
            <label className="field"><span>Renews this binder item</span><select value={itemId ?? ''} onChange={(e) => setItemId(Number(e.target.value) || null)}><option value="">Pick one</option>{items.map((i) => <option key={i.itemId} value={i.itemId}>{i.name}</option>)}</select></label>
          </div>
          {tpl.fromPdf && <div className="small muted">Your answers are printed onto the original form ({tpl.name}, version {tpl.version}), which is then locked and filed in the binder.</div>}
          {multi && <div className="small" aria-label="Sign-off steps">This form is signed in {steps.length} steps: {steps.map((n, i) => <span key={i}>{i > 0 && ' → '}<b>{i + 1}. {n}</b>{i === 0 && ' (you, now)'}</span>)}.</div>}
          {tpl.fields.filter((f) => f.type !== 'signature' && (f.step ?? 0) === 0).map((f) => (
            <FieldInput key={f.key} f={f} grades={t.data!.grades} value={data[f.key]} onChange={(v) => setData({ ...data, [f.key]: v })} />
          ))}
          {!rf && <div className="chips" role="radiogroup" aria-label="Result">
            <button type="button" className={`chip ${result === 'pass' ? 'on' : ''}`} aria-checked={result === 'pass'} role="radio" onClick={() => setResult('pass')}>Pass</button>
            <button type="button" className={`chip ${result === 'fail' ? 'on' : ''}`} aria-checked={result === 'fail'} role="radio" onClick={() => setResult('fail')}>Not passed</button>
          </div>}
          <div className="card" style={{ padding: 14, background: '#F8F9FB' }} role="region" aria-label="What gets filed">
            <b className="small">{multi ? 'What gets filed when the last step is signed' : 'What gets filed when you sign'}</b>
            <ul className="small" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              <li>Pilot: {b.data.name}</li>
              <li>Date of the check: {later(df) ? <i>filled in at step {(df!.step ?? 0) + 1} ({steps[df!.step ?? 0]})</i> : date ? fmt(date) : <i>not filled in yet</i>}{df && <> (from “{df.label}”)</>}</li>
              <li>Result: {later(rf) ? <i>filled in at step {(rf!.step ?? 0) + 1} ({steps[rf!.step ?? 0]})</i> : res === 'pass' ? 'Pass' : res === 'fail' ? 'Not passed' : <i>not filled in yet</i>}{rf && <> (from “{rf.label}”)</>}</li>
              <li>Renews: {itemName ?? <i>pick a binder item</i>}</li>
              {res === 'pass' && calc && <li><b>New expiry: {calc.expiresOn ? fmt(calc.expiresOn) : 'none'}</b></li>}
              {res === 'fail' && <li>Not passed: the form is filed, the expiry does not change.</li>}
              {multi && <li>The last signature ({steps[steps.length - 1]}) also approves the record.</li>}
            </ul>
            {res === 'pass' && calc && calc.steps.length > 0 && <ol className="steps">{calc.steps.map((s) => <li key={s}>{s}</li>)}</ol>}
          </div>
          <div className="split">
            <div className="col" style={{ gap: 6 }}><span className="small"><b>{multi ? steps[0] : 'Examiner'}: {me.name}</b></span><SignaturePad ref={examiner} label="Examiner signature" /></div>
            {showCandidate && <div className="col" style={{ gap: 6 }}><span className="small"><b>Candidate: {b.data.name}</b> {candidateRequired ? '(required on this form)' : '(optional)'}</span><SignaturePad ref={candidate} label="Candidate signature" /></div>}
          </div>
          <div className="row"><button className="btn primary" disabled={busy || (!multi && res === 'pass' && !fileTo)} onClick={submit}>{busy ? 'Signing…' : multi ? `Sign and send to ${steps[1]}` : 'Sign and file'}</button></div>
        </>}
      </section>
    </>
  );
}

/** One question of a form, as an input. */
export function FieldInput({ f, grades, value, onChange, readOnly }: { f: FormField; grades: string[]; value: unknown; onChange: (v: unknown) => void; readOnly?: boolean }) {
  return (
    <label className={f.type === 'checkbox' ? 'check' : 'field'}>
      {f.type === 'checkbox' ? <><input type="checkbox" disabled={readOnly} checked={value === true} onChange={(e) => onChange(e.target.checked)} />{f.label}</> : <>
        <span>{f.label}{f.required && !readOnly && ' *'}</span>
        {f.type === 'textarea' ? <textarea readOnly={readOnly} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
          : f.type === 'select' || f.type === 'grade' ? <select disabled={readOnly} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}><option value="" />{(f.type === 'grade' ? grades : f.options ?? []).map((o) => <option key={o}>{o}</option>)}</select>
          : <input readOnly={readOnly} type={f.type === 'date' ? 'date' : 'text'} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />}
      </>}
    </label>
  );
}

export interface SignatureHandle { data: () => string | null }
export function SignaturePad({ ref, label }: { ref: React.Ref<SignatureHandle>; label: string }) {
  const c = useRef<HTMLCanvasElement>(null);
  const drawn = useRef(false);
  useEffect(() => {
    const el = c.current!; const r = el.getBoundingClientRect();
    el.width = r.width * devicePixelRatio; el.height = r.height * devicePixelRatio;
    const g = el.getContext('2d')!; g.scale(devicePixelRatio, devicePixelRatio); g.lineWidth = 2.2; g.lineCap = 'round'; g.strokeStyle = '#0F2233';
    let down = false;
    const pt = (e: PointerEvent) => { const b = el.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top] as const; };
    const start = (e: PointerEvent) => { down = true; el.setPointerCapture(e.pointerId); const [x, y] = pt(e); g.beginPath(); g.moveTo(x, y); };
    const move = (e: PointerEvent) => { if (!down) return; const [x, y] = pt(e); g.lineTo(x, y); g.stroke(); drawn.current = true; };
    const end = () => { down = false; };
    el.addEventListener('pointerdown', start); el.addEventListener('pointermove', move); el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
    return () => { el.removeEventListener('pointerdown', start); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end); };
  }, []);
  const handle = { data: () => (drawn.current ? c.current!.toDataURL('image/png') : null) };
  if (typeof ref === 'function') ref(handle); else if (ref) (ref as React.RefObject<SignatureHandle | null>).current = handle;
  return (
    <div className="col" style={{ gap: 4 }}>
      <canvas ref={c} className="sign" aria-label={label} />
      <button type="button" className="btn link small" onClick={() => { const el = c.current!; el.getContext('2d')!.clearRect(0, 0, el.width, el.height); drawn.current = false; }}>Clear</button>
    </div>
  );
}
