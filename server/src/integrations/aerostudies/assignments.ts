// Courses the office assigns, with a deadline and reminders (the admin "Online courses" page).
//   - which binder items have an AeroStudies course, and which course each pilot would be given (overview, candidates);
//   - assigning one item's course to several pilots at once, each with a deadline (assignMany): every pilot gets the
//     course they need, the first one or the next in the item's plan, exactly as Start the course gives it;
//   - the list of what is assigned, how far along it is and whether it is late (assignmentList);
//   - the reminders (courseReminders): the pilot is told when it is assigned, some days before the deadline and, once
//     late, every few days; the chief pilots are told once when it goes late. Each is a notice in the app (and on
//     the phone) and an email, with a key of its own so it is never sent twice.
import type { DB } from '../../db/db.js';
import { nowIso } from '../../db/db.js';
import { ruleLabel } from '../../lib/binder.js';
import { SECTION_ORDER, ITEM_ORDER } from '../../lib/sections.js';
import { today, daysBetween, fmt, parse, iso, type ISODate } from '../../rules/dates.js';
import { AeroError } from './adapter.js';
import { enrol } from './enrolments.js';
import { planFor, firstCourse, courseAfter, courseForPilot, needFor, type PlanLink } from './links.js';
import { currentConnection, AeroSetupError, type AeroDeps } from './sync.js';

export const DEFAULT_REMIND = [14, 7, 1];
export const DEFAULT_LATE_EVERY = 3;
/** The deadline for someone with no expiry date to go by (never held it, or it has expired already). */
export const NO_EXPIRY_DAYS = 30;
/** "Due soon" on the page. */
export const SOON_DAYS = 14;

const addDays = (d: ISODate, n: number): ISODate => iso(new Date(parse(d).getTime() + n * 86_400_000));
const hasTables = (db: DB) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lms_enrolments'").get();
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

export type Due = { kind: 'expiry' } | { kind: 'days'; days: number } | { kind: 'date'; date: ISODate };

/** The deadline for one pilot. "expiry": the day what they hold expires, or 30 days from today when there is no such
 *  day ahead (never held it, no expiry, or expired already). */
export function dueFor(db: DB, pilotId: number, itemId: number, due: Due, on: ISODate = today()): ISODate {
  if (due.kind === 'date') return due.date;
  if (due.kind === 'days') return addDays(on, due.days);
  const { expiresOn } = needFor(db, pilotId, itemId, on);
  return expiresOn && expiresOn > on ? expiresOn : addDays(on, NO_EXPIRY_DAYS);
}

/** An item's course plan in order: the first course, then the ones it leads to, then any others. given: a pilot can
 *  be given it (false: a newer version of it is, or nothing leads to it). */
export function planView(links: PlanLink[]) {
  const first = firstCourse(links);
  const order: string[] = [];
  for (let k = first; k && !order.includes(k.module_id); k = courseAfter(links, k.module_id)) order.push(k.module_id);
  const reach = new Set(order);
  // What follows the last course a pilot is given: itself again (null), or an earlier course (CRM: back to 1st Year).
  const last = order.at(-1);
  const back = last ? courseAfter(links, last)?.module_id ?? null : null;
  for (const l of links) if (!order.includes(l.module_id)) order.push(l.module_id);
  return { noFirst: !first, after: back === last ? null : back, courses: order.map((m) => { const l = links.find((x) => x.module_id === m)!; return { moduleId: l.module_id, name: l.name, active: !!l.active, createdOn: l.created_on, first: !!l.first, next: l.next_module_id, given: reach.has(l.module_id) }; }) };
}

/** Every active binder item with the AeroStudies courses that renew it (none: no course), how many pilots need it
 *  and how many have its course assigned now. */
