// The audit log in plain sentences ("Demo Chief Pilot approved Medical certificate for Alex Gauthier"), for the Audit
// log screen and the audit pack. The stored entry is unchanged (it is part of the tamper-evident chain); this only
// reads it. Names are looked up now, so a renamed tag shows its current name.
import type { DB } from '../db/db.js';

export interface AuditRow { id: number; at: string; actor_label: string; action: string; entity: string | null; entity_id: string | null; detail: string | null }

const VERB: Record<string, string> = {
  'auth.signin': 'signed in', 'auth.signin_failed': 'failed to sign in (wrong password or unknown email)', 'auth.signout': 'signed out',
  'auth.locked': 'was locked out after too many wrong passwords', 'auth.lock_expired': 'was unlocked automatically after 15 minutes', 'auth.password_set': 'set a new password', 'auth.password_ok': 'confirmed their password',
  'auth.code_failed': 'entered a wrong two-step code', 'auth.entra_linked': 'linked their Microsoft account', 'auth.reset_requested': 'asked for a password reset link',
  'auth.reset_sent': 'was emailed a password reset link', 'auth.reset_send_failed': 'could not be emailed a password reset link', 'auth.reset_suppressed': 'asked for a reset link (not sent)',
  'record.created': 'added', 'record.submitted': 'sent {s} from the phone', 'record.approved': 'approved', 'record.rejected': 'sent back',
  'record.correction_created': 'entered a correction to', 'record.date_corrected': 'approved with a corrected date', 'record.override': 'set an expiry by hand on',
  'document.uploaded': 'uploaded a document', 'document.viewed': 'opened a document', 'document.searched': 'searched inside documents', 'document.text_retry': 'asked the server to read documents again',
  'pilot.onboarded': 'onboarded', 'pilot.offboarded': 'offboarded', 'pilot.archive_move_failed': 'could not move to the archive the folders of', 'pilot.reinstated': 'reinstated', 'pilot.tags_changed': 'changed the tags of', 'tag.requirements_changed': 'changed what tags require', 'pilot.synced': 'synced the training of',
  'profile.updated': 'changed the personal details of', 'profile.change_approved': 'approved a personal details change for', 'profile.change_declined': 'declined a personal details change for',
  'item.marked_not_applicable': 'marked an item not applicable for', 'item.not_applicable_removed': 'made an item required again for',
  'binder.flipped': 'looked through the binder of', 'auditpack.exported': 'downloaded the audit pack of', 'report.exported': 'downloaded an expiry report', 'backscan.sheets_printed': 'printed separator sheets for',
  'person.deleted': 'permanently deleted the account of', 'person.erased': 'permanently deleted the personal details and files of',
  'person.delete_not_confirmed': 'tried to permanently delete, with the wrong password or code,',
  'user.invited': 'invited', 'user.updated': 'changed the account of', 'user.unlocked': 'unlocked', 'user.password_reset_issued': 'issued a password reset link for',
  'user.two_step_reset': 'reset two-step sign-in for', 'user.sessions_revoked': 'signed {s} out of every device', 'user.admin_created': 'created the admin account',
  'department.created': 'added the department', 'department.renamed': 'renamed the department', 'department.deleted': 'removed the department',
  'department.job_moved': 'moved a job to another department:', 'department.job_added': 'added the job',
  'tag.created': 'created the tag', 'tag.updated': 'changed the tag', 'tag.deleted': 'deleted the tag', 'recover.tag_restored': 'brought back from a backup the tag',
  'training.created': 'created the training item', 'training.updated': 'changed the training item',
  'binder.layout_changed': 'changed the binder layout for every pilot', 'binder.layout_reset': 'put the binder layout back to the Training Master order for every pilot',
  'item_kind.created': 'added the kind of item', 'item_kind.updated': 'changed the kind of item', 'item_kind.deleted': 'deleted the kind of item',
  'validity_rule.created': 'made the validity rule', 'validity_rule.updated': 'changed the validity rule', 'validity_rule.deleted': 'deleted the validity rule',
  'form.signed': 'signed a check form', 'form.office_filled': 'filled in the office boxes of a check form when approving it', 'form.step_signed': 'signed a step of a check form', 'form.failed': 'filed a failed check form', 'form.sent_back': 'sent back a check form', 'form.offline_kit': 'saved check forms on a device to fill in offline', 'form.fillable_pdf': 'downloaded a check form to fill in outside PTR',
  'form.viewed': 'opened a check form', 'form.outside_invited': 'invited an outside person to sign a check form', 'form.outside_invite_not_emailed': 'could not email a signing invitation', 'form.outside_code_sent': 'was emailed a signing code',
  'form.outside_code_wrong': 'entered a wrong signing code', 'form.outside_verified': 'confirmed their signing code',
  'form_template.created': 'created the check form', 'form_template.updated': 'changed the check form', 'form_template.published': 'published the check form',
  'form_template.retired': 'retired the check form', 'form_template.restored': 'restored the check form', 'form_template.deleted': 'deleted the check form',
  'form_template.uploaded': 'uploaded a blank PDF form', 'form_template.pdf_replaced': 'replaced the blank PDF of', 'form_template.permissions_changed': 'changed who can use the check form',
  'settings.updated': 'changed the settings', 'settings.key_copies_confirmed': 'confirmed where the master key copies are kept',
  'reminder.created': 'created a reminder rule', 'reminder.updated': 'changed a reminder rule', 'reminder.disabled': 'turned off a reminder rule',
  'reminders.run': 'sent the day’s reminders', 'reminders.run_now': 'sent today’s reminders now', 'reminders.retry': 'retried reminders that failed to send',
  'import.previewed': 'previewed a spreadsheet import', 'import.applied': 'imported a spreadsheet',
  'backscan.uploaded': 'uploaded a scanned paper binder', 'backscan.filed': 'filed a document from a scanned binder', 'backscan.discarded': 'discarded a scanned binder',
  'backscan.finished': 'finished filing a scanned binder', 'backscan.viewed': 'opened a scanned binder', 'backscan.split_changed': 'changed how a scanned binder is split',
  'backscan.paired': 'confirmed the fronts and backs of a double-sided scan', 'backscan.unpaired': 'reopened the pairing of a double-sided scan', 'backscan.pairing_changed': 'changed the pairing of a double-sided scan',
  'backup.verified': 'checked a backup (it restored correctly)', 'backup.verify_failed': 'found a backup that did not restore', 'backup.failed': 'ran a backup that failed', 'backup.thinned': 'removed extra recent backups to make room on a full disk',
'system.restored': 'restored the whole system from the backup of',
  'update.requested': 'asked for the update to {s}', 'update.cancelled': 'cancelled the update to {s}', 'update.installed': 'installed the update to {s}', 'update.rolledback': 'tried the update to {s}; it did not start, so the previous version was put back', 'update.failed': 'could not install the update to {s}', 'restore.report_done': 'marked done the list of what a restore undid, from the backup of',
    'backup.offsite_failed': 'could not copy the backup off the server', 'backup.binders_exported': 'made a readable copy of every binder', 'recover.compared': 'compared the current data with a backup',
  'storage.reconcile_run': 'checked document storage', 'storage.records_copied': 'copied the records to SharePoint', 'storage.issue_resolved': 'marked a storage issue resolved', 'health.checked': 'ran the server health check',
  'mail.test': 'sent a test email', 'push.subscribed': 'turned on phone notifications', 'push.unsubscribed': 'turned off phone notifications', 'push.test': 'sent a test notification', 'push.sent': 'sent a phone notification',
  'security.malware_blocked': 'tried to upload a file the virus scan blocked', 'security.scan_failed': 'uploaded a file the virus scan could not check',
  'security.master_key_changed': 'changed the master key', 'security.master_key_locked': 'locked the master key file to this server',
  'security.master_key_copied': 'saved a copy of the master key for the vault', 'beta.reset': 'reset the beta demo data',
  'audit.seals_lost': 'signed off that an audit key was lost (earlier entries\' seals can no longer be checked)', 'audit.seals_lost_not_confirmed': 'tried to sign off a lost audit key (password or code not right)',
  'audit.key_restored': 'put the stored audit key back from the running server', 'audit.key_replaced': 'replaced a lost audit key with a new one',
  'aerostudies.account_created': 'created an AeroStudies account for a pilot', 'aerostudies.account_linked': 'linked a pilot to their AeroStudies account',
  'aerostudies.account_suspended': 'suspended a pilot in AeroStudies', 'aerostudies.account_unsuspended': 'took the suspension off a pilot in AeroStudies',
  'aerostudies.account_changed': "changed a pilot's e-mail or name in AeroStudies", 'aerostudies.document_sent': 'put licence or medical dates on AeroStudies',
  'aerostudies.document_in': 'put newer dates from AeroStudies in the approval queue', 'aerostudies.doc_type': 'linked a binder item to an AeroStudies document type',
  'aerostudies.keep_in_step': 'kept the binder and AeroStudies in step',
  'aerostudies.connected': 'connected AeroStudies', 'aerostudies.disconnected': 'disconnected AeroStudies', 'aerostudies.sync': 'brought in courses from AeroStudies',
  'aerostudies.filed': 'filed a course from AeroStudies', 'aerostudies.needs_approval': 'put an AeroStudies course in the approval queue', 'aerostudies.settings': 'changed the AeroStudies settings',
  'aerostudies.registered': 'saved the AeroStudies connection details', 'aerostudies.approval_started': 'started connecting AeroStudies', 'aerostudies.approval_refused': 'could not connect AeroStudies: it said no',
  'aerostudies.approval_failed': 'could not connect AeroStudies', 'aerostudies.auto_assigned': 'assigned an AeroStudies course by itself, for', 'aerostudies.carried_applied': 'put back the AeroStudies matches from the move file',
  'aerostudies.course_matched': 'matched an AeroStudies course to a training item', 'aerostudies.course_plan': 'changed how an AeroStudies course is assigned', 'aerostudies.item_plan': 'changed how a training item is assigned in AeroStudies',
  'aerostudies.course_reopened': 'reopened an AeroStudies course for', 'aerostudies.enrolled': 'assigned an AeroStudies course to', 'aerostudies.enrolment_reused': 'used the AeroStudies course already assigned to', 'aerostudies.enrolment_withdrawn': 'withdrew an AeroStudies course',
  'aerostudies.links_added': 'added AeroStudies course links', 'aerostudies.links_suggested': 'read a file of AeroStudies course links', 'aerostudies.person_matched': 'matched an AeroStudies account to', 'aerostudies.skipped': 'set aside an AeroStudies course', 'aerostudies.unskipped': 'took back an AeroStudies course that was set aside',
  'auth.password_changed_notice_failed': 'could not be emailed that their password changed',
  'backscan.skipped': 'skipped part of a scanned binder', 'backscan.unskipped': 'took back a skipped part of a scanned binder',
  'calendar.booked': 'booked', 'calendar.changed': 'changed the booking', 'calendar.cancelled': 'cancelled the booking', 'calendar.restored': 'put back the booking',
  'form.voided': 'cancelled the check form', 'form_template.pages_reviewed': 'checked the pages of the check form', 'form_template.publish_refused': 'could not publish the check form, something is missing:',
  'golive.recorded': 'marked done on the go-live checklist:', 'golive.cleared': 'put back to to-do on the go-live checklist:',
  'move.exported': 'downloaded a move file', 'move.imported': 'imported a move file', 'training_setup.exported': 'exported the training setup', 'training_setup.imported': 'imported a training setup',
  'reading.created': 'added the reading', 'reading.changed': 'changed the reading', 'reading.published': 'published the reading', 'reading.revision_added': 'added a new revision of the reading', 'reading.archived': 'archived the reading', 'reading.restored': 'brought back the reading',
  'reading.reminded': 'reminded people to read', 'reading.exported': 'downloaded who has read', 'reading.file_uploaded': 'uploaded a file for reading', 'reading.signed': 'read and signed',
  'reminders.retry_now': 'sent again the emails that failed',
  'rotations.previewed': 'opened a crew schedule file for', 'rotations.imported': 'imported the crew schedule for', 'rotations.month_started': 'started the crew schedule for', 'rotations.draft_published': 'published the crew schedule for', 'rotations.draft_discarded': 'threw away the draft crew schedule for',
  'rotations.booking_saved': 'saved travel for', 'rotations.booking_removed': 'removed travel for', 'rotations.day_changed': 'changed a day on the schedule of', 'rotations.schedule_changed': 'changed the schedule of',
  'rotations.person_added': 'added to the crew schedule', 'rotations.person_changed': 'changed on the crew schedule', 'rotations.person_removed': 'took off the crew schedule', 'rotations.fly_in_changed': 'changed who flies in for their rotation', 'rotations.group_audience_changed': 'changed who each crew schedule group is for',
  'rotations.settings_changed': 'changed the crew schedule settings', 'rotations.search_key_set': 'saved the flight search key', 'rotations.search_key_removed': 'removed the flight search key', 'rotations.searched': 'searched flights for', 'rotations.flight_looked_up': 'looked up a flight', 'rotations.itinerary_read': 'read an itinerary for', 'rotations.reminders_run': 'sent the travel reminders',
  'settings.key_copies_second_check': 'checked the master key copies as the second person', 'user.email_changed': 'changed the sign-in email of',
  'storage.stuck_upload': 'could not copy a document to storage yet', 'storage.check_failed': 'could not check document storage', 'storage.lost': 'found a document with no good copy', 'storage.missing_remote': 'put back a missing document', 'storage.changed_remote': 'put back the approved version of a document', 'storage.unknown_remote': 'found a file it does not know in document storage',
  'aerostudies.assigned': 'assigned an AeroStudies course with a deadline', 'aerostudies.deadline_changed': 'changed the deadline or reminders of an AeroStudies course', 'aerostudies.reminded': 'reminded a pilot about an AeroStudies course',
};

