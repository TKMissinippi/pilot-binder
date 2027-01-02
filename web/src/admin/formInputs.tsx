// The pieces a check form is filled in with, on every screen that fills one in: a question as an input, the grade
// buttons, the signature pad and whose signature it is. Styled in check-forms.css.
import { useId, type Ref } from 'react';
import './check-forms.css';
import type { FormField } from '../types';
import { fmt } from '../ui';
import { useSignature, type SignatureHandle } from '../signature';
import { isOffice } from '../../../server/src/lib/formRules';

export type { SignatureHandle };

/** The form's own date of the check, when it has one: what gets filed (server/src/lib/forms.ts reads it the same way). */
export const dateField = (fields: FormField[]) => fields.find((f) => f.type === 'date' && f.bind === 'today' && !isOffice(f));

/** Whose signature a pad is for. */
export const Signer = ({ role, name }: { role: string; name: string }) => <div className="cf-signer"><b>{name}</b><span>{role}</span></div>;

/** One question of a form, as an input. */
export function FieldInput({ f, grades, value, onChange, readOnly }: { f: FormField; grades: string[]; value: unknown; onChange: (v: unknown) => void; readOnly?: boolean }) {
  if (f.type === 'grade') return <GradePick label={`${f.label}${f.required && !readOnly ? ' *' : ''}`} grades={grades} value={String(value ?? '')} onChange={onChange} readOnly={readOnly} />;
  return (
    <label className={f.type === 'checkbox' ? 'check' : 'field'}>
      {f.type === 'checkbox' ? <><input type="checkbox" disabled={readOnly} checked={value === true} onChange={(e) => onChange(e.target.checked)} />{f.label}</> : <>
        <span>{f.label}{f.required && !readOnly && ' *'}</span>
        {f.type === 'textarea' ? <textarea readOnly={readOnly} placeholder={readOnly ? 'Blank' : undefined} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
          : f.type === 'select' ? <select disabled={readOnly} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}><option value="" />{(f.options ?? []).map((o) => <option key={o}>{o}</option>)}</select>
          : readOnly ? <input readOnly value={f.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? fmt(String(value)) : String(value ?? '')} placeholder="Blank" />
          : <input type={f.type === 'date' ? 'date' : 'text'} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />}
      </>}
    </label>
  );
}

/** A grade from 1 to 4 as four buttons side by side: one tap each on a tablet, instead of opening a list 18 times.
 *  Tapping the chosen grade again clears it. The arrow keys move between grades, as in any set of radio buttons. */
export function GradePick({ label, grades, value, onChange, readOnly }: { label: string; grades: string[]; value: string; onChange: (v: string) => void; readOnly?: boolean }) {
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

/** The signature pad of the check forms (../signature.ts). */
export function SignaturePad({ ref, label, initial, onDraw }: { ref: Ref<SignatureHandle>; label: string; initial?: string | null; onDraw?: (png: string | null) => void }) {
  const pad = useSignature({ ref, initial, onDraw });
  return (
    <div className={`sig${pad.ink ? ' inked' : ''}`}>
      <canvas ref={pad.canvas} className="sign" aria-label={label} />
      <button type="button" className="btn small sig-clear" disabled={!pad.ink} onClick={pad.clear}>Clear</button>
    </div>
  );
}
