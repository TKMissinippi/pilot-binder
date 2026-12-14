// Made-up training bookings for the demo and the hosted beta (training calendar, lib/calendar.ts), around today:
// a BE20 PPC next week, CRM over two days with several trainees, a Caravan line indoc, one cancelled. Nobody is
// told about these: they are seeded, not booked.
import type { DB } from '../db/db.js';
import { today as todayOf } from '../rules/dates.js';
import { saveEvent, setCancelled } from '../lib/calendar.js';

const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

export function addSampleCalendar(db: DB, o: { today?: string } = {}) {
  if ((db.prepare('SELECT COUNT(*) n FROM calendar_events').get() as { n: number }).n) return { events: 0 };
  const today = o.today ?? todayOf();
  const user = (email: string) => (db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number } | undefined)?.id ?? null;
  const pilot = (name: string) => (db.prepare('SELECT id FROM pilots WHERE name = ?').get(name) as { id: number } | undefined)?.id;
  const item = (name: string) => (db.prepare('SELECT id FROM training_items WHERE name = ? AND active = 1').get(name) as { id: number } | undefined)?.id;
  const ids = <T,>(xs: (T | undefined)[]) => xs.filter((x): x is T => x != null);
  const admin = user('admin@demo.local');
  if (admin == null) return { events: 0 };
  const tc = user('tc.be20@demo.local'), chief = user('chief@demo.local');
  const book = (o: { title: string; on: number; days?: number; from?: string; to?: string; place?: string; trainer: number | null; trainees: string[]; items: string[]; remind?: number[]; notes?: string }) =>
    saveEvent(db, admin, {
      title: o.title, startsOn: addDays(today, o.on), endsOn: o.days ? addDays(today, o.on + o.days - 1) : null, startTime: o.from ?? null, endTime: o.to ?? null,
      place: o.place ?? null, notes: o.notes ?? null, trainerId: o.trainer, traineeIds: ids(o.trainees.map(pilot)), itemIds: ids(o.items.map(item)), remindDays: o.remind ?? [7, 1],
    });
  book({ title: 'BE20 PPC ride', on: 6, from: '09:00', to: '12:00', place: 'YWG simulator, bay 2', trainer: tc, trainees: ['Alex Gauthier'], items: ['BE20 Recurrent Training and PPC/PCC'], notes: 'Bring your logbook and licence.' });
  book({ title: 'CRM recurrent', on: 13, days: 2, from: '08:30', to: '16:30', place: 'Thompson classroom', trainer: chief, trainees: ['Avery Tremblay', 'Morgan Lavallee', 'Jordan Beaulieu'], items: ['CRM certificate', 'CRM Group Discussion'], remind: [14, 7, 1] });
  book({ title: 'Dangerous Goods', on: 2, from: '13:00', to: '15:00', place: 'Online', trainer: chief, trainees: ['Taylor Fontaine'], items: ['Dangerous Goods course certificate'] });
  book({ title: 'C208B Line Indoc', on: 24, place: 'Winnipeg base', trainer: chief, trainees: ['Taylor Fontaine'], items: ['C208B Line Indoc & Log Sheets'] });
  const off = book({ title: 'BE20 Technical Ground School', on: 9, from: '09:00', place: 'Winnipeg base', trainer: tc, trainees: ['Morgan Lavallee'], items: ['BE20 Technical Ground School'] });
  setCancelled(db, admin, off, true);
  return { events: 5 };
}
