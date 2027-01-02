// Sign-off steps for check forms. A form's workflow lists its steps in order and, for each, who may fill and sign it
// (roles, tags, specific people), and who may see the form once it is complete. Each step is signed by one person;
// a step's signature box can also be signed in person by the candidate on the same tablet. When the last step is
// signed the form is final: the flattened PDF is filed and, on a pass, the record is entered with the expiry worked
// out by the item's rules. On a form with more than one step, the last signature is the second person's check, so it
// counts as the record's approval when that person may approve records for the pilot and item.
import { z } from 'zod';
import type { DB } from '../db/db.js';
import { hatFor, type Actor, type Checks, type Policy } from '../security/permissions.js';
import { pilotEffectiveTags } from './tags.js';
import type { FieldDef } from './forms.js';
import { isOffice } from './formRules.js';

const SIGN_ROLES = ['admin', 'chief_pilot', 'training_captain'] as const;
const VIEW_ROLES = ['admin', 'chief_pilot', 'training_captain', 'auditor'] as const;
const ids = z.array(z.number().int().positive()).max(100).default([]);
// candidate: the pilot the form is about, from their own app. outside: someone without an account, invited for the form.
export const SignWho = z.object({ roles: z.array(z.enum(SIGN_ROLES)).max(3).default([]), tags: ids, users: ids, candidate: z.boolean().default(false), outside: z.boolean().default(false) });
export const ViewWho = z.object({ roles: z.array(z.enum(VIEW_ROLES)).max(4).default([]), tags: ids, users: ids });
export const Workflow = z.object({
  steps: z.array(z.object({ name: z.string().trim().min(1).max(60), who: SignWho })).min(1).max(5),
  view: ViewWho,
  rules: z.object({ notAboutSelf: z.boolean().default(true), differentPeople: z.boolean().default(true) }).default({ notAboutSelf: true, differentPeople: true }),
});
export type Workflow = z.infer<typeof Workflow>;
export type Who = z.infer<typeof SignWho> | z.infer<typeof ViewWho>;

