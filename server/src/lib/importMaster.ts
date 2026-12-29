// Spreadsheet import with preview. Reads the Training Master workbook (or any workbook with the same sheets):
//   "Role requirements"  -> training descriptors, their PTR section, rule, months, strict, and tags
//   "Skyline tracker"    -> manual reference and notes for each item (optional)
//   "Pilot roles"        -> pilots and their position tags, Medevac and Right seat (optional)
//   "Records"            -> existing completions: Pilot, Item, Completed on, Document expiry (optional), Email (optional, tells same-name pilots apart)
// Nothing is written until the previewed import is applied; records arrive as pending, for a second person.
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import crypto from 'node:crypto';
import { fillKinds } from './itemKinds.js';
import { linkRules } from './validityRules.js';
import { carsEssential } from './cars.js';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { OLD_C550, POSITION_TAGS } from './sections.js';
import { folderName, setPilotTags } from './pilots.js';
import { seedTags, tagsForPositions } from './tags.js';
import { syncAllPilots } from './assignment.js';
import { createRecord, decideRecord } from './records.js';
import type { RuleKind } from '../rules/engine.js';

export interface ParsedItem { section: string; name: string; rule: RuleKind; months: number | null; strict: boolean; any: string[]; all: string[]; manualRef?: string; notes?: string; personal: boolean; trackerRow?: number }
export interface ParsedPilot { name: string; email?: string; tags: string[] }
export interface ParsedRecord { pilot: string; email?: string; item: string; completedOn?: string; documentExpiry?: string; row: number }
export interface Parsed { items: ParsedItem[]; pilots: ParsedPilot[]; records: ParsedRecord[]; warnings: string[] }

const text = (v: ExcelJS.CellValue): string => {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    const o = v as any;
    if ('result' in o) return text(o.result);
    if ('richText' in o) return o.richText.map((t: any) => t.text).join('');
    if ('text' in o) return String(o.text);
    return '';
  }
  return String(v).trim();
};
const asDate = (v: ExcelJS.CellValue): string | undefined => {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = text(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); // dd/mm/yyyy (Canadian forms)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return undefined;
};
/** A cell's value, or null when the column is not in this sheet. */
const val = (row: ExcelJS.Row, col: number | undefined): ExcelJS.CellValue => (col ? row.getCell(col).value : null);
const sectionNum = (s: string) => /^(\d{2})/.exec(s.trim())?.[1] ?? '';
// Personal documents: hidden from training captains, sent by the pilot. Background checks are personal too. Nothing
// else in 03 Aeromedical is personal: the G1–G5 reporting, Blaze 200 and OB-30 modules are medevac training.
const PERSONAL = /medical|passport|driver|aeromedical|criminal record|child abuse|vulnerable sector/i;
// Items the Training Master files under a fleet's section that every pilot takes: they go to a general section.
const SECTION_FOR: Record<string, string> = { 'rnp-c, rnav, uns-1k & gtn650': '20' };

function headerRow(ws: ExcelJS.Worksheet, first: string): { row: number; cols: Map<string, number> } | null {
  for (let r = 1; r <= Math.min(ws.rowCount, 30); r++) {
    if (text(ws.getRow(r).getCell(1).value) === first) {
      const cols = new Map<string, number>();
      ws.getRow(r).eachCell((c, i) => cols.set(text(c.value), i));
      return { row: r, cols };
    }
  }
  return null;
}

/** Excel for the web and newer Excel save comments as xl/comments/comment1.xml and point at parts with absolute paths
 *  (Target="/xl/tables/table1.xml"). ExcelJS 4.4 can read neither and stops with "Cannot read properties of
 *  undefined", which is what the real Training Master did. The import never reads comments, so their links are
 *  dropped, and absolute targets are made relative to the sheet, as ExcelJS expects. */
