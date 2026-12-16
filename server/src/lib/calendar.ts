// Training calendar. The office (or a training captain, for pilots on their aircraft) books a training date, picks
// the trainer and the trainees (pilots from the binder) and the training items it covers, and chooses how many days
// before it the trainer and trainees are reminded. Booking it, changing it and cancelling it are told to both, in
// the app (and on phones with notifications on) and by email, sent by the approval notices' flush each minute.
// Admins are told about every booking, change and cancellation too. Nobody is told about a change they made themselves.
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { today, fmt, daysBetween } from '../rules/dates.js';

export interface EventRow {
  id: number; title: string; starts_on: string; ends_on: string | null; start_time: string | null; end_time: string | null;
  place: string | null; notes: string | null; trainer_id: number | null; remind_days: string; status: 'booked' | 'cancelled';
  booked_on: string; created_by: number | null; created_at: string; updated_by: number | null; updated_at: string;
}

/** A booking with its names filled in: what the screens show and what the notices are written from. */
export interface CalEvent {
  id: number; title: string; startsOn: string; endsOn: string | null; startTime: string | null; endTime: string | null;
  place: string | null; notes: string | null; status: 'booked' | 'cancelled'; remindDays: number[];
  trainer: { id: number; name: string } | null;
  trainees: { pilotId: number; name: string; userId: number | null }[];
  items: { id: number; name: string }[];
  createdBy: string | null; createdById: number | null; updatedBy: string | null; updatedAt: string;
}

export const REMIND_CHOICES = [0, 1, 2, 3, 7, 14, 30] as const;

export function loadEvents(db: DB, where = '1 = 1', args: unknown[] = []): CalEvent[] {
  const rows = db.prepare(`SELECT e.*, t.name AS trainer_name, c.name AS created_name, u.name AS updated_name FROM calendar_events e
    LEFT JOIN users t ON t.id = e.trainer_id LEFT JOIN users c ON c.id = e.created_by LEFT JOIN users u ON u.id = e.updated_by
    WHERE ${where} ORDER BY e.starts_on, COALESCE(e.start_time, ''), e.id`).all(...args) as (EventRow & { trainer_name: string | null; created_name: string | null; updated_name: string | null })[];
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const marks = ids.map(() => '?').join(',');
  const trainees = db.prepare(`SELECT ct.event_id, p.id AS pilot_id, p.name, p.user_id FROM calendar_trainees ct JOIN pilots p ON p.id = ct.pilot_id WHERE ct.event_id IN (${marks}) ORDER BY p.name`).all(...ids) as { event_id: number; pilot_id: number; name: string; user_id: number | null }[];
  const items = db.prepare(`SELECT ci.event_id, i.id, i.name FROM calendar_items ci JOIN training_items i ON i.id = ci.item_id WHERE ci.event_id IN (${marks}) ORDER BY i.name`).all(...ids) as { event_id: number; id: number; name: string }[];
  return rows.map((r) => ({
    id: r.id, title: r.title, startsOn: r.starts_on, endsOn: r.ends_on, startTime: r.start_time, endTime: r.end_time, place: r.place, notes: r.notes,
    status: r.status, remindDays: (JSON.parse(r.remind_days) as number[]).sort((a, b) => b - a),
    trainer: r.trainer_id != null ? { id: r.trainer_id, name: r.trainer_name ?? 'Unknown' } : null,
    trainees: trainees.filter((t) => t.event_id === r.id).map((t) => ({ pilotId: t.pilot_id, name: t.name, userId: t.user_id })),
    items: items.filter((i) => i.event_id === r.id).map((i) => ({ id: i.id, name: i.name })),
    createdBy: r.created_name, createdById: r.created_by, updatedBy: r.updated_name, updatedAt: r.updated_at,
  }));
}
export const loadEvent = (db: DB, id: number): CalEvent | undefined => loadEvents(db, 'e.id = ?', [id])[0];

export interface EventInput {
  title: string; startsOn: string; endsOn: string | null; startTime: string | null; endTime: string | null;
  place: string | null; notes: string | null; trainerId: number | null; traineeIds: number[]; itemIds: number[]; remindDays: number[];
}

