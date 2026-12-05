// Calendar dates only (YYYY-MM-DD), computed in UTC so no time zone can shift a day.
export type ISODate = string;

export function parse(d: ISODate): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`Not a date: ${d}`);
  const [y, m, day] = d.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, day));
  if (dt.getUTCMonth() !== m - 1) throw new Error(`Not a date: ${d}`);
  return dt;
}
export const iso = (dt: Date): ISODate => dt.toISOString().slice(0, 10);
// "Today" is the calendar day at the company (PB_TIMEZONE), not in UTC: in Winnipeg the UTC date turns over
// at 6 or 7 PM, which made items expire, and reminders count, a day early every evening.
let zone = 'America/Winnipeg';
export function setTimeZone(tz: string) { new Intl.DateTimeFormat('en-CA', { timeZone: tz }); zone = tz; }
export const timeZone = () => zone;
export const today = (at = new Date()): ISODate =>
  new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

/** First day of the month, `add` months after the month of `d` (add = 1 → next month). */
export const firstOfMonth = (d: ISODate, add: number): ISODate => {
  const dt = parse(d);
  return iso(new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + add, 1)));
};

/** Same day of month, `months` later; clamps to the month's last day (Jan 31 + 1 = Feb 28/29). */
export function addMonthsClamped(d: ISODate, months: number): ISODate {
  const dt = parse(d);
  const y = dt.getUTCFullYear(), m = dt.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return iso(new Date(Date.UTC(y, m, Math.min(dt.getUTCDate(), last))));
}

export const daysBetween = (a: ISODate, b: ISODate) => Math.round((parse(b).getTime() - parse(a).getTime()) / 86_400_000);

export function ageOn(dob: ISODate, on: ISODate): number {
  const b = parse(dob), d = parse(on);
  let a = d.getUTCFullYear() - b.getUTCFullYear();
  if (d.getUTCMonth() < b.getUTCMonth() || (d.getUTCMonth() === b.getUTCMonth() && d.getUTCDate() < b.getUTCDate())) a--;
  return a;
}

export const birthday = (dob: ISODate, age: number): ISODate => addMonthsClamped(dob, age * 12);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const fmt = (d: ISODate) => { const dt = parse(d); return `${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}, ${dt.getUTCFullYear()}`; };