/** What each go-live item is called on the checklist (lib/golive.ts). */
const GOLIVE: Record<string, string> = {
  drill: 'Restore drill on a spare computer', pentest: 'Outside security test', 'stage-sharepoint': 'Documents reach SharePoint', 'stage-microsoft': 'Microsoft sign-in from outside', 'stage-guest': 'An inspector signs in as a guest',
  'stage-signing': 'An outside examiner signs from an emailed link', 'stage-email': 'Reminder and invitation emails arrive', 'stage-camera': 'Scanning with a real phone camera', 'stage-push': 'Phone notifications', 'stage-installer': 'The Windows installer on the real server',
};

const nameOf = (db: DB, sql: string, id: unknown): string | null => { try { return ((db.prepare(sql).get(id) as any)?.n as string) ?? null; } catch { return null; } };

/** Who or what the entry is about, as a name. */
function subject(db: DB, r: AuditRow, d: any): string | null {
  const id = r.entity_id;
  const pilot = (pid: unknown) => (pid != null ? nameOf(db, 'SELECT name n FROM pilots WHERE id = ?', pid) : null);
  switch (r.entity) {
    case 'pilot': return pilot(id) ?? d?.name ?? null;
    case 'user': return nameOf(db, 'SELECT name n FROM users WHERE id = ?', id) ?? d?.name ?? null;
    case 'tag': return nameOf(db, 'SELECT name n FROM tags WHERE id = ?', id) ?? d?.name ?? null;
    case 'validity_rule': return `“${nameOf(db, 'SELECT name n FROM validity_rules WHERE id = ?', id) ?? d?.name ?? d?.after?.name ?? '?'}”`;
    case 'item_kind': return `“${nameOf(db, 'SELECT name n FROM item_kinds WHERE id = ?', id) ?? d?.name ?? d?.after?.name ?? '?'}”`;
    case 'training_item': return nameOf(db, 'SELECT name n FROM training_items WHERE id = ?', id) ?? d?.name ?? null;
    case 'form_template': return nameOf(db, 'SELECT name n FROM form_templates WHERE id = ?', id) ?? d?.name ?? null;
    case 'record': return nameOf(db, "SELECT i.name || ' for ' || p.name n FROM records r JOIN training_items i ON i.id = r.item_id JOIN pilots p ON p.id = r.pilot_id WHERE r.id = ?", id);
    case 'document': { const p = nameOf(db, "SELECT p.name n FROM documents d JOIN pilots p ON p.id = d.pilot_id WHERE d.id = ?", id) ?? pilot(d?.pilotId); return p ? `of ${p}` : null; }
    case 'department': case 'roster_person': return d?.name ?? null;
    case 'roster_month': return id;
    case 'calendar_event': case 'reading_doc': return d?.title ?? null;
    case 'golive': return GOLIVE[id ?? ''] ?? id;
    case 'version': return id ? `version ${id}` : null;
    case 'backup': return id && /^\d{8}-\d{6}$/.test(id) ? `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)} ${id.slice(9, 11)}:${id.slice(11, 13)} UTC` : id;
    case 'form_submission': return nameOf(db, "SELECT t.name || ' for ' || p.name n FROM form_submissions s JOIN form_templates t ON t.id = s.template_id JOIN pilots p ON p.id = s.pilot_id WHERE s.id = ?", id);
    default: return d?.pilotId != null ? pilot(d.pilotId) : null;
  }
}

