// Reminders. Each rule picks which items it watches (all, one tag, one item, one rule kind, or new
// assignments), when it fires (days before expiry, plus an optional repeat while overdue), who hears about
// it and how (email and/or in the app). Every notice has a dedupe key, so running the job twice in a day, or
// after a restart, never sends the same reminder twice.
// In-app notices go out one per item. Email does not: each person gets ONE summary email a day listing every
// item that came due or went overdue for them that day (the chief pilot's lists every pilot). The per-item
// email notices are still recorded, as 'email_item' rows, so each threshold is counted only once.
import crypto from 'node:crypto';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { bindersFor, loadCatalog } from './binder.js';
import { today, fmt } from '../rules/dates.js';
import { heldBack, type Mailer } from './mailer.js';
import { audit } from '../security/audit.js';
import { makePolicy } from '../security/permissions.js';
import { accessOf, actorFor } from '../security/access.js';
import { effectiveTags, fleetsOf } from './tags.js';
import { aboutOf, noticeAccess } from './noticeAccess.js';

export interface ReminderRule {
  id: number; name: string; scope_type: 'all' | 'tag' | 'item' | 'rule' | 'assigned'; scope_value: string | null;
  days_before: number[]; overdue_every_days: number | null; recipients: string[]; channels: ('email' | 'app')[]; message: string;
}
export interface PlannedNotice {
  ruleId: number; ruleName: string; pilotId: number; pilot: string; itemId: number; item: string;
  userId: number; to: string; recipientName: string; recipientRole: string; channel: 'email' | 'app'; subject: string; body: string; dedupeKey: string;
  /** due: expires soon; overdue: expired; new: newly added requirement. by: who gets it into the binder. */
  kind: 'due' | 'overdue' | 'new'; by: 'pilot' | 'office'; expiresOn: string | null; daysLeft: number | null;
}

/** What to do next, by who files the item. Office-filed checks never tell the pilot to upload anything. */
const TODO = { pilot: 'Send it through the My Binder app once you have it.', office: 'The office books and files this one.' };
const OLD_MESSAGES: [string, number][] = [
  ['{item} for {pilot} expires on {date} ({days}). Book the renewal and upload the new record through PTR.', 0],
  ['{item} has been added to your requirements ({section}). Upload it when you have it.', 2],
];

export const DEFAULT_RULES = [
  { name: 'Coming due', scope_type: 'all', days_before: [90, 60, 30, 7, 0], overdue_every_days: null, recipients: ['pilot', 'chief_pilot'], channels: ['email', 'app'],
    message: '{item} for {pilot} expires on {date} ({days}). {todo}' },
  { name: 'Overdue', scope_type: 'all', days_before: [], overdue_every_days: 7, recipients: ['chief_pilot', 'admin'], channels: ['email', 'app'],
    message: '{item} for {pilot} expired on {date} ({days}). The pilot may not be current.' },
  { name: 'New requirement', scope_type: 'assigned', days_before: [], overdue_every_days: null, recipients: ['pilot'], channels: ['app'],
    message: '{item} has been added to your requirements ({section}). {todo}' },
] as const;

/** Rules whose message the office wrote itself: their notices show those words, not the usual short line. */
export function ownMessages(db: DB) {
  const stock = new Set<string>(DEFAULT_RULES.map((r) => r.message));
  return new Set((db.prepare('SELECT id, message FROM reminder_rules').all() as { id: number; message: string }[]).filter((r) => !stock.has(r.message)).map((r) => r.id));
}

export function seedDefaultReminders(db: DB) {
  // Installs from before {todo}: the old default told pilots to upload even checks the office files.
  for (const [old, i] of OLD_MESSAGES) db.prepare('UPDATE reminder_rules SET message = ? WHERE message = ?').run(DEFAULT_RULES[i].message, old);
  if ((db.prepare('SELECT COUNT(*) n FROM reminder_rules').get() as { n: number }).n) return;
  const ins = db.prepare('INSERT INTO reminder_rules (name, scope_type, scope_value, days_before, overdue_every_days, recipients, channels, message) VALUES (?,?,?,?,?,?,?,?)');
  for (const r of DEFAULT_RULES) ins.run(r.name, r.scope_type, null, JSON.stringify(r.days_before), r.overdue_every_days, JSON.stringify(r.recipients), JSON.stringify(r.channels), r.message);
}

