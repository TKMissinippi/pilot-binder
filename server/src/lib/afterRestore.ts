// What happens on the first start after a full restore (npm run restore). The restore puts the whole database back
// as it was at the backup, for every account. Some of what is undone matters for security or for the record:
//
//   - Sessions: everyone is signed out. A session that was signed out after the backup (an offboarded pilot's phone,
//     "sign out everywhere") would otherwise work again.
//   - Links: unused password reset, invite and outside-signer links from before the restore are cancelled. A link
//     already used after the backup would otherwise work a second time. Admins send new ones where needed.
//   - The audit log: an entry says which backup was restored and when, so the gap in the log is explained.
//   - What to redo: the audit entries made after the backup are read from the replaced database (kept in the
//     pre-restore folder) and listed for the admins, grouped as access and security, records and documents, and
//     settings. The dashboard shows the list until an admin marks it done.
//
// The replaced data is never changed. The marker file (restored-from.json) is kept, with `applied` set, because the
// audit log's tamper check still reads it (lib/auditCheck.ts).
import fs from 'node:fs';
import path from 'node:path';
import { openFile } from '../db/encrypt.js';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { audit } from '../security/audit.js';
import { auditSentence, type AuditRow } from './auditText.js';
import { RESTORE_MARKER } from './auditCheck.js';

export interface RestoreMarker { stamp: string; at: string; previousData?: string; auditHeadId?: number | null; applied?: string }
export interface RedoItem { at: string; who: string; text: string }
export interface RestoreReport {
  stamp: string; restoredAt: string; previousData: string | null;
  signedOut: number; linksCancelled: number;
  afterBackup: { entries: number; security: RedoItem[]; records: RedoItem[]; settings: RedoItem[] } | null;
  note?: string; dismissedAt?: string; dismissedBy?: string;
}

const REPORT_KEY = 'restore.report';
const LIST_MAX = 300;

/** Access, sign-in and people: redo these first. */
const SECURITY = new Set(['user.invited', 'user.updated', 'user.unlocked', 'user.password_reset_issued', 'user.two_step_reset', 'user.sessions_revoked', 'user.admin_created',
  'auth.password_set', 'auth.locked', 'auth.entra_linked', 'pilot.onboarded', 'pilot.offboarded', 'pilot.reinstated', 'access.levels_changed',
  'form_template.permissions_changed', 'security.master_key_changed']);
/** Filings: what pilots and the office sent, approved or corrected. */
const RECORDS = new Set(['record.created', 'record.submitted', 'record.approved', 'record.rejected', 'record.correction_created', 'record.date_corrected', 'record.override',
  'document.uploaded', 'form.signed', 'form.step_signed', 'form.failed', 'form.sent_back', 'backscan.filed', 'aerostudies.filed', 'aerostudies.needs_approval', 'import.applied',
  'profile.updated', 'profile.change_approved', 'profile.change_declined', 'pilot.tags_changed', 'item.marked_not_applicable', 'item.not_applicable_removed']);
/** How the binder is set up, shared by many accounts. */
const SETTINGS = new Set(['settings.updated', 'tag.created', 'tag.updated', 'tag.deleted', 'tag.requirements_changed', 'recover.tag_restored', 'training.created', 'training.updated',
  'item_kind.created', 'item_kind.updated', 'item_kind.deleted', 'validity_rule.created', 'validity_rule.updated', 'validity_rule.deleted',
  'form_template.created', 'form_template.updated', 'form_template.published', 'form_template.retired', 'form_template.restored', 'form_template.deleted',
  'form_template.uploaded', 'form_template.pdf_replaced', 'reminder.created', 'reminder.updated', 'reminder.disabled', 'aerostudies.settings']);

export function readMarker(dataDir: string): RestoreMarker | null {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, RESTORE_MARKER), 'utf8')); } catch { return null; }
}