const SYSTEM_SAID: Record<string, string> = { 'reminders.run': 'Reminders sent', 'backup.verified': 'Backup checked' };
export function auditSentence(db: DB, r: AuditRow): string {
  let d: any = null;
  try { d = r.detail ? JSON.parse(r.detail) : null; } catch { /* not JSON */ }
  // The binder's own routine jobs, said as what happened rather than "system:reminders sent the day's reminders".
  if (r.actor_label.startsWith('system:') && SYSTEM_SAID[r.action]) return SYSTEM_SAID[r.action];
  const verb = VERB[r.action] ?? r.action.replace(/[._]/g, ' ');
  const who = r.actor_label.replace(/^outside signer: (.*) <.*>$/, '$1 (outside signer)');
  const what = subject(db, r, d);
  if (r.action === 'access.levels_changed' && Array.isArray(d?.changes))
    return `${who} changed what ${d.roleLabel ?? d.role} can do: ${d.changes.map((c: any) => `${c.label} from "${c.from}" to "${c.to}"`).join('; ')}.`;
  const extra = r.action === 'record.approved' && (d?.ownEntry || d?.aboutSelf) ? ` (${[d.ownEntry && 'entered and approved by the same person', d.aboutSelf && 'approved by the pilot it is about'].filter(Boolean).join('; ')})` : r.action === 'document.searched' && d?.q ? ` for “${String(d.q).slice(0, 60)}”` : (r.action === 'record.rejected' || r.action === 'profile.change_declined') && d?.note ? `: ${String(d.note).slice(0, 120)}`
    : r.action === 'tag.requirements_changed' && d?.reason ? `${String(d.reason).replace(/^Requirements changed/, '')}. ${d.autoSync === false ? 'Auto-sync is off: binders change on Sync training now' : `${d.pilotsChanged} ${d.pilotsChanged === 1 ? 'pilot' : 'pilots'} re-synced`}, no records deleted`
    : r.action === 'binder.layout_changed' && d ? `: ${[
        d.sectionOrder && `sections now ${moved(d.sectionOrder.before, d.sectionOrder.after).join(', ')}`,
        ...(Array.isArray(d.itemOrder) ? d.itemOrder : []).map((x: any) => `in ${x.section}, ${moved(x.before, x.after).join(', ')}`),
      ].filter(Boolean).join('; ')}`
    : r.action === 'validity_rule.updated' && d?.before ? ` (used by ${d.items} ${d.items === 1 ? 'item' : 'items'} and ${d.records} approved ${d.records === 1 ? 'record' : 'records'}; approved records keep their dates${d.queued ? `, ${d.queued} recalculated ${d.queued === 1 ? 'date' : 'dates'} queued for approval` : ''})`
    : r.action === 'system.restored' && d ? ` (everyone signed out, ${d.linksCancelled} unused ${d.linksCancelled === 1 ? 'link' : 'links'} cancelled${d.afterBackup ? `, ${d.afterBackup.entries} later ${d.afterBackup.entries === 1 ? 'entry' : 'entries'} undone; the replaced data is kept on the server` : ''})`
    : r.action === 'auditpack.exported' && d?.history ? ' (with history)'
    : r.action === 'report.exported' && d?.days ? ` (next ${d.days} days, ${d.sections?.length ? `sections ${d.sections.join(', ')}` : 'all sections'}, ${d.pilots ? `${d.pilots} ${d.pilots === 1 ? 'pilot' : 'pilots'}` : 'all pilots'})`
    : r.action === 'pilot.tags_changed' && d?.reason ? `${String(d.reason).replace(/^Tags changed/, '')}${d.stay != null ? ` (${d.stay} items stay, ${d.added} new, ${d.archived} no longer required and kept on file)` : ''}` : '';
  // Field-by-field edits (routes/util.ts changesBetween): the old value and the new.
  const fields = Array.isArray(d?.changes) && d.changes.length && d.changes.every((c: any) => typeof c?.field === 'string')
    ? `: ${d.changes.slice(0, 8).map((c: any) => `${c.field.replace(/([A-Z])/g, ' $1').toLowerCase()} from ${shown(c.from)} to ${shown(c.to)}`).join('; ')}${d.changes.length > 8 ? '; …' : ''}` : '';
  const body = verb.includes('{s}') ? verb.replace(' {s}', what ? ` ${what}` : '') : `${verb}${what ? ` ${what}` : ''}`;
  return `${who} ${body}${extra}${fields}.`;
}