const BY_SHORT = { pilot: 'You send it', office: 'Office files it' };
/** A pilot's own notice on their phone, in a few words. */
export function shortBody(kind: 'due' | 'overdue' | 'new', expiresOn: string | null, by: 'pilot' | 'office') {
  const when = kind === 'new' ? 'New' : expiresOn ? `${kind === 'overdue' ? 'Expired' : 'Expires'} ${fmt(expiresOn)}` : kind === 'overdue' ? 'Expired' : 'Due soon';
  return `${when} · ${BY_SHORT[by]}`;
}
const fill = (tpl: string, v: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (m, k) => v[k] ?? m);
const daysText = (d: number) => (d === 0 ? 'today' : d > 0 ? `in ${d} day${d === 1 ? '' : 's'}` : `${-d} day${d === -1 ? '' : 's'} ago`);

export function planReminders(db: DB, onDate = today()): PlannedNotice[] {
  const rules = (db.prepare('SELECT * FROM reminder_rules WHERE active = 1').all() as any[]).map((r) => ({
    ...r, days_before: JSON.parse(r.days_before), recipients: JSON.parse(r.recipients), channels: JSON.parse(r.channels),
  })) as ReminderRule[];
  if (!rules.length) return [];
  const pilots = db.prepare(`SELECT p.id, p.name, p.user_id, u.email, u.name AS user_name, u.status AS user_status FROM pilots p LEFT JOIN users u ON u.id = p.user_id WHERE p.status = 'active'`).all() as any[];
  // Everyone holding a staff role, with all they hold: a chief pilot who is also a training captain hears as both.
  const staff = (db.prepare(`SELECT id, email, name, role FROM users WHERE status = 'active' AND role IN ('chief_pilot','training_captain','admin')`).all() as { id: number; email: string; name: string; role: string }[])
    .map((s) => ({ ...s, ...accessOf(db, s.id) }));
  const cat = loadCatalog(db);
  const g = cat.graph;
  // A training captain hears only about what they may open: their fleet's pilots (checked below) and, of those,
  // their fleet's and general items, never personal ones (the same rule as record.view, the binder and the dashboard).
  const policy = makePolicy(db);
  const captainSees = new Map(staff.filter((s) => s.fleets.length)
    .map((s) => [s.id, policy.captainItems({ id: s.id, role: 'training_captain', roles: ['training_captain'], fleets: s.fleets, pilotId: null, name: s.name })]));
  const binders = bindersFor(db, pilots.map((p: { id: number }) => p.id), onDate, cat);
  // Read together, not once per pilot and item.
  const assignedAt = new Map(rules.some((r) => r.scope_type === 'assigned')
    ? (db.prepare("SELECT pilot_id, item_id, assigned_at FROM assignments WHERE status = 'active'").all() as { pilot_id: number; item_id: number; assigned_at: string }[]).map((r) => [`${r.pilot_id}:${r.item_id}`, r.assigned_at]) : []);
  const given = new Map<number, number[]>();
  for (const r of db.prepare('SELECT pilot_id, tag_id FROM pilot_tags').all() as { pilot_id: number; tag_id: number }[]) (given.get(r.pilot_id) ?? given.set(r.pilot_id, []).get(r.pilot_id)!).push(r.tag_id);
  const out: PlannedNotice[] = [];

  for (const p of pilots) {
    const items = binders.get(p.id)!.filter((i) => i.assignment === 'active');
    const eff = effectiveTags(g, given.get(p.id) ?? []);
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
          mark = `assigned:${assignedAt.get(`${p.id}:${it.itemId}`) ?? ''}`;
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
        const vars = { pilot: p.name, item: it.name, section: `${it.sectionNum} ${it.sectionName}`, date: it.record?.expiresOn ? fmt(it.record.expiresOn) : '', expiry: it.record?.expiresOn ? fmt(it.record.expiresOn) : '', days: it.daysLeft != null ? daysText(it.daysLeft) : '', todo: TODO[it.by] };
        const body = fill(rule.message, vars);
        const subject = rule.scope_type === 'assigned' ? `New requirement: ${it.name}` : it.daysLeft! <= 0 ? `Expired: ${it.name} (${p.name})` : `${it.name} expires ${vars.days} (${p.name})`;
        const kind: PlannedNotice['kind'] = rule.scope_type === 'assigned' ? 'new' : it.daysLeft! <= 0 ? 'overdue' : 'due';
        const who: { id: number; email: string; name: string; role: string }[] = [];
        for (const r of rule.recipients) {
          if (r === 'pilot') { if (p.user_id && p.user_status === 'active') who.push({ id: p.user_id, email: p.email, name: p.user_name ?? p.name, role: 'pilot' }); }
          // (Not about their own record: that reaches them as the pilot, if the rule tells pilots.)
          else if (r === 'training_captain') who.push(...staff.filter((s) => s.id !== p.user_id && s.fleets.some((f) => fleets.has(f)) && captainSees.get(s.id)!(it.itemId)));
          else who.push(...staff.filter((s) => (s.roles as string[]).includes(r)));
        }
        const seen = new Set<number>();
        // The pilot's own copy talks to them, not about them: no "(Avery Tremblay)" or "for Avery Tremblay".
        const ownSubject = rule.scope_type === 'assigned' ? subject : it.daysLeft! <= 0 ? `Expired: ${it.name}` : `${it.name} expires ${vars.days}`;
        const ownBody = fill(rule.message.replace(/ for \{pilot\}/g, ''), vars);
        for (const u of who) {
          if (seen.has(u.id)) continue;
          seen.add(u.id);
          const own = u.id === p.user_id;
          for (const ch of rule.channels) {
            // The pilot's own phone notice is short: the item as the title, then "New · You send it" or
            // "Expires Feb 1, 2027 · You send it". Emails and staff notices keep the rule's message.
            const short = own && ch === 'app';
            out.push({ ruleId: rule.id, ruleName: rule.name, pilotId: p.id, pilot: p.name, itemId: it.itemId, item: it.name, userId: u.id, to: u.email, recipientName: u.name, recipientRole: u.role, channel: ch,
              subject: short ? it.name : own ? ownSubject : subject, body: short ? shortBody(kind, it.record?.expiresOn ?? null, it.by) : own ? ownBody : body, kind, by: it.by, expiresOn: it.record?.expiresOn ?? null, daysLeft: it.daysLeft ?? null, dedupeKey: `${rule.id}|${p.id}|${it.itemId}|${mark}|${u.id}|${ch}` });
          }
        }
      }
    }
  }
  return out;
}

