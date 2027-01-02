// The numbers beside the menu, in one answer (they were six or seven requests every time a screen opened).
// Each number is worked out for the person asking, with the same permission checks as the page it stands for, and
// only what the number needs is read. test/menuCounts.test.ts compares every number with its page for every role.
// Read only: new required reading is handed out by its own pages and the job that runs every ten minutes.
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/db.js';
import { guard } from './util.js';
import { today } from '../rules/dates.js';
import type { Actor, Policy } from '../security/permissions.js';
import { sentBy } from '../lib/sent.js';
import { mayBringOutsider, whyNotSign, workflowOf, type SubmissionRow } from '../lib/formFlow.js';
import { lateCount } from '../integrations/aerostudies/assignments.js';

export interface MenuCounts {
  /** Notifications not read yet, expiry reminders left out: they have their own tab and would drown the count. */
  unread: number;
  /** Records waiting that this person may approve. */
  approvals: number;
  /** Check forms where it is this person's turn to sign (or to bring in the outside signer). */
  toSign: number;
  /** What this person sent that was sent back (keys, as in Sent for approval: the browser leaves out those marked done). */
  sentBack: string[];
  /** Documents this person must read and sign. */
  reading: number;
  /** People past the due date of something to read and sign (admins and the chief pilot). */
  readingLate: number;
  /** AeroStudies courses past their deadline (admins). */
  coursesLate: number;
}

/** Unread among what Notifications lists: the newest 100 messages and the newest 200 expiry reminders. */
function unreadFor(db: DB, userId: number): number {
  const messages = (db.prepare(`SELECT COUNT(*) AS n FROM (SELECT read_at FROM notifications WHERE user_id = ? AND channel = 'app' AND rule_id IS NULL ORDER BY id DESC LIMIT 100)
    WHERE read_at IS NULL`).get(userId) as { n: number }).n;
  // A reminder whose pilot or item is gone is listed with the messages (routes/overview.ts).
  const reminders = db.prepare(`SELECT dedupe_key FROM (SELECT dedupe_key, read_at FROM notifications WHERE user_id = ? AND channel = 'app' AND rule_id IS NOT NULL ORDER BY id DESC LIMIT 200)
    WHERE read_at IS NULL`).all(userId) as { dedupe_key: string }[];
  if (!reminders.length) return messages;
  const ids = (table: 'pilots' | 'training_items') => new Set((db.prepare(`SELECT id FROM ${table}`).all() as { id: number }[]).map((r) => r.id));
  const pilots = ids('pilots'), items = ids('training_items');
  return messages + reminders.filter((r) => { const [, p, i] = r.dedupe_key.split('|'); return !(p && i && pilots.has(Number(p)) && items.has(Number(i))); }).length;
}

function approvalsFor(db: DB, policy: Policy, a: Actor): number {
  const rows = db.prepare("SELECT pilot_id, item_id, entered_by FROM records WHERE status = 'pending'").all() as { pilot_id: number; item_id: number; entered_by: number }[];
  return rows.filter((r) => {
    const c = { pilotId: r.pilot_id, itemId: r.item_id };
    return policy.can(a, 'record.view', c) && policy.can(a, 'record.approve', { ...c, record: { entered_by: r.entered_by, pilot_id: r.pilot_id } });
  }).length;
}

function formsFor(db: DB, policy: Policy, a: Actor): number {
  const rows = db.prepare(`SELECT s.*, v.workflow FROM form_submissions s JOIN form_template_versions v ON v.template_id = s.template_id AND v.version = s.template_version
    WHERE s.step IS NOT NULL`).all() as (SubmissionRow & { workflow: string | null })[];
  return rows.filter((r) => { const wf = workflowOf(r.workflow); return !whyNotSign(db, policy, a, wf, r, r.step!) || mayBringOutsider(db, a, wf, r); }).length;
}

const OPEN_READING = `FROM reading_assignments a JOIN reading_docs d ON d.id = a.doc_id JOIN reading_revisions r ON r.id = a.revision_id JOIN users u ON u.id = a.user_id
  WHERE a.signed_at IS NULL AND a.withdrawn_at IS NULL AND d.status = 'published'`;

export function menuCounts(db: DB, policy: Policy, a: Actor): MenuCounts {
  const out: MenuCounts = { unread: unreadFor(db, a.id), approvals: 0, toSign: 0, sentBack: [], reading: 0, readingLate: 0, coursesLate: 0 };
  if (a.role === 'auditor') return out; // reads only: nothing waits for them
  out.approvals = approvalsFor(db, policy, a);
  out.toSign = formsFor(db, policy, a);
  out.sentBack = sentBy(db, a.id, a.pilotId ?? null).filter((e) => e.result === 'sent_back' && !e.sentAgain).map((e) => e.key);
  out.reading = (db.prepare(`SELECT COUNT(*) AS n ${OPEN_READING} AND a.user_id = ?`).get(a.id) as { n: number }).n;
  if (policy.can(a, 'reading.view')) out.readingLate = (db.prepare(`SELECT COUNT(DISTINCT a.user_id) AS n ${OPEN_READING} AND a.due_on < ?`).get(today()) as { n: number }).n;
  if (policy.can(a, 'settings.manage')) out.coursesLate = lateCount(db);
  return out;
}

export async function menuCountRoutes(app: FastifyInstance) {
  const g = guard(app.ctx);
  // For the office's menu: a pilot's phone app has its own (GET /my/binder), and is refused here.
  app.get('/menu-counts', async (req) => menuCounts(app.ctx.db, app.ctx.policy, g.allow(req, 'pilots.list')));
}