export function overview(db: DB, connectionId: number | null, on: ISODate = today()) {
  const items = db.prepare(`SELECT i.id, i.name, s.num AS sectionNum, s.name AS sectionName, i.rule, i.months, i.strict,
    (SELECT COUNT(*) FROM assignments a JOIN pilots p ON p.id = a.pilot_id AND p.status = 'active' WHERE a.item_id = i.id AND a.status = 'active') AS pilots
    FROM training_items i JOIN sections s ON s.id = i.section_id WHERE i.active = 1 ORDER BY ${SECTION_ORDER()}, ${ITEM_ORDER()}`).all() as
    { id: number; name: string; sectionNum: string; sectionName: string; rule: string; months: number | null; strict: number; pilots: number }[];
  const open = connectionId == null ? [] : db.prepare("SELECT item_id, due_on FROM lms_enrolments WHERE connection_id = ? AND state = 'enrolled'").all(connectionId) as { item_id: number; due_on: string | null }[];
  const shared = connectionId == null ? [] : db.prepare('SELECT l.module_id, l.item_id, i.name FROM lms_course_items l JOIN training_items i ON i.id = l.item_id WHERE l.connection_id = ?').all(connectionId) as { module_id: string; item_id: number; name: string }[];
  return items.map((i) => {
    const plan = connectionId == null ? { noFirst: false, courses: [] } : planView(planFor(db, connectionId, i.id));
    // What a pilot can be given, in order; the loop back to the first course is said in words on the page.
    const given = plan.courses.filter((k) => k.given && k.active);
    const last = given.at(-1);
    const mine = open.filter((e) => e.item_id === i.id);
    return {
      id: i.id, name: i.name, section: `${i.sectionNum} · ${i.sectionName}`, renewed: i.rule === 'recurrent' && i.months ? `Every ${i.months} months` : i.rule === 'initial' ? 'Once' : ruleLabel(i.rule as never, i.months, !!i.strict), pilots: i.pilots,
      courses: given.map((k) => ({ moduleId: k.moduleId, name: k.name })),
      // After the last course: the same one again, or back to an earlier one (CRM: back to Initial).
      then: !last ? null : given.length === 1 ? 'same' : !last.next || last.next === last.moduleId ? 'repeat' : 'loop',
      noFirst: plan.courses.length > 0 && plan.noFirst,
      alsoFor: [...new Set(shared.filter((x) => x.item_id !== i.id && given.some((k) => k.moduleId === x.module_id)).map((x) => x.name))].sort(),
      open: mine.length, late: mine.filter((e) => e.due_on && e.due_on < on).length,
    };
  });
}

/** For one item: every pilot who needs it, what they hold, the course they would be given today and whether it can
 *  be assigned (not when it is open for them already, when they are not in AeroStudies, or no course fits). */
export function candidates(db: DB, connectionId: number, itemId: number, on: ISODate = today()) {
  const plan = planFor(db, connectionId, itemId);
  const pilots = db.prepare(`SELECT p.id, p.name FROM pilots p JOIN assignments a ON a.pilot_id = p.id AND a.item_id = ? AND a.status = 'active' WHERE p.status = 'active' ORDER BY p.name`).all(itemId) as { id: number; name: string }[];
  // AeroStudies' people list is everyone in the account: with a list, a pilot matched to nobody is not there.
  const listed = (db.prepare('SELECT COUNT(*) AS n FROM lms_people WHERE connection_id = ?').get(connectionId) as { n: number }).n > 0;
  const matched = new Set((db.prepare('SELECT pilot_id FROM lms_people WHERE connection_id = ? AND pilot_id IS NOT NULL').all(connectionId) as { pilot_id: number }[]).map((r) => r.pilot_id));
  const open = db.prepare("SELECT pilot_id, due_on, percent FROM lms_enrolments WHERE connection_id = ? AND item_id = ? AND state = 'enrolled' ORDER BY id").all(connectionId, itemId) as { pilot_id: number; due_on: string | null; percent: number }[];
  const pending = new Set((db.prepare("SELECT pilot_id FROM records WHERE item_id = ? AND status = 'pending'").all(itemId) as { pilot_id: number }[]).map((r) => r.pilot_id));
  return pilots.map((p) => {
    const n = needFor(db, p.id, itemId, on);
    const course = courseForPilot(db, connectionId, itemId, p.id, plan).course;
    const has = open.find((e) => e.pilot_id === p.id);
    const daysLeft = n.expiresOn ? daysBetween(on, n.expiresOn) : null;
    const blocked = has ? (has.due_on ? `Already has it: due ${fmt(has.due_on)}${has.due_on < on ? `, ${days(daysBetween(has.due_on, on))} late` : ''}` : `Already taking it${has.percent ? `, ${has.percent}% done` : ''}`)
      : pending.has(p.id) ? 'Finished: the certificate is in the approval queue'
      : !course ? 'Needs the first course, and none is set as the one to start with'
      : listed && !matched.has(p.id) ? "Not in AeroStudies yet, so can't be assigned" : null;
    return {
      id: p.id, name: p.name, held: n.held, expiresOn: n.expiresOn, daysLeft, need: n.need, course: course?.name ?? null, blocked,
      status: !n.held ? 'Never done it' : !n.expiresOn ? 'On file, no expiry' : daysLeft! < 0 ? `Expired ${fmt(n.expiresOn)}` : `Expires ${fmt(n.expiresOn)}`,
      dueIfExpiry: dueFor(db, p.id, itemId, { kind: 'expiry' }, on),
    };
  }).sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked) || (a.held ? a.daysLeft ?? 99999 : -99999) - (b.held ? b.daysLeft ?? 99999 : -99999) || a.name.localeCompare(b.name));
}

