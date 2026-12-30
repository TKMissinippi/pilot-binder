// Reminders: the rules, the emails sent, and what would go out.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, changesBetween, realDate } from '../util.js';
import { previewReminders, previewByPerson, runReminders, emailLog, retryNotSent, buildSummaries } from '../../lib/reminders.js';
import { brandForEmail } from '../../lib/branding.js';
import { emailPreviewHtml } from '../../lib/emailLayout.js';

const isoDate = realDate();

export async function reminderRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, cfg } = ctx;
  const g = guard(ctx);

  // ---------- Reminders ----------
  const ReminderBody = z.object({
    name: z.string().min(1).max(120),
    scopeType: z.enum(['all', 'tag', 'item', 'rule', 'assigned']), scopeValue: z.string().max(60).nullable().optional(),
    daysBefore: z.array(z.number().int().min(0).max(365)).max(10),
    overdueEveryDays: z.number().int().min(1).max(90).nullable().optional(),
    recipients: z.array(z.enum(['pilot', 'chief_pilot', 'training_captain', 'admin'])).min(1),
    channels: z.array(z.enum(['email', 'app'])).min(1),
    message: z.string().min(1).max(2000), active: z.boolean().default(true),
  });
  const reminderRow = (r: any) => ({ ...r, days_before: JSON.parse(r.days_before), recipients: JSON.parse(r.recipients), channels: JSON.parse(r.channels), active: !!r.active });
  app.get('/reminders', async (req) => { g.allow(req, 'reminders.manage'); return (db.prepare('SELECT * FROM reminder_rules ORDER BY name').all() as any[]).map(reminderRow); });
  const saveReminder = (id: number | null, b: z.infer<typeof ReminderBody>) => {
    const vals = [b.name, b.scopeType, b.scopeValue ?? null, JSON.stringify([...new Set(b.daysBefore)].sort((x, y) => y - x)), b.overdueEveryDays ?? null, JSON.stringify(b.recipients), JSON.stringify(b.channels), b.message, +b.active];
    if (id == null) return Number(db.prepare('INSERT INTO reminder_rules (name, scope_type, scope_value, days_before, overdue_every_days, recipients, channels, message, active) VALUES (?,?,?,?,?,?,?,?,?)').run(...vals).lastInsertRowid);
    db.prepare('UPDATE reminder_rules SET name=?, scope_type=?, scope_value=?, days_before=?, overdue_every_days=?, recipients=?, channels=?, message=?, active=? WHERE id=?').run(...vals, id);
    return id;
  };
  app.post('/reminders', async (req) => { g.allow(req, 'reminders.manage'); const b = ReminderBody.parse(req.body); const id = saveReminder(null, b); g.log(req, 'reminder.created', 'reminder', id, b); return { id }; });
  const reminderAsSaved = (id: number): Record<string, unknown> => {
    const r = db.prepare('SELECT * FROM reminder_rules WHERE id = ?').get(id) as any;
    return r ? { name: r.name, scopeType: r.scope_type, scopeValue: r.scope_value, daysBefore: JSON.parse(r.days_before), overdueEveryDays: r.overdue_every_days, recipients: JSON.parse(r.recipients), channels: JSON.parse(r.channels), message: r.message, active: !!r.active } : {};
  };
  app.put('/reminders/:id', async (req) => {
    g.allow(req, 'reminders.manage'); const id = idParam(req); const b = ReminderBody.parse(req.body);
    const before = reminderAsSaved(id);
    saveReminder(id, b);
    g.log(req, 'reminder.updated', 'reminder', id, { ...b, changes: changesBetween(before, reminderAsSaved(id)) });
    return { ok: true };
  });
  app.delete('/reminders/:id', async (req) => { g.allow(req, 'reminders.manage'); const id = idParam(req); db.prepare('UPDATE reminder_rules SET active = 0 WHERE id = ?').run(id); g.log(req, 'reminder.disabled', 'reminder', id); return { ok: true }; });
  app.get('/reminders/emails', async (req) => {
    g.allow(req, 'reminders.manage');
    return { demo: !!ctx.mailer.demo, configured: ctx.mailer.enabled, emails: emailLog(db) };
  });
  // One email from the log as people see it in Outlook: the logo, the photo and the layout (pictures inlined here).
  app.get('/reminders/emails/:id/view', async (req, reply) => {
    g.allow(req, 'reminders.manage');
    const n = db.prepare("SELECT subject, body FROM notifications WHERE id = ? AND channel = 'email'").get(idParam(req)) as { subject: string; body: string } | undefined;
    if (!n) throw new HttpError(404, 'No such email.');
    reply.header('content-security-policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox allow-popups allow-popups-to-escape-sandbox");
    reply.header('cache-control', 'no-store');
    return reply.type('text/html; charset=utf-8').send(emailPreviewHtml(n.subject, n.body, brandForEmail(db, cfg.dataDir)));
  });
  // Try again: once email is fixed, every email of the last week that was not sent goes out (each person still gets each once).
  app.post('/reminders/emails/retry', async (req) => {
    g.allow(req, 'reminders.manage');
    if (!ctx.mailer.enabled) throw new HttpError(400, "Email isn't set up. Ask IT.");
    const r = await retryNotSent(db, ctx.mailer);
    g.log(req, 'reminders.retry_now', 'reminder', undefined, r);
    return r;
  });
  // An example of the morning email for the Change a reminder screen, made from the example shown beside it.
  app.get('/reminders/example-email', async (req, reply) => {
    g.allow(req, 'reminders.manage');
    const q = z.object({ pilot: z.string().max(120), item: z.string().max(200), on: isoDate.optional(), days: z.coerce.number().int().min(-3650).max(3650).optional(),
      kind: z.enum(['due', 'overdue', 'new']), staff: z.coerce.number().int().min(0).max(1).default(0) }).parse(req.query);
    const n = { ruleId: 0, ruleName: '', pilotId: 0, pilot: q.pilot, itemId: 0, item: q.item, userId: 0, to: '', recipientName: q.staff ? 'Chief Pilot' : q.pilot, recipientRole: q.staff ? 'chief_pilot' : 'pilot',
      channel: 'email' as const, subject: '', body: '', dedupeKey: '', kind: q.kind, by: 'pilot' as const, expiresOn: q.on ?? null, daysLeft: q.days ?? null };
    const [sum] = buildSummaries([n], undefined, cfg.publicUrl);
    reply.header('content-security-policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox");
    reply.header('cache-control', 'no-store');
    return reply.type('text/html; charset=utf-8').send(emailPreviewHtml(sum.subject, sum.body, brandForEmail(db, cfg.dataDir)));
  });
  // The same job the server runs each morning at the reminder hour. Safe to press again: nobody gets a notice twice.
  app.post('/reminders/run', async (req) => {
    g.allow(req, 'reminders.manage');
    const r = await runReminders(db, ctx.mailer, undefined, cfg.publicUrl);
    g.log(req, 'reminders.run_now', 'reminder', undefined, r);
    return r;
  });
  app.get('/reminders/preview', async (req) => {
    g.allow(req, 'reminders.manage');
    const q = z.object({ date: isoDate.optional() }).parse(req.query);
    return previewReminders(db, q.date);
  });
  // The same, one row per person, with the summary email each would get.
  app.get('/reminders/people', async (req) => {
    g.allow(req, 'reminders.manage');
    const q = z.object({ date: isoDate.optional() }).parse(req.query);
    return previewByPerson(db, q.date, cfg.publicUrl);
  });
}