export async function normaliseWorkbook(buf: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buf);
  let changed = false;
  for (const name of Object.keys(zip.files)) {
    if (!/^xl\/worksheets\/_rels\/[^/]+\.rels$/.test(name)) continue;
    const xml = await zip.file(name)!.async('string');
    const out = xml
      .replace(/<Relationship\b[^>]*\/relationships\/comments"[^>]*\/>/g, '')
      .replace(/Target="\/xl\//g, 'Target="../');
    if (out !== xml) { zip.file(name, out); changed = true; }
  }
  return changed ? zip.generateAsync({ type: 'nodebuffer' }) : buf;
}

export async function parseWorkbook(buf: Buffer): Promise<Parsed> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await normaliseWorkbook(buf)) as any);
  const out: Parsed = { items: [], pilots: [], records: [], warnings: [] };
  const positions = POSITION_TAGS.map((p) => p.name as string);

  const rr = wb.getWorksheet('Role requirements');
  if (rr) {
    const h = headerRow(rr, 'PTR section');
    if (!h) out.warnings.push('Role requirements: header row with "PTR section" not found.');
    else {
      const c = (n: string) => h.cols.get(n);
      // A workbook with the old split Citation columns (C550 Garmin Captain, C550 Proline Captain): a row counts for
      // C550 Captain when either column is marked (their requirements were the same).
      const oldCols = (p: string) => Object.keys(OLD_C550).filter((o) => OLD_C550[o].position === p && c(o));
      const mark = (row: ExcelJS.Row, p: string) => c(p) ? text(val(row, c(p))) : oldCols(p).map((o) => text(val(row, c(o)))).find((m) => m && m !== '0') ?? '';
      const missing = ['Licence', 'Validity', 'Months', 'Rule', ...positions].filter((n) => !c(n) && !oldCols(n).length);
      if (missing.length) out.warnings.push(`Role requirements: missing columns ${missing.join(', ')}.`);
      for (let r = h.row + 1; r <= rr.rowCount; r++) {
        const row = rr.getRow(r);
        const section = text(val(row, 1));
        const name = text(val(row, c('Licence') ?? 2));
        if (!section || !name || section === 'PTR section') continue;
        const marks = positions.map((p) => mark(row, p));
        if (marks.every((m) => !m || m === '0')) continue;
        const ruleText = text(val(row, c('Rule') ?? 5));
        const validity = text(val(row, c('Validity') ?? 3));
        const months = Number(text(val(row, c('Months') ?? 4))) || null;
        let rule: RuleKind;
        // The pilot's own medical only: "Aeromedical certificate and exam" is a one-time medevac course, not a CAR 404 medical.
        if (/^\s*medical certificate/i.test(name)) rule = 'medical';
        else if (/recurrent/i.test(ruleText) && months) rule = 'recurrent';
        else if (/initial/i.test(ruleText) || /initial/i.test(validity)) rule = 'initial';
        else if (/per document/i.test(ruleText) || /per document/i.test(validity)) rule = 'document';
        else if (/evidence/i.test(ruleText) || /evidence/i.test(validity)) rule = 'evidence';
        else rule = 'confirm';
        // MED rows go to every medevac pilot, whatever position they fly (Taiyo, 5 Dec 2026). Like every pilot item they
        // still need a position, so Medevac on someone with no position yet assigns nothing and says what is missing.
        const med = marks.includes('MED');
        const any = med ? positions : positions.filter((_, i) => ['1', '✓', 'RS'].includes(marks[i]));
        const all: string[] = [];
        if (med) all.push('Medevac');
        if (marks.includes('RS')) all.push('Right seat');
        if (!sectionNum(section)) { out.warnings.push(`Row ${r}: section "${section}" has no number; skipped.`); continue; }
        const trackerRow = Number(text(val(row, c('Tracker row')))) || undefined;
        out.items.push({ section: SECTION_FOR[name.trim().toLowerCase()] ?? sectionNum(section), name, rule, months: rule === 'recurrent' ? months : null, strict: text(val(row, c('Strict') ?? 0)) === 'Yes', any, all, personal: PERSONAL.test(name), trackerRow });
      }
    }
  } else out.warnings.push('No "Role requirements" sheet: training descriptors will not change.');

  // The manual reference and notes come from the Skyline tracker. Its names are not always the binder's ("Towing
  // training" for BE20, C550 and C208B; "Right seat currency / conversion training record"), so each item is linked by
  // the workbook's own "Tracker row" (the nth item row of the Skyline tracker): Role requirements gives it for
  // record-only rows and Template build for template rows. An item without one is matched by section and name.
  const tb = wb.getWorksheet('Template build');
  const tbh = tb && headerRow(tb, 'Licence in template');
  const tbCol = tbh?.cols.get('Tracker row');
  if (tb && tbh && tbCol) {
    const rows = new Map<string, number>();
    for (let r = tbh.row + 1; r <= tb.rowCount; r++) {
      const row = tb.getRow(r);
      const n = Number(text(val(row, tbCol)));
      if (n) rows.set(text(val(row, 1)), n);
    }
    for (const it of out.items) it.trackerRow ??= rows.get(it.name);
  }
  const st = wb.getWorksheet('Skyline tracker');
  const sh = st && headerRow(st, 'PTR section');
  if (st && sh) {
    const nameCol = sh.cols.get('Course or document') ?? 2;
    const tracker: { sec: string; name: string; manualRef?: string; notes?: string }[] = [];
    for (let r = sh.row + 1; r <= st.rowCount; r++) {
      const row = st.getRow(r);
      const sec = text(val(row, 1)); const name = text(val(row, nameCol));
      if (!sec || !name) continue;
      tracker.push({ sec: sectionNum(sec), name, manualRef: text(val(row, sh.cols.get('Manual ref') ?? 0)) || undefined, notes: text(val(row, sh.cols.get('Notes') ?? 0)) || undefined });
    }
    for (const it of out.items) {
      const t = (it.trackerRow ? tracker[it.trackerRow - 1] : undefined) ?? tracker.find((x) => x.sec === it.section && x.name === it.name);
      if (!t) continue;
      it.manualRef = t.manualRef;
      it.notes = t.notes;
    }
  }

  const pr = wb.getWorksheet('Pilot roles') ?? wb.getWorksheet('Pilots');
  const ph = pr && headerRow(pr, 'Pilot');
  if (pr && ph) {
    for (let r = ph.row + 1; r <= pr.rowCount; r++) {
      const row = pr.getRow(r);
      const name = text(val(row, 1));
      if (!name) continue;
      const status = text(val(row, ph.cols.get('Crew status') ?? 0));
      if (status && !/active/i.test(status)) continue;
      const yes = (col: string) => ['✓', '1', 'yes', 'x'].includes(text(val(row, ph.cols.get(col) ?? 0)).toLowerCase());
      const tags = positions.filter(yes);
      // Old split Citation columns: the C550 position, and Garmin or Pro Line as an add-on.
      for (const [col, to] of Object.entries(OLD_C550)) if (yes(col)) for (const t of [to.position, to.avionics]) if (!tags.includes(t)) tags.push(t);
      if (/medevac/i.test(text(val(row, ph.cols.get('Department') ?? 0)))) tags.push('Medevac');
      if (['✓', '1', 'yes', 'x'].includes(text(val(row, ph.cols.get('Right seat') ?? 0)).toLowerCase())) tags.push('Right seat');
      const email = text(val(row, ph.cols.get('Email') ?? 0)) || undefined;
      out.pilots.push({ name, email, tags });
    }
  }

  const rs = wb.getWorksheet('Records');
  const rh = rs && headerRow(rs, 'Pilot');
  if (rs && rh) {
    for (let r = rh.row + 1; r <= rs.rowCount; r++) {
      const row = rs.getRow(r);
      const pilot = text(val(row, 1)); const item = text(val(row, rh.cols.get('Item') ?? 2));
      if (!pilot || !item) continue;
      out.records.push({ pilot, email: text(val(row, rh.cols.get('Email') ?? 0)) || undefined, item, completedOn: asDate(val(row, rh.cols.get('Completed on') ?? 3)), documentExpiry: asDate(val(row, rh.cols.get('Document expiry') ?? 4)), row: r });
    }
  }
  return out;
}

