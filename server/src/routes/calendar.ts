// Training calendar (lib/calendar.ts). Admins and chief pilots see every booking, and an auditor reads them all; a
// training captain sees only the ones they train on, are booked on, or booked themselves.
// Booking and changing training follows the Access levels page ("Book training on the calendar"). Pilots see the
// training they are booked on in the PTR app (/my/calendar).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, changesBetween } from './util.js';
import { requireActor } from '../app.js';
import { today } from '../rules/dates.js';
import { bindersFor } from '../lib/binder.js';
import type { Actor } from '../security/permissions.js';
import { REMIND_CHOICES, loadEvent, loadEvents, makeCalendarNotices, saveEvent, setCancelled, type CalEvent, type EventInput } from '../lib/calendar.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date.');
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Choose a time.');
const text = (max: number) => z.string().trim().max(max).nullable().default(null).transform((v) => (v ? v : null));
const Body = z.object({
  title: z.string().trim().min(1, 'Give the training a name.').max(120),
  startsOn: isoDate,
  endsOn: isoDate.nullable().default(null),
  startTime: hhmm.nullable().default(null),
  endTime: hhmm.nullable().default(null),
  place: text(120),
  notes: text(1000),
  trainerId: z.number().int().positive().nullable().default(null),
  traineeIds: z.array(z.number().int().positive()).max(50).default([]),
  itemIds: z.array(z.number().int().positive()).max(30).default([]),
  remindDays: z.array(z.number().int().min(0).max(90)).max(6).default([7, 1]),
}).refine((b) => !b.endsOn || b.endsOn >= b.startsOn, { message: 'The last day is before the first day.', path: ['endsOn'] })
  .refine((b) => !b.endTime || !b.startTime || b.endTime > b.startTime || (!!b.endsOn && b.endsOn > b.startsOn), { message: 'The end time is before the start time.', path: ['endTime'] })
  .transform((b) => ({ ...b, endsOn: b.endsOn === b.startsOn ? null : b.endsOn, endTime: b.startTime ? b.endTime : null }));

