// Reminders. Each rule picks which items it watches (all, one tag, one item, one rule kind, or new
// assignments), when it fires (days before expiry, plus an optional repeat while overdue), who hears about
// it and how (email and/or in the app). Every notification has a dedupe key, so running the job twice in a
// day, or after a restart, never sends the same reminder twice.
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { bindersFor, loadCatalog } from './binder.js';
import { today, fmt } from '../rules/dates.js';
import type { Mailer } from './mailer.js';
import { audit } from '../security/audit.js';
import { loadTagGraph, pilotEffectiveTags, fleetsOf } from './tags.js';

export interface ReminderRule {
  id: number; name: string; scope_type: 'all' | 'tag' | 'item' | 'rule' | 'assigned'; scope_value: string | null;
  days_before: number[]; overdue_every_days: number | null; recipients: string[]; channels: ('email' | 'app')[]; message: string;
}
export interface PlannedNotice {
  ruleId: number; ruleName: string; pilotId: number; pilot: string; itemId: number; item: string;
  userId: number; to: string; recipientRole: string; channel: 'email' | 'app'; subject: string; body: string; dedupeKey: string;
}

export const DEFAULT_RULES = [
  { name: 'Coming due', scope_type: 'all', days_before: [90, 60, 30, 7, 0], overdue_every_days: null, recipients: ['pilot', 'chief_pilot'], channels: ['email', 'app'],
    message: '{item} for {pilot} expires on {date} ({days}). Book the renewal and upload the new record through the Pilot Binder.' },
  { name: 'Overdue', scope_type: 'all', days_before: [], overdue_every_days: 7, recipients: ['chief_pilot', 'admin'], channels: ['email', 'app'],
    message: '{item} for {pilot} expired on {date} ({days}). The pilot may not be current.' },
  { name: 'New requirement', scope_type: 'assigned', days_before: [], overdue_every_days: null, recipients: ['pilot'], channels: ['app'],
    message: '{item} has been added to your requirements ({section}). Upload it when you have it.' },
] as const;

export function seedDefaultReminders(db: DB) {
  if ((db.prepare('SELECT COUNT(*) n FROM reminder_rules').get() as { n: number }).n) return;
  const ins = db.prepare('INSERT INTO reminder_rules (name, scope_type, scope_value, days_before, overdue_every_days, recipients, channels, message) VALUES (?,?,?,?,?,?,?,?)');
  for (const r of DEFAULT_RULES) ins.run(r.name, r.scope_type, null, JSON.stringify(r.days_before), r.overdue_every_days, JSON.stringify(r.recipients), JSON.stringify(r.channels), r.message);
}

const fill = (tpl: string, v: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (m, k) => v[k] ?? m);
const daysText = (d: number) => (d === 0 ? 'today' : d > 0 ? `in ${d} day${d === 1 ? '' : 's'}` : `${-d} day${d === -1 ? '' : 's'} ago`);

