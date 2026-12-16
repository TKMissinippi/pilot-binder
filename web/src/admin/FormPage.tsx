// The company's own form shown as the real page (pdf.js), with each answer box sitting where the PDF has it and
// filled in right there: text, dates as the form prints them (dd/mm/yy), tick boxes, choices and the signature
// boxes. Tapping a signature box opens a signing window of its own (a large pad for a finger or an Apple Pencil);
// the signature is trimmed to its ink and scaled to fit the box. A signer's other boxes then take the same signature
// with one tap each, and only the boxes they tap are signed. Radio buttons are tick boxes that clear each other. Boxes that fill themselves in from the binder are tinted
// green; boxes for a later sign-off step are greyed out. Validate (in the form around this) outlines every box that
// is wrong, with the reason on the box.
//
// On a phone the page is too small to type on, so tapping a box opens a large typing panel at the bottom of the
// screen with Back and Next, and the page scrolls to keep that box in view. The page can be zoomed with the
// buttons, or pinched as any web page.
//
// Grading: on a form with grade boxes (a grade, a 1 to 4 box, an S or U box, a short choice such as 1 2 3 4), the
// Grade button opens one list of every graded item with large buttons, one tap each, instead of tapping each small
// box on the page. Each tap goes on the form at once (and is kept with the draft); Done closes the list. Everything
// else is filled in on the form itself.
//
// Full screen: the page fills the whole screen (and the browser goes full screen too where it can), so there is
// more room to read and fill it in. Exit full screen, or Esc, brings back the page as it was.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { openPdf } from '../pdf';
import type { FormField } from '../types';
import { FORMATS, boxText, dateOwner, datePartText, formatDate, isOffice, parseDate, withDatePart, type DatePart } from '../../../server/src/lib/formRules';
import { SignaturePad, type SignatureHandle } from './CheckForm';

export type Who = 'examiner' | 'candidate';
const whoOf = (f: FormField): Who => (f.signer === 'candidate' ? 'candidate' : 'examiner');
const typed = (f: FormField) => f.type === 'text' || f.type === 'textarea' || f.type === 'date' || f.type === 'select' || f.type === 'grade';
const dateText = (f: FormField, v: unknown) => { const s = String(v ?? ''); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? formatDate(s, f.dateStyle && f.dateStyle !== 'long' ? f.dateStyle : 'dd/mm/yy') : s; };
const hintOf = (f: FormField) => (f.type === 'date' ? `Type the date as ${f.dateStyle === 'dd/mm/yyyy' ? 'dd/mm/yyyy' : 'dd/mm/yy'}` : f.format ? `Format: ${FORMATS[f.format]?.hint}` : f.pattern && f.patternHint ? `Format: ${f.patternHint}` : '');

/** How a grade box is graded with buttons, or null when it is not a grade box: its grades (a 1 to 4 box shows the
 *  company's words under each number when the company's grade list is numbered 1 to 4), and whether it also takes
 *  B (briefed, alone or with a grade: B3) and N/A. Found from the box's own rule, so every form that checks its
 *  boxes for 1 to 4, S or U, or the training forms' "1, 2, 3, 4 or B (briefed), or N/A" is graded this way. */