interface User { id: number; email: string; status: string }
const pilotUser = (db: DB, pilotId: number) => db.prepare('SELECT u.id, u.email, u.status FROM pilots p JOIN users u ON u.id = p.user_id WHERE p.id = ?').get(pilotId) as User | undefined;

/** One notice for one person, in the app (and on their phone) and by email. False when it was sent before. The
 *  email is sent by the scheduler's minute sweep, with the approval notices. */
function tell(db: DB, publicUrl: string | undefined, u: User | undefined, key: string, subject: string, body: string, link: string): boolean {
  if (!u || u.status !== 'active') return false;
  const ins = db.prepare('INSERT OR IGNORE INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status, link) VALUES (?,?,?,?,?,?,?,?,?)');
  const at = nowIso();
  const base = publicUrl?.replace(/\/$/, '');
  const fresh = ins.run(u.id, u.email, 'app', subject, body, `notice|app|${key}|${u.id}`, at, 'delivered', link).changes > 0;
  if (fresh) ins.run(u.id, u.email, 'email', subject, base ? `${body}\n\nOpen it: ${base}${link}` : body, `notice|email|${key}|${u.id}`, at, 'queued', link);
  return fresh;
}

interface OpenRow {
  id: number; pilot_id: number; pilot: string; item_id: number; item: string; course: string | null; module_id: string; percent: number;
  created_at: string; due_on: string | null; remind_days: string | null; late_every: number | null; reminders_sent: number; reminded_at: string | null;
}
const remindDays = (e: { remind_days: string | null }): number[] => { try { const v = JSON.parse(e.remind_days ?? '[]'); return Array.isArray(v) ? v.filter((n) => Number.isInteger(n) && n >= 0) : []; } catch { return []; } };
const pilotLink = (itemId: number) => `/pilot/item/${itemId}`;
const counted = (db: DB, id: number) => db.prepare('UPDATE lms_enrolments SET reminders_sent = reminders_sent + 1, reminded_at = ? WHERE id = ?').run(nowIso(), id);

/** The reminder that is due for an open course on a day, if any. Before the deadline: the latest "days before" that
 *  has come (never one whose day was on or before the day it was assigned: the pilot was just told). Once late: the
 *  first day late and every late_every days after. key: the same for a whole day's worth of tries, so it goes once. */
function dueReminder(e: OpenRow, on: ISODate): { key: string; late: number | null; left: number } | null {
  if (!e.due_on) return null;
  const left = daysBetween(on, e.due_on);
  if (left >= 0) {
    const assigned = today(new Date(e.created_at));
    const t = remindDays(e).filter((n) => n >= left && addDays(e.due_on!, -n) > assigned).sort((a, b) => a - b)[0];
    return t == null ? null : { key: `course:${e.id}:${e.due_on}:before:${t}`, late: null, left };
  }
  if (!e.late_every) return null;
  const late = -left;
  return { key: `course:${e.id}:${e.due_on}:late:${Math.floor((late - 1) / e.late_every)}`, late, left };
}