export function planReminders(db: DB, onDate = today()): PlannedNotice[] {
  const rules = (db.prepare('SELECT * FROM reminder_rules WHERE active = 1').all() as any[]).map((r) => ({
    ...r, days_before: JSON.parse(r.days_before), recipients: JSON.parse(r.recipients), channels: JSON.parse(r.channels),
  })) as ReminderRule[];
  if (!rules.length) return [];
  const pilots = db.prepare(`SELECT p.id, p.name, p.user_id, u.email, u.status AS user_status FROM pilots p LEFT JOIN users u ON u.id = p.user_id WHERE p.status = 'active'`).all() as any[];
  const staff = db.prepare(`SELECT id, email, role, fleet FROM users WHERE status = 'active' AND role IN ('chief_pilot','training_captain','admin')`).all() as { id: number; email: string; role: string; fleet: string | null }[];
  const cat = loadCatalog(db);
  const g = cat.graph;
  const binders = bindersFor(db, pilots.map((p: { id: number }) => p.id), onDate, cat);
  const assignedAt = db.prepare("SELECT assigned_at FROM assignments WHERE pilot_id = ? AND item_id = ? AND status = 'active'");
  const out: PlannedNotice[] = [];

  for (const p of pilots) {
    const items = binders.get(p.id)!.filter((i) => i.assignment === 'active');
    const eff = pilotEffectiveTags(db, p.id, g);
    // A rule's tag is saved by name from the screen (older rules may hold the id): match either.
    const tags = new Set([...eff].flatMap((id) => [String(id), g.tags.get(id)?.name ?? '']));
    const fleets = fleetsOf(g, eff);
    for (const rule of rules) {
      for (const it of items) {
        if (it.na) continue; // marked not applicable for this pilot
        if (rule.scope_type === 'tag' && !tags.has(String(rule.scope_value))) continue;
        if (rule.scope_type === 'item' && String(it.itemId) !== String(rule.scope_value)) continue;
        if (rule.scope_type === 'rule' && it.rule !== rule.scope_value) continue;
        let mark: string | null = null;
        if (rule.scope_type === 'assigned') {
          if (it.record || it.pending) continue;
          mark = `assigned:${(assignedAt.get(p.id, it.itemId) as { assigned_at: string } | undefined)?.assigned_at ?? ''}`;
        } else {
          const exp = it.record?.expiresOn;
          if (!exp || it.daysLeft == null || it.pending) continue; // a renewal waiting for approval silences reminders
          const d = it.daysLeft;
          // Thresholds fire once they are crossed, not only on the exact day, so a day the server was down (or a
          // record approved late) doesn't skip a reminder; the dedupe key makes each threshold go out once.
          if (d > 0) { const t = rule.days_before.filter((x) => x > 0).sort((a, b) => a - b).find((x) => d <= x); if (t != null) mark = `d${t}`; }
          else if (rule.overdue_every_days && -d >= rule.overdue_every_days) mark = `over${Math.floor(-d / rule.overdue_every_days) * rule.overdue_every_days}`;
          else if (rule.days_before.includes(0)) mark = 'd0'; // the expiry day: the first day it is no longer valid
          if (!mark) continue;
          mark = `${exp}:${mark}`;
        }
        const vars = { pilot: p.name, item: it.name, section: `${it.sectionNum} ${it.sectionName}`, date: it.record?.expiresOn ? fmt(it.record.expiresOn) : '', expiry: it.record?.expiresOn ? fmt(it.record.expiresOn) : '', days: it.daysLeft != null ? daysText(it.daysLeft) : '' };
        const body = fill(rule.message, vars);
        const subject = rule.scope_type === 'assigned' ? `New requirement: ${it.name}` : it.daysLeft! <= 0 ? `Expired: ${it.name} (${p.name})` : `${it.name} expires ${vars.days} (${p.name})`;
        const who: { id: number; email: string; role: string }[] = [];
        for (const r of rule.recipients) {
          if (r === 'pilot') { if (p.user_id && p.user_status === 'active') who.push({ id: p.user_id, email: p.email, role: 'pilot' }); }
          else if (r === 'training_captain') { if (!it.personal) who.push(...staff.filter((s) => s.role === r && s.fleet && fleets.has(s.fleet))); }
          else who.push(...staff.filter((s) => s.role === r));
        }
        const seen = new Set<number>();
        for (const u of who) {
          if (seen.has(u.id)) continue;
          seen.add(u.id);
          for (const ch of rule.channels) {
            out.push({ ruleId: rule.id, ruleName: rule.name, pilotId: p.id, pilot: p.name, itemId: it.itemId, item: it.name, userId: u.id, to: u.email, recipientRole: u.role, channel: ch,
              subject, body, dedupeKey: `${rule.id}|${p.id}|${it.itemId}|${mark}|${u.id}|${ch}` });
          }
        }
      }
    }
  }
  return out;
}

export function previewReminders(db: DB, onDate?: string) {
  const planned = planReminders(db, onDate);
  const already = db.prepare('SELECT 1 FROM notifications WHERE dedupe_key = ?');
  return planned.map((n) => ({ ...n, alreadySent: !!already.get(n.dedupeKey) }));
}

