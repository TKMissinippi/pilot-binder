// The boxes of a form in the editor, as words: the parts of a page, the picked box said as a sentence, and the full
// card of each box with its rules (FormEditor.tsx).
import { createContext, memo, useContext, useState } from 'react';
import type { FormField } from '../types';
import { FORMATS, FORMAT_NAMES, OFFICE_STEP, isOffice } from '../../../server/src/lib/formRules';
import { partName, partsOf, usualOf } from './formColumns';
import { BINDS, OFFICE_BINDS, TYPES, kindPatch, stepPatch } from './formEdit';

/** What a part's boxes are, said short: "a date, filled in by the examiner, must be filled in". */
function partSays(f: FormField, steps: string[]): string {
  const kind = SAY_KIND.find(([v]) => v === f.type)?.[1] ?? f.type;
  const who = f.type === 'signature' ? (f.signer === 'candidate' ? 'signed by the pilot' : 'signed by the examiner')
    : isOffice(f) ? 'filled in by the office' : `filled in by the ${(steps.length ? steps : ['Examiner'])[f.step ?? 0] ?? 'Examiner'}`;
  const need = f.requiredIf ? 'needed only sometimes' : f.required ? 'must be filled in' : 'can be left empty';
  return `${kind}, ${who.replace(/the (\w)/, (_, c: string) => `the ${c.toLowerCase()}`)}, ${need}`;
}
/** The parts of the page on screen, under the form when the box list is folded: a short list instead of every box. */
export function PartsList({ fields, page, pages, steps, sel, onPart, onBox }: {
  fields: FormField[]; page: number; pages: number; steps: string[]; sel: string | null; onPart: (f: FormField) => void; onBox: (k: string) => void;
}) {
  const { cols, rest } = partsOf(fields, page);
  if (!cols.length && !rest.length) return <p className="small muted" style={{ margin: 0 }}>No boxes on page {page + 1} yet.</p>;
  return (
    <div className="col parts" style={{ gap: 6 }} role="region" aria-label={`Parts of page ${page + 1}`}>
      {pages > 1 && <b className="small">Page {page + 1}</b>}
      {cols.length > 0 && <ul className="parts-list">{cols.map((c) => {
        const { f, odd } = usualOf(c), nm = partName(c);
        const on = c.some((x) => x.key === sel);
        return <li key={c[0].key}><button type="button" className={`part${on ? ' on' : ''}`} aria-pressed={on} onClick={() => onPart(f)}>
          <b>{nm.name}</b>{nm.span && <span className="small muted">{nm.span}</span>} <span className="small muted">{c.length} boxes · {odd ? 'most are ' : ''}{partSays(f, steps)}</span>
          {odd > 0 && <span className="badge b-due30">{odd} set up differently</span>}
        </button></li>;
      })}</ul>}
      {rest.length > 0 && (cols.length ? <details className="fold-plain"><summary className="small">Other boxes ({rest.length})</summary><OtherBoxes rest={rest} sel={sel} onBox={onBox} /></details>
        : <OtherBoxes rest={rest} sel={sel} onBox={onBox} />)}
    </div>
  );
}
function OtherBoxes({ rest, sel, onBox }: { rest: FormField[]; sel: string | null; onBox: (k: string) => void }) {
  return <ul className="parts-other">{rest.map((f) => <li key={f.key}><button type="button" className={`btn link small${f.key === sel ? ' on' : ''}`} aria-pressed={f.key === sel} onClick={() => onBox(f.key)}>{f.label}</button></li>)}</ul>;
}
/** A box's kind as said in a sentence ("It is a line of text"). */
const SAY_KIND: [FormField['type'], string][] = [['text', 'a line of text'], ['textarea', 'a longer text'], ['date', 'a date'], ['select', 'a choice from a list'], ['grade', 'a grade, 1 to 4'], ['checkbox', 'a tick box'], ['signature', 'a signature']];
/** The box picked on the form, said as a sentence beside it: the few things most boxes need, each a word to change.
 *  The rarer checks are one click further, and every box's full card is still in the list. */
