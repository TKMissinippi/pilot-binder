// Records: one per completion. A new record is 'pending' until a second person approves it.
// Approving supersedes the previous approved record (kept forever as history), so the binder
// shows the initial record and every recurrent after it.
import { itemParams } from './validityRules.js';
import { singlePilotTags } from './tags.js';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { computeExpiry, RuleError, type LicenceType, type RuleKind } from '../rules/engine.js';
import { getSettings } from './settings.js';
import { today } from '../rules/dates.js';
import { getPilot, getProfile } from './pilots.js';

export class RecordError extends Error { statusCode = 400; }

/** An offboarded pilot's binder is frozen for audits: nothing new goes in until they are reinstated. */
export function assertActivePilot(db: DB, pilotId: number) {
  const p = db.prepare('SELECT status FROM pilots WHERE id = ?').get(pilotId) as { status: string } | undefined;
  if (p?.status === 'offboarded') throw new RecordError('This pilot is offboarded, so the binder is read-only. Reinstate them first.');
}

export interface NewRecord {
  pilotId: number; itemId: number; completedOn?: string | null; documentExpiry?: string | null;
  documentId?: number | null; note?: string | null; formSubmissionId?: number | null;
  overrideExpiry?: string | null; overrideReason?: string | null;
  replacesId?: number | null;   // a correction: the approved record it replaces, which is not its own "previous expiry"
  backfill?: boolean;           // an older record filed late: it renews the record before it in time, not the latest
}

/** The expiry a record would get. A completion date in the future is refused unless this is only a what-if
 *  (o.whatIf: the office form's live preview, which says so beside the date itself). */
export function previewExpiry(db: DB, key: Buffer, r: NewRecord, o: { whatIf?: boolean } = {}) {
  const item = db.prepare('SELECT rule, months, strict FROM training_items WHERE id = ?').get(r.itemId) as { rule: RuleKind; months: number | null; strict: number } | undefined;
  if (!item) throw new RecordError('Unknown training item.');
  // A slip of the year would quietly add years of currency: the same rule as an approver correcting a date.
  if (!o.whatIf && r.completedOn && r.completedOn > today()) throw new RecordError('The completed date cannot be in the future. Check the year.');
  const pilot = getPilot(db, r.pilotId);
  if (!pilot) throw new RecordError('Unknown pilot.');
  const prof = getProfile(key, pilot);
  // The renewal window counts from the record this one renews. A correction renews whatever came before the
  // record it corrects, never the record itself.
  const prev = (r.replacesId
    ? db.prepare(`SELECT expires_on FROM records WHERE pilot_id = ? AND item_id = ? AND status IN ('approved','superseded') AND id < ? ORDER BY id DESC LIMIT 1`).get(r.pilotId, r.itemId, r.replacesId)
    : r.backfill
    ? db.prepare(`SELECT expires_on FROM records WHERE pilot_id = ? AND item_id = ? AND status IN ('approved','superseded') AND completed_on < ? ORDER BY completed_on DESC LIMIT 1`).get(r.pilotId, r.itemId, r.completedOn ?? '')
    : db.prepare(`SELECT expires_on FROM records WHERE pilot_id = ? AND item_id = ? AND status = 'approved' ORDER BY COALESCE(expires_on,'9999') DESC LIMIT 1`).get(r.pilotId, r.itemId)
  ) as { expires_on: string | null } | undefined;
  // Set by hand on the pilot, or from a tag such as C208B Captain.
  const fromTags = singlePilotTags(db, r.pilotId);
  const spp = !!pilot.single_pilot_pax || fromTags.length > 0;
  try {
    const out = computeExpiry({
      item: { rule: item.rule, months: item.months, strict: !!item.strict, params: item.rule === 'recurrent' ? itemParams(db, r.itemId) : null },
      pilot: { dob: prof.dob ?? null, licenceType: pilot.licence_type as LicenceType, singlePilotPax: spp },
      completedOn: r.completedOn ?? null, documentExpiry: r.documentExpiry ?? null, previousExpiry: prev?.expires_on ?? null,
      settings: { renewalWindowDays: getSettings(db).renewalWindowDays },
    });
    if (item.rule === 'medical' && spp) out.steps.splice(1, 0, `Flies single-pilot with passengers${fromTags.length ? ` (${fromTags.join(', ')})` : ' (set on the pilot)'}.`);
    return out;
  } catch (e) {
    if (e instanceof RuleError) throw new RecordError(e.message);
    throw e;
  }
}