/** The daily job. Records every notice first (so a crash never double-sends), then emails. */
export async function runReminders(db: DB, mailer: Mailer, onDate = today()) {
  const planned = planReminders(db, onDate);
  const ins = db.prepare(`INSERT OR IGNORE INTO notifications (rule_id, user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?,?,?,?,?,?,?,?,?)`);
  const fresh: { id: number; n: PlannedNotice }[] = [];
  db.transaction(() => {
    for (const n of planned) {
      const r = ins.run(n.ruleId, n.userId, n.to, n.channel, n.subject, n.body, n.dedupeKey, nowIso(), n.channel === 'app' ? 'delivered' : 'queued');
      if (r.changes) fresh.push({ id: Number(r.lastInsertRowid), n });
    }
  })();
  let sent = 0, failed = 0;
  for (const f of fresh.filter((x) => x.n.channel === 'email')) {
    if (await deliver(db, mailer, f.id, f.n.to, f.n.subject, f.n.body)) sent++; else failed++;
  }
  const result = { planned: planned.length, new: fresh.length, emailed: sent, failed };
  audit(db, { actorLabel: 'system:reminders', action: 'reminders.run', detail: { date: onDate, ...result } });
  return result;
}

/** One email attempt for a stored notice; records the outcome and counts the attempt. */
async function deliver(db: DB, mailer: Mailer, id: number, to: string, subject: string, body: string) {
  try {
    if (!mailer.enabled) throw new Error('Email not configured');
    await mailer.send(to, subject, `${body}\n\n— Pilot Binder`);
    // 'demo': the beta keeps the message in its outbox and delivers nothing, so it is never shown as sent.
    db.prepare("UPDATE notifications SET status = ?, sent_at = ?, error = NULL, attempts = attempts + 1 WHERE id = ?").run(mailer.demo ? 'demo' : 'sent', nowIso(), id);
    return true;
  } catch (e) {
    db.prepare("UPDATE notifications SET status = 'failed', error = ?, attempts = attempts + 1 WHERE id = ?").run(String((e as Error).message).slice(0, 300), id);
    return false;
  }
}

export const EMAIL_MAX_ATTEMPTS = 4;

/** Hourly: tries again any reminder email that failed in the last 7 days, up to EMAIL_MAX_ATTEMPTS in all. */
export async function retryFailedEmails(db: DB, mailer: Mailer) {
  if (!mailer.enabled) return { retried: 0, sent: 0 };
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const rows = db.prepare("SELECT id, recipient, subject, body FROM notifications WHERE channel = 'email' AND status = 'failed' AND attempts < ? AND created_at >= ? ORDER BY id")
    .all(EMAIL_MAX_ATTEMPTS, since) as { id: number; recipient: string; subject: string; body: string }[];
  let sent = 0;
  for (const r of rows) if (await deliver(db, mailer, r.id, r.recipient, r.subject, r.body)) sent++;
  if (rows.length) audit(db, { actorLabel: 'system:reminders', action: 'reminders.retry', detail: { retried: rows.length, sent } });
  return { retried: rows.length, sent };
}

/** The latest emails (reminders and their outcome), newest first, for the Reminders page's email log. */
export function emailLog(db: DB, limit = 200) {
  return db.prepare(`SELECT n.id, n.recipient, n.subject, n.body, n.created_at, n.sent_at, n.status, n.error, n.attempts, r.name AS rule
    FROM notifications n LEFT JOIN reminder_rules r ON r.id = n.rule_id WHERE n.channel = 'email' ORDER BY n.id DESC LIMIT ?`).all(limit) as
    { id: number; recipient: string; subject: string; body: string; created_at: string; sent_at: string | null; status: string; error: string | null; attempts: number; rule: string | null }[];
}

/** Reminder emails that have used up their tries in the last 7 days: told to admins in the nightly check. */
export function undeliveredEmails(db: DB) {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  return db.prepare("SELECT COUNT(*) AS n, MAX(error) AS error FROM notifications WHERE channel = 'email' AND status = 'failed' AND (attempts >= ? OR created_at < ?) AND created_at >= ?")
    .get(EMAIL_MAX_ATTEMPTS, new Date(Date.now() - 86_400_000).toISOString(), since) as { n: number; error: string | null };
}

/** Uploads and profile changes waiting for approval longer than `days`. */
export function staleApprovals(db: DB, days = 3) {
  const before = new Date(Date.now() - days * 86_400_000).toISOString();
  const records = (db.prepare("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM records WHERE status = 'pending' AND created_at < ?").get(before) as { n: number; oldest: string | null });
  const profile = (db.prepare("SELECT COUNT(*) AS n FROM profile_changes WHERE status = 'pending' AND requested_at < ?").get(before) as { n: number }).n;
  return { records: records.n, profile, oldest: records.oldest, days };
}