/** The audit entries made after the backup, read from the replaced database. */
function whatWasUndone(key: Buffer, previousData: string, headId: number | null | undefined, liveHeadId: number): RestoreReport['afterBackup'] {
  const file = path.join(previousData, 'binder.db');
  if (!fs.existsSync(file)) return null;
  const old = openFile(file, key, { readonly: true, fileMustExist: true });
  try {
    const from = headId ?? liveHeadId;
    const rows = old.prepare('SELECT id, at, actor_label, action, entity, entity_id, detail FROM audit_log WHERE id > ? ORDER BY id').all(from) as AuditRow[];
    const out = { entries: rows.length, security: [] as RedoItem[], records: [] as RedoItem[], settings: [] as RedoItem[] };
    for (const r of rows) {
      const list = SECURITY.has(r.action) ? out.security : RECORDS.has(r.action) ? out.records : SETTINGS.has(r.action) ? out.settings : null;
      if (!list || list.length >= LIST_MAX) continue;
      let text: string;
      try { text = auditSentence(old as unknown as DB, r); } catch { text = `${r.actor_label} ${r.action}`; }
      list.push({ at: r.at, who: r.actor_label, text });
    }
    return out;
  } finally { old.close(); }
}

/** Run once on the first start after a restore. Returns the report when it ran, null otherwise. */
export function afterRestore(db: DB, dataDir: string, key: Buffer): RestoreReport | null {
  const m = readMarker(dataDir);
  if (!m || m.applied) return null;
  const liveHead = (db.prepare('SELECT MAX(id) n FROM audit_log').get() as { n: number | null }).n ?? 0;
  let afterBackup: RestoreReport['afterBackup'] = null;
  let note: string | undefined;
  if (m.previousData) {
    try { afterBackup = whatWasUndone(key, m.previousData, m.auditHeadId, liveHead); }
    catch (e) { note = `The replaced data could not be read (${(e as Error).message}). It is in ${m.previousData}.`; }
  }
  const now = nowIso();
  const report = db.transaction((): RestoreReport => {
    const signedOut = db.prepare('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(now).changes;
    let links = db.prepare(`UPDATE users SET invite_token_hash = NULL, invite_expires_at = NULL, reset_token_hash = NULL, reset_expires_at = NULL
      WHERE invite_token_hash IS NOT NULL OR reset_token_hash IS NOT NULL`).run().changes;
    links += db.prepare('UPDATE form_invites SET revoked_at = ? WHERE revoked_at IS NULL AND used_at IS NULL').run(now).changes;
    const r: RestoreReport = { stamp: m.stamp, restoredAt: m.at, previousData: m.previousData ?? null, signedOut, linksCancelled: links, afterBackup, ...(note ? { note } : {}) };
    audit(db, {
      actorLabel: 'system:restore', action: 'system.restored', entity: 'backup', entityId: m.stamp,
      detail: { stamp: m.stamp, restoredAt: m.at, previousData: m.previousData ?? null, signedOut, linksCancelled: links,
        afterBackup: afterBackup ? { entries: afterBackup.entries, security: afterBackup.security.length, records: afterBackup.records.length, settings: afterBackup.settings.length } : null, note },
    });
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(REPORT_KEY, JSON.stringify(r));
    return r;
  })();
  fs.writeFileSync(path.join(dataDir, RESTORE_MARKER), JSON.stringify({ ...m, applied: now }));
  return report;
}

/** The report for the dashboard, until an admin marks it done. */
export function openRestoreReport(db: DB): RestoreReport | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(REPORT_KEY) as { value: string } | undefined;
  if (!row) return null;
  const r = JSON.parse(row.value) as RestoreReport;
  return r.dismissedAt ? null : r;
}

export function dismissRestoreReport(db: DB, by: string): RestoreReport | null {
  const r = openRestoreReport(db);
  if (!r) return null;
  const next = { ...r, dismissedAt: nowIso(), dismissedBy: by };
  db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify(next), REPORT_KEY);
  return next;
}