/** The day the next reminder goes, for the page. */
export function nextReminder(e: Pick<OpenRow, 'due_on' | 'remind_days' | 'late_every'>, on: ISODate = today()): ISODate | null {
  if (!e.due_on) return null;
  const left = daysBetween(on, e.due_on);
  if (left >= 0) {
    const t = remindDays(e).filter((n) => n < left).sort((a, b) => b - a)[0];
    return t != null ? addDays(e.due_on, -t) : e.late_every ? addDays(e.due_on, 1) : null;
  }
  if (!e.late_every) return null;
  return addDays(e.due_on, 1 + (Math.floor((-left - 1) / e.late_every) + 1) * e.late_every);
}

const OPEN_SQL = `SELECT e.id, e.pilot_id, p.name AS pilot, e.item_id, i.name AS item, k.name AS course, e.module_id, e.percent, e.created_at,
  e.due_on, e.remind_days, e.late_every, e.reminders_sent, e.reminded_at
  FROM lms_enrolments e JOIN pilots p ON p.id = e.pilot_id AND p.status = 'active' JOIN training_items i ON i.id = e.item_id
  LEFT JOIN lms_courses k ON k.connection_id = e.connection_id AND k.module_id = e.module_id WHERE e.state = 'enrolled'`;

function remindText(e: OpenRow, r: { late: number | null; left: number }) {
  const name = e.course ?? 'Your course';
  const done = e.percent > 0 ? `You are ${e.percent}% done. ` : 'You have not started it yet. ';
  return r.late != null
    ? { subject: `Late: ${name} was due ${fmt(e.due_on!)}`, body: `${name} is ${days(r.late)} late. ${done}It renews ${e.item}. Open it from ${e.item} in your binder.` }
    : { subject: `${name} is due ${r.left === 0 ? 'today' : `in ${days(r.left)}`}`, body: `${done}It renews ${e.item}. Do it by ${fmt(e.due_on!)}. Open it from ${e.item} in your binder.` };
}

/** Sends the course reminders that are due today. Safe to run every few minutes. Returns how many notices were new. */
export function courseReminders(db: DB, publicUrl?: string, on: ISODate = today()): number {
  if (!hasTables(db)) return 0;
  const rows = db.prepare(`${OPEN_SQL} AND e.due_on IS NOT NULL`).all() as OpenRow[];
  let sent = 0;
  for (const e of rows) {
    const r = dueReminder(e, on);
    if (!r) continue;
    const t = remindText(e, r);
    if (tell(db, publicUrl, pilotUser(db, e.pilot_id), r.key, t.subject, t.body, pilotLink(e.item_id))) { counted(db, e.id); sent++; }
    if (r.late == null) continue;
    // The chief pilots, once, when it goes late.
    const chiefs = db.prepare(`SELECT id, email, status FROM users WHERE status = 'active' AND (role = 'chief_pilot' OR id IN (SELECT user_id FROM user_roles WHERE role = 'chief_pilot'))`).all() as User[];
    for (const u of chiefs) {
      if (tell(db, publicUrl, u, `course:${e.id}:${e.due_on}:late-office`, `Late course: ${e.pilot}, ${e.course ?? e.item}`,
        `${e.pilot} has not finished ${e.course ?? 'the course'} (for ${e.item}). It was due ${fmt(e.due_on!)}${e.percent > 0 ? ` and is ${e.percent}% done` : ' and is not started'}.`, '/courses')) sent++;
    }
  }
  return sent;
}

/** An admin's "Remind now": one more reminder to the pilot, at once. */
export function remindNow(db: DB, publicUrl: string | undefined, id: number, on: ISODate = today()) {
  const e = db.prepare(`${OPEN_SQL} AND e.id = ?`).get(id) as OpenRow | undefined;
  if (!e) throw new AeroSetupError('This course is not open any more.');
  const u = pilotUser(db, e.pilot_id);
  if (!u || u.status !== 'active') throw new AeroSetupError('This pilot has no sign-in to the binder yet, so there is nobody to remind.');
  const left = e.due_on ? daysBetween(on, e.due_on) : null;
  const name = e.course ?? 'your course';
  const t = e.due_on ? remindText(e, { late: left! < 0 ? -left! : null, left: left! })
    : { subject: `Reminder: ${name}`, body: `${e.percent > 0 ? `You are ${e.percent}% done. ` : 'You have not started it yet. '}It renews ${e.item}. Open it from ${e.item} in your binder.` };
  tell(db, publicUrl, u, `course:${e.id}:now:${nowIso()}`, t.subject, `The office is reminding you. ${t.body}`, pilotLink(e.item_id));
  counted(db, e.id);
}