export function createRecord(db: DB, key: Buffer, r: NewRecord, enteredBy: number) {
  assertActivePilot(db, r.pilotId);
  const calc = previewExpiry(db, key, r);
  let expires = calc.expiresOn;
  const steps = [...calc.steps];
  if (r.overrideExpiry) {
    if (!r.overrideReason?.trim()) throw new RecordError('An override needs a reason.');
    steps.push(`Overridden to ${r.overrideExpiry}: ${r.overrideReason.trim()}`);
    expires = r.overrideExpiry;
  }
  const prev = db.prepare(`SELECT MAX(version) v FROM records WHERE pilot_id = ? AND item_id = ?`).get(r.pilotId, r.itemId) as { v: number | null };
  const info = db.prepare(`INSERT INTO records (pilot_id, item_id, completed_on, expires_on, explanation, status, version, document_id, form_submission_id, note, override_reason, entered_by, created_at, replaces_id)
    VALUES (?,?,?,?,?,'pending',?,?,?,?,?,?,?,?)`).run(r.pilotId, r.itemId, r.completedOn ?? null, expires, steps.join('\n'), (prev.v ?? 0) + 1,
      r.documentId ?? null, r.formSubmissionId ?? null, r.note ?? null, r.overrideReason ?? null, enteredBy, nowIso(), r.replacesId ?? null);
  return { id: Number(info.lastInsertRowid), expiresOn: expires, steps };
}

/** o.ownEntry: the caller has checked that this person's access is set to approve its own entries (Access levels).
 *  A record approved without a second person is marked on the record in self_approved, a bit each: SELF_ENTERED
 *  (entered and approved by the same person), SELF_ABOUT (approved by the pilot it is about, which only admin
 *  access can be set to allow). The mark is never changed afterwards. */
export const SELF_ENTERED = 1, SELF_ABOUT = 2;
export function decideRecord(db: DB, recordId: number, deciderId: number, approve: boolean, note?: string, o: { imported?: boolean; ownEntry?: boolean } = {}) {
  const rec = db.prepare('SELECT * FROM records WHERE id = ?').get(recordId) as any;
  if (!rec) throw new RecordError('Unknown record.');
  if (rec.status !== 'pending') throw new RecordError('This record has already been decided.');
  // Spreadsheet history is the one exception: the admin reviewed it in the import preview, and the import is audited.
  if (rec.entered_by === deciderId && !o.imported && !o.ownEntry) throw new RecordError('You cannot approve a record you entered.');
  if (!approve && !note?.trim()) throw new RecordError('Say why it is being sent back.');
  const now = nowIso();
  let status = approve ? 'approved' : 'rejected';
  if (approve) {
    // A correction replaces the record it corrects. Otherwise the approved record becomes history only if this
    // one is at least as recent: approving an old certificate late never pushes out a newer one.
    // (A correction whose record is no longer the current one, because a renewal was approved while it waited,
    // is treated like any other late approval: it never pushes out the newer record.)
    const replacesCurrent = !!rec.replaces_id && !!db.prepare("SELECT 1 FROM records WHERE id = ? AND status = 'approved'").get(rec.replaces_id);
    const newer = replacesCurrent ? undefined : db.prepare(`SELECT 1 FROM records WHERE pilot_id = ? AND item_id = ? AND status = 'approved' AND COALESCE(completed_on, '') > COALESCE(?, '')`).get(rec.pilot_id, rec.item_id, rec.completed_on);
    if (newer) { status = 'superseded'; note = [note, 'Filed as history: a more recent record is already on file.'].filter(Boolean).join(' '); }
    else db.prepare(`UPDATE records SET status = 'superseded' WHERE pilot_id = ? AND item_id = ? AND status = 'approved'`).run(rec.pilot_id, rec.item_id);
  }
  const aboutSelf = !!db.prepare('SELECT 1 FROM pilots WHERE id = ? AND user_id = ?').get(rec.pilot_id, deciderId);
  const self = (o.ownEntry && rec.entered_by === deciderId ? SELF_ENTERED : 0) | (aboutSelf && !o.imported ? SELF_ABOUT : 0);
  if (approve && self) db.prepare('UPDATE records SET self_approved = ? WHERE id = ?').run(self, recordId);
  db.prepare(`UPDATE records SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`)
    .run(status, deciderId, now, note ?? null, recordId);
  if (rec.form_submission_id) db.prepare('UPDATE form_submissions SET status = ? WHERE id = ?').run(approve ? 'approved' : 'rejected', rec.form_submission_id);
  return { ...rec, status };
}

