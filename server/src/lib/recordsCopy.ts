// A readable copy of PTR's records in SharePoint, next to the binder library, refreshed every night. PTR's own
// database stays the master copy: these files are written by PTR and nothing in them flows back. They are there so
// the office (and an inspector they show them to) can open, filter and search the records in SharePoint or Excel,
// and still have them if PTR itself is down. Layout, under PB_SHAREPOINT_RECORDS_FOLDER ("PTR Records"):
//
//   Expiry dates.xlsx                  every pilot's items today: completed, expires, days left, standing
//   Training history.xlsx              every record ever entered, approved, replaced or turned down, and by whom
//   Training bookings.xlsx             every booking on the training calendar, past and future, cancelled ones too
//   Audit log/Audit log YYYY-MM.xlsx   the audit log in plain words, one file a month
//   README.txt                         what this is
//
// Each night the files are replaced; SharePoint keeps the earlier ones as versions. A month of the audit log is
// written again until the month is over, then left alone. The documents themselves are already in the binder
// library (Pilot Binders\<Pilot>\<NN Section>, and _Offboarded for people who left), and the encrypted backups in
// the off-site folder (lib/offsite.ts).
//
// Who can open them is set in SharePoint, not here: the site should be shared with the office's admins only
// (docs/SHAREPOINT.md). sharing() reports who it is shared with, so a wider share shows up in Admin settings.
import ExcelJS from 'exceljs';
import type { DB } from '../db/db.js';
import { bindersFor, loadCatalog } from './binder.js';
import { loadEvents } from './calendar.js';
import { auditSentence, type AuditRow } from './auditText.js';
import { today } from '../rules/dates.js';
import { breathe } from './pace.js';

export interface RecordsTarget {
  putReplacing(folder: string[], filename: string, data: Buffer): Promise<unknown>;
  sharing(): Promise<{ who: string[]; wide: string[] } | null>;
}

export interface RecordsCopyResult {
  at: string; ok: boolean; files: string[]; error?: string;
  /** Who the folder is shared with in SharePoint (null: PTR can't see it). */
  sharing: { who: string[]; wide: string[] } | null;
}

const STANDING: Record<string, string> = { expired: 'Expired', due30: 'Expires within 30 days', due60: 'Expires within 60 days', due90: 'Expires within 90 days', current: 'Current', on_file: 'On file', confirm: 'Rule to confirm', missing: 'Missing', pending: 'Waiting for approval', na: 'Not applicable' };
const RECORD: Record<string, string> = { approved: 'Approved', superseded: 'Replaced by a newer record', rejected: 'Turned down', pending: 'Waiting for approval' };

/** 'YYYY-MM-DD' as a date Excel can sort and filter (no time, no time zone shift). */
const day = (s: string | null | undefined) => (s && /^\d{4}-\d{2}-\d{2}/.test(s) ? new Date(`${s.slice(0, 10)}T00:00:00Z`) : null);

function sheet(wb: ExcelJS.Workbook, name: string, cols: { header: string; width: number; date?: boolean }[], rows: unknown[][]) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = cols.map((c) => ({ header: c.header, width: c.width, style: c.date ? { numFmt: 'yyyy-mm-dd' } : {} }));
  ws.getRow(1).font = { bold: true };
  for (const r of rows) ws.addRow(r);
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  return ws;
}
const book = () => { const wb = new ExcelJS.Workbook(); wb.creator = 'PTR'; wb.created = new Date(); return wb; };
const bytes = async (wb: ExcelJS.Workbook) => Buffer.from(await wb.xlsx.writeBuffer());