export function BoxSay({ f, steps, onChange, onRename, column, columnName, toColumn, onScope, onClose, onRemove, onShowInList }: {
  f: FormField; steps: string[]; onChange: (p: Partial<FormField>) => void; onRename: (label: string) => void; column: number; columnName?: string; toColumn: boolean; onScope: (all: boolean) => void;
  onClose: () => void; onRemove: () => void; onShowInList: () => void;
}) {
  const all = useContext(AllFields);
  const office = isOffice(f);
  const binds = (office ? OFFICE_BINDS : BINDS).filter(([v]) => (f.type === 'date') === (v === 'today'));
  const canBind = ['text', 'date'].includes(f.type) && !f.partOf;
  const owner = f.partOf ? all.find((x) => x.key === f.partOf) : undefined;
  const pick = (label: string, value: string, opts: [string, string][], set: (v: string) => void, disabled = false) => (
    <select className="say-sel" aria-label={label} value={value} disabled={disabled} onChange={(e) => set(e.target.value)}>
      {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>);
  const stepOpts: [string, string][] = [...(steps.length ? steps : ['Examiner']).map((n, k): [string, string] => [String(k), n]), ...(f.type !== 'signature' ? [[String(OFFICE_STEP), 'The office, at approval'] as [string, string]] : [])];
  const other = f.requiredIf ? all.find((x) => x.key === f.requiredIf!.key) : undefined;
  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="row between" style={{ gap: 8, flexWrap: 'nowrap' }}>
        {toColumn ? <b className="say-title">{columnName ?? 'This column'} <span className="small muted">· {column} boxes</span></b>
          : <input className="say-name" aria-label="Name of the box" value={f.label} onChange={(e) => onRename(e.target.value)} />}
        <button type="button" className="btn link small" onClick={onClose}>Close</button>
      </div>
      {column > 0 && <div className="say-scope" role="group" aria-label="Change which boxes">
        <span className="small">Change</span>
        <div className="seg"><button type="button" aria-pressed={!toColumn} onClick={() => onScope(false)}>Only this box</button><button type="button" aria-pressed={toColumn} onClick={() => onScope(true)}>All {column}</button></div>
        
      </div>}
      {f.copyOf ? <p className="small" style={{ margin: 0 }}>It shows the answer of “{all.find((x) => x.key === f.copyOf)?.label ?? f.copyOf}” again, so nothing is typed here.</p>
      : f.partOf ? <p className="small" style={{ margin: 0 }}>It is the {f.datePart} of “{owner?.label ?? 'a date'}”, typed in this box and checked with that date.</p>
      : <div className="say-grid">
        <span>Kind</span>{pick('What goes in it', f.type, TYPES, (v) => onChange(kindPatch(f, v as FormField['type'])), !!f.pdfName && f.type === 'signature')}
        {f.type === 'signature' ? <>
          <span>Signed by</span>{pick('Signed by', f.signer ?? 'examiner', [['examiner', steps.length > 1 ? "The step's signer" : 'The examiner'], ['candidate', 'The pilot, in person']], (v) => onChange({ signer: v as 'examiner' | 'candidate' }))}
          {steps.length > 1 && f.signer !== 'candidate' && <><span>At</span>{pick('Filled in by', String(f.step ?? 0), stepOpts, (v) => onChange(stepPatch(f, Number(v) || undefined)))}</>}
        </> : <><span>Filled in by</span>{pick('Filled in by', String(f.step ?? 0), stepOpts, (v) => onChange(stepPatch(f, Number(v) || undefined)))}</>}
        <span>Required</span>{f.requiredIf ? <span className="small">Only when “{other?.label ?? 'another box'}” {f.requiredIf.is ? `is ${f.requiredIf.is}` : other?.type === 'checkbox' ? 'is ticked' : 'is filled in'} (see More checks)</span>
          : pick('Must it be filled in', f.required ? 'yes' : 'no', [['yes', f.type === 'checkbox' ? 'Must be ticked' : f.type === 'signature' ? 'Must be signed' : 'Must be filled in'], ['no', 'Can be left empty']], (v) => onChange({ required: v === 'yes' }))}
        {canBind && <><span>Fills itself in</span>{pick('Fills itself in with', f.bind ?? '', [['', 'No, typed in'], ...binds.map(([v, l]): [string, string] => [v, l])], (v) => onChange({ bind: (v || undefined) as FormField['bind'] }))}</>}
      </div>}
      {f.type === 'select' && <label className="field"><span>Choices <span className="hint">separated by commas</span></span><input value={(f.options ?? []).join(', ')} onChange={(e) => onChange({ options: e.target.value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20) })} /></label>}
      {f.type === 'date' && !f.copyOf && <div className="row" style={{ gap: 8 }}><DatePartPick f={f} onChange={onChange} /></div>}
      {office && <div className="tiny muted">Filled in by whoever approves the form.</div>}
      {!f.copyOf && !f.partOf && <FieldRules f={f} onChange={onChange} />}
      <div className="row" style={{ gap: 12 }}>
        <button type="button" className="btn link small" onClick={onShowInList}>Show in the list</button><span className="grow" />
        {!toColumn && <button type="button" className="btn link small" style={{ color: 'var(--bad)' }} onClick={onRemove}>Remove box</button>}
      </div>
    </div>
  );
}