export interface GradeChoice { value: string; num: string; word?: string }
export interface GradeSpec { choices: GradeChoice[]; briefed: boolean; na: boolean }
const splitGrade = (g: string) => { const [num, ...rest] = g.split(/\s+[–-]\s+/); return { num, word: rest.length ? rest.join(' – ') : undefined }; };
const fourWords = (grades: string[]) => (grades.length === 4 && grades.every((g, i) => splitGrade(g).num === String(i + 1)) ? grades.map((g) => splitGrade(g).word) : []);
const oneToFour = (grades: string[]): GradeChoice[] => { const w = fourWords(grades); return ['1', '2', '3', '4'].map((n, i) => ({ value: n, num: n, word: w[i] })); };
const SU: GradeChoice[] = [{ value: 'S', num: 'S', word: 'Satisfactory' }, { value: 'U', num: 'U', word: 'Unsatisfactory' }];
export function gradeSpec(f: FormField, grades: string[]): GradeSpec | null {
  if (f.copyOf || f.partOf || isOffice(f)) return null;
  if (f.type === 'grade') return { choices: grades.map((g) => ({ value: g, ...splitGrade(g) })), briefed: false, na: false };
  if (f.type === 'text' && f.format === 'grade4') return { choices: oneToFour(grades), briefed: false, na: false };
  if (f.type === 'text' && f.format === 'su') return { choices: SU, briefed: false, na: false };
  if (f.type === 'text' && f.pattern && !f.format) {
    let re: RegExp;
    try { re = new RegExp(f.pattern); } catch { return null; }
    const ok = (x: string) => re.test(x);
    if (ok('') || ok('x') || ok('xyz')) return null;
    if (['1', '2', '3', '4'].every(ok) && !ok('5') && !ok('0')) return { choices: oneToFour(grades), briefed: ok('B') && ok('B3'), na: ok('N/A') };
    if (ok('S') && ok('U') && !ok('1')) return { choices: SU, briefed: false, na: ok('N/A') };
    return null;
  }
  // A plain box with no rule yet, in a column the form calls Mark, Grade or Rating (not Remarks): graded 1 to 4,
  // or S and U when it says so. Only a narrow box: a mark, not a comment.
  if (f.type === 'text' && !f.format && !f.pattern && (f.place?.w ?? 0) <= 60) {
    const words = `${f.label} ${f.pdfName ?? ''}`;
    if (/(^|[^a-z])(mark|grade|rating)(s)?([^a-z]|$)/i.test(words)) return { choices: /\bs\s*\/\s*u\b|satisf/i.test(words) ? SU : oneToFour(grades), briefed: false, na: false };
  }
  const opts = f.options ?? [];
  if (f.type === 'select' && opts.length >= 2 && opts.length <= 6 && opts.every((o) => o.trim().length > 0 && o.trim().length <= 3)) return { choices: opts.map((o) => ({ value: o, num: o })), briefed: false, na: false };
  return null;
}
/** A grade as written in a box that also takes B and N/A: "B3", "B", "3" or "N/A", whatever the spacing or case. */
const readGrade = (v: string) => ({ b: /^\s*b/i.test(v), n: v.match(/[1-4]/)?.[0] ?? '', na: /^\s*n\s*\/?\s*a\s*$/i.test(v) });
const sameSpec = (a: GradeSpec, b: GradeSpec) => a.briefed === b.briefed && a.na === b.na && a.choices.length === b.choices.length && a.choices.every((c, i) => c.value === b.choices[i].value);
/** "Use of checklists, session 2" is the item "Use of checklists" in the column "Session 2" (also trip, flight, day). */
const COLUMN = /^(.*\S)\s*[,:–-]\s*((?:sim(?:ulator)?\s+|aircraft\s+|ffs\s+)?(?:session|trip|flight|day|lesson|attempt|leg)\s*#?\s*\d+)\s*$/i;
const columnOf = (label: string) => { const m = label.match(COLUMN); return m ? { item: m[1], col: m[2].replace(/^./, (c) => c.toUpperCase()) } : { item: label, col: '' }; };

function useNarrow() {
  const q = '(max-width: 720px)';
  const [n, setN] = useState(() => typeof matchMedia === 'function' && matchMedia(q).matches);
  useEffect(() => { if (typeof matchMedia !== 'function') return; const m = matchMedia(q); const on = () => setN(m.matches); m.addEventListener('change', on); return () => m.removeEventListener('change', on); }, []);
  return n;
}

/** What changes when one box is answered: a radio button of the PDF, ticked, clears the other buttons of its set
 *  (on the page and in the list alike). */
export function answerPatch(fields: FormField[], key: string, v: unknown): Record<string, unknown> {
  const f = fields.find((x) => x.key === key);
  if (f?.pdfOption == null || !f.pdfName || v !== true) return { [key]: v };
  return { ...Object.fromEntries(fields.filter((x) => x.pdfName === f.pdfName && x.pdfOption != null).map((x) => [x.key, false])), [key]: true };
}

/** The signature boxes of a step that sit on the page, each as signed (true) or not: what is sent with the answers. */
export function signedBoxes(fields: FormField[], step: number, data: Record<string, unknown>, sigs: Partial<Record<Who, string | null>>): Record<string, boolean> {
  return Object.fromEntries(fields.filter((f) => f.type === 'signature' && f.place && (f.step ?? 0) === step).map((f) => [f.key, data[f.key] === true && !!sigs[whoOf(f)]]));
}

/** The browser's own full screen (hides its address bar and tabs), where it has one: not on an iPhone, which
 *  keeps only the in-page full screen. */
type FsDoc = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> | void };
type FsEl = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };
const fsElement = () => document.fullscreenElement ?? (document as FsDoc).webkitFullscreenElement ?? null;
function enterBrowserFull() {
  const el = document.documentElement as FsEl;
  try { void Promise.resolve(el.requestFullscreen ? el.requestFullscreen() : el.webkitRequestFullscreen?.()).catch(() => {}); } catch { /* not allowed here */ }
}
function leaveBrowserFull() {
  if (!fsElement()) return;
  const d = document as FsDoc;
  try { void Promise.resolve(d.exitFullscreen ? d.exitFullscreen() : d.webkitExitFullscreen?.()).catch(() => {}); } catch { /* already out */ }
}

