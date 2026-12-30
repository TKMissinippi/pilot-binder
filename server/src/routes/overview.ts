// Dashboard (who and what expires on which day), crew currency, notifications and the audit pack.
import { toBook } from '../lib/rotations.js';
import { restToCheck } from '../lib/rotationRest.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, contentDisposition, realDate } from './util.js';
import { bindersFor, currency, progressOf } from '../lib/binder.js';
import { fliesOf, loadTagGraph, pilotEffectiveTags } from '../lib/tags.js';
import { today, daysBetween } from '../rules/dates.js';
import { openStorageIssues } from '../lib/reconcile.js';
import { buildAuditPack } from '../lib/auditpack.js';
import { hatFor, type Actor } from '../security/permissions.js';
import { nowIso } from '../db/db.js';
import { backupHealth, getJson } from '../lib/backupRun.js';
import { ownMessages } from '../lib/reminders.js';
import { openRestoreReport } from '../lib/afterRestore.js';
import { keyFingerprint } from '../security/crypto.js';
import { VERSION } from '../version.js';
import { adminToolStatus } from '../lib/toolStatus.js';
import { isNewer, readUpdates } from '../lib/updates.js';
import { goLiveItems, goLiveSummary } from '../lib/golive.js';
import { bookedTraining, bookedKey, seesBooking, lapsesOnDuty } from '../lib/crossLinks.js';

/** The master key's stored copies: never confirmed, confirmed for an older key, or not checked for over a year. */
function keyCopiesNote(c: { at: string; fingerprint: string; by: string; second?: unknown } | undefined, now: string): string | null {
  if (!c) return 'Master key copies not confirmed';
  if (c.fingerprint !== now) return 'The master key has changed since its copies were confirmed. Store the new key and confirm again (Admin settings, Master key copies).';
  if (Date.now() - Date.parse(c.at) > 366 * 86_400_000) return 'The master key copies were last checked over a year ago. Check them (key-check) and confirm again (Admin settings).';
  if (!c.second) return `${c.by} confirmed the master key copies. A second person (another admin or the chief pilot) still has to check them (Admin tools, Go-live checklist).`;
  return null;
}