/** What a row of the field list can do; the same functions for every row and every render (see Editor). */
export interface RowActions { select: (k: string) => void; change: (k: string, p: Partial<FormField>) => void; move: (k: string, d: -1 | 1) => void; place: (k: string) => void; remove: (k: string) => void }
/** Every field of the form, for the rules that name another field. Read only by a row whose rules are open. */
export const AllFields = createContext<FormField[]>([]);

export const FieldRow = memo(function FieldRow({ f, i, last, selected, fromPdf, steps, fns, drawing, copyLabel }: {
  f: FormField; i: number; last: boolean; selected: boolean; fromPdf: boolean; steps: string[]; fns: RowActions; drawing?: boolean; copyLabel?: string;
}) {
  const onSelect = () => fns.select(f.key);
  const onChange = (p: Partial<FormField>) => fns.change(f.key, p);
  const onMove = (d: -1 | 1) => fns.move(f.key, d);
  const onRemove = () => fns.remove(f.key);
  const onPlace = fromPdf ? () => fns.place(f.key) : undefined;
  const office = isOffice(f);
  return (
    <div id={`field-${f.key}`} className={`field-row ${selected ? 'on' : ''}`} onFocus={onSelect} onClick={onSelect} role="group" aria-label={`Field ${i + 1}: ${f.label}`}>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        <label className="field grow" style={{ flex: '2 1 200px' }}><span>Label</span><input value={f.label} onChange={(e) => onChange({ label: e.target.value })} /></label>
        <label className="field" style={{ flex: '1 1 130px' }}><span>Kind</span>
          <select value={f.type} disabled={!!f.pdfName && f.type === 'signature'} onChange={(e) => onChange(kindPatch(f, e.target.value as FormField['type']))}>{TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label className="check small" style={{ paddingBottom: 12 }}><input type="checkbox" checked={!!f.required} onChange={(e) => onChange({ required: e.target.checked })} /> Required</label>
      </div>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        {f.type === 'select' && <label className="field grow"><span>Choices <span className="hint">separated by commas</span></span><input value={(f.options ?? []).join(', ')} onChange={(e) => onChange({ options: e.target.value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20) })} /></label>}
        {f.type === 'signature' ? (
          <label className="field"><span>Signed by</span><select value={f.signer ?? 'examiner'} onChange={(e) => onChange({ signer: e.target.value as 'examiner' | 'candidate' })}><option value="examiner">{steps.length > 1 ? "The step's signer" : 'The examiner'}</option><option value="candidate">The pilot, in person</option></select></label>
        ) : ['text', 'date'].includes(f.type) && !f.partOf && (
          <label className="field"><span>Fills itself in with</span><select value={f.bind ?? ''} onChange={(e) => onChange({ bind: (e.target.value || undefined) as FormField['bind'] })}>
            <option value="">Nothing (typed in)</option>{(office ? OFFICE_BINDS : BINDS).filter(([v]) => (f.type === 'date') === (v === 'today')).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        )}
        {/* Who fills it in: a sign-off step, or the office when it approves the form (not a signature box). */}
        {f.type === 'date' && <DatePartPick f={f} onChange={onChange} />}
        {(steps.length > 1 || f.type !== 'signature') && !f.partOf && <label className="field"><span>Filled in by</span><select value={f.step ?? 0} data-testid="filled-in-by" onChange={(e) => onChange(stepPatch(f, Number(e.target.value) || undefined))}>
          {steps.map((n, k) => <option key={k} value={k}>{steps.length > 1 ? `${k + 1}. ${n}` : n}</option>)}
          {f.type !== 'signature' && <option value={OFFICE_STEP}>The office, at approval</option>}</select></label>}
        <span className="tiny muted grow">{f.pdfName ? `Field "${f.pdfName}" in the PDF${f.place ? `, page ${f.place.page + 1}` : ''}`
          : f.place ? `Drawn on the form, page ${f.place.page + 1}` : fromPdf ? 'Not on the form: printed on the signing record page' : ''}
          {onPlace && <> <button type="button" className="btn link small" disabled={drawing} onClick={(e) => { e.stopPropagation(); onPlace(); }}>{drawing ? 'Drawing…' : f.place ? 'Draw again' : 'Draw on the form'}</button>
            {f.place && <> · <button type="button" className="btn link small" onClick={(e) => { e.stopPropagation(); onChange({ place: undefined }); }}>Take off the form</button></>}</>}
        </span>
        <div className="row" style={{ gap: 4 }}>
          <button className="btn small" aria-label="Move up" disabled={i === 0} onClick={() => onMove(-1)}>↑</button>
          <button className="btn small" aria-label="Move down" disabled={last} onClick={() => onMove(1)}>↓</button>
          <button className="btn small danger" onClick={onRemove}>Remove</button>
        </div>
      </div>
      {office && <div className="tiny muted" data-testid="office-note">Filled in by whoever approves the form{f.bind === 'today' ? ', dated for them' : f.bind === 'approver.initials' ? ', with their initials already in' : f.bind === 'approver.name' ? ', with their name already in' : ''}. It then always waits in the approval queue.</div>}
      {!f.copyOf && !f.partOf && <FieldRules f={f} onChange={onChange} />}
      {f.copyOf && <div className="tiny muted">Repeats the answer of “{copyLabel}”.</div>}
    </div>
  );
});

const PART_WORDS = { day: 'Day', month: 'Month', year: 'Year' } as const;
/** A date the form prints as three blanks ("__ - __ - __ (dd/mm/yr)"): a box over each, the Day, the Month and the
 *  Year. The Day box is the date itself (its label, rules and what fills it in); a Month or Year box goes with the
 *  nearest Day box, and can be moved to another. Reads every field only for date boxes, which are few. */
function DatePartPick({ f, onChange }: { f: FormField; onChange: (p: Partial<FormField>) => void }) {
  const all = useContext(AllFields);
  const days = all.filter((x) => x.key !== f.key && x.type === 'date' && x.datePart === 'day' && !x.partOf);
  const nearest = () => {
    const p = f.place;
    if (!p) return days[0];
    const d = (x: FormField) => (!x.place ? 1e6 : x.place.page !== p.page ? 1e5 : Math.abs(x.place.y - p.y) * 4 + Math.abs(x.place.x - p.x) + (x.place.x > p.x ? 500 : 0));
    return [...days].sort((a, b) => d(a) - d(b))[0];
  };
  const owner = f.partOf ? all.find((x) => x.key === f.partOf) : undefined;
  return <>
    <label className="field"><span>Part of the date</span><select aria-label="Part of the date" value={f.datePart ?? ''} onChange={(e) => {
      const part = (e.target.value || undefined) as FormField['datePart'];
      if (!part) return onChange({ datePart: undefined, partOf: undefined });
      if (part === 'day') return onChange({ datePart: 'day', partOf: undefined, dateStyle: f.dateStyle ?? 'dd/mm/yy' });
      const day = owner && part !== f.datePart ? owner : nearest();
      // It shows its part of the Day box's date: nothing of its own to type, check or fill in.
      onChange({ datePart: part, partOf: day?.key, step: day?.step, required: false, bind: undefined, requiredIf: undefined, notFuture: undefined, after: undefined });
    }}><option value="">The whole date</option>{(['day', 'month', 'year'] as const).map((p) => <option key={p} value={p}>{PART_WORDS[p]}</option>)}</select></label>
    {f.partOf != null && days.length > 1 && <label className="field"><span>Of the date</span><select aria-label="Of the date" value={f.partOf} onChange={(e) => {
      const day = days.find((x) => x.key === e.target.value); if (day) onChange({ partOf: day.key, step: day.step });
    }}>{days.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select></label>}
    {f.datePart && f.datePart !== 'day' && <div className="tiny muted" style={{ flexBasis: '100%' }} data-testid="date-part-note">
      {owner ? `Shows the ${f.datePart} of “${owner.label}”. The examiner types it in this box; it is checked and filed with that date.`
        : 'Mark the box over the day as Day first, then pick this part again: it then goes with that date.'}</div>}
    {f.datePart === 'day' && <div className="tiny muted" style={{ flexBasis: '100%' }}>This box is the date and takes its day. Mark the boxes over its month and year as Month and Year.</div>}
  </>;
}

/** What Validate checks on a box, beyond "required" (server/src/lib/formRules.ts runs the same rules). */
// The rules are drawn only while they are open: each lists every other field of the form, which for a long form is
// hundreds of choices in every row.
function FieldRules({ f, onChange, title = 'More checks' }: { f: FormField; onChange: (p: Partial<FormField>) => void; title?: string }) {
  const [open, setOpen] = useState(false);
  const n = f.type === 'signature' ? (f.requiredIf ? 1 : 0) : [f.format || f.pattern, f.notFuture, f.after, f.requiredIf, f.group, f.dateStyle].filter(Boolean).length;
  return (
    <details className="small" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)} onClick={(e) => e.stopPropagation()}>
      <summary>{title}{n ? ` (${n} set)` : ''}</summary>
      {open && <RulesBody f={f} onChange={onChange} />}
    </details>
  );
}
function RulesBody({ f, onChange }: { f: FormField; onChange: (p: Partial<FormField>) => void }) {
  const all = useContext(AllFields);
  const others = all.filter((x) => x.key !== f.key && x.type !== 'signature');
  const dates = others.filter((x) => x.type === 'date');
  const groups = [...new Set(all.map((x) => x.group?.name).filter(Boolean))] as string[];
  const custom = !f.format && f.pattern != null;
  // A signature box has one rule: it must be signed only when another box is filled in or ticked.
  if (f.type === 'signature') return (
      <div className="row" style={{ gap: 8, alignItems: 'flex-end', marginTop: 8 }}>
        <label className="field"><span>Must be signed</span><select aria-label="Must be signed" value={f.requiredIf?.key ?? ''} onChange={(e) => onChange(e.target.value ? { required: false, requiredIf: { key: e.target.value, is: f.requiredIf?.is } } : { requiredIf: undefined })}>
          <option value="">{f.required ? 'Always (required)' : 'Only if the signer chooses to'}</option>{others.map((x) => <option key={x.key} value={x.key}>When “{x.label}” is {x.type === 'checkbox' ? 'ticked' : 'filled in'}</option>)}</select></label>
        {f.requiredIf && all.find((x) => x.key === f.requiredIf!.key)?.type !== 'checkbox' && <label className="field"><span>…is <span className="hint">blank = filled in</span></span><input aria-label="Needed when it is" value={f.requiredIf.is ?? ''} onChange={(e) => onChange({ requiredIf: { key: f.requiredIf!.key, is: e.target.value || undefined } })} /></label>}
      </div>
  );
  return (
      <div className="row" style={{ gap: 8, alignItems: 'flex-end', marginTop: 8 }}>
        {(f.type === 'text' || f.type === 'textarea') && <label className="field"><span>Format</span>
          <select aria-label="Format" value={f.format ?? (custom ? '__custom' : '')} onChange={(e) => { const v = e.target.value; onChange(v === '__custom' ? { format: undefined, pattern: f.pattern ?? '' } : { format: (v || undefined) as FormField['format'], pattern: undefined, patternHint: undefined }); }}>
            <option value="">Anything</option>{FORMAT_NAMES.map((k) => <option key={k} value={k}>{FORMATS[k].label} ({FORMATS[k].hint})</option>)}<option value="__custom">My own pattern…</option></select></label>}
        {custom && <>
          <label className="field"><span>Pattern <span className="hint">a regular expression</span></span><input aria-label="Pattern" value={f.pattern ?? ''} onChange={(e) => onChange({ pattern: e.target.value })} /></label>
          <label className="field"><span>Said as</span><input aria-label="Pattern said as" placeholder="e.g. 6 digits" value={f.patternHint ?? ''} onChange={(e) => onChange({ patternHint: e.target.value || undefined })} /></label>
        </>}
        {f.type === 'date' && <>
          <label className="field"><span>Printed as</span><select aria-label="Printed as" value={f.dateStyle ?? 'long'} onChange={(e) => onChange({ dateStyle: e.target.value === 'long' ? undefined : e.target.value as FormField['dateStyle'] })}>
            <option value="long">Dec 4, 2026</option><option value="dd/mm/yy">dd/mm/yy</option><option value="dd/mm/yyyy">dd/mm/yyyy</option></select></label>
          <label className="check small" style={{ paddingBottom: 12 }}><input type="checkbox" checked={!!f.notFuture} onChange={(e) => onChange({ notFuture: e.target.checked || undefined })} /> Not in the future</label>
          {dates.length > 0 && <label className="field"><span>Must be after</span><select aria-label="Must be after" value={f.after ?? ''} onChange={(e) => onChange({ after: e.target.value || undefined })}>
            <option value="">Any date</option>{dates.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select></label>}
        </>}
        {f.type === 'checkbox' ? <>
          <label className="field"><span>Goes with <span className="hint">same name = one group</span></span><input aria-label="Group" list="form-groups" placeholder="e.g. result" value={f.group?.name ?? ''}
            onChange={(e) => onChange({ group: e.target.value ? { pick: 'one', ...f.group, name: e.target.value.slice(0, 40) } : undefined })} /><datalist id="form-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist></label>
          {f.group && <label className="field"><span>Tick</span><select aria-label="Tick" value={f.group.pick} onChange={(e) => onChange({ group: { ...f.group!, pick: e.target.value as 'one' } })}>
            <option value="one">Exactly one of the group</option><option value="max1">At most one</option><option value="min1">At least one</option></select></label>}
          {f.group && <label className="field"><span>Only when this is filled in</span><select aria-label="Group only when" value={f.group.when ?? ''} onChange={(e) => onChange({ group: { ...f.group!, when: e.target.value || undefined } })}>
            <option value="">Always</option>{others.filter((x) => x.type !== 'checkbox').map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select></label>}
        </> : <>
          <label className="field"><span>Needed when</span><select aria-label="Needed when" value={f.requiredIf?.key ?? ''} onChange={(e) => onChange({ requiredIf: e.target.value ? { key: e.target.value, is: f.requiredIf?.is } : undefined })}>
            <option value="">{f.required ? 'Always (required)' : 'Never asked for'}</option>{others.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select></label>
          {f.requiredIf && <label className="field"><span>…is <span className="hint">blank = filled in or ticked</span></span><input aria-label="Needed when it is" placeholder="e.g. U" value={f.requiredIf.is ?? ''} onChange={(e) => onChange({ requiredIf: { key: f.requiredIf!.key, is: e.target.value || undefined } })} /></label>}
        </>}
      </div>
  );
}