export interface AssignOptions { itemId: number; pilotIds: number[]; due: Due; tellNow: boolean; remindDays: number[]; lateEvery: number | null; by: number }
export interface AssignResult { id?: number; pilotId: number; pilot: string; ok: boolean; course?: string; dueOn?: string; already?: boolean; error?: string }

/** Assigns an item's course to several pilots, one after the other, each with their deadline. One pilot AeroStudies
 *  refuses does not stop the others: the answer says what happened for each. A course already open for a pilot is
 *  never assigned twice: it is given the deadline if it had none, and left alone otherwise. */
export async function assignMany(d: AeroDeps, o: AssignOptions): Promise<AssignResult[]> {
  const { db } = d;
  const on = today();
  const item = db.prepare('SELECT name FROM training_items WHERE id = ?').get(o.itemId) as { name: string } | undefined;
  if (!item) throw new AeroSetupError('No such training item.');
  if (o.due.kind === 'date' && o.due.date < on) throw new AeroSetupError('The deadline is in the past.');
  const out: AssignResult[] = [];
  for (const pilotId of [...new Set(o.pilotIds)]) {
    const p = db.prepare("SELECT p.name FROM pilots p JOIN assignments a ON a.pilot_id = p.id AND a.item_id = ? AND a.status = 'active' WHERE p.id = ? AND p.status = 'active'").get(o.itemId, pilotId) as { name: string } | undefined;
    if (!p) { out.push({ pilotId, pilot: `Pilot ${pilotId}`, ok: false, error: 'This is not one of their requirements.' }); continue; }
    const dueOn = dueFor(db, pilotId, o.itemId, o.due, on);
    try {
      const got = await enrol(d, { pilotId, itemId: o.itemId, by: o.by });
      const row = db.prepare('SELECT due_on FROM lms_enrolments WHERE id = ?').get(got.id) as { due_on: string | null };
      if (got.reused && row.due_on) { out.push({ id: got.id, pilotId, pilot: p.name, ok: true, already: true, course: got.course, dueOn: row.due_on }); continue; }
      db.prepare('UPDATE lms_enrolments SET due_on = ?, remind_days = ?, late_every = ?, by_office = 1, updated_at = ? WHERE id = ?')
        .run(dueOn, JSON.stringify([...new Set(o.remindDays)].sort((a, b) => b - a)), o.lateEvery, nowIso(), got.id);
      if (o.tellNow) tell(db, d.publicUrl, pilotUser(db, pilotId), `course:${got.id}:${dueOn}:new`, `New course: ${got.course}`,
        `The office assigned you ${got.course}. It renews ${item.name}. Do it by ${fmt(dueOn)}. Open it from ${item.name} in your binder.`, pilotLink(o.itemId));
      out.push({ id: got.id, pilotId, pilot: p.name, ok: true, course: got.course, dueOn, already: got.reused });
    } catch (e) {
      if (!(e instanceof AeroError || e instanceof AeroSetupError) || (e instanceof AeroError && e.expired)) throw e;
      out.push({ pilotId, pilot: p.name, ok: false, error: e.message });
    }
  }
  return out;
}

