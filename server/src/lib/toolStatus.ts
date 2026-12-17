import { auditIntegrity, type BackupPlaces } from './auditCheck.js';
import { lostSealRange } from '../security/audit.js';
// One line of status for each screen on the Admin tools page, and what needs an admin's attention.
// Keyed by the screen's path in the web app (web/src/admin/Shell.tsx). Admins only (the route checks).
import type { DB } from '../db/db.js';
import type { Config } from '../config.js';
import { getSettings } from './settings.js';
import { backupHealth } from './backupRun.js';
import { openStorageIssues } from './reconcile.js';
import { releaseExpiredLocks } from '../security/auth.js';

export type Tone = 'ok' | 'warn' | 'bad' | null;
export interface ToolStatus { text: string; tone: Tone; notes?: string[] }

const n = (db: DB, sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0;
const plural = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
const day = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Toronto' });
const hasTable = (db: DB, t: string) => n(db, "SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table' AND name = ?", t) > 0;

export function adminToolStatus(db: DB, cfg: Pick<Config, 'offsite' | 'beta'>, keyCopies: string | null, places?: BackupPlaces): Record<string, ToolStatus> {
  const out: Record<string, ToolStatus> = {};
  const settings = getSettings(db);

  // People and access
  releaseExpiredLocks(db); // a lock lasts 15 minutes: count only the ones still running
  const people = n(db, "SELECT COUNT(*) n FROM users WHERE status IN ('active','invited','locked')");
  const invited = n(db, "SELECT COUNT(*) n FROM users WHERE status = 'invited'");
  const locked = n(db, "SELECT COUNT(*) n FROM users WHERE status = 'locked'");
  out['/users'] = locked
    ? { text: `${plural(locked, 'person')} locked out`, tone: 'warn', notes: [`${plural(locked, 'person is', 'people are')} locked out after wrong passwords. Each opens again by itself after 15 minutes; unlock sooner in Users and access.`] }
    : { text: `${plural(people, 'person', 'people')}${invited ? ` · ${invited} invited` : ''}`, tone: null };
  const admins = n(db, "SELECT COUNT(*) n FROM users u WHERE u.status IN ('active','invited','locked') AND (u.role = 'admin' OR EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'admin'))");
  out['/who-can'] = { text: `${plural(admins, 'person', 'people')} with admin access`, tone: null };
  const positions = n(db, "SELECT COUNT(*) n FROM tags WHERE kind = 'combined'");
  out['/departments'] = { text: `${plural(n(db, 'SELECT COUNT(*) n FROM departments'), 'department')} · ${plural(n(db, "SELECT COUNT(*) n FROM tags WHERE kind = 'independent' AND category = 'Job'"), 'job')}`, tone: null };
  out['/tags'] = { text: `${plural(n(db, 'SELECT COUNT(*) n FROM tags'), 'tag')} · ${plural(positions, 'position')}`, tone: null };

  // Training
  out['/validity-rules'] = { text: `${plural(n(db, 'SELECT COUNT(*) n FROM validity_rules WHERE fixed IS NULL'), 'company rule')} · 5 fixed`, tone: null };
  out['/requirements'] = { text: `${plural(n(db, "SELECT COUNT(*) n FROM tags WHERE kind = 'combined' AND category = 'Position'"), 'position')} · ${plural(n(db, "SELECT COUNT(*) n FROM audit_log WHERE action = 'tag.requirements_changed'"), 'change')} saved`, tone: null };
  const lastLayout = db.prepare("SELECT at, action FROM audit_log WHERE action IN ('binder.layout_changed', 'binder.layout_reset') ORDER BY id DESC LIMIT 1").get() as { at: string; action: string } | undefined;
  const customLayout = !!db.prepare('SELECT 1 FROM sections WHERE sort IS NOT NULL UNION ALL SELECT 1 FROM training_items WHERE sort IS NOT NULL LIMIT 1').get();
  out['/binder-layout'] = { text: lastLayout?.action === 'binder.layout_changed' ? `Company order, changed ${day(lastLayout.at)}` : customLayout && lastLayout?.action !== 'binder.layout_reset' ? 'Company order' : '', tone: null };
  const lastSetup = db.prepare("SELECT at, action FROM audit_log WHERE action IN ('training_setup.imported', 'training_setup.exported') ORDER BY id DESC LIMIT 1").get() as { at: string; action: string } | undefined;
  out['/training-setup'] = { text: lastSetup ? `${lastSetup.action === 'training_setup.imported' ? 'Imported' : 'Exported'} ${day(lastSetup.at)}` : '', tone: null };
  out['/training'] = { text: `${plural(n(db, 'SELECT COUNT(*) n FROM training_items WHERE active = 1'), 'item')} in use`, tone: null };
  out['/integrations'] = aerostudies(db);
  const published = n(db, "SELECT COUNT(*) n FROM form_templates WHERE status = 'published'");
  const drafts = n(db, "SELECT COUNT(*) n FROM form_templates WHERE status = 'draft'");
  const changed = n(db, "SELECT COUNT(*) n FROM form_templates WHERE status = 'published' AND changed = 1");
  out['/forms'] = { text: published + drafts === 0 ? 'No forms yet' : [`${published} published`, drafts && `${drafts} draft${drafts === 1 ? '' : 's'}`, changed && `${changed} with changes not published`].filter(Boolean).join(', '), tone: null };

  // Getting records in
  const lastImport = db.prepare("SELECT at FROM audit_log WHERE action = 'import.applied' ORDER BY id DESC LIMIT 1").get() as { at: string } | undefined;
  out['/import'] = { text: lastImport ? `Last import ${day(lastImport.at)}` : 'No imports yet', tone: null };
  out['/backscan'] = backscan(db);

  // System
  const issues = openStorageIssues(db).length;
  const staged = n(db, "SELECT COUNT(*) n FROM documents WHERE state = 'staged'");
  const notes: string[] = [];
  if (issues) notes.push(`${plural(issues, 'storage issue')} to look at.`);
  if (staged) notes.push(`${plural(staged, 'document')} not yet copied to document storage. They retry automatically.`);
  if (!settings.twoStepStaff) notes.push('Two-step sign-in is off');
  if (keyCopies) notes.push(keyCopies);
  out['/settings'] = notes.length
    ? { text: issues ? plural(issues, 'storage issue') : keyCopies ? 'Master key copies to confirm' : !settings.twoStepStaff ? 'Two-step sign-in is off' : `${staged} waiting to copy`, tone: issues || keyCopies ? 'bad' : 'warn', notes }
    : { text: 'All set', tone: 'ok' };
  const chain = auditIntegrity(db, places);
  const lost = chain.ok ? null : lostSealRange(db);
  out['/audit'] = chain.ok
    ? { text: `OK · ${plural(chain.checked, 'entry', 'entries')}${chain.sealsLost ? ` · seals of entries up to ${chain.sealsLost.upTo} signed off as lost` : ''}`, tone: 'ok' }
    : { text: `Chain broken at entry ${chain.brokenAt}`, tone: 'bad', notes: [`The audit log's tamper check fails at entry ${chain.brokenAt}: ${chain.reason ?? 'an entry was changed or removed outside the app.'}`,
      ...(lost && !('why' in lost) ? [`Every entry still matches its hash: only the seals of entries up to ${lost.upTo} fail, as when the audit key that sealed them was lost. If that is what happened, an admin can sign it off on the Audit log page.`] : [])] };
  const backup = backupHealth(db, cfg);
  out['/recover'] = backup.ok
    ? { text: `Last backup ${day(backup.lastBackup!)}`, tone: 'ok' }
    : { text: !backup.lastBackup ? 'No backups yet' : backup.problems[0].message.length < 40 ? backup.problems[0].message : 'Backups need attention', tone: backup.problems.some((p) => p.code !== 'offsite-off' && p.code !== 'no-backup') ? 'bad' : 'warn', notes: backup.problems.map((p) => p.message) };
  return out;
}

function aerostudies(db: DB): ToolStatus {
  if (!hasTable(db, 'lms_connections')) return { text: 'Not connected', tone: null };
  const c = db.prepare("SELECT id, status, last_sync_at, last_sync_ok, last_error FROM lms_connections WHERE status <> 'disconnected' ORDER BY id DESC LIMIT 1").get() as
    { id: number; status: string; last_sync_at: string | null; last_sync_ok: number | null; last_error: string | null } | undefined;
  if (!c) return { text: 'Not connected', tone: null };
  if (c.status === 'registered') return { text: 'Waiting for approval in AeroStudies', tone: 'warn', notes: ['AeroStudies is set up but not approved yet. Finish connecting it in AeroStudies training.'] };
  if (c.status === 'needs_reauth') return { text: 'Needs connecting again', tone: 'bad', notes: ['AeroStudies stopped accepting the connection. Connect it again in AeroStudies training.'] };
  if (c.last_sync_ok === 0) return { text: 'Last sync failed', tone: 'bad', notes: [`The last AeroStudies sync failed${c.last_error ? `: ${c.last_error}` : ''}.`] };
  const waiting = n(db, "SELECT COUNT(*) n FROM lms_completions WHERE connection_id = ? AND state IN ('waiting_course','waiting_person')", c.id);
  if (waiting) return { text: `${plural(waiting, 'completion')} to match`, tone: 'warn', notes: [`${plural(waiting, 'AeroStudies completion is', 'AeroStudies completions are')} waiting for a course or person to be matched.`] };
  // The same things the page's Overview lists under Needs you.
  const failed = n(db, "SELECT COUNT(*) n FROM lms_completions WHERE connection_id = ? AND state = 'failed'", c.id);
  const noFirst = hasTable(db, 'lms_course_items') ? n(db, `SELECT COUNT(*) n FROM (SELECT l.item_id FROM lms_course_items l JOIN training_items i ON i.id = l.item_id AND i.active = 1
    WHERE l.connection_id = ? GROUP BY l.item_id HAVING MAX(l.first) = 0)`, c.id) : 0;
  if (failed || noFirst) {
    const notes = [failed && `${plural(failed, 'AeroStudies certificate')} could not be filed yet.`, noFirst && `${plural(noFirst, 'binder item has', 'binder items have')} AeroStudies courses but no first-time course.`].filter(Boolean) as string[];
    return { text: [failed && `${failed} not filed`, noFirst && `${noFirst} without a first course`].filter(Boolean).join(', '), tone: 'warn', notes };
  }
  return { text: c.last_sync_at ? `Connected · synced ${day(c.last_sync_at)}` : 'Connected', tone: 'ok' };
}

function backscan(db: DB): ToolStatus {
  const toFile = n(db, "SELECT COUNT(*) n FROM backscan_parts WHERE state = 'proposed'");
  const scans = n(db, "SELECT COUNT(DISTINCT batch_id) n FROM backscan_parts WHERE state = 'proposed'");
  const reading = n(db, "SELECT COUNT(*) n FROM backscan_batches WHERE state = 'reading'");
  const failed = n(db, "SELECT COUNT(*) n FROM backscan_batches WHERE state = 'failed'");
  if (failed) return { text: `${plural(failed, 'scan')} could not be read`, tone: 'bad', notes: [`${plural(failed, 'back-scan', 'back-scans')} could not be read. Open Back-scan paper binders to retry or remove ${failed === 1 ? 'it' : 'them'}.`] };
  if (toFile) return { text: `${plural(scans, 'scan')} to file (${plural(toFile, 'part')})`, tone: 'warn', notes: [`${plural(toFile, 'part')} of ${plural(scans, 'back-scan')} still to check and file.`] };
  if (reading) return { text: `${plural(reading, 'scan')} being read`, tone: null };
  return { text: n(db, 'SELECT COUNT(*) n FROM backscan_batches') ? 'Everything filed' : 'No scans yet', tone: null };
}