const shown = (v: unknown) => (v == null || v === '' ? 'blank' : typeof v === 'string' ? `"${v.length > 40 ? `${v.slice(0, 40)}…` : v}"` : Array.isArray(v) ? `[${v.join(', ')}]` : String(v));

/** What a reorder moved, shortly: "03 Aeromedical moved from 3rd to 1st". Only the entries that a single drag would
 *  have moved are named (the ones not in their old order relative to the others), at most six. */
function moved(before: string[], after: string[]): string[] {
  const keep = longestKept(before, after);
  const out = after.filter((x) => !keep.has(x)).map((x) => `${x} moved from ${nth(before.indexOf(x) + 1)} to ${nth(after.indexOf(x) + 1)}`);
  return out.length > 6 ? [...out.slice(0, 6), `${out.length - 6} more`] : out.length ? out : ['order changed'];
}
// The entries that kept their order: the longest run of `after` whose positions in `before` only go up.
function longestKept(before: string[], after: string[]): Set<string> {
  const pos = after.map((x) => before.indexOf(x));
  const len = pos.map(() => 1), prev = pos.map(() => -1);
  for (let i = 0; i < pos.length; i++) for (let j = 0; j < i; j++) if (pos[j] < pos[i] && len[j] + 1 > len[i]) { len[i] = len[j] + 1; prev[i] = j; }
  let k = len.indexOf(Math.max(0, ...len));
  const keep = new Set<string>();
  while (k >= 0) { keep.add(after[k]); k = prev[k]; }
  return keep;
}
const nth = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

