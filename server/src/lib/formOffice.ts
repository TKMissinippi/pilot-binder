// Printing a filled form, and its office boxes.
//
// printForm: the filed PDF of a signed form (the company's own PDF filled in, or the app's own layout), with every
// live signature and the signing record page. Used when the last step is signed, and again at approval when the
// office boxes are filled in.
//
// Office boxes ("Date entered in PTR", "Initials"): a template marks a box for the office (step OFFICE_STEP). The
// tablet leaves it empty and greyed out. Whoever approves the record in the approval queue fills it in (the date
// and their initials are filled in for them), and the form is printed again with those answers and filed in place
// of the copy that was sent. The copy as sent is kept (form_submissions.sent_document_id), and the audit log says
// what was filled in, by whom.
import type { DB } from '../db/db.js';
import { decryptBuffer } from '../security/crypto.js';
import { today } from '../rules/dates.js';
import { offthread } from './offthread.js';
import { brandFor } from './branding.js';
import { getFormFile, validateFormData, isOffice, initialsOf, type FieldDef, type Signer, type VersionRow } from './forms.js';
import { liveSignatures, workflowOf, type SubmissionRow, type Workflow } from './formFlow.js';

/** The signatures of a form as they are printed on it. */
export function signersOf(db: DB, key: Buffer, subId: number, wf: Workflow): Signer[] {
  return liveSignatures(db, subId).map((x) => ({
    step: x.step, stepName: wf.steps[x.step]?.name ?? `Step ${x.step + 1}`, candidate: !!x.candidate, name: x.name, at: x.signed_at,
    png: decryptBuffer(key, Buffer.from(x.png_enc, 'base64')),
    how: x.role !== 'outside' ? undefined : x.invite_id
      ? `outside signer, ${x.email}, by emailed link and code`
      : `outside signer${x.email ? `, ${x.email}` : ''}, in person, witnessed by ${(db.prepare('SELECT name FROM users WHERE id = ?').get(x.witness_id) as { name: string } | undefined)?.name ?? 'staff'}`,
  }));
}

/** The filed PDF of a form. */
export async function printForm(db: DB, key: Buffer, dataDir: string | undefined, o: {
  sub: SubmissionRow; t: VersionRow; wf: Workflow; completedOn: string; result: 'pass' | 'fail'; answers: Record<string, string | boolean>;
  office?: { name: string; at: string };
}): Promise<Buffer> {
  const fields = JSON.parse(o.t.fields) as FieldDef[];
  const pilot = db.prepare('SELECT name FROM pilots WHERE id = ?').get(o.sub.pilot_id) as { name: string };
  const signers = signersOf(db, key, o.sub.id, o.wf);
  const brand = brandFor(db, dataDir);
  return o.t.pdf_sha256
    ? await offthread('fillFormPdf', { original: getFormFile(db, key, o.t.pdf_sha256)!.pdf, template: o.t.name, version: o.t.version, pilot: pilot.name, completedOn: o.completedOn, result: o.result, fields, data: o.answers, signers, brand, office: o.office })
    : await offthread('renderFormPdf', { template: o.t.name, pilot: pilot.name, completedOn: o.completedOn, result: o.result, fields: fields.filter((f) => f.type !== 'signature'), data: o.answers, signers, brand, office: o.office });
}

export interface OfficeForm { sub: SubmissionRow & { sent_document_id: number | null; office: string | null }; t: VersionRow; wf: Workflow; fields: FieldDef[]; office: FieldDef[] }
/** The form a pending record was filed from, when its template has office boxes. */
export function officeForm(db: DB, recordId: number): OfficeForm | null {
  const r = db.prepare('SELECT form_submission_id FROM records WHERE id = ?').get(recordId) as { form_submission_id: number | null } | undefined;
  if (!r?.form_submission_id) return null;
  const sub = db.prepare('SELECT * FROM form_submissions WHERE id = ?').get(r.form_submission_id) as OfficeForm['sub'] | undefined;
  if (!sub) return null;
  const t = db.prepare('SELECT * FROM form_template_versions WHERE template_id = ? AND version = ?').get(sub.template_id, sub.template_version) as VersionRow | undefined;
  if (!t) return null;
  const fields = JSON.parse(t.fields) as FieldDef[];
  const office = fields.filter((f) => isOffice(f) && f.type !== 'signature' && !f.copyOf && !f.partOf);
  return office.length ? { sub, t, wf: workflowOf(t.workflow), fields, office } : null;
}
/** Whether a template version has office boxes (the form then waits in the approval queue for them). */
export const hasOfficeBoxes = (fields: FieldDef[]) => fields.some((f) => isOffice(f) && f.type !== 'signature' && !f.copyOf && !f.partOf);

/** What the approver finds filled in for them: the date of approval, their name or initials. A date box with no
 *  setting takes today's date too, and a box called "initials" their initials: that is what these boxes are for. */
export function officePrefill(fields: FieldDef[], approver: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    if (f.bind === 'approver.name') out[f.key] = approver;
    else if (f.bind === 'approver.initials' || (!f.bind && f.type === 'text' && (f.format === 'initials' || /\binitials?\b/i.test(f.label)))) out[f.key] = initialsOf(approver);
    else if (f.type === 'date' && (f.bind === 'today' || !f.bind)) out[f.key] = today();
  }
  return out;
}

/** Checks the office answers against the boxes' rules (the same rules as on the tablet). Throws with every problem. */
export function checkOffice(fields: FieldDef[], values: Record<string, unknown>): Record<string, string | boolean> {
  const v = validateFormData(fields, values, { today: today() });
  if (v.problems.length) throw Object.assign(new Error(`Office use: ${v.problems.join('; ')}`), { statusCode: 400 });
  return v.data;
}
