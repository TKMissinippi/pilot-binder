// The company's own form shown as the real page (pdf.js), with each answer box sitting where the PDF has it and
// filled in right there: text, dates as the form prints them (dd/mm/yy), tick boxes, choices and the signature
// boxes, which open a pad for a finger or an Apple Pencil. Boxes that fill themselves in from the binder are tinted
// green; boxes for a later sign-off step are greyed out. Validate (in the form around this) outlines every box that
// is wrong, with the reason on the box.
//
// On a phone the page is too small to type on, so tapping a box opens a large typing panel at the bottom of the
// screen with Back and Next, and the page scrolls to keep that box in view. The page can be zoomed with the
// buttons, or pinched as any web page.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { openPdf } from '../pdf';
import type { FormField } from '../types';
import { FORMATS, boxText, formatDate, parseDate } from '../../../server/src/lib/formRules';
import { SignaturePad, type SignatureHandle } from './CheckForm';

export type Who = 'examiner' | 'candidate';
const whoOf = (f: FormField): Who => (f.signer === 'candidate' ? 'candidate' : 'examiner');
const typed = (f: FormField) => f.type === 'text' || f.type === 'textarea' || f.type === 'date' || f.type === 'select' || f.type === 'grade';
const dateText = (f: FormField, v: unknown) => { const s = String(v ?? ''); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? formatDate(s, f.dateStyle && f.dateStyle !== 'long' ? f.dateStyle : 'dd/mm/yy') : s; };
const hintOf = (f: FormField) => (f.type === 'date' ? `Type the date as ${f.dateStyle === 'dd/mm/yyyy' ? 'dd/mm/yyyy' : 'dd/mm/yy'}` : f.format ? `Format: ${FORMATS[f.format]?.hint}` : f.pattern && f.patternHint ? `Format: ${f.patternHint}` : '');

function useNarrow() {
  const q = '(max-width: 720px)';
  const [n, setN] = useState(() => typeof matchMedia === 'function' && matchMedia(q).matches);
  useEffect(() => { if (typeof matchMedia !== 'function') return; const m = matchMedia(q); const on = () => setN(m.matches); m.addEventListener('change', on); return () => m.removeEventListener('change', on); }, []);
  return n;
}