/** Finds a pilot by email first (unique), then by name. Two pilots with the same name and no email to tell
 *  them apart is reported, never guessed. */
export function findPilot(db: DB, name: string, email?: string): { id: number } | 'ambiguous' | null {
  if (email) {
    const byEmail = db.prepare('SELECT p.id FROM pilots p JOIN users u ON u.id = p.user_id WHERE u.email = ? COLLATE NOCASE').get(email) as { id: number } | undefined;
    if (byEmail) return byEmail;
  }
  const byName = db.prepare(`SELECT p.id, u.email FROM pilots p LEFT JOIN users u ON u.id = p.user_id WHERE p.name = ? COLLATE NOCASE`).all(name) as { id: number; email: string | null }[];
  // Same name but a different email on file: a different person.
  const same = email ? byName.filter((x) => !x.email || x.email.toLowerCase() === email.toLowerCase()) : byName;
  if (same.length > 1) return 'ambiguous';
  return same[0] ? { id: same[0].id } : null;
}

export function previewImport(db: DB, p: Parsed, hasBirthday: (pilotId: number) => boolean = () => true) {
  const sections = new Map((db.prepare('SELECT id, num FROM sections').all() as { id: number; num: string }[]).map((s) => [s.num, s.id]));
  const existing = new Map((db.prepare('SELECT * FROM training_items').all() as any[]).map((i) => [i.name, i]));
  const tagNames = new Set((db.prepare('SELECT name FROM tags').all() as { name: string }[]).map((t) => t.name.toLowerCase()));
  const items = { add: [] as string[], update: [] as { name: string; changes: string[] }[], unchanged: 0, notInFile: [] as string[] };
  for (const it of p.items) {
    const ex = existing.get(it.name);
    if (!sections.has(it.section)) { p.warnings.push(`"${it.name}": section ${it.section} unknown.`); continue; }
    if (!ex) { items.add.push(it.name); continue; }
    const ch: string[] = [];
    if (ex.rule !== it.rule) ch.push(`rule ${ex.rule} → ${it.rule}`);
    if ((ex.months ?? null) !== it.months) ch.push(`months ${ex.months ?? '—'} → ${it.months ?? '—'}`);
    if (!!ex.strict !== it.strict) ch.push(`strict ${!!ex.strict} → ${it.strict}`);
    if (ex.section_id !== sections.get(it.section)) ch.push('section');
    // Who needs it: shown, so an import never replaces an admin's ticks without saying so.
    const tagNames = (table: string) => (db.prepare(`SELECT t.name FROM ${table} x JOIN tags t ON t.id = x.tag_id WHERE x.item_id = ? ORDER BY t.name`).all(ex.id) as { name: string }[]).map((r) => r.name);
    const exAny = tagNames('item_any_tags'), exAll = tagNames('item_all_tags');
    const fileAny = [...it.any].sort(), fileAll = [...it.all].sort();
    if (exAny.join('|') !== fileAny.join('|') || exAll.join('|') !== fileAll.join('|')) {
      const words = (any: string[], all: string[]) => `${any.length === POSITION_TAGS.length ? 'all pilots' : any.join(', ') || 'nobody'}${all.length ? ` with ${all.join(' + ')}` : ''}`;
      ch.push(`who needs it ${words(exAny, exAll)} → ${words(fileAny, fileAll)}`);
    }
    ch.length ? items.update.push({ name: it.name, changes: ch }) : items.unchanged++;
  }
  const inFile = new Set(p.items.map((i) => i.name));
  if (p.items.length) for (const name of existing.keys()) if (!inFile.has(name)) items.notInFile.push(name);
  const newTags = [...new Set(p.items.flatMap((i) => [...i.any, ...i.all]).concat(p.pilots.flatMap((x) => x.tags)))].filter((t) => !tagNames.has(t.toLowerCase()));
  const found = (x: { name: string; email?: string }) => findPilot(db, x.name, x.email);
  const pilots = { add: p.pilots.filter((x) => found(x) === null).map((x) => ({ name: x.name, tags: x.tags, email: x.email })), existing: p.pilots.filter((x) => found(x) !== null).map((x) => x.name) };
  const willExist = new Set([...existing.keys(), ...p.items.map((i) => i.name)]);
  const records = { add: 0, problems: [] as string[] };
  const fileRule = new Map(p.items.map((i) => [i.name, i.rule]));
  const ruleOf = (name: string) => existing.get(name)?.rule ?? fileRule.get(name);
  const newPilots = new Set(pilots.add.map((x) => x.name.toLowerCase()));
  for (const r of p.records) {
    const f = findPilot(db, r.pilot, r.email);
    if (f === 'ambiguous') records.problems.push(`Row ${r.row}: more than one pilot is called "${r.pilot}"; add an Email column to say which`);
    else if (!f && !newPilots.has(r.pilot.toLowerCase())) records.problems.push(`Row ${r.row}: unknown pilot "${r.pilot}"`);
    else if (!willExist.has(r.item)) records.problems.push(`Row ${r.row}: unknown item "${r.item}"`);
    else if (!r.completedOn && !r.documentExpiry) records.problems.push(`Row ${r.row}: no date`);
    // A medical's expiry goes by age, so without a date of birth the record can't be brought in (rules/engine.ts).
    else if (ruleOf(r.item) === 'medical' && !(f && hasBirthday(f.id))) records.problems.push(`Row ${r.row}: ${r.pilot} has no date of birth yet, which a medical needs. Add it to their profile, then import again`);
    else records.add++;
  }
  return { items, newTags, pilots, records, warnings: p.warnings };
}