/** The approver fixes a pending record's date to the one on the document (read by OCR or by eye) and approves it,
 *  instead of sending it back for the pilot to send again. The expiry is worked out again from the new date, the
 *  record's explanation says what changed and who changed it, and the caller audits both dates. */
export function fixPendingDates(db: DB, key: Buffer, recordId: number, fix: { completedOn?: string | null; documentExpiry?: string | null }, byName: string) {
  const rec = db.prepare('SELECT * FROM records WHERE id = ?').get(recordId) as any;
  if (!rec) throw new RecordError('Unknown record.');
  if (rec.status !== 'pending') throw new RecordError('This record has already been decided.');
  if (rec.override_reason) throw new RecordError('This record has an expiry set by hand. Send it back instead of changing its date.');
  const rule = (db.prepare('SELECT rule FROM training_items WHERE id = ?').get(rec.item_id) as { rule: RuleKind }).rule;
  const completedOn = fix.completedOn !== undefined ? fix.completedOn : rec.completed_on;
  const documentExpiry = fix.documentExpiry !== undefined ? fix.documentExpiry : rule === 'document' ? rec.expires_on : null;
  const calc = previewExpiry(db, key, { pilotId: rec.pilot_id, itemId: rec.item_id, completedOn, documentExpiry, replacesId: rec.replaces_id });
  const changed: string[] = [];
  if (completedOn !== rec.completed_on) changed.push(`completed date ${rec.completed_on ?? 'blank'} → ${completedOn ?? 'blank'}`);
  if (rule === 'document' && documentExpiry !== rec.expires_on) changed.push(`printed expiry ${rec.expires_on ?? 'blank'} → ${documentExpiry ?? 'blank'}`);
  if (!changed.length) return { changed, before: { completedOn: rec.completed_on, expiresOn: rec.expires_on }, expiresOn: rec.expires_on };
  const steps = [...calc.steps, `Date corrected from the document by ${byName} when approving: ${changed.join('; ')}.`];
  db.prepare('UPDATE records SET completed_on = ?, expires_on = ?, explanation = ? WHERE id = ?').run(completedOn ?? null, calc.expiresOn, steps.join('\n'), recordId);
  return { changed, before: { completedOn: rec.completed_on, expiresOn: rec.expires_on }, expiresOn: calc.expiresOn };
}

/** The expiry a pending record would get now, by the rules as they are today (a validity rule, the item's length,
 *  the pilot's tags or an earlier record may have changed since it was sent). null: set by hand, or it cannot be
 *  worked out now (the stored date then stands). */
export function expiryNow(db: DB, key: Buffer, rec: { pilot_id: number; item_id: number; completed_on: string | null; expires_on: string | null; replaces_id: number | null; override_reason: string | null; status: string }) {
  if (rec.status !== 'pending' || rec.override_reason) return null;
  const rule = (db.prepare('SELECT rule FROM training_items WHERE id = ?').get(rec.item_id) as { rule: RuleKind } | undefined)?.rule;
  if (!rule) return null;
  try {
    return previewExpiry(db, key, { pilotId: rec.pilot_id, itemId: rec.item_id, completedOn: rec.completed_on, documentExpiry: rule === 'document' ? rec.expires_on : null, replacesId: rec.replaces_id });
  } catch { return null; }
}

/** Before approving: a pending record whose expiry would now be different gets the date the rules give today, with
 *  a line in its explanation. Without this, a record sent before a validity rule changed would be approved with the
 *  old rule's date. Returns what changed, or null. */
export function refreshPendingExpiry(db: DB, key: Buffer, recordId: number): { from: string | null; to: string | null } | null {
  const rec = db.prepare('SELECT * FROM records WHERE id = ?').get(recordId) as any;
  if (!rec) return null;
  const now = expiryNow(db, key, rec);
  if (!now || now.expiresOn === rec.expires_on) return null;
  const steps = [...now.steps, `Worked out again when approved: the rules changed after it was sent (it showed ${rec.expires_on ?? 'no expiry'}).`];
  db.prepare('UPDATE records SET expires_on = ?, explanation = ? WHERE id = ?').run(now.expiresOn, steps.join('\n'), recordId);
  return { from: rec.expires_on, to: now.expiresOn };
}

