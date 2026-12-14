// Notices about the approval queue, in the app (and on phones that turned notifications on) and by email:
//   - the people who can approve something are told when it lands in the queue: an upload from a pilot, a record
//     entered by the office, a signed check form, a back-scanned page or a profile change;
//   - the person who sent it in (and the pilot, when someone else sent it for them) is told the result: approved,
//     or sent back with the reason;
//   - the signers of a check form step are told when the form is sent back to them, with the reason.
// What lands in the queue is announced by a sweep (each minute from the scheduler), so every way in is covered
// and a back-scan of 40 pages is one notice, not 40. A pilot's notice names the item and the result, never what
// the document says (the "pilots see only how current they are" rule).
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import type { Policy } from '../security/permissions.js';
import { actorFor } from '../security/access.js';
import { getSettings } from './settings.js';
import { deliver } from './reminders.js';
import type { Mailer } from './mailer.js';

const MARK = 'notices.queue';
const fmt = (d: string | null | undefined) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-CA', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
// As web/src/ui.tsx FIELD_LABEL names them.
const FIELD: Record<string, string> = {
  dob: 'date of birth', licenceType: 'licence type', singlePilotPax: 'single-pilot with passengers', licenceNumber: 'licence number', base: 'home base',
  phone: 'mobile phone', email: 'personal email', address: 'home address', emergencyName: 'emergency contact', emergencyPhone: 'emergency phone', passportNumber: 'passport number', name: 'name',
};
const fieldLabel = (f: string) => FIELD[f] ?? f.replace(/([A-Z])/g, ' $1').toLowerCase();

interface User { id: number; email: string; status: string }

