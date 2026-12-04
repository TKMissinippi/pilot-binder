import { useEffect, useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import type { Binder, FormTemplate } from '../types';
import { Loading, useAction, useLoad, todayIso } from '../ui';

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
  const [done, setDone] = useState<string | null>(null);
  if (!t.data || !b.data) return <Loading error={t.error ?? b.error} />;
  const tpl = t.data.templates.find((x) => x.id === tid) ?? null;
  const items = b.data.sections.flatMap((s) => s.items).filter((i) => i.assignment === 'active');

  async function submit() {
    const sig = examiner.current?.data();
    if (!sig) return;
    const r = await run(() => api.post<{ recordId: number | null }>('/forms/submissions', { templateId: tpl!.id, pilotId, itemId: itemId ?? tpl!.item_id, completedOn, result, data, examinerSignature: sig, candidateSignature: candidate.current?.data() ?? null }));
    if (r) setDone(r.recordId ? 'Signed. The PDF is filed and the record is waiting for a second person to approve it.' : 'Signed and filed. Not passed, so no record was created.');
  }

  if (done) return <section className="card col"><div className="flash ok">{done}</div><div className="row"><button className="btn primary" onClick={() => navigate(`/pilots/${pilotId}`)}>Back to binder</button></div></section>;
  return (
    <>
      <button className="btn link" onClick={() => navigate(`/pilots/${pilotId}`)}>‹ Back to {b.data.name}</button>
      <h1>Check form: {b.data.name}</h1>
      {err && <div className="flash err">{err}</div>}
      <section className="card col">
        <label className="field"><span>Form</span><select value={tid ?? ''} onChange={(e) => { const id = Number(e.target.value) || null; setTid(id); setData({}); setItemId(t.data!.templates.find((x) => x.id === id)?.item_id ?? null); }}>
          <option value="">Pick a form</option>{t.data.templates.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
        {tpl && <>
          <div className="split">
            <label className="field"><span>Date</span><input type="date" value={completedOn} onChange={(e) => setCompletedOn(e.target.value)} /></label>
            <label className="field"><span>Renews this binder item</span><select value={itemId ?? ''} onChange={(e) => setItemId(Number(e.target.value) || null)}><option value="">Pick one</option>{items.map((i) => <option key={i.itemId} value={i.itemId}>{i.name}</option>)}</select></label>
          </div>
          {tpl.fields.map((f) => (
            <label key={f.key} className={f.type === 'checkbox' ? 'check' : 'field'}>
              {f.type === 'checkbox' ? <><input type="checkbox" checked={data[f.key] === true} onChange={(e) => setData({ ...data, [f.key]: e.target.checked })} />{f.label}</> : <>
                <span>{f.label}{f.required && ' *'}</span>
                {f.type === 'textarea' ? <textarea value={String(data[f.key] ?? '')} onChange={(e) => setData({ ...data, [f.key]: e.target.value })} />
                  : f.type === 'select' || f.type === 'grade' ? <select value={String(data[f.key] ?? '')} onChange={(e) => setData({ ...data, [f.key]: e.target.value })}><option value="" />{(f.type === 'grade' ? t.data!.grades : f.options ?? []).map((o) => <option key={o}>{o}</option>)}</select>
                  : <input type={f.type === 'date' ? 'date' : 'text'} value={String(data[f.key] ?? '')} onChange={(e) => setData({ ...data, [f.key]: e.target.value })} />}
              </>}
            </label>
          ))}
          <div className="chips" role="radiogroup" aria-label="Result">
            <button type="button" className={`chip ${result === 'pass' ? 'on' : ''}`} aria-checked={result === 'pass'} role="radio" onClick={() => setResult('pass')}>Pass</button>
            <button type="button" className={`chip ${result === 'fail' ? 'on' : ''}`} aria-checked={result === 'fail'} role="radio" onClick={() => setResult('fail')}>Not passed</button>
          </div>
          <div className="split">
            <div className="col" style={{ gap: 6 }}><span className="small"><b>Examiner: {me.name}</b></span><SignaturePad ref={examiner} label="Examiner signature" /></div>
            <div className="col" style={{ gap: 6 }}><span className="small"><b>Candidate: {b.data.name}</b> (optional)</span><SignaturePad ref={candidate} label="Candidate signature" /></div>
          </div>
          <div className="row"><button className="btn primary" disabled={busy || (result === 'pass' && !(itemId ?? tpl.item_id))} onClick={submit}>{busy ? 'Signing…' : 'Sign and file'}</button></div>
        </>}
      </section>
    </>
  );
}

interface SignatureHandle { data: () => string | null }
function SignaturePad({ ref, label }: { ref: React.Ref<SignatureHandle>; label: string }) {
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
