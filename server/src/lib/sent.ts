// "Sent for approval": what one person sent for someone else to check, and what came of it. One list for
// everyone who sends things in: a pilot's scans from the phone, records and signed check forms entered by staff,
// pages filed from a paper binder (back-scan), and a pilot's own change to a personal detail that moves dates.
// It says what was sent, the result, who decided and when, and the reason when it was sent back. Never the
// document itself or a personal detail's value: a pilot who sees only how current they are (Admin settings)
// gets exactly the same list.
import type { DB } from '../db/db.js';

export type SentResult = 'waiting' | 'approved' | 'sent_back';
export type SentHow = 'upload' | 'form' | 'paper' | 'entry' | 'detail';
export interface SentEntry {
  /** r<record id> or c<profile change id>: the end of its link, /sent/r12. */
  key: string;
  kind: 'record' | 'detail';
  how: SentHow;
  item: string; itemId: number | null;
  pilotId: number; pilot: string;
  /** It is for the sender's own binder. */
  own: boolean;
  result: SentResult;
  sentAt: string; decidedAt: string | null; decidedBy: string | null;
  /** Why it was sent back, in the reviewer's words. */
  reason: string | null;
  /** A note the reviewer left when approving (for example a countersignature, or "filed as history"). */
  note: string | null;
  completedOn: string | null; expiresOn: string | null;
  /** Approved, and a newer record has since taken its place in the binder. */
  replaced: boolean;
  /** Sent back, and the same thing has been sent again since: nothing more to do about this one. */
  sentAgain: boolean;
}

const WAITING_MAX = 200, DECIDED_MAX = 100;
const DECIDED_DAYS = 90;
const DETAIL_LABEL: Record<string, string> = { dob: 'Date of birth', licenceType: 'Licence type', singlePilotPax: 'Single-pilot with passengers' };

/** Everything this person sent that is still waiting, and what was decided in the last 90 days. Newest first. */
export function sentBy(db: DB, userId: number, ownPilotId: number | null, o: { ownOnly?: boolean; now?: Date } = {}): SentEntry[] {
  const since = new Date((o.now ?? new Date()).getTime() - DECIDED_DAYS * 86_400_000).toISOString();
  // Not listed: records the sender decided themselves (a spreadsheet import, or an entry approved under "approve own
  // entries"): nobody else's answer is awaited. Demo data is not something anyone sent.
  const base = `SELECT r.id, r.item_id, i.name AS item, r.pilot_id, p.name AS pilot, r.status, r.completed_on, r.expires_on, r.created_at, r.decided_at,
      r.decision_note, r.source, r.form_submission_id, p.user_id AS pilot_user, d.name AS decided_by,
      EXISTS (SELECT 1 FROM records n WHERE n.pilot_id = r.pilot_id AND n.item_id = r.item_id AND n.id > r.id AND n.status <> 'rejected') AS newer
    FROM records r JOIN training_items i ON i.id = r.item_id JOIN pilots p ON p.id = r.pilot_id LEFT JOIN users d ON d.id = r.decided_by
    WHERE r.entered_by = @user AND (r.decided_by IS NULL OR r.decided_by <> r.entered_by) AND COALESCE(r.note, '') <> 'Demo data'
      ${o.ownOnly ? 'AND r.pilot_id = @own' : ''}`;
  const args = { user: userId, own: ownPilotId ?? -1, since };
  const rows = [
    ...db.prepare(`${base} AND r.status = 'pending' ORDER BY r.id DESC LIMIT ${WAITING_MAX}`).all(args),
    ...db.prepare(`${base} AND r.status <> 'pending' AND r.decided_at >= @since ORDER BY r.decided_at DESC, r.id DESC LIMIT ${DECIDED_MAX}`).all(args),
  ] as any[];
  const out: SentEntry[] = rows.map((r) => {
    const result: SentResult = r.status === 'pending' ? 'waiting' : r.status === 'rejected' ? 'sent_back' : 'approved';
    return {
      key: `r${r.id}`, kind: 'record',
      how: r.form_submission_id ? 'form' : r.source === 'paper' ? 'paper' : r.pilot_user === userId ? 'upload' : 'entry',
      item: r.item, itemId: r.item_id, pilotId: r.pilot_id, pilot: r.pilot, own: r.pilot_id === ownPilotId,
      result, sentAt: r.created_at, decidedAt: r.decided_at, decidedBy: r.decided_by,
      reason: result === 'sent_back' ? r.decision_note : null, note: result === 'approved' ? r.decision_note : null,
      completedOn: r.completed_on, expiresOn: r.expires_on,
      replaced: r.status === 'superseded' && !!r.newer, sentAgain: result === 'sent_back' && !!r.newer,
    };
  });
  // Personal details that wait for a second person (date of birth, licence type, single-pilot). A request the
  // sender replaced with a newer one of their own (declined with nobody deciding) is not listed.
  const changes = db.prepare(`SELECT c.id, c.field, c.pilot_id, p.name AS pilot, c.status, c.requested_at, c.decided_at, c.decision_note, d.name AS decided_by,
      EXISTS (SELECT 1 FROM profile_changes n WHERE n.pilot_id = c.pilot_id AND n.field = c.field AND n.id > c.id) AS newer
    FROM profile_changes c JOIN pilots p ON p.id = c.pilot_id LEFT JOIN users d ON d.id = c.decided_by
    WHERE c.requested_by = @user AND (c.status = 'pending' OR (c.decided_by IS NOT NULL AND c.decided_at >= @since)) ${o.ownOnly ? 'AND c.pilot_id = @own' : ''}
    ORDER BY c.id DESC LIMIT ${DECIDED_MAX}`).all(args) as any[];
  for (const c of changes) {
    const result: SentResult = c.status === 'pending' ? 'waiting' : c.status === 'declined' ? 'sent_back' : 'approved';
    out.push({
      key: `c${c.id}`, kind: 'detail', how: 'detail', item: DETAIL_LABEL[c.field] ?? c.field, itemId: null, pilotId: c.pilot_id, pilot: c.pilot, own: c.pilot_id === ownPilotId,
      result, sentAt: c.requested_at, decidedAt: c.decided_at, decidedBy: c.decided_by, reason: result === 'sent_back' ? c.decision_note : null, note: null,
      completedOn: null, expiresOn: null, replaced: false, sentAgain: result === 'sent_back' && !!c.newer,
    });
  }
  return out.sort((x, y) => (y.decidedAt ?? y.sentAt).localeCompare(x.decidedAt ?? x.sentAt));
}

/** How many of them were sent back and still need the sender to do something. */
export const needsSender = (list: SentEntry[]) => list.filter((e) => e.result === 'sent_back' && !e.sentAgain).length;
