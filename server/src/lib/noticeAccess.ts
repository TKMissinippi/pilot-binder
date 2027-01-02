// A notice is written once and kept, but what its reader may see can change later: a chief pilot becomes a training
// captain, a training captain changes aircraft. Notices name people and items, medicals included, so each is checked
// again whenever it is shown, pushed to a phone or emailed a second time. Nothing is decided here: every answer comes
// from security/permissions.ts, asked once per pilot for the one request or job that is running and then dropped.
import type { DB } from '../db/db.js';
import type { Actor, Policy } from '../security/permissions.js';

export interface StoredNotice { user_id?: number | null; rule_id: number | null; dedupe_key: string; subject: string; body: string }

/** What is shown in place of a notice that is no longer this person's to read. */
export const WITHHELD = { subject: 'No longer available', body: 'Your access has changed since this was sent.' };

/** The pilot and the item an expiry reminder is about, from its key (lib/reminders.ts). */
export function aboutOf(n: { rule_id: number | null; dedupe_key: string }): { pilotId: number; itemId: number; mark: string } | null {
  if (n.rule_id == null) return null;
  const [, pilot, item, mark] = n.dedupe_key.split('|');
  return pilot && item ? { pilotId: Number(pilot), itemId: Number(item), mark: mark ?? '' } : null;
}

export function noticeAccess(db: DB, policy: Policy, a: Actor) {
  // Admins, chief pilots and auditors see every binder whole; everyone else is asked pilot by pilot.
  const seesAll = policy.can(a, 'record.view', { pilotId: -1, itemId: -1 });
  const captainSees = a.roles.includes('training_captain') ? policy.captainItems(a) : null;
  const pilots = new Map<number, boolean>();
  const seesPilot = (id: number) => { let y = pilots.get(id); if (y === undefined) pilots.set(id, (y = policy.can(a, 'pilot.view', { pilotId: id }))); return y; };

  /** Whether this person may hear about this item of this pilot: their own always (its status and dates are theirs). */
  const item = (pilotId: number, itemId: number): boolean =>
    seesAll || (a.pilotId != null && a.pilotId === pilotId) || (!!captainSees && captainSees(itemId) && seesPilot(pilotId));

  /** "Waiting for your approval" lists what was in the queue: its key holds which records (lib/approvalNotices.ts). */
  function queue(n: StoredNotice): boolean {
    const m = /^notice\|(?:app|email)\|queue:(\d+)-(\d+):/.exec(n.dedupe_key);
    if (!m) return true;
    const lines = n.body.split('\n').filter((l) => l.startsWith('• ')).map((l) => l.slice(2));
    if (!policy.can(a, 'pilot.approveProfile') && lines.some((l) => /: change to /.test(l))) return false;
    if (seesAll) return true;
    const rows = db.prepare(`SELECT r.pilot_id, r.item_id, p.name AS pilot, i.name AS item FROM records r JOIN pilots p ON p.id = r.pilot_id JOIN training_items i ON i.id = r.item_id
      WHERE r.id > ? AND r.id <= ?`).all(Number(m[1]), Number(m[2])) as { pilot_id: number; item_id: number; pilot: string; item: string }[];
    // Every line must be a record they may see now. One that matches nothing (renamed or deleted since) does not pass.
    return lines.every((l) => { const hit = rows.filter((r) => l.startsWith(`${r.pilot}: ${r.item}`)); return hit.length > 0 && hit.every((r) => item(r.pilot_id, r.item_id)); });
  }

  /** Whether the whole notice may still be read by this person. */
  function notice(n: StoredNotice): boolean {
    const about = aboutOf(n);
    if (about) return item(about.pilotId, about.itemId);
    if (n.dedupe_key.startsWith('alert|')) return policy.can(a, 'settings.manage'); // server and security alerts: admins only
    return queue(n);
  }
  return { item, notice };
}
