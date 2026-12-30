// A check form waiting for the pilot's own signature (a "candidate" sign-off step the admin set up): the earlier steps
// read-only, this step's questions, a signature box, and a way to send it back with a reason if something is wrong.
import { useEffect, useId, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { navigate, toTop } from '../router';
import { Icon } from '../icons';
import { Header, Loading, errText, fmtWhen } from '../ui';

// partOf: the Month or Year box of a date printed as three blanks; the date itself is asked once, in its Day box.
interface Field { key: string; label: string; type: string; required?: boolean; options?: string[]; step?: number; partOf?: string }
interface Sub {
  id: number; pilot: string; template: { name: string; version: number; fields: Field[]; fromPdf: boolean };
  steps: { name: string }[]; step: number | null; sentBack: string | null; data: Record<string, unknown>;
  signatures: { step: number; candidate: boolean; name: string; at: string }[];
  canSign: boolean; why: string | null; canSendBack: boolean; grades: string[];
}

export function SignScreen({ id, onDone }: { id: number; onDone: () => void }) {
  const [sub, setSub] = useState<Sub | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [gone, setGone] = useState(false); // signed already, or taken back: an old reminder still opens it
  const [back, setBack] = useState<string | null>(null);
  const pad = useRef<PadHandle>(null);
  const load = () => api.get<Sub>(`/forms/submissions/${id}`).then((s) => { setSub(s); setData({ ...s.data }); setError(null); }, (e) => { if (e instanceof ApiError && (e.status === 403 || e.status === 404)) setGone(true); else setError(errText(e)); });
  useEffect(() => { void load(); }, [id]);
  useEffect(() => { if (done) toTop(); }, [done]);
  if (gone) return <div className="screen"><Header title="Sign a form" back={() => navigate('/')} /><p className="none">This form is not waiting for you</p></div>;
  if (!sub) return <div className="screen"><Header title="Sign a form" back={() => navigate('/')} /><Loading error={error} onRetry={() => void load()} /></div>;

  const step = sub.step;
  const fields = sub.template.fields.filter((f) => f.type !== 'signature' && !f.partOf);
  async function act<T>(fn: () => Promise<T>) {
    setBusy(true); setMsg(null);
    try { return await fn(); } catch (e) { setMsg(errText(e)); return null; } finally { setBusy(false); }
  }
  async function sign() {
    const sig = pad.current?.data();
    if (!sig) return setMsg('Sign in the box first.');
    const mine = fields.filter((f) => (f.step ?? 0) === step);
    const missing = mine.filter((f) => f.required && (data[f.key] == null || data[f.key] === '' || data[f.key] === false));
    if (missing.length) return setMsg(`Fill in: ${missing.map((f) => f.label).join(', ')}.`);
    const r = await act(() => api.post<{ final: boolean; approved?: boolean; waitingFor: string | null; recordId: number | null; expiresOn: string | null }>(`/forms/submissions/${id}/sign`,
      { step, data: Object.fromEntries(mine.map((f) => [f.key, data[f.key]])), signature: sig }));
    if (!r) return;
    setDone(r.final ? (r.approved ? 'Signed. The form is complete and filed in your binder.' : r.recordId ? 'Signed. The form is complete and waiting for approval.' : 'Signed. The form is complete.') : `Signed. The form now goes to ${r.waitingFor}.`);
    onDone();
  }
  async function sendBack() {
    if (!back?.trim()) return setMsg('Say what is wrong, so it can be fixed.');
    const r = await act(() => api.post<{ waitingFor: string }>(`/forms/submissions/${id}/send-back`, { reason: back }));
    if (r) { setDone(`Sent back to ${r.waitingFor}, with your reason.`); onDone(); }
  }

  if (done) return <div className="screen"><div className="done"><div className="done-mark"><Icon i="check" w={2.4} /></div><p className="done-say" role="status">{done}</p><button className="btn primary block big" onClick={() => navigate('/')}>Done</button></div></div>;
  return (
    <div className="screen">
      <Header title="Sign a form" back={() => navigate('/')} />
      <section className="card">
        <h2 className="form-name">{sub.template.name}</h2>
        <ol className="sent-steps plain" aria-label="Sign-off steps">
          {sub.steps.map((x, i) => {
            const s = sub.signatures.find((y) => y.step === i && !y.candidate);
            return <li key={i} className={s ? 's-done' : i === step ? 's-now' : ''} aria-current={i === step ? 'step' : undefined}><b>{x.name}</b><span>{s ? `Signed by ${s.name}, ${fmtWhen(s.at)}` : i === step ? 'Your signature' : 'Not signed yet'}</span></li>;
          })}
        </ol>
      </section>
      {sub.sentBack && step != null && <div className="flash warn" role="status">Sent back to this step. {sub.sentBack}</div>}
      {sub.steps.map((x, i) => {
        const list = fields.filter((f) => (f.step ?? 0) === i);
        if (!list.length || (step != null && i > step)) return null;
        const mine = i === step && sub.canSign;
        return (
          <section key={i} className="card" aria-label={`Step ${i + 1}: ${x.name}`}>
            <h2>{x.name}</h2>
            {list.map((f) => <Input key={f.key} f={f} grades={sub.grades} value={data[f.key]} readOnly={!mine} onChange={(v) => setData({ ...data, [f.key]: v })} />)}
          </section>
        );
      })}
      {step != null && sub.canSign ? (
        <section className="card">
          <h2>Your signature</h2>
          <Pad ref={pad} name={sub.pilot} />
          <p className="muted small">Signing confirms you read the form.</p>
          {msg && back == null && <div className="flash err" role="alert">{msg}</div>}
          <button className="btn primary block big" disabled={busy} onClick={() => void sign()}>{busy ? 'Signing…' : step === sub.steps.length - 1 ? 'Sign' : `Sign and send to ${sub.steps[step + 1].name}`}</button>
          {sub.canSendBack && (back == null
            ? <button className="btn block" disabled={busy} onClick={() => { setMsg(null); setBack(''); }}>Send back</button>
            : <>
              <label className="field"><span>What is wrong</span><textarea value={back} maxLength={500} onChange={(e) => setBack(e.target.value)} /></label>
              {msg && <div className="flash err" role="alert">{msg}</div>}
              <div className="row"><button className="btn danger grow" disabled={busy} onClick={() => void sendBack()}>Send back to {sub.steps[step - 1].name}</button><button className="btn" onClick={() => { setMsg(null); setBack(null); }}>Cancel</button></div>
            </>)}
        </section>
      ) : <p className="muted small">{sub.why ?? 'This form is complete.'}</p>}
    </div>
  );
}

function Input({ f, grades, value, onChange, readOnly }: { f: Field; grades: string[]; value: unknown; onChange: (v: unknown) => void; readOnly: boolean }) {
  if (f.type === 'checkbox') return <label className="check"><input type="checkbox" disabled={readOnly} checked={value === true} onChange={(e) => onChange(e.target.checked)} /> {f.label}</label>;
  if (f.type === 'grade') return <Grades label={`${f.label}${f.required && !readOnly ? ' *' : ''}`} grades={grades} value={String(value ?? '')} onChange={onChange} readOnly={readOnly} />;
  return (
    <label className="field">
      <span>{f.label}{f.required && !readOnly && ' *'}</span>
      {f.type === 'textarea' ? <textarea readOnly={readOnly} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
        : f.type === 'select' ? <select disabled={readOnly} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}><option value="" />{(f.options ?? []).map((o) => <option key={o}>{o}</option>)}</select>
        : <input readOnly={readOnly} type={f.type === 'date' ? 'date' : 'text'} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />}
    </label>
  );
}

