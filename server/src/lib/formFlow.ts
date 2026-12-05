// Sign-off steps for check forms. A form's workflow lists its steps in order and, for each, who may fill and sign it
// (roles, tags, specific people), and who may see the form once it is complete. Each step is signed by one person;
// a step's signature box can also be signed in person by the candidate on the same tablet. When the last step is
// signed the form is final: the flattened PDF is filed and, on a pass, the record is entered with the expiry worked
// out by the item's rules. On a form with more than one step, the last signature is the second person's check, so it
// counts as the record's approval when that person may approve records for the pilot and item.
import { z } from 'zod';
import type { DB } from '../db/db.js';
import type { Actor, Policy } from '../security/permissions.js';
import { pilotEffectiveTags } from './tags.js';
import type { FieldDef } from './forms.js';

const SIGN_ROLES = ['admin', 'chief_pilot', 'training_captain'] as const;
const VIEW_ROLES = ['admin', 'chief_pilot', 'training_captain', 'auditor'] as const;
const ids = z.array(z.number().int().positive()).max(100).default([]);
export const SignWho = z.object({ roles: z.array(z.enum(SIGN_ROLES)).max(3).default([]), tags: ids, users: ids });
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
  steps: [{ name: 'Examiner', who: { roles: ['admin', 'chief_pilot', 'training_captain'], tags: [], users: [] } }],
  view: { roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'], tags: [], users: [] },
  rules: { notAboutSelf: true, differentPeople: true },
};
/** A new form: examiners sign; completed forms are seen by Admin and Training Captains, as agreed. */
export const defaultWorkflow = (): Workflow => ({
  steps: [{ name: 'Examiner', who: { roles: ['admin', 'chief_pilot', 'training_captain'], tags: [], users: [] } }],
  view: { roles: ['admin', 'training_captain'], tags: [], users: [] },
  rules: { notAboutSelf: true, differentPeople: true },
});
export const workflowOf = (json: string | null | undefined): Workflow & { legacy?: true } => (json ? Workflow.parse(JSON.parse(json)) : LEGACY);
export const stepOf = (f: FieldDef) => f.step ?? 0;

/** Problems with a workflow against the form's fields, in words for the admin. */
export function checkWorkflow(db: DB, wf: Workflow, fields: FieldDef[]): string[] {
  const out: string[] = [];
  wf.steps.forEach((s, i) => {
    if (!s.who.roles.length && !s.who.tags.length && !s.who.users.length) out.push(`Step ${i + 1} (${s.name}): choose who signs it.`);
  });
  for (const f of fields) if (stepOf(f) >= wf.steps.length) out.push(`${f.label}: it belongs to step ${stepOf(f) + 1}, which does not exist.`);
  const allTags = [...wf.steps.flatMap((s) => s.who.tags), ...wf.view.tags];
  for (const t of new Set(allTags)) if (!db.prepare('SELECT 1 FROM tags WHERE id = ?').get(t)) out.push(`A tag chosen for this form no longer exists (id ${t}).`);
  const allUsers = [...wf.steps.flatMap((s) => s.who.users), ...wf.view.users];
  for (const u of new Set(allUsers)) {
    const r = db.prepare('SELECT role, status FROM users WHERE id = ?').get(u) as { role: string; status: string } | undefined;
    if (!r || r.status === 'disabled') out.push(`A person chosen for this form no longer has an account (id ${u}).`);
    else if (r.role === 'pilot') out.push('Pilots cannot be chosen to sign or view forms; the candidate signs in person on the examiner\'s tablet.');
  }
  return [...new Set(out)];
}

/** Whether this person is one of the people a step (or the view list) names. */
export function whoMatches(db: DB, a: Actor, who: Who): boolean {
  if ((who.roles as string[]).includes(a.role)) return true;
  if (who.users.includes(a.id)) return true;
  if (who.tags.length && a.pilotId != null) {
    const held = pilotEffectiveTags(db, a.pilotId);
    if (who.tags.some((t) => held.has(t))) return true;
  }
  return false;
}

export interface SubmissionRow {
  id: number; template_id: number; template_version: number; pilot_id: number; data: string; status: string; step: number | null;
  sent_back: string | null; document_id: number | null; record_id: number | null; created_by: number; created_at: string;
}
export interface SignatureRow { id: number; submission_id: number; step: number; candidate: number; user_id: number | null; name: string; role: string | null; signed_at: string; png_enc: string; data_sha256: string; withdrawn_at: string | null }

export const liveSignatures = (db: DB, submissionId: number) =>
  db.prepare('SELECT * FROM form_signatures WHERE submission_id = ? AND withdrawn_at IS NULL ORDER BY step, candidate').all(submissionId) as SignatureRow[];

/** Why this person may not sign this step now, or null if they may. Server-side: hiding a button is not the protection. */
export function whyNotSign(db: DB, policy: Policy, a: Actor, wf: Workflow, sub: { id?: number; pilot_id: number }, step: number): string | null {
  if (a.role === 'pilot' || a.role === 'auditor') return 'Only staff sign check forms here.';
  const s = wf.steps[step];
  if (!s) return 'This form has no such step.';
  if (!whoMatches(db, a, s.who)) return `Step ${step + 1} (${s.name}) is signed by someone else.`;
  // A training captain still signs only for pilots and items of their own fleet, as everywhere else.
  if (!policy.can(a, 'form.sign', { pilotId: sub.pilot_id })) return 'You do not sign forms for this pilot.';
  if (wf.rules.notAboutSelf && a.pilotId === sub.pilot_id) return 'You cannot sign a form about yourself.';
  if (wf.rules.differentPeople && sub.id != null) {
    const mine = liveSignatures(db, sub.id).find((x) => !x.candidate && x.user_id === a.id && x.step !== step);
    if (mine) return `You signed step ${mine.step + 1} of this form, so someone else signs this one.`;
  }
  return null;
}

/** Whether this person may see a completed form (and the PDF filed from it). Admins always can. */
export function mayView(db: DB, a: Actor, wf: Workflow & { legacy?: true }): boolean {
  if (a.role === 'admin' || wf.legacy) return true;
  return whoMatches(db, a, wf.view);
}

/** The workflow of the form a document was filed from, if it was filed from a form. */
export function formOfDocument(db: DB, documentId: number) {
  const r = db.prepare(`SELECT v.workflow FROM form_submissions s JOIN form_template_versions v ON v.template_id = s.template_id AND v.version = s.template_version
    WHERE s.document_id = ?`).get(documentId) as { workflow: string | null } | undefined;
  return r ? workflowOf(r.workflow) : null;
}
/** Whether this person may open a document, as far as the form it came from is concerned (the binder's own rules apply too). */
export function formAllowsDocument(db: DB, a: Actor, documentId: number | null | undefined): boolean {
  if (documentId == null) return true;
  const wf = formOfDocument(db, documentId);
  return !wf || mayView(db, a, wf);
}
/** As formAllowsDocument, and also for someone who may approve the pending record the document is attached to:
 *  an approver always sees what they approve. */
export function mayOpenDocument(db: DB, policy: Policy, a: Actor, documentId: number | null | undefined): boolean {
  if (formAllowsDocument(db, a, documentId)) return true;
  const r = db.prepare("SELECT pilot_id, item_id, entered_by FROM records WHERE document_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").get(documentId) as { pilot_id: number; item_id: number; entered_by: number } | undefined;
  return !!r && policy.can(a, 'record.approve', { pilotId: r.pilot_id, itemId: r.item_id, record: { entered_by: r.entered_by, pilot_id: r.pilot_id } });
}
