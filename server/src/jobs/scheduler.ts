// Background jobs, checked once a minute. Each daily job remembers the local date it last ran, so a restart
// never runs it twice and a server that was off at the scheduled hour catches up when it comes back.
//   every 5 min   send queued uploads to SharePoint
//   nightly       reconcile SharePoint / server copy -> backup -> trial restore of that backup -> off-site copy and
//                 check (Sundays: full trial restore of the off-site copy) -> readable records copy in SharePoint
//                 (lib/recordsCopy.ts) -> alert admins if needed
//   hourly        database snapshot between nightly backups (Admin settings), copied off-site too
//   every 15 min  security alerts from the audit log (lockouts, password guessing, bulk downloads, admin changes)
//   hourly        retry reminder emails that failed (up to 4 tries in all); delete back-scans finished over 7 days ago
//   daily         reminders at the configured hour (expiry reminders, training calendar reminders, rotation flights not booked); clean up expired sessions
//   nightly also  tells admins about undelivered emails and approvals waiting more than 3 days
import type { AppContext } from '../context.js';
import { getSettings } from '../lib/settings.js';
import { runReminders, retryFailedEmails, undeliveredEmails, staleApprovals } from '../lib/reminders.js';
import { reconcile, openStorageIssues } from '../lib/reconcile.js';
import { runBackup, getJson } from '../lib/backupRun.js';
import { exportBinders } from '../lib/binderExport.js';
import { audit } from '../security/audit.js';
import { collectSecurityAlerts } from '../lib/securityAlerts.js';
import { purgeFinished } from '../lib/backscanFile.js';
import { makeApprovalNotices } from '../lib/approvalNotices.js';
import { makeCalendarNotices } from '../lib/calendar.js';
import { remindFlights } from '../lib/rotationReminders.js';
import { copyRecords } from '../lib/recordsCopy.js';
import { SharePointStore } from '../storage/sharepoint.js';