export async function calendarRoutes(app: FastifyInstance) {
  const { db, policy } = app.ctx;
  const g = guard(app.ctx);
  const notices = () => makeCalendarNotices(db, app.ctx.cfg.publicUrl);

  /** Everyone who can be a trainer: active staff who train or run training. */
  const trainers = () => db.prepare(`SELECT DISTINCT u.id, u.name, u.role FROM users u LEFT JOIN user_roles r ON r.user_id = u.id
    WHERE u.status = 'active' AND (u.role IN ('admin','chief_pilot','training_captain') OR r.role IN ('admin','chief_pilot','training_captain')) ORDER BY u.name`).all() as { id: number; name: string; role: string }[];

  const seesAll = (a: Actor) => a.roles.some((r) => r === 'admin' || r === 'chief_pilot' || r === 'auditor');
  /** Whether this person sees this booking (beyond calendar.view, which every staff role has). Admins, chief pilots and
   *  auditors see every booking; anyone else only the ones they are on (trainer or trainee) or booked themselves. */
  const sees = (a: Actor, e: CalEvent) => seesAll(a) || e.trainer?.id === a.id || e.createdById === a.id || (a.pilotId != null && e.trainees.some((t) => t.pilotId === a.pilotId));
  /** Whether they may book this: every trainee and every item it covers must be theirs to book. */
  const mayBook = (a: Actor, pilotIds: number[], itemIds: number[]) =>
    policy.can(a, 'calendar.edit') && pilotIds.every((pilotId) => policy.can(a, 'calendar.edit', { pilotId })) && itemIds.every((itemId) => policy.can(a, 'calendar.edit', { itemId }));
  const mayChange = (a: Actor, e: CalEvent) => mayBook(a, e.trainees.map((t) => t.pilotId), e.items.map((i) => i.id));

  function check(a: Actor, b: EventInput) {
    if (b.trainerId != null && !trainers().some((t) => t.id === b.trainerId)) throw new HttpError(400, 'That trainer is not an active admin, chief pilot or training captain.');
    const active = (sql: string, ids: number[]) => ids.every((id) => db.prepare(sql).get(id));
    if (!active("SELECT 1 FROM pilots WHERE id = ? AND status = 'active'", b.traineeIds)) throw new HttpError(400, 'One of the trainees is not an onboarded pilot.');
    if (!active('SELECT 1 FROM training_items WHERE id = ? AND active = 1', b.itemIds)) throw new HttpError(400, 'One of the training items is no longer in use.');
    if (!mayBook(a, b.traineeIds, b.itemIds)) throw new HttpError(403, 'You can book training only for pilots on your aircraft, and not medicals or other personal items.');
  }

  const view = (a: Actor, e: CalEvent) => ({ ...e, canEdit: mayChange(a, e) });

  app.get('/calendar', async (req) => {
    const a = g.allow(req, 'calendar.view');
    const q = z.object({ from: isoDate, to: isoDate }).parse(req.query);
    if (q.to < q.from) throw new HttpError(400, 'The range ends before it starts.');
    const events = loadEvents(db, 'e.starts_on <= ? AND COALESCE(e.ends_on, e.starts_on) >= ?', [q.to, q.from]).filter((e) => sees(a, e));
    return { events: events.map((e) => view(a, e)), canBook: policy.can(a, 'calendar.edit'), today: today() };
  });

  /** The choices for the booking form: trainers, the pilots and items this person may book. */
  app.get('/calendar/options', async (req) => {
    const a = g.allow(req, 'calendar.edit');
    const pilots = (db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all() as { id: number; name: string }[])
      .filter((p) => policy.can(a, 'calendar.edit', { pilotId: p.id }));
    const items = (db.prepare(`SELECT i.id, i.name, s.num || ' ' || s.name AS section FROM training_items i JOIN sections s ON s.id = i.section_id
      WHERE i.active = 1 ORDER BY s.num, COALESCE(i.sort, 1e9), i.name`).all() as { id: number; name: string; section: string }[])
      .filter((i) => policy.can(a, 'calendar.edit', { itemId: i.id }));
    return { trainers: trainers(), pilots, items, remindChoices: REMIND_CHOICES };
  });

  app.get('/calendar/:id', async (req) => {
    const a = g.allow(req, 'calendar.view');
    const e = loadEvent(db, idParam(req));
    if (!e || !sees(a, e)) throw new HttpError(404, 'No such booking.');
    // Where each trainee stands on each item it covers, as far as this person may see it.
    const binders = bindersFor(db, e.trainees.map((t) => t.pilotId));
    const standing = e.trainees.map((t) => ({
      pilotId: t.pilotId, name: t.name,
      items: e.items.map((i) => {
        if (!policy.can(a, 'record.view', { pilotId: t.pilotId, itemId: i.id })) return { itemId: i.id, status: null, expiresOn: null };
        const b = binders.get(t.pilotId)?.find((x) => x.itemId === i.id);
        return { itemId: i.id, status: b ? (b.na ? 'na' : b.status) : null, expiresOn: b?.record?.expiresOn ?? null };
      }),
    }));
    return { event: view(a, e), standing };
  });

  app.post('/calendar', async (req) => {
    const a = g.allow(req, 'calendar.edit');
    const b = Body.parse(req.body);
    check(a, b);
    const id = saveEvent(db, a.id, b);
    const e = loadEvent(db, id)!;
    const told = notices().booked(e, a.id);
    g.log(req, 'calendar.booked', 'calendar_event', id, { title: e.title, startsOn: e.startsOn, trainer: e.trainer?.name ?? null, trainees: e.trainees.map((t) => t.name), items: e.items.map((i) => i.name), told });
    return { event: view(a, e), told };
  });

  app.put('/calendar/:id', async (req) => {
    const a = g.allow(req, 'calendar.edit');
    const id = idParam(req);
    const before = loadEvent(db, id);
    if (!before || !sees(a, before)) throw new HttpError(404, 'No such booking.');
    if (!mayChange(a, before)) throw new HttpError(403, 'You can change training only for pilots on your aircraft.');
    if (before.status === 'cancelled') throw new HttpError(400, 'This training is cancelled. Book it again first.');
    const b = Body.parse(req.body);
    check(a, b);
    saveEvent(db, a.id, b, id);
    const after = loadEvent(db, id)!;
    const told = notices().changed(before, after, a.id);
    const flat = (e: CalEvent) => ({ title: e.title, startsOn: e.startsOn, endsOn: e.endsOn, startTime: e.startTime, endTime: e.endTime, place: e.place, notes: e.notes,
      trainer: e.trainer?.name ?? null, trainees: e.trainees.map((t) => t.name), items: e.items.map((i) => i.name), remindDays: e.remindDays });
    g.log(req, 'calendar.changed', 'calendar_event', id, { title: after.title, changes: changesBetween(flat(before), flat(after)), told });
    return { event: view(a, after), told };
  });

  app.post('/calendar/:id/cancel', async (req) => {
    const a = g.allow(req, 'calendar.edit');
    const id = idParam(req);
    const { reason } = z.object({ reason: text(300) }).parse(req.body ?? {});
    const e = loadEvent(db, id);
    if (!e || !sees(a, e)) throw new HttpError(404, 'No such booking.');
    if (!mayChange(a, e)) throw new HttpError(403, 'You can change training only for pilots on your aircraft.');
    if (e.status === 'cancelled') return { event: view(a, e), told: 0 };
    setCancelled(db, a.id, id, true);
    const after = loadEvent(db, id)!;
    const told = notices().cancelled(after, a.id, reason);
    g.log(req, 'calendar.cancelled', 'calendar_event', id, { title: e.title, startsOn: e.startsOn, reason, told });
    return { event: view(a, after), told };
  });

  app.post('/calendar/:id/restore', async (req) => {
    const a = g.allow(req, 'calendar.edit');
    const id = idParam(req);
    const e = loadEvent(db, id);
    if (!e || !sees(a, e)) throw new HttpError(404, 'No such booking.');
    if (!mayChange(a, e)) throw new HttpError(403, 'You can change training only for pilots on your aircraft.');
    if (e.status === 'booked') return { event: view(a, e), told: 0 };
    setCancelled(db, a.id, id, false);
    const after = loadEvent(db, id)!;
    const told = notices().restored(after, a.id);
    g.log(req, 'calendar.restored', 'calendar_event', id, { title: e.title, startsOn: e.startsOn, told });
    return { event: view(a, after), told };
  });

  /** The training this person is booked on or trains on, from today: the PTR app's Status screen. */
  app.get('/my/calendar', async (req) => {
    const a = requireActor(req);
    const events = loadEvents(db, `e.status = 'booked' AND COALESCE(e.ends_on, e.starts_on) >= ? AND (e.trainer_id = ? OR e.id IN (SELECT event_id FROM calendar_trainees WHERE pilot_id = ?))`,
      [today(), a.id, a.pilotId ?? -1]);
    return { events: events.map((e) => ({ ...e, mine: e.trainer?.id === a.id ? 'trainer' : 'trainee' })) };
  });
}
