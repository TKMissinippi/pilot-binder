import type { DB } from '../db/db.js';

/** A signed check form whose result was "Not passed". It is filed (its PDF is kept and shows in the binder and the
 *  audit pack) but it is not a training record, so it never renews an item or changes an expiry date. */
export interface FailedCheck {
  submissionId: number; template: string; version: number; itemId: number | null; sectionId: number | null;
  completedOn: string | null; documentId: number | null; signedBy: string | null; signedAt: string | null;
}

/** Every failed check for one pilot, newest first. */
export function failedChecksFor(db: DB, pilotId: number): FailedCheck[] {
  const rows = db.prepare(`SELECT s.id, s.data, s.document_id, s.signature_name, s.signed_at, v.name AS template, s.template_version AS version, d.section_id
    FROM form_submissions s JOIN form_template_versions v ON v.template_id = s.template_id AND v.version = s.template_version
    LEFT JOIN documents d ON d.id = s.document_id
    WHERE s.pilot_id = ? AND s.step IS NULL AND s.record_id IS NULL AND s.document_id IS NOT NULL ORDER BY s.id DESC`).all(pilotId) as any[];
  // By the form's own result, not its status: a passed check whose record was sent back is "rejected" too.
  return rows.filter((r) => { try { return JSON.parse(r.data).result === 'fail'; } catch { return false; } }).map((r) => {
    let data: Record<string, any> = {};
    try { data = JSON.parse(r.data); } catch { /* keep the row: it is still a signed form */ }
    const itemId = typeof data.itemId === 'number' ? data.itemId : null;
    return {
      submissionId: r.id, template: r.template, version: r.version, itemId, sectionId: r.section_id ?? null,
      completedOn: typeof data.completedOn === 'string' ? data.completedOn : null, documentId: r.document_id ?? null,
      signedBy: r.signature_name ?? null, signedAt: r.signed_at ?? null,
    };
  }).sort((a, b) => (b.completedOn ?? '').localeCompare(a.completedOn ?? '') || b.submissionId - a.submissionId);
}