/** Changes an open course's deadline or reminders. A new deadline starts its reminders afresh. */
export function updateAssignment(db: DB, id: number, o: { dueOn?: ISODate | null; remindDays?: number[]; lateEvery?: number | null }) {
  const e = db.prepare("SELECT id FROM lms_enrolments WHERE id = ? AND state = 'enrolled'").get(id);
  if (!e) throw new AeroSetupError('This course is not open any more.');
  if (o.dueOn !== undefined) db.prepare('UPDATE lms_enrolments SET due_on = ?, by_office = 1, updated_at = ? WHERE id = ?').run(o.dueOn, nowIso(), id);
  if (o.remindDays !== undefined) db.prepare('UPDATE lms_enrolments SET remind_days = ? WHERE id = ?').run(JSON.stringify([...new Set(o.remindDays)].sort((a, b) => b - a)), id);
  if (o.lateEvery !== undefined) db.prepare('UPDATE lms_enrolments SET late_every = ? WHERE id = ?').run(o.lateEvery, id);
}

/** What is assigned: every open course, and the ones finished in the last 30 days, with where each stands. */
export function assignmentList(db: DB, connectionId: number, on: ISODate = today()) {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  // Withdrawn ones, and ones that could not be filed, stay in the list for 90 days.
  const since90 = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const rows = db.prepare(`SELECT e.id, e.pilot_id, p.name AS pilot, e.item_id, i.name AS item, e.module_id, k.name AS course, e.state, e.percent, e.completed_at, e.note, e.record_id,
    e.created_at, e.due_on, e.remind_days, e.late_every, e.reminders_sent, e.reminded_at, e.by_office, r.status AS record_status
    FROM lms_enrolments e JOIN pilots p ON p.id = e.pilot_id JOIN training_items i ON i.id = e.item_id
    LEFT JOIN lms_courses k ON k.connection_id = e.connection_id AND k.module_id = e.module_id LEFT JOIN records r ON r.id = e.record_id
    WHERE e.connection_id = ? AND p.status = 'active' AND (e.state = 'enrolled' OR (e.state = 'filed' AND e.updated_at >= ?) OR (e.state IN ('withdrawn','failed') AND e.updated_at >= ?))`).all(connectionId, since, since90) as any[];
  return rows.map((e) => {
    const open = e.state === 'enrolled';
    const left = open && e.due_on ? daysBetween(on, e.due_on) : null;
    return {
      id: e.id as number, pilotId: e.pilot_id as number, pilot: e.pilot as string, itemId: e.item_id as number, item: e.item as string, course: (e.course ?? e.module_id) as string,
      percent: open || e.state === 'withdrawn' ? (e.percent as number) : 100, assignedOn: today(new Date(e.created_at)), byOffice: !!e.by_office, dueOn: e.due_on as string | null, daysLeft: left,
      status: (e.state === 'withdrawn' || e.state === 'failed' ? e.state : !open ? 'finished' : left == null ? 'nodate' : left < 0 ? 'late' : left <= SOON_DAYS ? 'soon' : 'ontime') as 'finished' | 'nodate' | 'late' | 'soon' | 'ontime' | 'withdrawn' | 'failed',
      finishedOn: e.state === 'filed' && e.completed_at ? today(new Date(e.completed_at)) : null, inQueue: !open && e.record_status === 'pending', rejected: e.state === 'filed' && e.record_status === 'rejected',
      remindDays: remindDays(e), lateEvery: e.late_every as number | null, remindersSent: e.reminders_sent as number, remindedOn: e.reminded_at ? today(new Date(e.reminded_at)) : null,
      nextReminder: open ? nextReminder(e, on) : null, note: e.note as string | null,
    };
  }).sort((a, b) => Number(a.status === 'finished' || a.status === 'withdrawn' || a.status === 'failed') - Number(b.status === 'finished' || b.status === 'withdrawn' || b.status === 'failed') || (a.daysLeft ?? 99999) - (b.daysLeft ?? 99999) || a.pilot.localeCompare(b.pilot));
}

/** How many open courses are late: the count beside "Online courses" in the menu. */
export function lateCount(db: DB, on: ISODate = today()): number {
  if (!hasTables(db)) return 0;
  const c = currentConnection(db);
  if (!c) return 0;
  return (db.prepare("SELECT COUNT(*) AS n FROM lms_enrolments e JOIN pilots p ON p.id = e.pilot_id AND p.status = 'active' WHERE e.connection_id = ? AND e.state = 'enrolled' AND e.due_on < ?").get(c.id, on) as { n: number }).n;
}