export async function overviewRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db } = ctx;
  const g = guard(ctx);

  const pilotsFor = (a: Actor) => (db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all() as { id: number; name: string }[])
    .filter((p) => ctx.policy.can(a, 'pilot.view', { pilotId: p.id }));

  app.get('/dashboard', async (req) => {
    const a = g.allow(req, 'dashboard.view');
    const q = z.object({ days: z.coerce.number().int().min(7).max(400).default(90), on: realDate().optional() }).parse(req.query);
    const on = q.on ?? today();
    const counts = { expired: 0, due30: 0, due60: 0, due90: 0, missing: 0, pending: 0, current: 0 };
    const upcoming: any[] = []; const missing: any[] = [];
    // How complete each binder is, so a new hire's long list of items not done yet reads as one line per pilot.
    const progress: any[] = [];
    const pilots = pilotsFor(a);
    const binders = bindersFor(db, pilots.map((p) => p.id), on);
    const captainItems = a.role === 'training_captain' ? ctx.policy.captainItems(a) : null;
    // Training already booked on the calendar for a pilot and item (lib/crossLinks.ts), and whether this person may
    // book it: so a line that is expiring says "Training booked" instead of being arranged twice.
    const bookings = ctx.policy.can(a, 'calendar.view') ? bookedTraining(db, today(), pilots.map((p) => p.id)) : new Map();
    const mayBook = ctx.policy.can(a, 'calendar.edit');
    // Nobody books a medical, a passport or a licence as training.
    const papers = new Set((db.prepare("SELECT id FROM training_items WHERE rule IN ('medical', 'document')").all() as { id: number }[]).map((i) => i.id));
    const link = (pilotId: number, itemId: number) => {
      const b = bookings.get(bookedKey(pilotId, itemId));
      return { booked: b && seesBooking(a, b, pilotId) ? { id: b.eventId, on: b.startsOn } : null,
        canBook: mayBook && !papers.has(itemId) && ctx.policy.can(a, 'calendar.edit', { pilotId }) && ctx.policy.can(a, 'calendar.edit', { itemId }) };
    };
    for (const p of pilots) {
      const captainSees = hatFor(a, p.id) === 'training_captain' ? captainItems : null; // their own binder counts in full
      const seen = binders.get(p.id)!.filter((i) => !captainSees || (!i.personal && captainSees(i.itemId)));
      const pr = progressOf(seen);
      if (pr.todo - pr.expired > 0) progress.push({ pilotId: p.id, pilot: p.name, ...pr });
      for (const i of binders.get(p.id)!) {
        if (i.assignment !== 'active') continue;
        // pilotsFor() has already kept only the captain's fleet's pilots; this is the item half of record.view.
        if (captainSees && (i.personal || !captainSees(i.itemId))) continue;
        // Records waiting are counted once each: an item whose status is 'pending' is one of them, not one more.
        // A new item before its "New from" date is neither missing nor expiring: it is in the binders' progress only.
        if (i.status in counts && i.status !== 'pending' && !i.newDueBy) (counts as any)[i.status]++;
        counts.pending += i.pending;
        if (i.status === 'missing') missing.push({ pilotId: p.id, pilot: p.name, itemId: i.itemId, item: i.name, section: `${i.sectionNum} ${i.sectionName}`, essential: i.essential, ...link(p.id, i.itemId) });
        const exp = i.record?.expiresOn;
        if (exp && daysBetween(on, exp) <= q.days) {
          upcoming.push({ date: exp, days: daysBetween(on, exp), pilotId: p.id, pilot: p.name, itemId: i.itemId, item: i.name, section: `${i.sectionNum} ${i.sectionName}`, status: i.status, pending: i.pending > 0, essential: i.essential, ...link(p.id, i.itemId) });
        }
      }
    }
    upcoming.sort((x, y) => x.date.localeCompare(y.date) || x.pilot.localeCompare(y.pilot));
    // The same count as the approval queue's badge: records waiting that this person may approve (never their own).
    const pendingForYou = (db.prepare(`SELECT r.pilot_id, r.item_id, r.entered_by FROM records r JOIN pilots p ON p.id = r.pilot_id
      WHERE r.status = 'pending'`).all() as { pilot_id: number; item_id: number; entered_by: number }[])
      .filter((r) => { const c = { pilotId: r.pilot_id, itemId: r.item_id, record: { entered_by: r.entered_by, pilot_id: r.pilot_id } };
        return ctx.policy.can(a, 'record.view', c) && ctx.policy.can(a, 'record.approve', c); }).length;
    const pendingProfile = ctx.policy.can(a, 'pilot.approveProfile') ? (db.prepare("SELECT COUNT(*) n FROM profile_changes WHERE status = 'pending'").get() as { n: number }).n : 0;
    const admin = a.role === 'admin';
    const backup = admin ? db.prepare("SELECT value FROM settings WHERE key = 'backup.last'").get() as { value: string } | undefined : undefined;
    return {
      on, counts, upcoming, missing, progress, pendingProfile, pendingForYou,
      storage: admin ? { issues: openStorageIssues(db).length, staged: (db.prepare("SELECT COUNT(*) n FROM documents WHERE state = 'staged'").get() as { n: number }).n } : undefined,
      lastBackup: backup ? JSON.parse(backup.value) : undefined,
      backup: admin ? { ...backupHealth(db, ctx.cfg), offsiteDetail: getJson(db, 'backup.offsite') } : undefined,
      // After a full restore: what was undone, for the admins to redo, until one of them marks it done.
      restore: admin ? openRestoreReport(db) : undefined,
      // Rotations: flights the office still has to book in the next days (lib/rotations.ts), and rest problems on
      // the schedule from today on (lib/rotationRest.ts).
      rotations: ctx.policy.can(a, 'rotations.manage') ? { ...toBook(db, today()), rest: restToCheck(db, today()) } : undefined,
      // Someone down to fly on the schedule on or after the day something essential of theirs runs out.
      dutyLapses: ctx.policy.can(a, 'rotations.manage') ? lapsesOnDuty(db, today()).map((l) => ({ ...l, ...link(l.pilotId, l.itemId) })) : undefined,
      keyCopies: admin && !ctx.cfg.beta ? keyCopiesNote(getJson(db, 'key.copies'), keyFingerprint(ctx.key)) : undefined,
    };
  });

  // A status line for each screen on the Admin tools page (admins only).
  app.get('/admin-tools/status', async (req) => {
    g.allow(req, 'settings.manage');
    const out = adminToolStatus(db, ctx.cfg, ctx.cfg.beta ? null : keyCopiesNote(getJson(db, 'key.copies'), keyFingerprint(ctx.key)), { backupDir: ctx.cfg.backupDir, dataDir: ctx.cfg.dataDir, key: ctx.key });
    const golive = goLiveSummary(goLiveItems(db, ctx.cfg, { scanOn: ctx.scanner.mode !== 'off', mailOn: ctx.mailer.enabled, fingerprint: keyFingerprint(ctx.key) }));
    const u = readUpdates(ctx.cfg.dataDir);
    const latest = u.available?.latest;
    out['/updates'] = !u.present ? { text: ctx.cfg.beta ? 'Updates itself' : `Version ${VERSION}`, tone: null }
      : u.status && ['downloading', 'installing'].includes(u.status.state) ? { text: `Installing ${u.status.version}`, tone: 'warn' }
      : u.request ? { text: `${u.request.version} ${u.request.when === 'tonight' ? 'tonight' : 'starting'}`, tone: 'warn' }
      : (u.status?.state === 'rolledback' || u.status?.state === 'failed') && u.status.version === latest?.version ? { text: 'Last update did not go in', tone: 'bad' }
      : latest && isNewer(latest.version, VERSION) ? { text: `${latest.version} is ready to install`, tone: 'warn' }
      : { text: `Up to date (${VERSION})`, tone: 'ok' };
    out['/go-live'] = golive.readyForRealRecords ? { text: 'All done', tone: 'ok' } : { text: `${golive.done} of ${golive.total} done`, tone: ctx.cfg.beta ? null : 'warn' };
    return out;
  });

  app.get('/currency', async (req) => {
    const a = g.allow(req, 'currency.view');
    // Crew currency is about flying: pilots only, not medics, mechanics or other staff.
    const tg = loadTagGraph(db);
    const vis = new Set(pilotsFor(a).map((p) => p.id).filter((id) => fliesOf(tg, pilotEffectiveTags(db, id, tg))));
    const sees = a.role === 'training_captain' ? ctx.policy.captainItems(a) : undefined;
    return currency(db, undefined, sees).filter((c) => vis.has(c.pilotId));
  });

  app.get('/my/notifications', async (req) => {
    if (!req.actor) throw new HttpError(401, 'Please sign in.');
    // The newest of each kind: a morning with a hundred expiry reminders must not push out what was sent back.
    const newest = (kind: string, n: number) => `SELECT id FROM (SELECT id FROM notifications WHERE user_id = @me AND channel = 'app' AND rule_id IS ${kind} ORDER BY id DESC LIMIT ${n})`;
    const rows = db.prepare(`SELECT id, subject, body, created_at, read_at, link, rule_id, dedupe_key FROM notifications
      WHERE id IN (${newest('NULL', 100)} UNION ALL ${newest('NOT NULL', 200)}) ORDER BY id DESC`).all({ me: req.actor.id }) as
      { id: number; subject: string; body: string; created_at: string; read_at: string | null; link: string | null; rule_id: number | null; dedupe_key: string }[];
    const name = db.prepare('SELECT p.name AS pilot, i.name AS item FROM pilots p, training_items i WHERE p.id = ? AND i.id = ?');
    const own = ownMessages(db);
    return rows.map(({ rule_id, dedupe_key, ...n }) => {
      // An expiry reminder's key says whose and which item it is about, and the date it runs out (lib/reminders.ts).
      const [, pilotId, itemId, mark] = rule_id == null ? [] : dedupe_key.split('|');
      const names = pilotId && itemId ? name.get(Number(pilotId), Number(itemId)) as { pilot: string; item: string } | undefined : undefined;
      return { ...n, about: names ? { pilotId: Number(pilotId), itemId: Number(itemId), ...names, expiresOn: /^\d{4}-\d{2}-\d{2}:/.test(mark ?? '') ? mark.slice(0, 10) : null,
        message: names.pilot && own.has(rule_id!) && n.subject !== names.item ? n.body : null } : null };
    });
  });
  app.post('/notifications/:id/read', async (req) => {
    if (!req.actor) throw new HttpError(401, 'Please sign in.');
    db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL').run(nowIso(), idParam(req), req.actor.id);
    return { ok: true };
  });

  // Audit pack: one PDF per pilot for a Transport Canada inspection: what is current, with approvals and optionally
  // the documents themselves appended. ?history=1 makes the history pack: every earlier version, the Archive and the
  // audit trail as well.
  app.get('/pilots/:id/audit-pack.pdf', async (req, reply) => {
    const id = idParam(req);
    const a = g.allow(req, 'auditpack.export', { pilotId: id });
    g.allow(req, 'pilot.view', { pilotId: id });
    if (!db.prepare('SELECT 1 FROM pilots WHERE id = ?').get(id)) throw new HttpError(404, 'No such pilot');
    const q = z.object({ documents: z.enum(['0', '1']).default('1'), history: z.enum(['0', '1']).default('0') }).parse(req.query);
    const history = q.history === '1';
    const withDocs = q.documents === '1' && ctx.policy.can(a, 'document.view', { pilotId: id });
    const pdf = await buildAuditPack(ctx, id, { withDocuments: withDocs, generatedBy: a.name, actor: a, history });
    g.log(req, 'auditpack.exported', 'pilot', id, { withDocuments: withDocs, history, bytes: pdf.length });
    const name = (db.prepare('SELECT folder FROM pilots WHERE id = ?').get(id) as { folder: string }).folder;
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', contentDisposition('attachment', `${history ? 'Audit pack with history' : 'Audit pack'} ${name} ${today()}.pdf`));
    return reply.send(Buffer.from(pdf));
  });
}