/** Saves a new booking, or the changes to one. Returns its id. The caller has checked who may do it. */
export function saveEvent(db: DB, by: number, input: EventInput, id?: number): number {
  const at = nowIso();
  const remind = JSON.stringify([...new Set(input.remindDays)].sort((a, b) => b - a));
  return db.transaction(() => {
    let eid = id;
    if (eid == null) {
      eid = Number(db.prepare(`INSERT INTO calendar_events (title, starts_on, ends_on, start_time, end_time, place, notes, trainer_id, remind_days, booked_on, created_by, created_at, updated_by, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.title, input.startsOn, input.endsOn, input.startTime, input.endTime, input.place, input.notes, input.trainerId, remind, today(), by, at, by, at).lastInsertRowid);
    } else {
      const old = db.prepare('SELECT starts_on FROM calendar_events WHERE id = ?').get(eid) as { starts_on: string };
      // A new date starts the reminders again: the ones already past on the day it moved are not sent late.
      db.prepare(`UPDATE calendar_events SET title = ?, starts_on = ?, ends_on = ?, start_time = ?, end_time = ?, place = ?, notes = ?, trainer_id = ?, remind_days = ?,
        booked_on = CASE WHEN ? THEN ? ELSE booked_on END, updated_by = ?, updated_at = ? WHERE id = ?`)
        .run(input.title, input.startsOn, input.endsOn, input.startTime, input.endTime, input.place, input.notes, input.trainerId, remind, old.starts_on !== input.startsOn ? 1 : 0, today(), by, at, eid);
      db.prepare('DELETE FROM calendar_trainees WHERE event_id = ?').run(eid);
      db.prepare('DELETE FROM calendar_items WHERE event_id = ?').run(eid);
    }
    for (const p of new Set(input.traineeIds)) db.prepare('INSERT INTO calendar_trainees (event_id, pilot_id) VALUES (?, ?)').run(eid, p);
    for (const i of new Set(input.itemIds)) db.prepare('INSERT INTO calendar_items (event_id, item_id) VALUES (?, ?)').run(eid, i);
    return eid;
  })();
}

export function setCancelled(db: DB, by: number, id: number, cancelled: boolean) {
  db.prepare(`UPDATE calendar_events SET status = ?, updated_by = ?, updated_at = ?, booked_on = CASE WHEN ? THEN ? ELSE booked_on END WHERE id = ?`)
    .run(cancelled ? 'cancelled' : 'booked', by, nowIso(), cancelled ? 0 : 1, today(), id);
}

// ---------- words ----------

const time = (t: string | null) => {
  if (!t) return '';
  const [h, m] = t.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};
/** "Jan 12, 2027, 9:00 am to 3:00 pm" or "Jan 12, 2027 to Jan 14, 2027". */
export function whenText(e: Pick<CalEvent, 'startsOn' | 'endsOn' | 'startTime' | 'endTime'>) {
  const days = e.endsOn && e.endsOn !== e.startsOn ? `${fmt(e.startsOn)} to ${fmt(e.endsOn)}` : fmt(e.startsOn);
  const hours = e.startTime ? `, ${time(e.startTime)}${e.endTime ? ` to ${time(e.endTime)}` : ''}` : '';
  return days + hours;
}
const inDays = (n: number) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`);

function details(e: CalEvent) {
  return [
    `When: ${whenText(e)}`,
    e.place ? `Where: ${e.place}` : null,
    `Trainer: ${e.trainer?.name ?? 'not set yet'}`,
    `Trainee${e.trainees.length === 1 ? '' : 's'}: ${e.trainees.map((t) => t.name).join(', ') || 'none yet'}`,
    e.items.length ? `Covers: ${e.items.map((i) => i.name).join(', ')}` : null,
    e.notes ? `Notes: ${e.notes}` : null,
  ].filter(Boolean).join('\n');
}

/** What changed between two versions of a booking, a line each, in words. */
export function changeLines(a: CalEvent, b: CalEvent): string[] {
  const out: string[] = [];
  if (whenText(a) !== whenText(b)) out.push(`When: ${whenText(b)} (was ${whenText(a)})`);
  if (a.title !== b.title) out.push(`Name: ${b.title} (was ${a.title})`);
  if ((a.place ?? '') !== (b.place ?? '')) out.push(b.place ? `Where: ${b.place}${a.place ? ` (was ${a.place})` : ''}` : `Where: no longer set (was ${a.place})`);
  if (a.trainer?.id !== b.trainer?.id) out.push(`Trainer: ${b.trainer?.name ?? 'not set'}${a.trainer ? ` (was ${a.trainer.name})` : ''}`);
  const added = <T extends { name: string }>(x: T[], y: T[], k: (v: T) => number) => y.filter((v) => !x.some((w) => k(w) === k(v))).map((v) => v.name);
  const tIn = added(a.trainees, b.trainees, (t) => t.pilotId), tOut = added(b.trainees, a.trainees, (t) => t.pilotId);
  if (tIn.length) out.push(`Trainee${tIn.length === 1 ? '' : 's'} added: ${tIn.join(', ')}`);
  if (tOut.length) out.push(`Trainee${tOut.length === 1 ? '' : 's'} taken off: ${tOut.join(', ')}`);
  const iIn = added(a.items, b.items, (i) => i.id), iOut = added(b.items, a.items, (i) => i.id);
  if (iIn.length) out.push(`Now covers: ${iIn.join(', ')}`);
  if (iOut.length) out.push(`No longer covers: ${iOut.join(', ')}`);
  if ((a.notes ?? '') !== (b.notes ?? '')) out.push(b.notes ? `Notes: ${b.notes}` : 'Notes: removed');
  if (JSON.stringify(a.remindDays) !== JSON.stringify(b.remindDays)) out.push(`Reminders: ${remindText(b.remindDays)}`);
  return out;
}
export const remindText = (d: number[]) => (d.length ? [...d].sort((x, y) => y - x).map((n) => (n === 0 ? 'on the day' : `${n} day${n === 1 ? '' : 's'} before`)).join(', ') : 'none');

// ---------- notices ----------

interface Person { id: number; email: string; status: string; role: string; pilot: boolean }

/** The trainer and the trainees with an account, once each: who hears about a booking. */
function people(db: DB, e: CalEvent): (Person & { as: 'trainer' | 'trainee' })[] {
  const q = db.prepare(`SELECT u.id, u.email, u.status, u.role, (SELECT COUNT(*) FROM pilots p WHERE p.user_id = u.id) AS pilot FROM users u WHERE u.id = ?`);
  const out: (Person & { as: 'trainer' | 'trainee' })[] = [];
  const add = (id: number | null, as: 'trainer' | 'trainee') => {
    if (id == null || out.some((p) => p.id === id)) return;
    const u = q.get(id) as (Omit<Person, 'pilot'> & { pilot: number }) | undefined;
    if (u && u.status === 'active') out.push({ ...u, pilot: !!u.pilot, as });
  };
  add(e.trainer?.id ?? null, 'trainer');
  for (const t of e.trainees) add(t.userId, 'trainee');
  return out;
}

/** Where a notice opens: a pilot's own booking in the PTR app, anyone else's on the calendar. */
const linkFor = (p: Person, e: CalEvent) => (p.role === 'pilot' ? '/pilot/' : `/calendar/${e.id}`);

export function makeCalendarNotices(db: DB, publicUrl?: string) {
  const base = publicUrl?.replace(/\/$/, '');
  const ins = db.prepare(`INSERT OR IGNORE INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status, link) VALUES (?,?,?,?,?,?,?,?,?)`);
  let told = 0;
  function tell(p: Person, key: string, subject: string, body: string, link: string) {
    const at = nowIso();
    told += ins.run(p.id, p.email, 'app', subject.slice(0, 160), body, `notice|app|${key}|${p.id}`, at, 'delivered', link).changes;
    ins.run(p.id, p.email, 'email', subject.slice(0, 160), base ? `${body}\n\nOpen it: ${base}${link}` : body, `notice|email|${key}|${p.id}`, at, 'queued', link);
  }
  const you = (p: { as: 'trainer' | 'trainee' }) => (p.as === 'trainer' ? 'You are the trainer.' : 'You are booked as a trainee.');
  const nameOf = (id: number) => (db.prepare('SELECT name FROM users WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? 'Someone';
  /** Admins hear about every booking, change and cancellation (not the reminders), whoever made it: except the
   *  admin who made it, and an admin already told as its trainer or trainee. */
  function tellAdmins(e: CalEvent, by: number, key: string, subject: string, body: string, already: number[]) {
    const admins = db.prepare(`SELECT DISTINCT u.id, u.email, u.status, u.role FROM users u LEFT JOIN user_roles r ON r.user_id = u.id
      WHERE u.status = 'active' AND (u.role = 'admin' OR r.role = 'admin')`).all() as Omit<Person, 'pilot'>[];
    for (const a of admins) if (a.id !== by && !already.includes(a.id)) tell({ ...a, pilot: false }, `${key}:admin`, subject, `${body}\n\n${details(e)}`, `/calendar/${e.id}`);
  }

  /** A new booking: the trainer and trainees told, except whoever booked it. */
  function booked(e: CalEvent, by: number) {
    const start = told;
    for (const p of people(db, e)) {
      if (p.id === by) continue;
      tell(p, `cal:booked:${e.id}`, `Training booked: ${e.title}, ${fmt(e.startsOn)}`, `${e.title} is booked. ${you(p)}\n\n${details(e)}`, linkFor(p, e));
    }
    tellAdmins(e, by, `cal:booked:${e.id}`, `Training booked: ${e.title}, ${fmt(e.startsOn)}`, `${nameOf(by)} booked ${e.title}.`, people(db, e).map((p) => p.id));
    return told - start;
  }

  /** A change: anyone newly on it is told it is booked, anyone taken off is told so, everyone else what changed. */
  function changed(before: CalEvent, after: CalEvent, by: number) {
    const start = told;
    const lines = changeLines(before, after);
    if (!lines.length) return 0;
    const stamp = after.updatedAt;
    const was = new Map(people(db, before).map((p) => [p.id, p]));
    const now = people(db, after);
    for (const p of now) {
      if (p.id === by) continue;
      if (!was.has(p.id) || was.get(p.id)!.as !== p.as) tell(p, `cal:booked:${after.id}:${stamp}`, `Training booked: ${after.title}, ${fmt(after.startsOn)}`, `${after.title} is booked. ${you(p)}\n\n${details(after)}`, linkFor(p, after));
      else tell(p, `cal:changed:${after.id}:${stamp}`, `Training changed: ${after.title}, ${fmt(after.startsOn)}`, `${after.title} has changed.\n\n${lines.map((l) => `• ${l}`).join('\n')}\n\n${details(after)}`, linkFor(p, after));
    }
    for (const p of was.values()) {
      if (p.id === by || now.some((n) => n.id === p.id)) continue;
      tell(p, `cal:off:${after.id}:${stamp}`, `No longer on: ${before.title}, ${fmt(before.startsOn)}`, `You are no longer ${p.as === 'trainer' ? 'the trainer' : 'a trainee'} on ${before.title} (${whenText(before)}).`, linkFor(p, after));
    }
    tellAdmins(after, by, `cal:changed:${after.id}:${stamp}`, `Training changed: ${after.title}, ${fmt(after.startsOn)}`, `${nameOf(by)} changed ${after.title}.\n\n${lines.map((l) => `• ${l}`).join('\n')}`, [...now, ...was.values()].map((p) => p.id));
    return told - start;
  }

  function cancelled(e: CalEvent, by: number, reason: string | null) {
    const start = told;
    for (const p of people(db, e)) {
      if (p.id === by) continue;
      tell(p, `cal:cancelled:${e.id}:${e.updatedAt}`, `Training cancelled: ${e.title}, ${fmt(e.startsOn)}`, `${e.title} on ${whenText(e)} is cancelled.${reason ? `\nReason: ${reason}` : ''}`, linkFor(p, e));
    }
    tellAdmins(e, by, `cal:cancelled:${e.id}:${e.updatedAt}`, `Training cancelled: ${e.title}, ${fmt(e.startsOn)}`, `${nameOf(by)} cancelled ${e.title}.${reason ? `\nReason: ${reason}` : ''}`, people(db, e).map((p) => p.id));
    return told - start;
  }

  function restored(e: CalEvent, by: number) {
    const start = told;
    for (const p of people(db, e)) {
      if (p.id === by) continue;
      tell(p, `cal:restored:${e.id}:${e.updatedAt}`, `Training back on: ${e.title}, ${fmt(e.startsOn)}`, `${e.title} is booked again. ${you(p)}\n\n${details(e)}`, linkFor(p, e));
    }
    tellAdmins(e, by, `cal:restored:${e.id}:${e.updatedAt}`, `Training back on: ${e.title}, ${fmt(e.startsOn)}`, `${nameOf(by)} booked ${e.title} again.`, people(db, e).map((p) => p.id));
    return told - start;
  }

  /** Daily: the reminders that have come due. Each chosen day goes out once (the nearest one crossed, so a day the
   *  server was off doesn't skip it), and never one that had already passed when the booking was made or moved:
   *  the booking notice told them then. */
  function remind(onDate = today()) {
    const before = told;
    for (const e of loadEvents(db, "e.status = 'booked' AND e.starts_on >= ?", [onDate])) {
      const left = daysBetween(onDate, e.startsOn);
      const t = [...e.remindDays].sort((a, b) => a - b).find((d) => left <= d);
      if (t == null) continue;
      const row = db.prepare('SELECT booked_on FROM calendar_events WHERE id = ?').get(e.id) as { booked_on: string };
      if (daysBetween(row.booked_on, e.startsOn) <= t) continue;
      for (const p of people(db, e)) {
        tell(p, `cal:remind:${e.id}:${e.startsOn}:${t}`, `Reminder: ${e.title} ${inDays(left)}`, `${e.title} is ${inDays(left)}. ${you(p)}\n\n${details(e)}`, linkFor(p, e));
      }
    }
    return told - before;
  }

  return { booked, changed, cancelled, restored, remind };
}