/** Forms made before sign-off steps existed: one step by any examiner, and seen by whoever sees the binder's documents. */
export const LEGACY: Workflow & { legacy: true } = {
  legacy: true,
  steps: [{ name: 'Examiner', who: { roles: ['admin', 'chief_pilot', 'training_captain'], tags: [], users: [], candidate: false, outside: false } }],
  view: { roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'], tags: [], users: [] },
  rules: { notAboutSelf: true, differentPeople: true },
};
/** A new form: examiners sign; completed forms are seen by Admin and Training Captains, as agreed. */
export const defaultWorkflow = (): Workflow => ({
  steps: [{ name: 'Examiner', who: { roles: ['admin', 'chief_pilot', 'training_captain'], tags: [], users: [], candidate: false, outside: false } }],
  view: { roles: ['admin', 'training_captain'], tags: [], users: [] },
  rules: { notAboutSelf: true, differentPeople: true },
});
export const workflowOf = (json: string | null | undefined): Workflow & { legacy?: true } => (json ? Workflow.parse(JSON.parse(json)) : LEGACY);
export const stepOf = (f: FieldDef) => f.step ?? 0;

/** Problems with a workflow against the form's fields, in words for the admin. */
export function checkWorkflow(db: DB, wf: Workflow, fields: FieldDef[]): string[] {
  const out: string[] = [];
  wf.steps.forEach((s, i) => {
    const staff = s.who.roles.length + s.who.tags.length + s.who.users.length > 0;
    if (!staff && !s.who.candidate && !s.who.outside) out.push(`Step ${i + 1} (${s.name}): choose who signs it.`);
    if (s.who.outside && (staff || s.who.candidate)) out.push(`Step ${i + 1} (${s.name}): an outside person's step is theirs alone.`);
    if (i === 0 && !staff) out.push('Step 1 is started by staff (an examiner): choose a role, tag or person for it.');
  });
  for (const f of fields) if (!isOffice(f) && stepOf(f) >= wf.steps.length) out.push(`${f.label}: it belongs to step ${stepOf(f) + 1}, which does not exist.`);
  const allTags = [...wf.steps.flatMap((s) => s.who.tags), ...wf.view.tags];
  for (const t of new Set(allTags)) if (!db.prepare('SELECT 1 FROM tags WHERE id = ?').get(t)) out.push(`A tag chosen for this form no longer exists (id ${t}).`);
  const allUsers = [...wf.steps.flatMap((s) => s.who.users), ...wf.view.users];
  for (const u of new Set(allUsers)) {
    const r = db.prepare('SELECT role, status FROM users WHERE id = ?').get(u) as { role: string; status: string } | undefined;
    if (!r || r.status === 'disabled') out.push(`A person chosen for this form no longer has an account (id ${u}).`);
    else if (r.role === 'pilot') out.push('Pilots cannot be chosen to sign or view forms; choose "The candidate" for a step the pilot signs in their own app.');
  }
  return [...new Set(out)];
}

/** Whether this person is one of the people a step (or the view list) names. */
export function whoMatches(db: DB, a: Actor, who: Who, tagsOf = (pilotId: number) => pilotEffectiveTags(db, pilotId)): boolean {
  if (a.roles.some((r) => (who.roles as string[]).includes(r))) return true;
  if (who.users.includes(a.id)) return true;
  if (who.tags.length && a.pilotId != null) {
    const held = tagsOf(a.pilotId);
    if (who.tags.some((t) => held.has(t))) return true;
  }
  return false;
}

export interface SubmissionRow {
  id: number; template_id: number; template_version: number; pilot_id: number; data: string; status: string; step: number | null;
  sent_back: string | null; document_id: number | null; record_id: number | null; created_by: number; created_at: string;
}
export interface SignatureRow { id: number; submission_id: number; step: number; candidate: number; user_id: number | null; name: string; role: string | null; signed_at: string; png_enc: string; data_sha256: string; withdrawn_at: string | null; witness_id: number | null; invite_id: number | null; email: string | null }

export const liveSignatures = (db: DB, submissionId: number) =>
  db.prepare('SELECT * FROM form_signatures WHERE submission_id = ? AND withdrawn_at IS NULL ORDER BY step, candidate').all(submissionId) as SignatureRow[];

/** The binder item a started form renews, from its saved answers (null when it renews none). */
const formItemOf = (data: string | undefined): number | null => {
  if (!data) return null;
  try { const v = (JSON.parse(data) as { itemId?: unknown }).itemId; return typeof v === 'number' ? v : null; } catch { return null; }
};

/** Why this person may not sign this step now, or null if they may. Server-side: hiding a button is not the protection. */
export function whyNotSign(db: DB, policy: Policy, a: Actor, wf: Workflow, sub: { id?: number; pilot_id: number; data?: string }, step: number): string | null {
  const s = wf.steps[step];
  if (!s) return 'This form has no such step.';
  // The candidate's own step, from the pilot app: only the pilot the form is about.
  // (A training captain who is the candidate signs it the same way: on their own binder they are its pilot.)
  if (hatFor(a, sub.pilot_id) === 'pilot') return s.who.candidate && a.pilotId === sub.pilot_id ? null : 'This step is signed by someone else.';
  if (a.role === 'auditor') return 'Only staff sign check forms here.';
  if (s.who.outside) return `Step ${step + 1} (${s.name}) is signed by an outside person: invite them, or have them sign here in person.`;
  if (!whoMatches(db, a, s.who)) return `Step ${step + 1} (${s.name}) is signed by ${s.who.candidate ? 'the pilot, in their app' : 'someone else'}.`;
  // A training captain still signs only for pilots and items of their own fleet, as everywhere else.
  if (!policy.can(a, 'form.sign', { pilotId: sub.pilot_id })) return 'You do not sign forms for this pilot.';
  const itemId = formItemOf(sub.data);
  if (itemId != null && !policy.can(a, 'form.sign', { pilotId: sub.pilot_id, itemId })) return 'You do not sign forms for this item.';
  if (wf.rules.notAboutSelf && a.pilotId === sub.pilot_id) return 'You cannot sign a form about yourself.';
  if (wf.rules.differentPeople && sub.id != null) {
    const mine = liveSignatures(db, sub.id).find((x) => !x.candidate && x.user_id === a.id && x.step !== step);
    if (mine) return `You signed step ${mine.step + 1} of this form, so someone else signs this one.`;
  }
  return null;
}

/** Whether this person may see a completed form (and the PDF filed from it). Admins always can. */
export function mayView(db: DB, a: Actor, wf: Workflow & { legacy?: true }, tagsOf?: (pilotId: number) => Set<number>): boolean {
  if (a.role === 'admin' || wf.legacy) return true;
  return whoMatches(db, a, wf.view, tagsOf);
}

/** The workflow of the form a document was filed from, if it was filed from a form. */
export function formOfDocument(db: DB, documentId: number) {
  const r = db.prepare(`SELECT v.workflow FROM form_submissions s JOIN form_template_versions v ON v.template_id = s.template_id AND v.version = s.template_version
    WHERE s.document_id = ? OR s.sent_document_id = ?`).get(documentId, documentId) as { workflow: string | null } | undefined;
  return r ? workflowOf(r.workflow) : null;
}

/** What the check below looks up about a document. */
interface DocumentFacts {
  document(id: number): { pilot_id: number; uploaded_by: number | null } | undefined;
  /** Every record it is attached to, oldest first. */
  records(id: number): { pilot_id: number; item_id: number; entered_by: number; status: string }[];
  workflow(id: number): (Workflow & { legacy?: true }) | null;
  tagsOf(pilotId: number): Set<number>;
}
const liveDocument = (db: DB): DocumentFacts => ({
  document: (id) => db.prepare('SELECT pilot_id, uploaded_by FROM documents WHERE id = ?').get(id) as ReturnType<DocumentFacts['document']>,
  records: (id) => db.prepare('SELECT pilot_id, item_id, entered_by, status FROM records WHERE document_id = ? ORDER BY id').all(id) as ReturnType<DocumentFacts['records']>,
  workflow: (id) => formOfDocument(db, id),
  tagsOf: (pilotId) => pilotEffectiveTags(db, pilotId),
});
/** The same facts for many documents, in three reads. */
function gatherDocuments(db: DB, ids: number[]): DocumentFacts {
  const list = JSON.stringify(ids);
  const IN = 'IN (SELECT value FROM json_each(?))';
  const docs = new Map((db.prepare(`SELECT id, pilot_id, uploaded_by FROM documents WHERE id ${IN}`).all(list) as { id: number; pilot_id: number; uploaded_by: number | null }[]).map((d) => [d.id, d]));
  const records = new Map<number, ReturnType<DocumentFacts['records']>>();
  for (const r of db.prepare(`SELECT document_id, pilot_id, item_id, entered_by, status FROM records WHERE document_id ${IN} ORDER BY id`).all(list) as ({ document_id: number } & ReturnType<DocumentFacts['records']>[number])[])
    (records.get(r.document_id) ?? records.set(r.document_id, []).get(r.document_id)!).push(r);
  const forms = new Map<number, (string | null)[]>();
  const from = (col: 'document_id' | 'sent_document_id') => db.prepare(`SELECT s.${col} AS id, v.workflow FROM form_submissions s JOIN form_template_versions v ON v.template_id = s.template_id AND v.version = s.template_version
    WHERE s.${col} ${IN}`).all(list) as { id: number; workflow: string | null }[];
  for (const r of [...from('document_id'), ...from('sent_document_id')]) forms.set(r.id, [...(forms.get(r.id) ?? []), r.workflow]);
  const read = new Map<string | null, ReturnType<typeof workflowOf>>(); // many documents come from a few forms
  const tags = new Map<number, Set<number>>();
  return {
    document: (id) => docs.get(id),
    records: (id) => records.get(id) ?? [],
    workflow: (id) => {
      const w = forms.get(id);
      if (!w) return null;
      if (w.length > 1) return formOfDocument(db, id); // never expected; answered the same way as for one document
      return read.get(w[0]) ?? read.set(w[0], workflowOf(w[0])).get(w[0])!;
    },
    tagsOf: (pilotId) => tags.get(pilotId) ?? tags.set(pilotId, pilotEffectiveTags(db, pilotId)).get(pilotId)!,
  };
}

/** Whether this person may open (or search, or see text read from) a document: the one check every route uses.
 *  The binder's rules apply to every record the document is attached to, and a loose document (no record) is
 *  open to a training captain or pilot only if they uploaded it. Then the form it came from, if any, must allow
 *  it, except that someone who may approve the pending record it is attached to always sees what they approve. */
export function mayOpenDocument(db: DB, policy: Checks, a: Actor, documentId: number | null | undefined, facts = liveDocument(db)): boolean {
  if (documentId == null) return true;
  const d = facts.document(documentId);
  if (!d) return false;
  const records = facts.records(documentId);
  if (!policy.canSeeDocumentOf(a, d.pilot_id, [...new Set(records.map((r) => r.item_id))])) return false;
  if (!records.length && (a.role === 'training_captain' || a.role === 'pilot') && d.uploaded_by !== a.id) return false;
  const wf = facts.workflow(documentId);
  if (!wf || mayView(db, a, wf, facts.tagsOf)) return true;
  const r = records.filter((x) => x.status === 'pending').at(-1);
  return !!r && policy.can(a, 'record.approve', { pilotId: r.pilot_id, itemId: r.item_id, record: { entered_by: r.entered_by, pilot_id: r.pilot_id } });
}
/** mayOpenDocument for a screen with many documents: what it looks up about them is read together. `policy` is the
 *  request's gathered checks (Policy.gather), and the same limit holds: for one request, never kept. */
export function documentOpener(db: DB, policy: Checks, a: Actor, documentIds: Iterable<number | null | undefined>): (documentId: number | null | undefined) => boolean {
  const ids = new Set([...documentIds].filter((id): id is number => id != null));
  const facts = gatherDocuments(db, [...ids]);
  // One that was not in the list is looked up by itself, never taken for a document that does not exist.
  return (id) => mayOpenDocument(db, policy, a, id, id == null || ids.has(id) ? facts : undefined);
}

/** Who may invite the outside person for a step, or have them sign in person: an admin, or someone who signed an
 *  earlier step of this form (they were there). */
export function mayBringOutsider(db: DB, a: Actor, wf: Workflow, sub: { id: number; step: number | null }): boolean {
  if (sub.step == null || !wf.steps[sub.step]?.who.outside) return false;
  if (a.role === 'admin') return true;
  if (a.role === 'pilot' || a.role === 'auditor') return false;
  return liveSignatures(db, sub.id).some((x) => !x.candidate && x.user_id === a.id && x.step < sub.step!);
}