export function localNow(tz: string, d = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

export function startScheduler(ctx: AppContext, log: { info: (o: any, m?: string) => void; error: (o: any, m?: string) => void }) {
  const { db } = ctx;
  const last = (k: string) => (db.prepare('SELECT value FROM settings WHERE key = ?').get(`job.${k}`) as { value: string } | undefined)?.value;
  const mark = (k: string, v: string) => db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(`job.${k}`, v);
  let running = false;
  let lastFlush = 0;
  let lastSecurity = 0;
  let lastRetry = Date.now();
  let lastHourlyFailed = false;
  const notices = makeApprovalNotices(db, ctx.policy, ctx.cfg.publicUrl);

  async function tick() {
    if (running) return;
    running = true;
    try {
      const s = getSettings(db);
      const { date, hour } = localNow(ctx.cfg.timezone);
      // Each minute: tell approvers what is new in the queue, and email the approval notices waiting to go.
      try {
        const n = await notices.sweep(ctx.mailer);
        if (n.announced || n.emails) log.info(n, 'approval notices');
      } catch (e) { log.error(e, 'approval notices failed'); }
      if (Date.now() - lastFlush > 5 * 60_000) {
        lastFlush = Date.now();
        const r = await ctx.docs.flushPending();
        if (r.tried) log.info(r, 'upload queue');
      }
      if (Date.now() - lastSecurity > 15 * 60_000) {
        lastSecurity = Date.now();
        const { alerts } = collectSecurityAlerts(db, { backupDir: ctx.cfg.backupDir, dataDir: ctx.cfg.dataDir, key: ctx.key });
        if (alerts.length) {
          log.info({ alerts: alerts.length }, 'security alerts');
          await alertAdmins(`Portal security alert ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, `${alerts.join('\n\n')}\n\nThe audit log (Admin > Audit log) has the details. What to do: docs/INCIDENT-RESPONSE.md.`);
        }
      }
      if (Date.now() - lastRetry > 60 * 60_000) {
        lastRetry = Date.now();
        const r = await retryFailedEmails(db, ctx.mailer);
        if (r.retried) log.info(r, 'email retry');
        // Finished back-scans are kept a week (a skip can be undone), then their files are deleted.
        const purged = purgeFinished(db, ctx.batches);
        if (purged) log.info({ purged }, 'finished back-scans deleted');
      }
      if (hour >= s.backupHour && last('nightly') !== date) {
        mark('nightly', date);
        await nightly(date);
      }
      // Snapshots between nightly backups, counted from the last snapshot of any kind (a restart doesn't add one).
      const lastSnap = getJson<{ at: string }>(db, 'backup.last');
      if (s.backupEveryHours > 0 && lastSnap && Date.now() - Date.parse(lastSnap.at) >= s.backupEveryHours * 3_600_000 - 60_000) {
        const r = await runBackup(db, ctx.cfg, ctx.key, 'hourly');
        log.info({ stamp: r.stamp, problems: r.problems.length }, 'hourly snapshot');
        // One alert when hourly snapshots start failing, not one an hour. The nightly run reports it again.
        if (r.problems.length && !lastHourlyFailed) await alertAdmins(`Portal backup problem ${date}`, `${r.problems.join('\n\n')}\n\nWhat to do: docs/DISASTER-RECOVERY.md.`);
        lastHourlyFailed = r.problems.length > 0;
      }
      // Training calendar: reminders to trainers and trainees the chosen days before (emailed by the notices' flush).
      if (hour >= s.reminderHour && last('calendarReminders') !== date) {
        mark('calendarReminders', date);
        const n = makeCalendarNotices(db, ctx.cfg.publicUrl).remind(date);
        if (n) log.info({ told: n }, 'training calendar reminders');
      }
      // Rotation flights not booked yet: the chosen people told, in the app and by email (the notices' flush).
      if (hour >= s.reminderHour && last('rotationReminders') !== date) {
        mark('rotationReminders', date);
        const r = remindFlights(db, date, ctx.cfg.publicUrl);
        if (r.notices) log.info(r, 'rotation flight reminders');
      }
      if (hour >= s.reminderHour && last('reminders') !== date) {
        mark('reminders', date);
        log.info(await runReminders(db, ctx.mailer, undefined, ctx.cfg.publicUrl), 'reminders');
        db.prepare('DELETE FROM sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)').run(new Date(Date.now() - 30 * 86_400_000).toISOString(), new Date(Date.now() - 30 * 86_400_000).toISOString());
      }
    } catch (e) {
      log.error(e, 'scheduled job failed');
    } finally {
      running = false;
    }
  }

  async function nightly(date: string) {
    const s = getSettings(db);
    const problems: string[] = [];
    try {
      await ctx.docs.flushPending();
      const r = await reconcile(db, ctx.docs, ctx.key);
      log.info(r, 'reconcile');
      if (r.listError) problems.push(`Storage check could not run: ${r.listError}`);
    } catch (e) { problems.push(`Reconcile failed: ${(e as Error).message}`); }
    const sunday = new Date(`${date}T12:00:00Z`).getUTCDay() === 0;
    const b = await runBackup(db, ctx.cfg, ctx.key, 'nightly', { offsiteFull: sunday });
    problems.push(...b.problems);
    if (!ctx.cfg.offsite.length && !ctx.cfg.beta) problems.push('Backups are kept on this server only, so losing the server would lose them too. Ask IT to set PB_OFFSITE_DIR or PB_OFFSITE_SHAREPOINT_FOLDER (docs/DISASTER-RECOVERY.md).');
    // Once a month: a readable PDF of every binder, away from the server (PB_BINDER_EXPORT_DIR).
    if (ctx.cfg.binderExportDir && last('binderExport') !== date.slice(0, 7)) {
      try {
        const r = await exportBinders(ctx, ctx.cfg.binderExportDir, date.slice(0, 7));
        mark('binderExport', date.slice(0, 7)); // a failed month is tried again the next night
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('binderExport.last', ?)").run(JSON.stringify({ at: new Date().toISOString(), ok: !r.failed.length, ...r }));
        audit(db, { actorLabel: 'system:binder export', action: 'backup.binders_exported', detail: { month: r.month, pilots: r.pilots, failed: r.failed.length, bytes: r.bytes } });
        if (r.failed.length) problems.push(`The monthly binder PDFs could not be made for ${r.failed.length} pilot(s): ${r.failed.slice(0, 3).join('; ')}`);
      } catch (e) {
        problems.push(`The monthly binder PDFs could not be written to ${ctx.cfg.binderExportDir}: ${(e as Error).message}`);
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('binderExport.last', ?)").run(JSON.stringify({ at: new Date().toISOString(), ok: false, error: (e as Error).message }));
      }
    }
    // The readable records copy in SharePoint (expiry dates, training history, bookings, audit log).
    if (ctx.cfg.recordsFolder && ctx.cfg.storage.kind === 'sharepoint') {
      try {
        const r = await copyRecords(db, new SharePointStore({ ...ctx.cfg.storage, rootFolder: ctx.cfg.recordsFolder, encryptFiles: false }), { tz: ctx.cfg.timezone, on: date });
        log.info({ files: r.files.length, ok: r.ok }, 'records copy');
        if (!r.ok) problems.push(`The records copy in SharePoint (${ctx.cfg.recordsFolder}) could not be written: ${r.error}. The portal tries again tomorrow night.`);
        if (r.sharing?.wide.length) problems.push(`The records copy in SharePoint is shared more widely than the office's admins: ${r.sharing.wide.join(', ')}. Ask IT to remove that sharing (docs/SHAREPOINT.md).`);
      } catch (e) { problems.push(`The records copy in SharePoint failed: ${(e as Error).message}`); }
    }
    const issues = openStorageIssues(db) as any[];
    if (issues.length) problems.push(`${issues.length} document storage issue(s) need a look (Admin settings > Storage).`);
    const mail = undeliveredEmails(db);
    if (mail.n) problems.push(`${mail.n} reminder email(s) could not be sent after several tries${mail.error ? ` (last error: ${mail.error})` : ''}. The reminders still show in the app. Check the email settings with IT.`);
    const stale = staleApprovals(db);
    if (stale.records || stale.profile) problems.push(`The approval queue has ${[stale.records && `${stale.records} upload(s)`, stale.profile && `${stale.profile} profile change(s)`].filter(Boolean).join(' and ')} waiting more than ${stale.days} days${stale.oldest ? ` (oldest from ${stale.oldest.slice(0, 10)})` : ''}. Pilots' expiry dates are not updated until they are approved (Approvals).`);
    if (problems.length) await alertAdmins(`Portal nightly check ${date}: action needed`, problems.join('\n\n'));
  }

  async function alertAdmins(subject: string, body: string) {
    const admins = db.prepare("SELECT id, email FROM users WHERE role = 'admin' AND status = 'active'").all() as { id: number; email: string }[];
    for (const a of admins) {
      db.prepare("INSERT OR IGNORE INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?,?,?,?,?,?,?, 'delivered')")
        .run(a.id, a.email, 'app', subject, body, `alert|${subject}|${a.id}`, new Date().toISOString());
      if (ctx.mailer.enabled) await ctx.mailer.send(a.email, subject, body).catch((e) => log.error(e, 'alert email failed'));
    }
  }

  const timer = setInterval(() => void tick(), 60_000);
  timer.unref();
  setTimeout(() => void tick(), 5_000).unref();
  return { stop: () => clearInterval(timer), tick, nightly };
}