/** A grade from 1 to 4 as four big buttons: one tap each. Tapping the chosen grade again clears it. */
function Grades({ label, grades, value, onChange, readOnly }: { label: string; grades: string[]; value: string; onChange: (v: string) => void; readOnly: boolean }) {
  const id = useId();
  const at = grades.indexOf(value);
  const key = (e: React.KeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step || readOnly) return;
    e.preventDefault();
    const n = (i + step + grades.length) % grades.length;
    onChange(grades[n]);
    (e.currentTarget.parentElement?.children[n] as HTMLElement | undefined)?.focus();
  };
  return (
    <div className="field">
      <span id={id}>{label}</span>
      <div className="grades" role="radiogroup" aria-labelledby={id} aria-readonly={readOnly || undefined}>
        {grades.map((g, i) => {
          const [num, ...rest] = g.split(/\s+[–-]\s+/);
          return (
            <button key={g} type="button" role="radio" aria-checked={value === g} aria-label={g} disabled={readOnly && value !== g}
              tabIndex={(at < 0 ? i === 0 : at === i) ? 0 : -1} className={value === g ? 'on' : ''}
              onClick={() => { if (!readOnly) onChange(value === g ? '' : g); }} onKeyDown={(e) => key(e, i)}>
              <b>{rest.length ? num : g}</b>{rest.length > 0 && <span>{rest.join(' – ')}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface PadHandle { data: () => string | null }
/** A finger or stylus signature box. */
function Pad({ ref, name }: { ref: React.Ref<PadHandle>; name: string }) {
  const c = useRef<HTMLCanvasElement>(null);
  const drawn = useRef(false);
  useEffect(() => {
    const el = c.current!;
    const g = el.getContext('2d')!;
    let down = false;
    // The drawing surface matches the box's size on screen. When the box changes size (a tablet or phone turned
    // sideways), it is made again and cleared: otherwise the ink lands away from the finger, or not at all.
    let size = '';
    const fit = () => {
      const r = el.getBoundingClientRect();
      if (!r.width || `${r.width}x${r.height}` === size) return;
      size = `${r.width}x${r.height}`;
      el.width = Math.round(r.width * devicePixelRatio); el.height = Math.round(r.height * devicePixelRatio);
      g.setTransform(el.width / r.width, 0, 0, el.height / r.height, 0, 0); g.lineWidth = 2.2; g.lineCap = 'round'; g.strokeStyle = '#101048';
      down = false; drawn.current = false;
    };
    fit();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    ro?.observe(el);
    const pt = (e: PointerEvent) => { const b = el.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top] as const; };
    const start = (e: PointerEvent) => { fit(); down = true; el.setPointerCapture(e.pointerId); const [x, y] = pt(e); g.beginPath(); g.moveTo(x, y); };
    const move = (e: PointerEvent) => { if (!down) return; const [x, y] = pt(e); g.lineTo(x, y); g.stroke(); drawn.current = true; };
    const end = () => { down = false; };
    el.addEventListener('pointerdown', start); el.addEventListener('pointermove', move); el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
    return () => { ro?.disconnect(); el.removeEventListener('pointerdown', start); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end); };
  }, []);
  const handle = { data: () => (drawn.current ? c.current!.toDataURL('image/png') : null) };
  if (typeof ref === 'function') ref(handle); else if (ref) (ref as React.RefObject<PadHandle | null>).current = handle;
  return (
    <div className="pad">
      <canvas ref={c} className="sign-pad" aria-label="Your signature" />
      <span className="pad-name" aria-hidden="true">{name}</span>
      <button type="button" className="btn link small" onClick={() => { const el = c.current!; el.getContext('2d')!.clearRect(0, 0, el.width, el.height); drawn.current = false; }}>Clear</button>
    </div>
  );
}