export function FormPage({ url, fields, step, data, onChange, errors, sigs, onSigned, grades, focus, locked, toolbar, names }: {
  url: string; fields: FormField[]; step: number; data: Record<string, unknown>; onChange: (key: string, v: unknown) => void;
  errors: Map<string, string>; sigs: Partial<Record<Who, string | null>>; onSigned: (who: Who, png: string | null) => void;
  grades: string[]; focus: { key: string; n: number } | null; locked?: boolean; toolbar?: ReactNode; names: Record<Who, string>;
}) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const [sheet, setSheet] = useState<string | null>(null);
  const [signing, setSigning] = useState<{ who: Who; label: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const narrow = useNarrow();
  useEffect(() => {
    let live = true; let d: PDFDocumentProxy | null = null;
    openPdf(url).then((x) => { d = x; if (live) setDoc(x); else void x.loadingTask.destroy(); }, (e) => live && setError(e.message));
    return () => { live = false; if (d) void d.loadingTask.destroy(); };
  }, [url]);
  useEffect(() => {
    const el = box.current; if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth)); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Boxes typed in, in the order the form lists them: what Next walks through on a phone.
  const order = useMemo(() => fields.filter((f) => f.place && typed(f) && (f.step ?? 0) === step).map((f) => f.key), [fields, step]);
  // Validate asked to show a box: scroll to it, and focus it (on a phone, open it in the typing panel).
  useEffect(() => {
    if (!focus) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(focus.key)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const f = fields.find((x) => x.key === focus.key);
    if (narrow && f && typed(f)) setSheet(f.key); else el.focus({ preventScroll: true });
  }, [focus]); // eslint-disable-line react-hooks/exhaustive-deps

  const pages = doc?.numPages ?? 0;
  return (
    <div className="fp">
      <div className="fp-bar">
        <button type="button" className="btn small" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => setZoom((z) => Math.max(1, z - 0.5))}>−</button>
        <button type="button" className="btn small" aria-label="Zoom in" disabled={zoom >= 3} onClick={() => setZoom((z) => Math.min(3, z + 0.5))}>+</button>
        <span className="grow" />
        {toolbar}
      </div>
      {error && <div className="flash err" role="alert">{error}</div>}
      <div className="fp-scroll" ref={box}>
        {!doc && !error && <div className="muted small" style={{ padding: 20 }}>Opening the form…</div>}
        {doc && width > 0 && Array.from({ length: pages }, (_, i) => (
          <PageView key={i} doc={doc} index={i} width={(width - 24) * zoom} fields={fields.filter((f) => f.place?.page === i)} step={step} data={data} onChange={onChange}
            all={fields} errors={errors} sigs={sigs} grades={grades} narrow={narrow} locked={!!locked} onOpen={setSheet} onSign={(f) => setSigning({ who: whoOf(f), label: f.label })} />
        ))}
      </div>
      {sheet && (() => {
        const f = fields.find((x) => x.key === sheet)!;
        const i = order.indexOf(sheet);
        const go = (d: number) => { const k = order[i + d]; if (k) { setSheet(k); box.current?.querySelector(`[data-key="${CSS.escape(k)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }); } };
        return (
          <div className="fp-sheet" role="dialog" aria-label={`Fill in ${f.label}`}>
            <label className="field"><span>{f.label}{f.required ? ' *' : ''}</span>
              {f.type === 'textarea' ? <textarea autoFocus value={String(data[f.key] ?? '')} onChange={(e) => onChange(f.key, e.target.value)} />
                : f.type === 'select' || f.type === 'grade' ? <select autoFocus value={String(data[f.key] ?? '')} onChange={(e) => onChange(f.key, e.target.value)}><option value="" />{(f.type === 'grade' ? grades : f.options ?? []).map((o) => <option key={o}>{o}</option>)}</select>
                : <input autoFocus inputMode={f.type === 'date' ? 'numeric' : undefined} enterKeyHint="next" value={f.type === 'date' ? dateText(f, data[f.key]) : String(data[f.key] ?? '')}
                    onChange={(e) => onChange(f.key, f.type === 'date' ? parseDate(e.target.value) ?? e.target.value : e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (i >= 0 && i < order.length - 1) go(1); else setSheet(null); } }} />}
              {hintOf(f) && <span className="hint">{hintOf(f)}</span>}
              {errors.get(f.key) && <span className="small" style={{ color: 'var(--bad)' }} role="alert">{errors.get(f.key)}</span>}
            </label>
            <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
              <button type="button" className="btn grow" disabled={i <= 0} onClick={() => go(-1)}>‹ Back</button>
              <button type="button" className="btn grow" onClick={() => setSheet(null)}>Done</button>
              <button type="button" className="btn primary grow" disabled={i < 0 || i >= order.length - 1} onClick={() => go(1)}>Next ›</button>
            </div>
          </div>
        );
      })()}
      {signing && <SignBox title={signing.label} who={names[signing.who]} onCancel={() => setSigning(null)} onUse={(png) => { onSigned(signing.who, png); setSigning(null); }} />}
    </div>
  );
}

function PageView({ doc, index, width, fields, all, step, data, onChange, errors, sigs, grades, narrow, locked, onOpen, onSign }: {
  doc: PDFDocumentProxy; index: number; width: number; fields: FormField[]; all: FormField[]; step: number; data: Record<string, unknown>; onChange: (key: string, v: unknown) => void;
  errors: Map<string, string>; sigs: Partial<Record<Who, string | null>>; grades: string[]; narrow: boolean; locked: boolean;
  onOpen: (key: string) => void; onSign: (f: FormField) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [vp1, setVp1] = useState<{ w: number; h: number; rect: (r: number[]) => number[] } | null>(null);
  useEffect(() => {
    let task: { cancel: () => void; promise: Promise<void> } | null = null; let live = true;
    (async () => {
      const p = await doc.getPage(index + 1);
      if (!live) return;
      const one = p.getViewport({ scale: 1 });
      const [ta, tb, tc, td, te, tf] = one.transform as number[];
      const at = (x: number, y: number) => [ta * x + tc * y + te, tb * x + td * y + tf];
      setVp1({ w: one.width, h: one.height, rect: (r) => [...at(r[0], r[1]), ...at(r[2], r[3])] });
      const scale = width / one.width;
      // Sharp on a retina screen, but not so large that an iPad runs out of canvas memory when zoomed in.
      const dpr = Math.min(window.devicePixelRatio || 1, 2, 4096 / width);
      const vp = p.getViewport({ scale: scale * dpr });
      const c = canvas.current!;
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      task = p.render({ canvas: c, viewport: vp } as any);
      await task!.promise;
    })().catch((e) => { if (e?.name !== 'RenderingCancelledException') console.warn(e); });
    return () => { live = false; task?.cancel(); };
  }, [doc, index, width]);
  const k = vp1 ? width / vp1.w : 0;
  return (
    <div className="fp-page" style={{ width, height: vp1 ? vp1.h * k : width * 1.3 }}>
      <canvas ref={canvas} role="img" aria-label={`Form, page ${index + 1}`} />
      {vp1 && fields.map((f) => {
        const p = f.place!;
        const [x1, y1, x2, y2] = vp1.rect([p.x, p.y, p.x + p.w, p.y + p.h]);
        const style: React.CSSProperties = {
          left: `${(Math.min(x1, x2) / vp1.w) * 100}%`, top: `${(Math.min(y1, y2) / vp1.h) * 100}%`,
          width: `${(Math.abs(x2 - x1) / vp1.w) * 100}%`, height: `${(Math.abs(y2 - y1) / vp1.h) * 100}%`,
        };
        const bt = boxText(all, f);
        style.fontSize = `${bt.size * k}px`;
        if (bt.center) style.textAlign = 'center';
        if (bt.top && f.type !== 'checkbox' && f.type !== 'signature') style.height = `${((bt.size * 1.6) / vp1.h) * 100}%`;
        const err = errors.get(f.key);
        const later = (f.step ?? 0) !== step;
        const cls = `fp-box${err ? ' err' : ''}${f.bind && !later ? ' bound' : ''}${later ? ' later' : ''}`;
        const common = { 'data-key': f.key, 'aria-label': f.label, 'aria-invalid': err ? true : undefined, title: err ?? (later ? `${f.label}: filled in at a later step` : f.label + (hintOf(f) ? ` (${hintOf(f).replace(/^Format: /, '')})` : '')) } as const;
        if (f.type === 'signature') {
          const png = later ? null : sigs[whoOf(f)];
          return <button key={f.key} type="button" {...common} className={`${cls} fp-sig`} style={style} disabled={later || locked} onClick={() => onSign(f)}>
            {png ? <img src={png} alt={`${f.label}, signed`} /> : later ? '' : 'Tap to sign'}</button>;
        }
        if (f.type === 'checkbox') return <input key={f.key} type="checkbox" {...common} className={`${cls} fp-check`} style={style} disabled={later || locked} checked={data[f.key] === true} onChange={(e) => onChange(f.key, e.target.checked)} />;
        if (f.type === 'select' || f.type === 'grade') return <select key={f.key} {...common} className={cls} style={style} disabled={later || locked} value={String(data[f.key] ?? '')} onChange={(e) => onChange(f.key, e.target.value)}>
          <option value="" />{(f.type === 'grade' ? grades : f.options ?? []).map((o) => <option key={o}>{o}</option>)}</select>;
        // On a phone a tap opens the typing panel instead of the tiny box.
        const phone = narrow && !later && !locked;
        const open = phone ? { readOnly: true, onClick: () => onOpen(f.key), onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(f.key); } } } : {};
        if (f.type === 'textarea') return <textarea key={f.key} {...common} {...open} className={cls} style={style} disabled={later || locked} value={String(data[f.key] ?? '')} onChange={(e) => onChange(f.key, e.target.value)} />;
        return <input key={f.key} {...common} {...open} className={cls} style={style} disabled={later || locked} autoComplete="off"
          inputMode={f.type === 'date' ? 'numeric' : undefined} placeholder={f.type === 'date' && !later ? (f.dateStyle === 'dd/mm/yyyy' ? 'dd/mm/yyyy' : 'dd/mm/yy') : undefined}
          value={f.type === 'date' ? dateText(f, data[f.key]) : String(data[f.key] ?? '')}
          onChange={(e) => onChange(f.key, f.type === 'date' ? parseDate(e.target.value) ?? e.target.value : e.target.value)} />;
      })}
    </div>
  );
}

/** The signature pad, opened from a signature box on the page. */
function SignBox({ title, who, onCancel, onUse }: { title: string; who: string; onCancel: () => void; onUse: (png: string | null) => void }) {
  const pad = useRef<SignatureHandle>(null);
  const [empty, setEmpty] = useState(false);
  return (
    <div className="modal-back" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="modal" role="dialog" aria-label={title}>
        <h2>{title}</h2>
        <div className="small muted">{who} signs here, with a finger or a stylus.</div>
        <SignaturePad ref={pad} label="Sign here" />
        {empty && <div className="small" style={{ color: 'var(--bad)' }} role="alert">Sign in the box first.</div>}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={() => onUse(null)}>Remove signature</button>
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button type="button" className="btn primary" onClick={async () => { const d = pad.current?.data(); if (!d) { setEmpty(true); return; } onUse(await cropInk(d)); }}>Use this signature</button>
        </div>
      </div>
    </div>
  );
}

/** The signature trimmed to its ink (with a little margin), so it fills the form's box instead of sitting small in
 *  the middle of the whole pad. */
async function cropInk(dataUrl: string): Promise<string> {
  const img = new Image(); img.src = dataUrl; await img.decode();
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
  const g = c.getContext('2d')!; g.drawImage(img, 0, 0);
  const px = g.getImageData(0, 0, c.width, c.height).data;
  let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
  for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) if (px[(y * c.width + x) * 4 + 3] > 16) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return dataUrl;
  const m = Math.round(Math.max(x1 - x0, y1 - y0) * 0.04) + 4;
  x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(c.width - 1, x1 + m); y1 = Math.min(c.height - 1, y1 + m);
  const o = document.createElement('canvas'); o.width = x1 - x0 + 1; o.height = y1 - y0 + 1;
  o.getContext('2d')!.drawImage(c, x0, y0, o.width, o.height, 0, 0, o.width, o.height);
  return o.toDataURL('image/png');
}
