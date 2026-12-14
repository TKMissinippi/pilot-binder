// Made-up Rotations for the demo and the beta (lib/rotations.ts): this month's and next month's schedule laid out like
// the office's spreadsheet, with medevac captains on two alternating crews, and a few flights booked (one lands too
// late) so the Flights list shows every state. Two captains are not in PTR, as on a real schedule.
import type { DB } from '../db/db.js';
import { today as todayFn } from '../rules/dates.js';
import { addDays, applySchedule, daysIn, saveBooking, type ParsedSchedule } from '../lib/rotations.js';

const CAPT = 'CAPTAINS (B-200 Medevac)';
const FO = 'FIRST OFFICERS (B-200 Medevac)';
const SKED = 'CAPTAINS (Sked/Charter)';
const C550 = 'Citation 550';

export function addSampleRotations(db: DB, on = todayFn()) {
  if ((db.prepare('SELECT COUNT(*) n FROM roster_months').get() as { n: number }).n) return { months: 0 };
  const admin = (db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get() as { id: number } | undefined)?.id ?? null;
  const thisMonth = on.slice(0, 7);
  const next = addDays(`${thisMonth}-01`, 32).slice(0, 7);
  // Crew A works the 6th to the 18th; crew B the 1st to the 5th and the 19th to the month's end.
  const span = (m: string, from: number, to: number, code: string) => {
    const out: Record<string, string> = {};
    for (let d = from; d <= Math.min(to, daysIn(m)); d++) out[`${m}-${String(d).padStart(2, '0')}`] = code;
    return out;
  };
  const a = (m: string, code: string) => span(m, 6, 18, code);
  const b = (m: string, code: string) => ({ ...span(m, 1, 5, code), ...span(m, 19, 31, code) });
  const month = (m: string): ParsedSchedule => ({
    title: `${new Date(`${m}-01T12:00:00Z`).toLocaleString('en', { month: 'long', timeZone: 'UTC' })} ${m.slice(0, 4)} Pilots Schedule (sample)`,
    month: m, groups: [CAPT, FO, SKED, C550], warnings: [],
    people: [
      { name: 'Avery Tremblay', group: CAPT, days: a(m, 'JR3') },
      { name: 'Alex Gauthier', group: CAPT, days: a(m, 'YTH') },
      { name: 'Pat Okonkwo', group: CAPT, days: b(m, 'JR3') },
      { name: 'Quinn Halvorsen', group: CAPT, days: { ...b(m, 'YNE'), ...span(m, 12, 12, 'PPC') } },
      { name: 'Jordan Beaulieu', group: FO, days: a(m, 'JR3') },
      { name: 'Morgan Lavallee', group: FO, days: b(m, 'YNE') },
      { name: 'Riley Desjarlais', group: SKED, days: span(m, 1, 14, 'Sched') },
      { name: 'Taylor Fontaine', group: SKED, days: span(m, 15, 31, 'Sched') },
      { name: 'Sam Okafor', group: C550, days: { ...span(m, 3, 15, '550'), ...span(m, 16, 16, 'EXT') } },
      { name: 'Devon McKay', group: C550, days: { ...span(m, 1, 2, 'TRN'), ...span(m, 17, 29, '550') } },
    ],
  });
  applySchedule(db, month(thisMonth), 'Sample schedule.xlsx', admin, {});
  applySchedule(db, month(next), 'Sample schedule.xlsx', admin, {});
  const id = (name: string) => (db.prepare('SELECT id FROM roster_people WHERE name = ?').get(name) as { id: number }).id;
  const home: [string, string][] = [['Avery Tremblay', 'YYZ'], ['Alex Gauthier', 'YVR'], ['Pat Okonkwo', 'YYC'], ['Quinn Halvorsen', 'YEG']];
  for (const [n, ap] of home) db.prepare('UPDATE roster_people SET home_airport = ? WHERE id = ?').run(ap, id(n));
  const by = admin ?? null;
  const d = (n: number) => `${thisMonth}-${String(n).padStart(2, '0')}`;
  // Avery: in and home booked. Alex: booked, but lands after 2 PM. Pat: home booked for the first rotation.
  saveBooking(db, by, { personId: id('Avery Tremblay'), kind: 'in', day: d(6), status: 'booked', confirmation: 'SMPL01', note: null,
    legs: [{ flight: 'AC 259', from: 'YYZ', to: 'YWG', date: d(5), departs: '08:00', arrives: '09:45' }] });
  saveBooking(db, by, { personId: id('Avery Tremblay'), kind: 'home', day: d(18), status: 'booked', confirmation: 'SMPL01', note: null,
    legs: [{ flight: 'AC 266', from: 'YWG', to: 'YYZ', date: d(19), departs: '11:30', arrives: '15:05' }] });
  saveBooking(db, by, { personId: id('Alex Gauthier'), kind: 'in', day: d(6), status: 'booked', confirmation: 'SMPL02', note: null,
    legs: [{ flight: 'WS 3400', from: 'YVR', to: 'YWG', date: d(5), departs: '10:10', arrives: '15:10' }] });
  saveBooking(db, by, { personId: id('Pat Okonkwo'), kind: 'home', day: d(5), status: 'booked', confirmation: 'SMPL03', note: null,
    legs: [{ flight: 'WS 529', from: 'YWG', to: 'YYC', date: d(6), departs: '09:00', arrives: '10:30' }] });
  return { months: 2 };
}
