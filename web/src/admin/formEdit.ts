// What the check form editor's files share: a form as the editor gets it, a box's place on the page, and the words for
// the kinds of boxes. The editor itself is FormEditor.tsx.
import type { FormField, Workflow } from '../types';
import { OFFICE_STEP, isOffice } from '../../../server/src/lib/formRules';
import type { PageSeen, Review } from '../../../server/src/lib/formCoverage';

export interface Version { version: number; published_at: string; published_by: string | null; used: number; note: string | null }
export interface Tpl {
  id: number; name: string; itemId: number | null; fields: FormField[]; status: 'draft' | 'published' | 'retired'; version: number | null; changed: boolean;
  updatedAt: string | null; pdf: { filename: string; size: number; pages: { w: number; h: number }[] } | null; versions: Version[];
  workflow: Workflow | null; signLinks?: boolean; published: FormField[] | null;
  // The page-by-page check: what the app saw on each page of the PDF, and what an admin has decided about each.
  seen?: (Omit<PageSeen, 'boxes'> & { boxes: Found[] })[] | null; review?: Review; soft?: { pages: number[]; dpi: number } | null;
}
export interface Person { id: number; name: string; role: string; status: string }
export type Place = NonNullable<FormField['place']>;
/** A field suggested from the boxes found on the form, with why it was suggested. */
export type Found = FormField & { place: Place; why: string };

export const TYPES: [FormField['type'], string][] = [['text', 'Text'], ['textarea', 'Long text'], ['date', 'Date'], ['select', 'Choice'], ['grade', 'Grade 1 to 4'], ['checkbox', 'Tick box'], ['signature', 'Signature']];
export const BINDS: [NonNullable<FormField['bind']>, string][] = [['pilot.name', "Pilot's name"], ['pilot.licenceType', 'Licence type'], ['pilot.licenceNumber', 'Licence number'], ['pilot.base', 'Home base'], ['examiner.name', "Examiner's name"], ['today', "Today's date"]];
/** What an office box can fill itself in with, when the approver opens it in the approval queue. */
export const OFFICE_BINDS: [NonNullable<FormField['bind']>, string][] = [['approver.initials', "Approver's initials"], ['approver.name', "Approver's name"], ['today', 'Date of approval']];

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What changes with a box's kind: a date's parts, a signature's signer, a choice's first options. */
export const kindPatch = (f: FormField, type: FormField['type']): Partial<FormField> => ({ type, ...(type !== 'date' ? { datePart: undefined, partOf: undefined } : {}), ...(type === 'signature' ? { signer: f.signer ?? 'examiner', bind: undefined } : { signer: undefined }), ...(type === 'select' && !f.options?.length ? { options: ['Yes', 'No'] } : {}) });
/** Who fills a box in: a sign-off step, or the office. The approver's details are for office boxes only; an office
 *  date is the date of approval. */
export function stepPatch(f: FormField, step: number | undefined): Partial<FormField> {
  const toOffice = step === OFFICE_STEP, fromOffice = isOffice(f) && step !== OFFICE_STEP;
  return { step, ...(toOffice ? { bind: f.type === 'date' ? 'today' : /initials?/i.test(f.label) ? 'approver.initials' : undefined, ...(f.type === 'date' ? { notFuture: true } : {}) } : fromOffice ? { bind: f.bind === 'today' && f.type === 'date' ? 'today' : undefined } : {}) };
}