export function makeApprovalNotices(db: DB, policy: Policy, publicUrl?: string) {
  const base = publicUrl?.replace(/\/$/, '');
  const userOf = (id: number | null | undefined) => (id == null ? undefined : db.prepare('SELECT id, email, status FROM users WHERE id = ?').get(id) as User | undefined);
  const pilotUser = (pilotId: number) => db.prepare(`SELECT u.id, u.email, u.status FROM pilots p JOIN users u ON u.id = p.user_id WHERE p.id = ?`).get(pilotId) as User | undefined;
  const ins = db.prepare(`INSERT OR IGNORE INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status, link) VALUES (?,?,?,?,?,?,?,?,?)`);

  /** One notice for one person: in the app always, and queued for email when `email` is on (sent by flush()). */
  function tell(u: User | undefined, key: string, subject: string, body: string, email: boolean, link: string) {
    if (!u || u.status !== 'active') return;
    const at = nowIso();
    ins.run(u.id, u.email, 'app', subject, body, `notice|app|${key}|${u.id}`, at, 'delivered', link);
    // The email carries the link in full, so it opens the same page.
    if (email) ins.run(u.id, u.email, 'email', subject, base ? `${body}\n\nOpen it: ${base}${link}` : body, `notice|email|${key}|${u.id}`, at, 'queued', link);
  }

  /** Everyone signed in as staff who could act on a queue item, by the access rules. */
  function staffActors() {
    return (db.prepare(`SELECT id FROM users WHERE status = 'active' AND (role <> 'pilot' OR id IN (SELECT user_id FROM user_roles))`).all() as { id: number }[]).map((u) => actorFor(db, u.id));
  }

  /** The person who sent a record in, and the pilot whose binder it is, told the decision. Call after it is decided. */
  function recordDecided(recordId: number) {
    const r = db.prepare(`SELECT r.id, r.pilot_id, r.status, r.entered_by, r.decided_by, r.decision_note, r.expires_on, r.form_submission_id, i.name AS item, p.name AS pilot, u.name AS decider
      FROM records r JOIN training_items i ON i.id = r.item_id JOIN pilots p ON p.id = r.pilot_id LEFT JOIN users u ON u.id = r.decided_by WHERE r.id = ?`).get(recordId) as any;
    if (!r || r.status === 'pending') return;
    const email = getSettings(db).emailSendersResults;
    const sentBack = r.status === 'rejected';
    const what = r.form_submission_id ? `${r.item} check form` : r.item;
    const owner = pilotUser(r.pilot_id);
    const seen = new Set<number>();
    for (const u of [userOf(r.entered_by), owner]) {
      if (!u || seen.has(u.id) || u.id === r.decided_by) continue;
      seen.add(u.id);
      const mine = u.id === owner?.id;
      const whose = mine ? 'Your' : `${r.pilot}'s`;
      const subject = sentBack ? `Sent back: ${what}${mine ? '' : ` (${r.pilot})`}` : `Approved: ${what}${mine ? '' : ` (${r.pilot})`}`;
      const body = sentBack
        ? `${whose} ${what} was sent back by ${r.decider ?? 'the office'} and is not filed.\nReason: ${r.decision_note ?? 'none given'}\n${mine ? 'Fix what is asked and send it again from My Binder.' : 'Fix what is asked and send it again.'}`
        : r.status === 'superseded'
          ? `${whose} ${what} was approved by ${r.decider ?? 'the office'} and filed as history: a more recent one is already on file.`
          : `${whose} ${what} was approved by ${r.decider ?? 'the office'}${r.expires_on ? ` and is valid until ${fmt(r.expires_on)}` : ''}.`;
      tell(u, `record:${r.id}:${r.status}`, subject, body, email, `/sent/r${r.id}`);
    }
  }

  /** The person who asked for a profile change told the decision. Names only the field, never the value. */
  function profileDecided(changeId: number) {
    const c = db.prepare(`SELECT c.id, c.field, c.status, c.requested_by, c.decided_by, c.decision_note, u.name AS decider FROM profile_changes c LEFT JOIN users u ON u.id = c.decided_by WHERE c.id = ?`).get(changeId) as any;
    if (!c || c.status === 'pending' || c.requested_by === c.decided_by) return;
    const label = fieldLabel(c.field);
    const ok = c.status === 'approved';
    tell(userOf(c.requested_by), `profile:${c.id}:${c.status}`, `${ok ? 'Approved' : 'Not approved'}: change to ${label}`,
      ok ? `Your change to ${label} was approved by ${c.decider ?? 'the office'}.` : `Your change to ${label} was not approved by ${c.decider ?? 'the office'}.${c.decision_note ? `\nReason: ${c.decision_note}` : ' Ask the office if you are not sure why.'}`,
      getSettings(db).emailSendersResults, `/sent/c${c.id}`);
  }

  /** The people who signed a check form step told it came back to them, with the reason. */
  function formSentBack(submissionId: number, step: number, template: string, pilot: string, byId: number, byName: string, reason: string) {
    const signers = db.prepare(`SELECT DISTINCT user_id FROM form_signatures WHERE submission_id = ? AND step = ? AND user_id IS NOT NULL AND withdrawn_at IS NOT NULL`).all(submissionId, step) as { user_id: number }[];
    const at = Date.now();
    for (const s of signers) {
      if (s.user_id === byId) continue;
      tell(userOf(s.user_id), `form:${submissionId}:back:${step}:${at}`, `Sent back: ${template} (${pilot})`,
        `${byName} sent the ${template} for ${pilot} back to you to sign again.\nReason: ${reason}\nOpen it from Forms to sign.`, getSettings(db).emailSendersResults, '/signing');
    }
  }

  /** A check form now waits for these staff to sign a step (the countersignature that approves it, for one). */
  function formWaiting(submissionId: number, step: number, stepName: string, template: string, pilot: string, userIds: number[]) {
    const at = Date.now();
    for (const id of userIds) {
      tell(userOf(id), `formwait:${submissionId}:${step}:${at}`, `To sign: ${template} (${pilot})`,
        `The ${template} for ${pilot} is waiting for your signature (step ${step + 1}, ${stepName}).\nOpen it from Forms to sign.`, getSettings(db).emailApproversQueue, '/signing');
    }
  }
  /** Once a step is signed or sent back, its "To sign" notices are done with (an unsent email is not sent). */
  function formStepDone(submissionId: number, step: number) {
    db.prepare("UPDATE notifications SET read_at = ? WHERE channel = 'app' AND read_at IS NULL AND dedupe_key LIKE ?").run(nowIso(), `notice|app|formwait:${submissionId}:${step}:%`);
    db.prepare("UPDATE notifications SET status = 'not_needed' WHERE channel = 'email' AND status = 'queued' AND dedupe_key LIKE ?").run(`notice|email|formwait:${submissionId}:${step}:%`);
  }

  /** New things in the queue since the last sweep, one notice per approver. */
  function sweepQueue() {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(MARK) as { value: string } | undefined;
    const maxRec = (db.prepare('SELECT COALESCE(MAX(id), 0) n FROM records').get() as { n: number }).n;
    const maxProf = (db.prepare('SELECT COALESCE(MAX(id), 0) n FROM profile_changes').get() as { n: number }).n;
    const save = () => db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(MARK, JSON.stringify({ record: maxRec, profile: maxProf }));
    if (!row) { save(); return { announced: 0, people: 0 }; } // set by migration 26; a missing mark starts from now
    const mark = JSON.parse(row.value) as { record: number; profile: number };
    const recs = db.prepare(`SELECT r.id, r.pilot_id, r.item_id, r.entered_by, r.form_submission_id, r.source, i.name AS item, p.name AS pilot, CASE WHEN u.id = p.user_id THEN p.name ELSE u.name END AS sender
      FROM records r JOIN training_items i ON i.id = r.item_id JOIN pilots p ON p.id = r.pilot_id JOIN users u ON u.id = r.entered_by
      WHERE r.status = 'pending' AND r.id > ? AND r.id <= ? ORDER BY r.id`).all(mark.record, maxRec) as any[];
    const profs = db.prepare(`SELECT c.id, c.field, c.requested_by, p.name AS pilot FROM profile_changes c JOIN pilots p ON p.id = c.pilot_id
      WHERE c.status = 'pending' AND c.id > ? AND c.id <= ? ORDER BY c.id`).all(mark.profile, maxProf) as any[];
    save();
    if (!recs.length && !profs.length) return { announced: 0, people: 0 };
    const per = new Map<number, string[]>();
    const add = (id: number, line: string) => { if (!per.has(id)) per.set(id, []); per.get(id)!.push(line); };
    for (const a of staffActors()) {
      for (const r of recs) {
        const ctx = { pilotId: r.pilot_id, itemId: r.item_id, record: { entered_by: r.entered_by, pilot_id: r.pilot_id } };
        if (!policy.can(a, 'record.approve', ctx)) continue;
        // Who sent it, only when it is not the pilot the record is about (said once).
        const how = r.form_submission_id ? 'signed check form' : r.source === 'paper' ? 'from the paper binder' : r.sender === r.pilot ? null : `sent by ${r.sender}`;
        add(a.id, `${r.pilot}: ${r.item}${how ? ` (${how})` : ''}`);
      }
      for (const c of profs) if (a.id !== c.requested_by && policy.can(a, 'pilot.approveProfile')) add(a.id, `${c.pilot}: change to ${fieldLabel(c.field)}`);
    }
    const email = getSettings(db).emailApproversQueue;
    const stamp = `${mark.record}-${maxRec}:${mark.profile}-${maxProf}`;
    for (const [id, lines] of per) {
      const subject = lines.length === 1 ? `Waiting for your approval: ${lines[0]}` : `${lines.length} new items waiting for your approval`;
      const shown = lines.slice(0, 20);
      const body = [...shown.map((l) => `• ${l}`),
        ...(lines.length > shown.length ? [`…and ${lines.length - shown.length} more.`] : [])].join('\n');
      tell(userOf(id), `queue:${stamp}`, subject.slice(0, 160), body, email, '/approvals');
    }
    return { announced: recs.length + profs.length, people: per.size };
  }

  /** Emails the notices queued above. Failures are retried hourly with the reminder emails. */
  async function flush(mailer: Mailer) {
    // No email set up: the notices are in the app, and nothing is counted as a failed email.
    if (!mailer.enabled) {
      const n = db.prepare("UPDATE notifications SET status = 'not_needed' WHERE channel = 'email' AND status = 'queued' AND dedupe_key LIKE 'notice|%'").run().changes;
      return { emails: n, sent: 0 };
    }
    const rows = db.prepare(`SELECT id, recipient, subject, body FROM notifications WHERE channel = 'email' AND status = 'queued' AND dedupe_key LIKE 'notice|%' ORDER BY id LIMIT 200`).all() as { id: number; recipient: string; subject: string; body: string }[];
    let sent = 0;
    for (const r of rows) if (await deliver(db, mailer, r.id, r.recipient, r.subject, r.body)) sent++;
    return { emails: rows.length, sent };
  }

  /** The scheduler's minute job. */
  async function sweep(mailer: Mailer) {
    const q = sweepQueue();
    const m = await flush(mailer);
    return { ...q, ...m };
  }

  return { recordDecided, profileDecided, formSentBack, formWaiting, formStepDone, staffActors, sweepQueue, flush, sweep };
}
export type ApprovalNotices = ReturnType<typeof makeApprovalNotices>;