export async function expiryWorkbook(db: DB, on = today()) {
  const pilots = db.prepare('SELECT id, name, status, offboarded_at FROM pilots ORDER BY name').all() as { id: number; name: string; status: string; offboarded_at: string | null }[];
  const binders = bindersFor(db, pilots.map((p) => p.id), on, loadCatalog(db));
  const cols = [
    { header: 'Pilot', width: 26 }, { header: 'Section', width: 26 }, { header: 'Item', width: 36 }, { header: 'Completed', width: 12, date: true },
    { header: 'Expires', width: 12, date: true }, { header: 'Days left', width: 10 }, { header: 'Standing', width: 22 }, { header: 'Note', width: 40 },
  ];
  const rowsFor = (status: string) => pilots.filter((p) => p.status === status).flatMap((p) => (binders.get(p.id) ?? []).filter((i) => i.assignment === 'active').map((i) => [
    p.name, `${i.sectionNum} ${i.sectionName}`, i.name, day(i.record?.completedOn), day(i.record?.expiresOn), i.daysLeft, STANDING[i.status] ?? i.status,
    i.na ? `Not applicable: ${i.na.reason}` : i.pending ? `${i.pending} waiting for approval` : '',
  ]));
  const wb = book();
  sheet(wb, 'Active pilots', cols, rowsFor('active'));
  sheet(wb, 'Off-boarded', cols, rowsFor('offboarded'));
  return bytes(wb);
}

export async function historyWorkbook(db: DB) {
  const rows = db.prepare(`SELECT p.name AS pilot, p.status AS pilot_status, s.num, s.name AS section, i.name AS item, r.completed_on, r.expires_on, r.status, r.version,
      e.name AS entered_by, r.created_at, d.name AS decided_by, r.decided_at, r.decision_note, doc.filename, r.note
    FROM records r JOIN pilots p ON p.id = r.pilot_id JOIN training_items i ON i.id = r.item_id LEFT JOIN sections s ON s.id = i.section_id
    LEFT JOIN users e ON e.id = r.entered_by LEFT JOIN users d ON d.id = r.decided_by LEFT JOIN documents doc ON doc.id = r.document_id
    ORDER BY p.name, s.num, i.name, r.created_at`).all() as any[];
  const wb = book();
  sheet(wb, 'Training history', [
    { header: 'Pilot', width: 26 }, { header: 'Pilot is', width: 12 }, { header: 'Section', width: 26 }, { header: 'Item', width: 36 },
    { header: 'Completed', width: 12, date: true }, { header: 'Expires', width: 12, date: true }, { header: 'Record', width: 24 }, { header: 'Version', width: 8 },
    { header: 'Entered by', width: 22 }, { header: 'Entered on', width: 12, date: true }, { header: 'Approved or turned down by', width: 24 }, { header: 'On', width: 12, date: true },
    { header: 'Reason given', width: 30 }, { header: 'Document', width: 30 }, { header: 'Note', width: 30 },
  ], rows.map((r) => [
    r.pilot, r.pilot_status === 'active' ? 'Active' : 'Off-boarded', r.num ? `${r.num} ${r.section}` : '', r.item, day(r.completed_on), day(r.expires_on),
    RECORD[r.status] ?? r.status, r.version, r.entered_by ?? '', day(r.created_at), r.decided_by ?? '', day(r.decided_at), r.decision_note ?? '', r.filename ?? '', r.note ?? '',
  ]));
  return bytes(wb);
}

export async function bookingsWorkbook(db: DB) {
  const wb = book();
  sheet(wb, 'Training bookings', [
    { header: 'Starts', width: 12, date: true }, { header: 'Ends', width: 12, date: true }, { header: 'Time', width: 13 }, { header: 'Training', width: 30 },
    { header: 'Items', width: 36 }, { header: 'Trainees', width: 40 }, { header: 'Trainer', width: 22 }, { header: 'Place', width: 20 },
    { header: 'Status', width: 11 }, { header: 'Booked by', width: 22 }, { header: 'Last changed', width: 12, date: true }, { header: 'Notes', width: 40 },
  ], loadEvents(db).map((e) => [
    day(e.startsOn), day(e.endsOn ?? e.startsOn), [e.startTime, e.endTime].filter(Boolean).join(' to '), e.title, e.items.map((i) => i.name).join(', '),
    e.trainees.map((t) => t.name).join(', '), e.trainer?.name ?? '', e.place ?? '', e.status === 'booked' ? 'Booked' : 'Cancelled', e.createdBy ?? '', day(e.updatedAt), e.notes ?? '',
  ]));
  return bytes(wb);
}

/** The months that have audit entries, oldest first ('YYYY-MM', in local time). */
export function auditMonths(db: DB, tz: string): string[] {
  const first = db.prepare('SELECT MIN(at) AS a FROM audit_log').get() as { a: string | null };
  if (!first.a) return [];
  const out: string[] = [];
  const ym = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit' }).format(d).slice(0, 7);
  let m = ym(new Date(first.a));
  const last = ym(new Date());
  while (m <= last) { out.push(m); const [y, mo] = m.split('-').map(Number); m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; }
  return out;
}