/** When each of these notices went out, for those that did. */
function wentOut(db: DB, planned: PlannedNotice[]): Map<string, string> {
  return new Map((db.prepare('SELECT dedupe_key, created_at FROM notifications WHERE dedupe_key IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(planned.map((n) => n.dedupeKey))) as { dedupe_key: string; created_at: string }[]).map((r) => [r.dedupe_key, r.created_at]));
}

export function previewReminders(db: DB, onDate?: string) {
  const planned = planReminders(db, onDate);
  const sent = wentOut(db, planned);
  return planned.map((n) => ({ ...n, alreadySent: sent.has(n.dedupeKey) }));
}

export interface Summary { userId: number; to: string; name: string; role: string; items: PlannedNotice[]; subject: string; body: string }

const bullet = (x: PlannedNotice, staff: boolean) => {
  const what = staff ? `${x.pilot}: ${x.item}` : x.item;
  if (x.kind === 'new' || !x.expiresOn) return `  - ${what}${x.kind === 'new' ? ' (new requirement)' : ''}`;
  return `  - ${what}, ${x.kind === 'overdue' ? 'expired' : 'expires'} ${fmt(x.expiresOn)} (${daysText(x.daysLeft ?? 0)})`;
};

/** One email per person: everything that came due, went overdue or was newly required for them today.
 *  Pilots read about their own items; the chief pilot, training captains and admins get one roll-up. */
export function buildSummaries(notices: PlannedNotice[], onDate = today(), baseUrl?: string): Summary[] {
  const base = baseUrl?.replace(/\/$/, '');
  const byUser = new Map<number, PlannedNotice[]>();
  for (const n of notices) if (n.channel === 'email') (byUser.get(n.userId) ?? byUser.set(n.userId, []).get(n.userId)!).push(n);
  const out: Summary[] = [];
  for (const [userId, all] of byUser) {
    // The same item can be picked by two rules (say "Coming due" and a BE20 rule): list it once.
    const seen = new Set<string>();
    const items = all.filter((n) => { const k = `${n.pilotId}|${n.itemId}|${n.kind}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => (a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9) || a.pilot.localeCompare(b.pilot) || a.item.localeCompare(b.item));
    const first = all[0];
    const staff = first.recipientRole !== 'pilot';
    const of = (k: PlannedNotice['kind']) => items.filter((x) => x.kind === k);
    const counts = ([['overdue', of('overdue')], ['coming due', of('due')], ['new', of('new')]] as const).filter(([, l]) => l.length).map(([h, l]) => `${l.length} ${h}`);
    // Staff read by urgency; a pilot reads by what they have to do, so office-filed checks never ask them to send anything.
    const groups: [string, PlannedNotice[]][] = staff
      ? [['Overdue', of('overdue')], ['Coming due', of('due')], ['New requirements', of('new')]]
      : [['For you to send', items.filter((x) => x.by === 'pilot')], ['The office books and files these', items.filter((x) => x.by === 'office')]];
    const pilots = new Set(items.map((x) => x.pilotId)).size;
    const lines = [`Hi ${(first.recipientName || '').split(' ')[0] || 'there'},`, ''];
    lines.push(staff ? `Summary for ${fmt(onDate)}: ${items.length} item${items.length === 1 ? '' : 's'} for ${pilots} pilot${pilots === 1 ? '' : 's'}.` : 'Here is what is coming up.', '');
    for (const [h, l] of groups) {
      if (!l.length) continue;
      lines.push(`${h} (${l.length}):`, ...l.map((x) => bullet(x, staff)));
      if (h === 'For you to send') lines.push(`Send them through the My Binder app${base ? `: ${base}/pilot/` : '.'}`);
      lines.push('');
    }
    if (staff && base) lines.push(`Open the dashboard: ${base}/`);
    out.push({ userId, to: first.to, name: first.recipientName, role: first.recipientRole, items,
      subject: `Missinippi Airways Portal${staff ? ' daily summary' : ''}: ${counts.join(', ')}`, body: lines.join('\n').trim() });
  }
  return out.sort((a, b) => (a.role === 'pilot' ? 1 : 0) - (b.role === 'pilot' ? 1 : 0) || a.name.localeCompare(b.name));
}

/** The Reminders page: per person, what that day's run sends them (or has sent them already), and the summary email
 *  still to go. What went out on an earlier day is left out. */
export function previewByPerson(db: DB, onDate = today(), baseUrl?: string) {
  const all = planReminders(db, onDate);
  const sent = wentOut(db, all);
  // The company's day for a time, worked out once per minute of the clock: one run writes hundreds of notices together.
  const days = new Map<string, string>();
  const dayOf = (at: string) => { const k = at.slice(0, 16); return days.get(k) ?? days.set(k, today(new Date(at))).get(k)!; };
  const planned = all.map((n) => ({ ...n, alreadySent: sent.has(n.dedupeKey) })).filter((n) => !n.alreadySent || dayOf(sent.get(n.dedupeKey)!) === onDate);
  const fresh = planned.filter((n) => !n.alreadySent);
  const listed = new Map(buildSummaries(planned, onDate, baseUrl).map((s) => [s.userId, s.items.length]));
  const emails = new Map(buildSummaries(fresh, onDate, baseUrl).map((s) => [s.userId, s]));
  const people = new Map<number, { userId: number; name: string; role: string; emailItems: number; appItems: number; alreadySent: number; email: { subject: string; body: string } | null; emailStatus: string | null }>();
  const inApp = new Set<string>();
  // What happened to the summary email this person was sent on that day, if any: never "already sent" when it failed.
  // Found by the start of the key (the unique index on it), for everyone at once; the newest wins.
  const sentToday = new Map((db.prepare(`SELECT n.user_id, n.status FROM json_each(?) k CROSS JOIN notifications n ON n.dedupe_key >= k.value AND n.dedupe_key < k.value || '~'
    WHERE +n.channel = 'email' AND n.rule_id IS NULL ORDER BY n.id`).all(JSON.stringify([...new Set(planned.map((n) => n.userId))].map((id) => `summary|${id}|${onDate}|`))) as
    { user_id: number; status: string }[]).map((r) => [r.user_id, r.status]));
  for (const n of planned) {
    const p = people.get(n.userId) ?? { userId: n.userId, name: n.recipientName, role: n.recipientRole, emailItems: listed.get(n.userId) ?? 0, appItems: 0, alreadySent: 0, email: null,
      emailStatus: sentToday.get(n.userId) ?? null };
    if (n.alreadySent) p.alreadySent++;
    // Two rules can pick the same item: one line in their notifications, so counted once, as in the email.
    const k = `${n.userId}|${n.pilotId}|${n.itemId}`;
    if (n.channel === 'app' && !inApp.has(k)) { inApp.add(k); p.appItems++; }
    people.set(n.userId, p);
  }
  for (const [id, s] of emails) Object.assign(people.get(id)!, { email: { subject: s.subject, body: s.body } });
  return [...people.values()].sort((a, b) => (a.role === 'pilot' ? 1 : 0) - (b.role === 'pilot' ? 1 : 0) || a.name.localeCompare(b.name));
}

/** The daily job. Records every notice first (so a crash never double-sends), then emails one summary each. */
export async function runReminders(db: DB, mailer: Mailer, onDate = today(), baseUrl?: string) {
  const planned = planReminders(db, onDate);
  const ins = db.prepare(`INSERT OR IGNORE INTO notifications (rule_id, user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?,?,?,?,?,?,?,?,?)`);
  const fresh: PlannedNotice[] = [];
  const summaries: { id: number; s: Summary }[] = [];
  db.transaction(() => {
    for (const n of planned) {
      // Email notices are only a ledger (status 'in_summary'): what is emailed is the summary below.
      const r = ins.run(n.ruleId, n.userId, n.to, n.channel === 'app' ? 'app' : 'email_item', n.subject, n.body, n.dedupeKey, nowIso(), n.channel === 'app' ? 'delivered' : 'in_summary');
      if (r.changes) fresh.push(n);
    }
    for (const s of buildSummaries(fresh, onDate, baseUrl)) {
      const r = ins.run(null, s.userId, s.to, 'email', s.subject, s.body, `summary|${s.userId}|${onDate}|${crypto.randomUUID()}`, nowIso(), 'queued');
      summaries.push({ id: Number(r.lastInsertRowid), s });
    }
  })();
  let sent = 0, failed = 0;
  for (const { id, s } of summaries) {
    if (await deliver(db, mailer, id, s.to, s.subject, s.body)) sent++; else failed++;
  }
  const result = { planned: planned.length, new: fresh.length, emailed: sent, failed };
  audit(db, { actorLabel: 'system:reminders', action: 'reminders.run', detail: { date: onDate, ...result } });
  return result;
}

/** One email attempt for a stored notice; records the outcome and counts the attempt. */
export async function deliver(db: DB, mailer: Mailer, id: number, to: string, subject: string, body: string) {
  try {
    if (!mailer.enabled) throw new Error('Email not configured');
    await mailer.send(to, subject, `${body}\n\n— Missinippi Airways Portal`);
    // 'demo': the beta keeps the message in its outbox and delivers nothing, so it is never shown as sent.
    db.prepare("UPDATE notifications SET status = ?, sent_at = ?, error = NULL, attempts = attempts + 1 WHERE id = ?").run(heldBack(mailer, to) ? 'demo' : 'sent', nowIso(), id);
    return true;
  } catch (e) {
    db.prepare("UPDATE notifications SET status = 'failed', error = ?, attempts = attempts + 1 WHERE id = ?").run(String((e as Error).message).slice(0, 300), id);
    return false;
  }
}

export const EMAIL_MAX_ATTEMPTS = 4;

interface FailedEmail { id: number; user_id: number | null; recipient: string; subject: string; body: string; rule_id: number | null; dedupe_key: string; created_at: string; email: string | null; active: number }
const FAILED = `SELECT n.id, n.user_id, n.recipient, n.subject, n.body, n.rule_id, n.dedupe_key, n.created_at, u.email,
  (u.status = 'active' AND (u.access_expires_at IS NULL OR u.access_expires_at > ?)) AS active
  FROM notifications n LEFT JOIN users u ON u.id = n.user_id WHERE n.channel = 'email' AND n.status = 'failed' AND n.created_at >= ?`;

/** Of the emails that failed, those that may still go, to the address the person has now. An email can wait a week, and
 *  by then its reader may have left or may no longer see what it names: that one is set aside and never sent. */
function stillToSend(db: DB, rows: FailedEmail[]): FailedEmail[] {
  const policy = makePolicy(db);
  const access = new Map<number, ReturnType<typeof noticeAccess>>();
  const lines = db.prepare(`SELECT rule_id, dedupe_key FROM notifications WHERE user_id = ? AND channel = 'email_item' AND created_at <= ? AND created_at >= ?`);
  return rows.filter((r) => {
    if (r.user_id == null) return true; // not about anyone's account
    let ok = !!r.active;
    if (ok) {
      const a = access.get(r.user_id) ?? access.set(r.user_id, noticeAccess(db, policy, actorFor(db, r.user_id))).get(r.user_id)!;
      // A daily summary names every item recorded with it, in the same run.
      ok = r.dedupe_key.startsWith('summary|')
        ? (lines.all(r.user_id, r.created_at, new Date(Date.parse(r.created_at) - 10 * 60_000).toISOString()) as { rule_id: number | null; dedupe_key: string }[])
          .every((l) => { const about = aboutOf(l); return !about || a.item(about.pilotId, about.itemId); })
        : a.notice(r);
    }
    if (!ok) { db.prepare("UPDATE notifications SET status = 'not_needed' WHERE id = ?").run(r.id); return false; }
    if (r.email && r.email !== r.recipient) { db.prepare('UPDATE notifications SET recipient = ? WHERE id = ?').run(r.email, r.id); r.recipient = r.email; }
    return true;
  });
}

/** Hourly: tries again any reminder email that failed in the last 7 days, up to EMAIL_MAX_ATTEMPTS in all. */
export async function retryFailedEmails(db: DB, mailer: Mailer) {
  if (!mailer.enabled) return { retried: 0, sent: 0 };
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const rows = stillToSend(db, db.prepare(`${FAILED} AND n.attempts < ? ORDER BY n.id`).all(nowIso(), since, EMAIL_MAX_ATTEMPTS) as FailedEmail[]);
  let sent = 0;
  for (const r of rows) if (await deliver(db, mailer, r.id, r.recipient, r.subject, r.body)) sent++;
  if (rows.length) audit(db, { actorLabel: 'system:reminders', action: 'reminders.retry', detail: { retried: rows.length, sent } });
  return { retried: rows.length, sent };
}

/** The latest emails (reminders and approval notices) once tried, and their outcome, newest first, for the Reminders page's email log. */
export function emailLog(db: DB, limit = 200) {
  return db.prepare(`SELECT n.id, n.recipient, u.name, n.subject, n.body, n.created_at, n.sent_at, n.status, n.error, n.attempts, r.name AS rule,
    CASE WHEN n.dedupe_key LIKE 'summary|%' THEN 'summary' ELSE 'notice' END AS kind
    FROM notifications n LEFT JOIN reminder_rules r ON r.id = n.rule_id LEFT JOIN users u ON u.id = n.user_id
    WHERE n.id IN (SELECT id FROM notifications INDEXED BY notifications_email WHERE channel = 'email' AND status NOT IN ('queued', 'not_needed') ORDER BY id DESC LIMIT ?) ORDER BY n.id DESC`).all(limit) as
    { id: number; recipient: string; name: string | null; subject: string; body: string; created_at: string; sent_at: string | null; status: string; error: string | null; attempts: number; rule: string | null; kind: 'summary' | 'notice' }[];
}

/** Try again: every email of the last 7 days that was not sent, whatever its tries (for once email is fixed). */
export async function retryNotSent(db: DB, mailer: Mailer) {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const rows = stillToSend(db, db.prepare(`${FAILED} ORDER BY n.id`).all(nowIso(), since) as FailedEmail[]);
  let sent = 0;
  for (const r of rows) if (await deliver(db, mailer, r.id, r.recipient, r.subject, r.body)) sent++;
  return { tried: rows.length, sent };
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