export function FormPage({ url, fields, step, data, onPatch, errors, sigs, onSigned, grades, focus, locked, toolbar, names, fullNotice }: {
  /** onPatch: one or more answers changed together (a radio button clears the others of its set). */
  url: string | ArrayBuffer; fields: FormField[]; step: number; data: Record<string, unknown>; onPatch: (patch: Record<string, unknown>) => void;
  /** onSigned: a signer's signature (null: taken away), and which signature boxes it was put in or taken out of. */
  errors: Map<string, string>; sigs: Partial<Record<Who, string | null>>; onSigned: (who: Who, png: string | null, boxes: Record<string, boolean>) => void;
  grades: string[]; focus: { key: string; n: number } | null; locked?: boolean; toolbar?: ReactNode; names: Record<Who, string>;
  /** Shown under the toolbar in full screen only, where what is around the form (Validate's list) is hidden. */
  fullNotice?: ReactNode;
}) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [full, setFull] = useState(false);
  const [width, setWidth] = useState(0);
  const [sheet, setSheet] = useState<string | null>(null);
  const [signing, setSigning] = useState<{ key: string; who: Who; label: string; placed: boolean; w: number; h: number } | null>(null);
  const onChange = (key: string, v: unknown) => onPatch(answerPatch(fields, key, v));
  /** A tap on a signature box: sign in the signing window; a signer who has signed puts the same signature in
   *  their next box with one tap; a tap on a signed box offers to sign again or take it out of that box. */
  const tapSig = (f: FormField) => {
    const who = whoOf(f), png = sigs[who];
    if (png && data[f.key] !== true) { onSigned(who, png, { [f.key]: true }); return; }
    setSigning({ key: f.key, who, label: f.label, placed: !!png, w: f.place?.w ?? 200, h: f.place?.h ?? 50 });
  };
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
  const order = useMemo(() => fields.filter((f) => f.place && typed(f) && !f.copyOf && !f.partOf && (f.step ?? 0) === step).map((f) => f.key), [fields, step]);
  // Validate asked to show a box: scroll to it, and focus it (on a phone, open it in the typing panel).
  useEffect(() => {
    if (!focus) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(focus.key)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const f = fields.find((x) => x.key === focus.key);
    if (narrow && f && typed(f)) setSheet(f.key); else el.focus({ preventScroll: true });
  }, [focus]); // eslint-disable-line react-hooks/exhaustive-deps

  // Full screen: the page behind stops scrolling; Esc, or leaving the browser's full screen, ends it; and it ends
  // when the form closes (sent, or another form picked).
  useEffect(() => {
    if (!full) return;
    const was = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !signing && !document.querySelector('.modal-back')) setFull(false); };
    let wasBrowserFull = !!fsElement();
    const fs = () => { const now = !!fsElement(); if (wasBrowserFull && !now) setFull(false); wasBrowserFull = now; };
    window.addEventListener('keydown', esc);
    document.addEventListener('fullscreenchange', fs); document.addEventListener('webkitfullscreenchange', fs);
    return () => {
      document.body.style.overflow = was;
      window.removeEventListener('keydown', esc);
      document.removeEventListener('fullscreenchange', fs); document.removeEventListener('webkitfullscreenchange', fs);
    };
  }, [full, signing]);
  useEffect(() => () => leaveBrowserFull(), []);
  const toggleFull = () => { if (full) { setFull(false); leaveBrowserFull(); } else { setFull(true); enterBrowserFull(); } };

  const pages = doc?.numPages ?? 0;
  return (
    <div className={`fp${full ? ' fp-full' : ''}`} data-testid="form-page">
      <div className="fp-bar">
        <button type="button" className="btn small" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => setZoom((z) => Math.max(1, z - 0.5))}>−</button>
        <button type="button" className="btn small" aria-label="Zoom in" disabled={zoom >= 3} onClick={() => setZoom((z) => Math.min(3, z + 0.5))}>+</button>
        <button type="button" className="btn small" aria-label={full ? 'Exit full screen' : 'Full screen'} onClick={toggleFull}>
          <span aria-hidden="true">{full ? '⤡' : '⤢'} {full ? (narrow ? 'Exit' : 'Exit full screen') : 'Full screen'}</span></button>
        <span className="grow" />
        <GradeButton fields={fields} step={step} grades={grades} data={data} errors={errors} onPatch={onPatch} disabled={locked} pages={pages} />
        {toolbar}
      </div>
      {full && fullNotice}
      {error && <div className="flash err" role="alert">{error}</div>}
      <div className="fp-scroll" ref={box}>
        {!doc && !error && <div className="muted small" style={{ padding: 20 }}>Opening the form…</div>}
        {doc && width > 0 && Array.from({ length: pages }, (_, i) => (
          <PageView key={i} doc={doc} index={i} width={(width - 24) * zoom} fields={fields.filter((f) => f.place?.page === i)} step={step} data={data} onChange={onChange}
            all={fields} errors={errors} sigs={sigs} grades={grades} narrow={narrow} locked={!!locked} onOpen={setSheet} onSign={tapSig} />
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
      {signing && <SignBox title={signing.label} who={names[signing.who]} current={signing.placed ? sigs[signing.who] ?? null : null} box={signing} onCancel={() => setSigning(null)}
        onRemove={() => { onSigned(signing.who, sigs[signing.who] ?? null, { [signing.key]: false }); setSigning(null); }}
        onUse={(png) => { onSigned(signing.who, png, { [signing.key]: true }); setSigning(null); }} />}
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
        // The Month or Year of a date printed as three blanks goes with its Day box: same step, same outline.
        const own = dateOwner(all, f);
        const err = errors.get(own.key);
        const later = (own.step ?? 0) !== step;
        // An office box: greyed out while the form is filled in; in the approval queue, the approver's to fill in.
        const office = isOffice(own);
        const cls = `fp-box${err ? ' err' : ''}${own.bind && !later ? ' bound' : ''}${later ? ' later' : ''}${office ? ' office' : ''}`;
        const label = f.datePart && own !== f ? `${own.label}: ${PART_WORD[f.datePart]}` : f.datePart ? `${f.label}: ${PART_WORD[f.datePart]}` : f.label;
        const hint = f.datePart ? `the ${f.datePart} in figures` : hintOf(f).replace(/^Format: /, '');
        const common = { 'data-key': f.key, 'aria-label': label, 'aria-invalid': err ? true : undefined, title: err ?? (later ? `${label}: ${office ? 'office use, filled in when the form is approved' : 'filled in at a later step'}` : label + (hint ? ` (${hint})` : '')) } as const;
        if (f.type === 'signature') {
          const mine = later ? null : sigs[whoOf(f)];
          const png = mine && data[f.key] === true ? mine : null;
          return <button key={f.key} type="button" {...common} className={`${cls} fp-sig${png ? ' signed' : ''}`} style={style} disabled={later || locked} onClick={() => onSign(f)}>
            {png ? <img src={png} alt={`${f.label}, signed`} /> : later ? '' : mine ? 'Tap to put your signature here' : 'Tap to sign'}</button>;
        }
        // A date printed as three blanks: the day, the month or the year, each typed in its own box. On a phone a tap
        // opens the whole date in the typing panel.
        if (f.datePart && own.type === 'date') return <DatePartBox key={f.key} common={common} cls={cls} style={style} part={f.datePart} own={own} value={data[own.key]}
          disabled={later || locked} phone={narrow && !later && !locked} onOpen={() => onOpen(own.key)} onChange={(v) => onChange(own.key, v)} />;
        // The same field shown again elsewhere on the form: it shows what was typed in the first.
        if (f.copyOf) return <input key={f.key} {...common} className={`${cls} later`} style={style} disabled readOnly value={(() => { const o = all.find((x) => x.key === f.copyOf); const v = data[f.copyOf!]; return o?.type === 'date' ? dateText(o, v) : typeof v === 'boolean' ? (v ? 'X' : '') : String(v ?? ''); })()} />;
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

const PART_WORD: Record<DatePart, string> = { day: 'Day', month: 'Month', year: 'Year' };
/** One blank of a date printed as day, month and year: says Day, Month or Year until it is filled in, and takes
 *  figures only. What is typed is kept as typed while the box is in use (a full date is shown in the form's style
 *  once the box is left). */
function DatePartBox({ common, cls, style, part, own, value, disabled, phone, onOpen, onChange }: {
  common: Record<string, unknown>; cls: string; style: React.CSSProperties; part: DatePart; own: FormField; value: unknown;
  disabled: boolean; phone: boolean; onOpen: () => void; onChange: (v: string) => void;
}) {
  const ds = own.dateStyle && own.dateStyle !== 'long' ? own.dateStyle : 'dd/mm/yy';
  const shown = datePartText(value, part, ds);
  const [typing, setTyping] = useState<string | null>(null);
  const open = phone ? { readOnly: true, onClick: onOpen, onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } } } : {};
  return <input {...common} {...open} data-part={part} className={cls} style={style} disabled={disabled} autoComplete="off" inputMode="numeric"
    maxLength={part === 'year' ? 4 : 2} placeholder={disabled ? undefined : PART_WORD[part]} value={phone ? shown : typing ?? shown}
    onFocus={() => setTyping(shown)} onBlur={() => setTyping(null)}
    onChange={(e) => { const t = e.target.value.replace(/\D/g, ''); setTyping(t); onChange(withDatePart(value, part, t, ds)); }} />;
}

/** The signing window, opened from a signature box on the page: a large pad, apart from the form, so there is room
 *  to sign properly. "Use this signature" trims it to its ink and fits it into the box. A box that is already
 *  signed shows the signature as it sits in the box, with the choice to sign again or take it out of this box. */
function SignBox({ title, who, current, box, onCancel, onUse, onRemove }: { title: string; who: string; current: string | null; box: { w: number; h: number }; onCancel: () => void; onUse: (png: string) => void; onRemove: () => void }) {
  const pad = useRef<SignatureHandle>(null);
  const [empty, setEmpty] = useState(false);
  const [again, setAgain] = useState(!current);
  useEffect(() => { const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); }; window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="modal-back sign-back" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="modal sign-window" role="dialog" aria-modal="true" aria-label={`Sign: ${title}`}>
        <h2>{title}</h2>
        {again ? <>
          <div className="small muted">{who} signs here, with a finger, a stylus or the mouse. The signature is fitted into the box on the form for you.</div>
          <SignaturePad ref={pad} label="Sign here" />
          {empty && <div className="small" style={{ color: 'var(--bad)' }} role="alert">Sign in the box first.</div>}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
            <button type="button" className="btn primary" onClick={async () => { const d = pad.current?.data(); if (!d) { setEmpty(true); return; } onUse(await cropInk(d)); }}>Use this signature</button>
          </div>
        </> : <>
          <div className="small muted">{who}'s signature, as it sits in this box on the form.</div>
          <div className="sign-preview" style={{ aspectRatio: `${Math.max(1, box.w)} / ${Math.max(1, box.h)}` }}><img src={current!} alt="The signature in this box" /></div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn danger" onClick={onRemove}>Take it out of this box</button>
            <button type="button" className="btn" onClick={() => setAgain(true)}>Sign again</button>
            <button type="button" className="btn primary" onClick={onCancel}>Keep it</button>
          </div>
        </>}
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

/** The Grade button, wherever a form is filled in (on the page, as a list, at a later sign-off step): shown when the
 *  step has grade boxes, with how many are done; it opens the list of them with large buttons. */
export function GradeButton({ fields, step, grades, data, errors, onPatch, disabled, pages = 1 }: {
  fields: FormField[]; step: number; grades: string[]; data: Record<string, unknown>; errors?: Map<string, string>;
  onPatch: (p: Record<string, unknown>) => void; disabled?: boolean; pages?: number;
}) {
  const [open, setOpen] = useState(false);
  // The graded boxes of this step, page by page, as the form lists them.
  const graded = useMemo(() => fields.filter((f) => (f.step ?? 0) === step && gradeSpec(f, grades))
    .map((f, i) => ({ f, i })).sort((a, b) => (a.f.place?.page ?? 99) - (b.f.place?.page ?? 99) || a.i - b.i).map((x) => x.f), [fields, step, grades]);
  if (!graded.length) return null;
  const done = graded.filter((f) => String(data[f.key] ?? '').trim()).length;
  return <>
    <button type="button" className="btn small fp-grade" disabled={disabled} onClick={() => setOpen(true)} aria-label={`Grade: ${done} of ${graded.length} graded`}>
      <span aria-hidden="true">Grade <span className="tiny">{done}/{graded.length}</span></span></button>
    {open && <GradeSheet fields={graded} grades={grades} data={data} errors={errors ?? new Map()} pages={pages} onPatch={onPatch} onDone={() => setOpen(false)} />}
  </>;
}

/** Every graded box of the form in one list, with large buttons: one tap a grade (tapping it again clears it), and
 *  B and N/A beside them on the forms that take them. A form graded by session or trip (the training forms) shows one
 *  session at a time, picked at the top. Each tap is put on the form at once, so it is kept on the iPad with the rest
 *  of the form. "Fill the rest" grades every item left (in this session) in one tap. */
function GradeSheet({ fields, grades, data, errors, pages, onPatch, onDone }: {
  fields: FormField[]; grades: string[]; data: Record<string, unknown>; errors: Map<string, string>; pages: number;
  onPatch: (p: Record<string, unknown>) => void; onDone: () => void;
}) {
  useEffect(() => { const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onDone(); }; window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const rows = useMemo(() => fields.map((f) => ({ f, spec: gradeSpec(f, grades)!, ...columnOf(f.label) })), [fields, grades]);
  const value = (f: FormField) => String(data[f.key] ?? '').trim();
  // Columns (sessions, trips): only when the form has at least two; boxes in none of them are under Other.
  const cols = useMemo(() => {
    const named = [...new Set(rows.map((r) => r.col).filter(Boolean))];
    if (named.length < 2) return [];
    const n = (c: string) => Number(c.match(/\d+/)?.[0] ?? 0);
    named.sort((a, b) => a.replace(/\d+/g, '').localeCompare(b.replace(/\d+/g, '')) || n(a) - n(b));
    return rows.some((r) => !r.col) ? [...named, ''] : named;
  }, [rows]);
  const [col, setCol] = useState<string>(() => cols.find((c) => rows.some((r) => r.col === c && !value(r.f))) ?? cols[0] ?? '');
  const shown = cols.length ? rows.filter((r) => r.col === col) : rows;
  const done = rows.filter((r) => value(r.f)).length;
  const empty = shown.filter((r) => !value(r.f));
  const common = shown.length > 1 && shown.every((r) => sameSpec(r.spec, shown[0].spec)) ? shown[0].spec : null;
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.scrollTo({ top: 0 }); }, [col]);

  /** The new value of a box when a button is tapped. */
  function tap(r: typeof rows[number], what: { num?: string; b?: true; na?: true }) {
    const v = value(r.f);
    if (!r.spec.briefed && !r.spec.na) { onPatch({ [r.f.key]: what.num && v.toUpperCase() !== what.num.toUpperCase() ? what.num : '' }); return; }
    const g = readGrade(v);
    if (what.na) { onPatch({ [r.f.key]: g.na ? '' : 'N/A' }); return; }
    const b = what.b ? !g.b : g.b && !g.na;
    const n = what.num ? (g.n === what.num ? '' : what.num) : g.na ? '' : g.n;
    onPatch({ [r.f.key]: `${b ? 'B' : ''}${n}` });
  }
  const isOn = (r: typeof rows[number], num: string) => {
    const v = value(r.f);
    return r.spec.briefed || r.spec.na ? readGrade(v).n === num && !readGrade(v).na : v.toUpperCase() === num.toUpperCase();
  };
  let lastPage = -1;
  return (
    <div className="modal-back grade-back" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onDone(); }}>
      <div className="modal grade-window" role="dialog" aria-modal="true" aria-label="Grades">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>Grades</h2>
          <span className="small muted" data-testid="grade-count">{done} of {rows.length} graded</span>
        </div>
        {cols.length > 0 && <div className="chips grade-cols" role="tablist" aria-label="Sessions">
          {cols.map((c) => {
            const all = rows.filter((r) => r.col === c), left = all.filter((r) => !value(r.f)).length;
            return <button key={c || 'other'} type="button" role="tab" aria-selected={c === col} className={`chip ${c === col ? 'on' : ''}`} onClick={() => setCol(c)}>
              {c || 'Other'} <span className="tiny">{all.length - left}/{all.length}</span></button>;
          })}
        </div>}
        {shown.some((r) => r.spec.briefed) && <div className="tiny muted">B = briefed. Tap B, then a grade for B3, or B alone.</div>}
        <div className="grade-list" ref={list}>
          {shown.map((r) => {
            const { f, spec } = r;
            const g = readGrade(value(f));
            const head = pages > 1 && f.place && f.place.page !== lastPage ? <div className="grade-page tiny muted">Page {f.place.page + 1}</div> : null;
            if (f.place) lastPage = f.place.page;
            const name = cols.length ? r.item : f.label;
            return (
              <div key={f.key}>
                {head}
                <div className="grade-row" data-key={f.key}>
                  <div className="grade-label"><b>{name}{f.required ? ' *' : ''}</b>
                    {errors.get(f.key) && <div className="tiny" style={{ color: 'var(--bad)' }}>{errors.get(f.key)}</div>}</div>
                  <div className="grade-btns">
                    <div className="grades" role="radiogroup" aria-label={name}>
                      {spec.choices.map((c) => (
                        <button key={c.value} type="button" role="radio" aria-checked={isOn(r, c.value)} aria-label={c.word ? `${c.num} – ${c.word}` : c.num}
                          className={isOn(r, c.value) ? 'on' : ''} onClick={() => tap(r, { num: c.value })}>
                          <b>{c.num}</b>{c.word && <span>{c.word}</span>}
                        </button>
                      ))}
                    </div>
                    {(spec.briefed || spec.na) && <div className="grades grade-extra">
                      {spec.briefed && <button type="button" aria-pressed={g.b && !g.na} aria-label={`${name}: briefed`} className={g.b && !g.na ? 'on' : ''} onClick={() => tap(r, { b: true })}><b>B</b><span>Briefed</span></button>}
                      {spec.na && <button type="button" aria-pressed={g.na} aria-label={`${name}: N/A`} className={g.na ? 'on' : ''} onClick={() => tap(r, { na: true })}><b>N/A</b></button>}
                    </div>}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        <div className="row grade-foot">
          {common && empty.length > 0 && <span className="row small" style={{ gap: 6 }} aria-label="Fill the rest">
            Fill the {empty.length} left{cols.length > 0 && col ? ` in ${col}` : ''} with {common.choices.map((c) => (
              <button key={c.value} type="button" className="btn small" onClick={() => onPatch(Object.fromEntries(empty.map((x) => [x.f.key, c.value])))}>{c.num}</button>
            ))}{common.na && <button type="button" className="btn small" onClick={() => onPatch(Object.fromEntries(empty.map((x) => [x.f.key, 'N/A'])))}>N/A</button>}</span>}
          <span className="grow" />
          <button type="button" className="btn primary" onClick={onDone}>Done</button>
        </div>
      </div>
    </div>
  );
}