const pending = new Map<string, { parsed: Parsed; at: number; by: number }>();
export function holdPreview(parsed: Parsed, userId: number) {
  for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60_000) pending.delete(k);
  const token = crypto.randomBytes(16).toString('hex');
  pending.set(token, { parsed, at: Date.now(), by: userId });
  return token;
}
export function takePreview(token: string, userId: number) {
  const p = pending.get(token);
  if (!p || p.by !== userId || Date.now() - p.at > 15 * 60_000) return null;
  pending.delete(token);
  return p.parsed;
}

/** updateItems: the existing items whose row the admin ticked ("Use the spreadsheet's"). The app is the source of truth
 *  for items it already has: anything not listed keeps its tags, rule, months and section. New items are added. */
export function applyImport(db: DB, key: Buffer, p: Parsed, userId: number, opts: { items: boolean; pilots: boolean; records: boolean; updateItems?: string[] | 'all' }) {
  return db.transaction(() => {
    const result = { itemsAdded: 0, itemsUpdated: 0, tagsAdded: 0, pilotsAdded: 0, recordsAdded: 0, recordProblems: [] as string[] };
    const tagId = (name: string) => {
      const t = db.prepare('SELECT id FROM tags WHERE name = ?').get(name) as { id: number } | undefined;
      if (t) return t.id;
      result.tagsAdded++;
      return Number(db.prepare("INSERT INTO tags (name, kind) VALUES (?, 'independent')").run(name).lastInsertRowid);
    };
    seedTags(db);
    if (opts.items) {
      const sections = new Map((db.prepare('SELECT id, num FROM sections').all() as { id: number; num: string }[]).map((s) => [s.num, s.id]));
      for (const it of p.items) {
        const sid = sections.get(it.section); if (!sid) continue;
        const ex = db.prepare('SELECT id FROM training_items WHERE name = ?').get(it.name) as { id: number } | undefined;
        let id: number;
        if (ex && !(opts.updateItems === 'all' || (opts.updateItems ?? []).includes(it.name))) continue;
        if (ex) {
          id = ex.id;
          // A different rule from the spreadsheet: the item gets the validity rule matching it (linkRules below).
          db.prepare('UPDATE training_items SET validity_rule_id = NULL WHERE id = ? AND NOT (rule IS ? AND months IS ? AND strict = ?)').run(ex.id, it.rule, it.months, +it.strict);
          db.prepare('UPDATE training_items SET section_id=?, rule=?, months=?, strict=?, personal=?, manual_ref=COALESCE(?, manual_ref), notes=COALESCE(?, notes) WHERE id=?').run(sid, it.rule, it.months, +it.strict, +it.personal, it.manualRef ?? null, it.notes ?? null, id);
          db.prepare('DELETE FROM item_any_tags WHERE item_id = ?').run(id); db.prepare('DELETE FROM item_all_tags WHERE item_id = ?').run(id);
          result.itemsUpdated++;
        } else {
          id = Number(db.prepare('INSERT INTO training_items (name, section_id, rule, months, strict, essential, personal, manual_ref, notes) VALUES (?,?,?,?,?,?,?,?,?)').run(it.name, sid, it.rule, it.months, +it.strict, +!!carsEssential(it.name), +it.personal, it.manualRef ?? null, it.notes ?? null).lastInsertRowid);
          result.itemsAdded++;
        }
        for (const t of it.any) db.prepare('INSERT OR IGNORE INTO item_any_tags (item_id, tag_id) VALUES (?,?)').run(id, tagId(t));
        for (const t of it.all) db.prepare('INSERT OR IGNORE INTO item_all_tags (item_id, tag_id) VALUES (?,?)').run(id, tagId(t));
      }
    }
    if (opts.items) { fillKinds(db); linkRules(db); }
    if (opts.pilots) {
      for (const x of p.pilots) {
        if (findPilot(db, x.name, x.email) !== null) continue;
        let userId: number | null = null;
        if (x.email && !db.prepare('SELECT 1 FROM users WHERE email = ?').get(x.email)) userId = Number(db.prepare("INSERT INTO users (email, name, role) VALUES (?, ?, 'pilot')").run(x.email, x.name).lastInsertRowid);
        const pid = Number(db.prepare('INSERT INTO pilots (user_id, name, folder) VALUES (?,?,?)').run(userId, x.name, folderName(db, x.name)).lastInsertRowid);
        const positionNames = new Set(POSITION_TAGS.map((t) => t.name));
        setPilotTags(db, pid, tagsForPositions(db, x.tags.filter((t) => positionNames.has(t)), x.tags.filter((t) => !positionNames.has(t))));
        result.pilotsAdded++;
      }
    }
    syncAllPilots(db, 'Spreadsheet import');
    if (opts.records) {
      // Oldest first, whatever order the sheet is in: each record's expiry counts from the one before it (a renewal
      // within 90 days keeps the anniversary, TPM 2.8.2), so that one must already be on file.
      const byDate = [...p.records].sort((a, b) => (a.completedOn ?? a.documentExpiry ?? '').localeCompare(b.completedOn ?? b.documentExpiry ?? '') || a.row - b.row);
      for (const r of byDate) {
        const f = findPilot(db, r.pilot, r.email);
        if (f === 'ambiguous') { result.recordProblems.push(`Row ${r.row}: more than one pilot is called "${r.pilot}"`); continue; }
        const pilot = f ?? undefined;
        const item = db.prepare('SELECT id FROM training_items WHERE name = ?').get(r.item) as { id: number } | undefined;
        if (!pilot || !item) { result.recordProblems.push(`Row ${r.row}: unknown pilot or item`); continue; }
        try {
          const rec = createRecord(db, key, { pilotId: pilot.id, itemId: item.id, completedOn: r.completedOn, documentExpiry: r.documentExpiry, note: `Imported from spreadsheet row ${r.row}` }, userId);
          // Past records go in as approved history (the screen promises that). One older than what is already
          // approved is filed as history behind it (decideRecord never lets an older record push out a newer one).
          decideRecord(db, rec.id, userId, true, 'Imported from the spreadsheet after the import preview', { imported: true });
          result.recordsAdded++;
        } catch (e) { result.recordProblems.push(`Row ${r.row}: ${(e as Error).message}`); }
      }
    }
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('import.last', ?)").run(JSON.stringify({ at: nowIso(), by: userId, ...result, recordProblems: result.recordProblems.length }));
    return result;
  })();
}

/** A blank workbook with the Pilots and Records sheets, for bringing over data from the old tracker. */
export async function templateWorkbook() {
  const wb = new ExcelJS.Workbook();
  const ps = wb.addWorksheet('Pilots');
  ps.addRow(['Pilot', 'Email', 'Department', 'Crew status', ...POSITION_TAGS.map((p) => p.name), 'Right seat']);
  ps.addRow(['Example Pilot', 'example@company.ca', 'Medevac', 'Active', '✓', '', '', '', '', '', '', '', '']);
  const rs = wb.addWorksheet('Records');
  rs.addRow(['Pilot', 'Item', 'Completed on', 'Document expiry']);
  rs.addRow(['Example Pilot', 'Medical certificate', '2026-05-14', '']);
  for (const ws of [ps, rs]) { ws.getRow(1).font = { bold: true }; ws.columns.forEach((c) => (c.width = 22)); }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
