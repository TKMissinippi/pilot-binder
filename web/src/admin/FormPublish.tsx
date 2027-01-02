// Before a form is put into use: trying it out on the page, and publishing it with what changed (FormEditor.tsx).
import { useEffect, useState } from 'react';
import type { FormField } from '../types';
import { Modal } from '../ui';
import { checkAnswers, withImplicitRules, type Problem } from '../../../server/src/lib/formRules';
import { FormPage, signedBoxes, type Who as Signer } from './FormPage';

/** What publishing would change, against the version in use, in plain words. */
export function changesOf(before: FormField[], after: FormField[]): string[] {
  const out: string[] = [];
  const old = new Map(before.map((f) => [f.key, f]));
  const now = new Map(after.map((f) => [f.key, f]));
  for (const f of after) if (!old.has(f.key)) out.push(`Added “${f.label}”`);
  for (const f of before) if (!now.has(f.key)) out.push(`Removed “${f.label}”`);
  const rules = (f: FormField) => JSON.stringify([f.type, !!f.required, f.format, f.pattern, f.patternHint, f.notFuture, f.after, f.requiredIf, f.group, f.dateStyle, f.bind, f.signer, f.step ?? 0, f.options, f.datePart, f.partOf]);
  for (const f of after) {
    const o = old.get(f.key); if (!o) continue;
    if (o.label !== f.label) out.push(`Renamed “${o.label}” to “${f.label}”`);
    const a = o.place, b = f.place;
    if (!!a !== !!b || (a && b && (Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5 || Math.abs(a.w - b.w) > 0.5 || Math.abs(a.h - b.h) > 0.5 || a.page !== b.page)))
      out.push(b ? `Moved or resized “${f.label}”` : `Took “${f.label}” off the page`);
    if (rules(o) !== rules(f)) out.push(`Changed the kind or rules of “${f.label}”`);
  }
  if (before.map((f) => f.key).join() !== after.map((f) => f.key).join() && !out.some((x) => /^(Added|Removed)/.test(x))) out.push('Changed the order of the fields');
  return out;
}

/** Publishing a new version of a form in use: what changed, and a note saying why, kept with the version. */
export function PublishBox({ version, changes, busy, err, onCancel, onPublish }: { version: number; changes: string[]; busy: boolean; err: string | null; onCancel: () => void; onPublish: (note: string) => void }) {
  const [note, setNote] = useState('');
  return (
    <Modal title={`Publish version ${version}`} onClose={onCancel}>
      {changes.length ? <ul className="fe-changes">{changes.slice(0, 30).map((c, i) => <li key={i}>{c}</li>)}{changes.length > 30 && <li>and {changes.length - 30} more</li>}</ul>
        : <p className="cf-p muted">The boxes are the same. The name, binder item, signers or PDF changed.</p>}
      <label className="field"><span>Why it changed</span>
        <textarea value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></label>
      {err && <div className="flash err" role="alert">{err}</div>}
      <div className="row cf-end">
        <button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn primary" disabled={busy || !note.trim()} onClick={() => onPublish(note.trim())}>Publish version {version}</button>
      </div>
    </Modal>
  );
}

/** The form as an examiner will see it, filled in on the page with Validate, using the changes not yet published.
 *  Nothing is saved or sent. */
export function TryOut({ id, stamp, fields, onClose }: { id: number; stamp: string; fields: FormField[]; onClose: () => void }) {
  const [data, setData] = useState<Record<string, unknown>>({});
  const [sigs, setSigs] = useState<Partial<Record<Signer, string | null>>>({});
  const [problems, setProblems] = useState<Problem[] | null>(null);
  const [focus, setFocus] = useState<{ key: string; n: number } | null>(null);
  useEffect(() => { const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.fp-full, .sign-back, .grade-back')) onClose(); }; window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const step0 = fields.filter((f) => (f.step ?? 0) === 0);
  const find = (d: Record<string, unknown>, sg: typeof sigs) => checkAnswers(withImplicitRules(step0), { ...d, ...signedBoxes(fields, 0, d, sg) });
  const validate = () => { const p = find(data, sigs); setProblems(p); const k = p.find((x) => x.key)?.key; if (k) setFocus({ key: k, n: Date.now() }); };
  return (
    <div className="modal-back" role="presentation">
      <div className="modal wide" role="dialog" aria-label="Try out the form">
        <div className="row between"><h2>Try it out <span className="small muted">Nothing is saved</span></h2><button className="btn small" onClick={onClose}>Close</button></div>
        <FormPage url={`/api/forms/templates/${id}/pdf?at=${encodeURIComponent(stamp)}`} fields={fields} step={0} data={data}
          onPatch={(patch) => { const d = { ...data, ...patch }; setData(d); if (problems) setProblems(find(d, sigs)); }}
          errors={new Map((problems ?? []).filter((p) => p.key).map((p) => [p.key, p.message]))} sigs={sigs}
          onSigned={(w, png, boxes) => { const sg = { ...sigs, [w]: png }; const d = { ...data, ...boxes }; setSigs(sg); setData(d); if (problems) setProblems(find(d, sg)); }}
          grades={['1 – Unsatisfactory', '2 – Below standard', '3 – Standard', '4 – Above standard']} focus={focus} names={{ examiner: 'The examiner', candidate: 'The pilot' }}
          toolbar={<button type="button" className="btn primary" onClick={validate}>Validate</button>} />
        {problems && (problems.length ? <div className="fp-problems" role="alert" aria-label="What to fix"><b style={{ color: 'var(--bad)' }}>{problems.length === 1 ? '1 thing' : `${problems.length} things`} to fix</b>
          <ol>{problems.map((p, i) => <li key={i}><button type="button" className="btn link small" onClick={() => setFocus({ key: p.key, n: Date.now() })}>{p.message}</button></li>)}</ol></div>
          : <div className="flash ok" role="status">Everything checks out. A real form would be sent now.</div>)}
      </div>
    </div>
  );
}
