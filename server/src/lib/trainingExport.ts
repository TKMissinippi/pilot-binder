// A training report exported from another training system (.xlsx), made into PTR's "Training to plan" report
// (Reports page, "From a training export"). Only Skyline's Pilot Training Report is supported: a sheet with the
// columns Pilot Name, Test Date, Next Test and Licence Description. Nothing from the file is kept: it is read,
// turned into the report and dropped.
import ExcelJS from 'exceljs';
import { normaliseWorkbook } from './importMaster.js';
import { bandOf, isAircraftTraining, isLeftOut, type ExpiryReport, type ExpiryRow, type MissingRow } from './reports.js';

/** One line of a training report: who, what, when it is next due (null: no date), and the report's own status, when it
 *  has one (the Crew License Report's Ok, Pending, ...). */
export interface ExportRow { pilot: string; item: string; next: string | null; status?: string }

/** A date cell (a real date, or text like 1/2/2027 or 2027-01-02) to YYYY-MM-DD, or null. */
function dateOf(v: unknown): string | null {
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  if (v && typeof v === 'object' && 'result' in v) return dateOf((v as { result: unknown }).result);
  const s = String(v ?? '').trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s); // month/day/year, as Skyline prints it
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}
const text = (v: unknown) => {
  if (v && typeof v === 'object' && 'richText' in v) return (v as { richText: { text: string }[] }).richText.map((r) => r.text).join('');
  return String(v ?? '');
};

/** "DOYLE, JACK" or "Bryton  Misling" to "Jack Doyle" / "Bryton Misling". Stray digits (typing slips) go. */
export function personName(raw: string) {
  let n = raw.replace(/\d+/g, '').replace(/\s+/g, ' ').trim();
  if (n.includes(',')) { const [last, first] = n.split(',', 2).map((x) => x.trim()); n = `${first} ${last}`.trim(); }
  return n.split(' ').map((w) => (w === w.toUpperCase() || w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w))
    .map((w) => w.replace(/^Mc([a-z])/, (_m, c: string) => `Mc${c.toUpperCase()}`)).join(' ');
}

/** "C208B- AS & GH Practical " to "C208B AS&GH Practical": the same course always reads the same. */
export function courseName(raw: string) {
  return raw.replace(/\s+/g, ' ').trim().replace(/^([A-Z0-9]+)-\s*/, '$1 ').replace(/\bAS ?& ?GH\b/gi, 'AS&GH');
}

/** The rows of a supported training report; throws a plain sentence when the file isn't one. */
export async function parseTrainingExport(buf: Buffer): Promise<ExportRow[]> {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load((await normaliseWorkbook(buf)) as any); } catch { throw new Error('The workbook could not be read.'); }
  for (const ws of wb.worksheets) {
    let cols: { pilot: number; next: number; item: number } | null = null;
    const out: ExportRow[] = [];
    ws.eachRow((row) => {
      const cells = Array.from(row.values as unknown[], text);
      if (!cols) {
        const at = (re: RegExp) => cells.findIndex((c) => re.test(c.trim()));
        const c = { pilot: at(/^pilot name$/i), next: at(/^next test$/i), item: at(/^licen[cs]e description$/i) };
        if (c.pilot > 0 && c.next > 0 && c.item > 0) cols = c;
        return;
      }
      const v = row.values as unknown[];
      const pilot = personName(text(v[cols.pilot])); const item = courseName(text(v[cols.item])); const next = dateOf(v[cols.next]);
      if (pilot && item && next) out.push({ pilot, item, next });
    });
    if (cols) return out;
  }
  throw new Error("This file isn't a supported training report. Only Skyline's Pilot Training Report (.xlsx) can be used.");
}

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
/** The aircraft a course is for, from its name ("BE20 PPC"), else General. */
const fleetOf = (item: string) => /^(BE20|C208B?|C550|PA31)\b/i.exec(item)?.[1].toUpperCase() ?? 'General';

/** The file's rows as PTR's expiry report: within `days` of `on`, already expired only with `expired`, and with
 *  `practical` only the training a chief pilot or training captain delivers, without the people left out of it
 *  (as the Practical training report). A row whose report status is anything but Ok (Pending, Expired...) is always
 *  in it: in its band when it has a date, otherwise with what is not done, showing its status. */
export function reportFromExport(rows: ExportRow[], o: { on: string; days: number; expired: boolean; practical: boolean; leftOut?: string[] }): ExpiryReport {
  const seen = new Set<string>();
  const pilotIds = new Map<string, number>(); const itemIds = new Map<string, number>();
  const idOf = (m: Map<string, number>, k: string) => { if (!m.has(k)) m.set(k, m.size + 1); return m.get(k)!; };
  const out: ExpiryRow[] = []; const missing: MissingRow[] = [];
  const totals = { expired: 0, d30: 0, d60: 0, d90: 0, later: 0, missing: 0 };
  for (const r of rows) {
    const key = `${r.pilot.toLowerCase()}|${r.item.toLowerCase()}|${r.next}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (o.practical && (!isAircraftTraining({ name: r.item, kindKey: null, personal: false }) || isLeftOut(o.leftOut ?? [], r.pilot))) continue;
    const flagged = !!r.status && !/^ok$/i.test(r.status);
    const fleet = fleetOf(r.item);
    const where = { sectionNum: fleet, section: fleet === 'General' ? 'General' : `${fleet} training` };
    if (!r.next) {
      if (!flagged) continue;
      missing.push({ pilotId: idOf(pilotIds, r.pilot), pilot: r.pilot, itemId: idOf(itemIds, r.item.toLowerCase()), item: r.item, ...where, essential: true, pending: false, dueBy: null, status: r.status });
      totals.missing++;
      continue;
    }
    const days = daysBetween(o.on, r.next);
    const band = bandOf(days);
    if (!flagged && (days > o.days || (band === 'expired' && !o.expired))) continue;
    out.push({ pilotId: idOf(pilotIds, r.pilot), pilot: r.pilot, itemId: idOf(itemIds, r.item.toLowerCase()), item: r.item, ...where,
      expiresOn: r.next, days, band, pending: false, essential: true, ...(flagged ? { status: r.status } : {}) });
    totals[band]++;
  }
  out.sort((x, y) => x.expiresOn.localeCompare(y.expiresOn) || x.pilot.localeCompare(y.pilot) || x.item.localeCompare(y.item));
  missing.sort((x, y) => x.pilot.localeCompare(y.pilot) || x.item.localeCompare(y.item));
  const pilots = [...pilotIds].map(([name, id]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  return { on: o.on, days: o.days, sections: [], pilots: pilots.filter((p) => out.some((r) => r.pilotId === p.id) || missing.some((r) => r.pilotId === p.id)), rows: out, missing, totals };
}