// ---------- the entry's details, in plain words ----------

/** Field names as words: "firstNewEntry" -> "First new entry", "pilot_id" -> "Pilot id". */
const LABEL: Record<string, string> = {
  stamp: 'Backup', docs: 'Documents', quick: 'Quick check', checks: 'Failed checks', ip: 'From', why: 'Reason', upTo: 'Up to entry',
  entries: 'Entries', firstNewEntry: 'First entry with the new key', confirmedWith: 'Confirmed with', via: 'Confirmed with', error: 'Error',
};
const words = (k: string) => LABEL[k] ?? (k.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/^./, (c) => c.toUpperCase()));
/** A backup's stamp (20261208-015730) as a time. */
const stampText = (v: string) => /^\d{8}-\d{6}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)} ${v.slice(9, 11)}:${v.slice(11, 13)} UTC` : v;

function valueText(k: string, v: unknown): string {
  if (v === null || v === undefined || v === '') return 'none';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'string') return k === 'stamp' ? stampText(v) : v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) {
    if (!v.length) return 'none';
    // A list of checks ({ name, ok, detail }), as backups record them.
    if (v.every((x) => x && typeof x === 'object' && 'name' in x)) return v.map((x: any) => `${x.name}${x.ok === false ? ' failed' : x.ok === true ? ' passed' : ''}${x.detail ? ` (${x.detail})` : ''}`).join('; ');
    return v.map((x) => valueText(k, x)).join(', ');
  }
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).map(([kk, vv]) => `${words(kk).toLowerCase()} ${valueText(kk, vv)}`).join(', ');
  return String(v);
}

/** The entry's stored details as lines of "Label: value", for the Audit log's Details. The stored JSON stays as it is
 *  (it is part of the chain); this only reads it. Details that are not JSON are shown as they are. */
export function detailLines(detail: string | null): string[] {
  if (!detail) return [];
  let d: unknown;
  try { d = JSON.parse(detail); } catch { return [detail]; }
  if (d === null || typeof d !== 'object' || Array.isArray(d)) return [valueText('', d)];
  return Object.entries(d as Record<string, unknown>).map(([k, v]) => `${words(k)}: ${valueText(k, v)}`);
}