/** An approved record is never edited. A correction is a new pending record that replaces it once approved. */
export function correctRecord(db: DB, key: Buffer, recordId: number, patch: Partial<NewRecord>, enteredBy: number) {
  const rec = db.prepare('SELECT * FROM records WHERE id = ?').get(recordId) as any;
  if (!rec) throw new RecordError('Unknown record.');
  const created = createRecord(db, key, {
    pilotId: rec.pilot_id, itemId: rec.item_id, completedOn: patch.completedOn ?? rec.completed_on,
    documentExpiry: patch.documentExpiry ?? (rec.expires_on ?? null), documentId: patch.documentId ?? rec.document_id,
    note: patch.note ?? `Correction of version ${rec.version}`, overrideExpiry: patch.overrideExpiry, overrideReason: patch.overrideReason,
    replacesId: recordId,
  }, enteredBy);
  return created;
}

/** After a validity rule changes, with "queue recalculated dates" ticked: each pilot's current approved record of
 *  an item using the rule is worked out again, and a different date is queued as a correction for someone else to
 *  approve. Approved records are never changed in place. */
export function recalcRule(db: DB, key: Buffer, ruleId: number, reason: string, enteredBy: number): number {
  const recs = db.prepare(`SELECT r.* FROM records r JOIN training_items i ON i.id = r.item_id JOIN pilots p ON p.id = r.pilot_id
    WHERE i.validity_rule_id = ? AND r.status = 'approved' AND p.status = 'active'
      AND r.id = (SELECT x.id FROM records x WHERE x.pilot_id = r.pilot_id AND x.item_id = r.item_id AND x.status = 'approved' ORDER BY COALESCE(x.expires_on, '9999') DESC, x.id DESC LIMIT 1)`).all(ruleId) as any[];
  let n = 0;
  for (const m of recs) {
    if (!m.completed_on || m.override_reason) continue; // a date set by hand stays
    if (db.prepare(`SELECT 1 FROM records WHERE replaces_id = ? AND status = 'pending'`).get(m.id)) continue;
    let calc;
    try { calc = previewExpiry(db, key, { pilotId: m.pilot_id, itemId: m.item_id, completedOn: m.completed_on, replacesId: m.id }); } catch { continue; }
    if (calc.expiresOn === m.expires_on) continue;
    createRecord(db, key, { pilotId: m.pilot_id, itemId: m.item_id, completedOn: m.completed_on, documentId: m.document_id, note: `Recalculated after ${reason}`, replacesId: m.id }, enteredBy);
    n++;
  }
  return n;
}

/** Date of birth, licence type and single-pilot flying drive the medical rule. After any of them changes, each
 *  approved medical is worked out again; a different date is queued as a correction for someone else to approve. */
export function recalcMedicals(db: DB, key: Buffer, pilotId: number, reason: string, enteredBy: number): number {
  const meds = db.prepare(`SELECT r.* FROM records r JOIN training_items i ON i.id = r.item_id WHERE r.pilot_id = ? AND i.rule = 'medical' AND r.status = 'approved'`).all(pilotId) as any[];
  let n = 0;
  for (const m of meds) {
    if (m.override_reason) continue; // a date set by hand stays, as in recalcRule
    if (db.prepare(`SELECT 1 FROM records WHERE replaces_id = ? AND status = 'pending'`).get(m.id)) continue; // already queued
    // A medical that cannot be worked out now (the date of birth was taken off the profile) keeps its date: it
    // must not stop the change that brought us here, which can be a tag held by many pilots.
    let calc;
    try { calc = previewExpiry(db, key, { pilotId, itemId: m.item_id, completedOn: m.completed_on, replacesId: m.id }); }
    catch (e) { if (e instanceof RecordError) continue; throw e; }
    if (calc.expiresOn === m.expires_on) continue;
    createRecord(db, key, { pilotId, itemId: m.item_id, completedOn: m.completed_on, documentId: m.document_id, note: `Recalculated after ${reason} changed`, replacesId: m.id }, enteredBy);
    n++;
  }
  return n;
}