export async function auditWorkbook(db: DB, month: string, tz: string) {
  const local = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const when = (iso: string) => local.format(new Date(iso)).replace(',', '');
  // A day either side in UTC, then exactly the month in local time.
  const [y, mo] = month.split('-').map(Number);
  const from = new Date(Date.UTC(y, mo - 1, 1) - 86_400_000).toISOString();
  const to = new Date(Date.UTC(y, mo, 1) + 86_400_000).toISOString();
  const rows = (db.prepare('SELECT id, at, actor_label, action, entity, entity_id, detail FROM audit_log WHERE at >= ? AND at < ? ORDER BY id').all(from, to) as AuditRow[])
    .filter((r) => when(r.at).startsWith(month));
  const wb = book();
  sheet(wb, `Audit log ${month}`, [
    { header: 'When (local time)', width: 17 }, { header: 'Who', width: 26 }, { header: 'What happened', width: 90 }, { header: 'Kind', width: 26 }, { header: 'Entry', width: 8 },
  ], rows.map((r) => [when(r.at), r.actor_label.replace(/^outside signer: (.*) <.*>$/, '$1 (outside signer)'), auditSentence(db, r), r.action, r.id]));
  return bytes(wb);
}

const README = (tz: string) => [
  `PTR records, copied here by PTR every night (last copy ${new Date().toLocaleString('en-CA', { timeZone: tz })}).`,
  '',
  'Expiry dates.xlsx         Every pilot\'s items as of today: completed, expires, days left and standing.',
  'Training history.xlsx     Every record ever entered: approved, replaced by a newer one or turned down, and by whom.',
  'Training bookings.xlsx    Every booking on the training calendar, past and future, cancelled ones too.',
  'Audit log\\               The audit log in plain words, one file a month.',
  '',
  'The documents are in the binder library (Pilot Binders), one folder per pilot laid out by section. People who',
  'left are under _Offboarded. Nothing is deleted when someone leaves.',
  '',
  'PTR is the master copy. Changes made to these files are not read back into PTR, and are replaced the next night',
  '(SharePoint keeps the earlier versions). Personal information: this site is for the office\'s admins only.',
].join('\r\n');

/** Writes every file. A failure stops the run and is reported; the next night tries again. */
export async function copyRecords(db: DB, target: RecordsTarget, o: { tz: string; on?: string }): Promise<RecordsCopyResult> {
  const files: string[] = [];
  const put = async (folder: string[], name: string, data: Buffer) => { await target.putReplacing(folder, name, data); files.push([...folder, name].join('/')); await breathe(); };
  const done = new Set<string>(JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'recordsCopy.auditMonths'").get() as { value: string } | undefined)?.value ?? '[]'));
  let error: string | undefined;
  try {
    await put([], 'Expiry dates.xlsx', await expiryWorkbook(db, o.on));
    await put([], 'Training history.xlsx', await historyWorkbook(db));
    await put([], 'Training bookings.xlsx', await bookingsWorkbook(db));
    const months = auditMonths(db, o.tz);
    for (const m of months) {
      if (done.has(m)) continue;
      await put(['Audit log'], `Audit log ${m}.xlsx`, await auditWorkbook(db, m, o.tz));
      // A month that is over never changes again: it is not written again.
      if (m !== months.at(-1)) done.add(m);
    }
    await put([], 'README.txt', Buffer.from(README(o.tz)));
  } catch (e) { error = (e as Error).message; }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('recordsCopy.auditMonths', ?)").run(JSON.stringify([...done].sort()));
  const sharing = await target.sharing().catch(() => null);
  const r: RecordsCopyResult = { at: new Date().toISOString(), ok: !error, files, ...(error ? { error } : {}), sharing };
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('recordsCopy.last', ?)").run(JSON.stringify(r));
  return r;
}

export const lastRecordsCopy = (db: DB): RecordsCopyResult | null => {
  const v = (db.prepare("SELECT value FROM settings WHERE key = 'recordsCopy.last'").get() as { value: string } | undefined)?.value;
  return v ? JSON.parse(v) : null;
};
