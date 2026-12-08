// Which binder training items each AeroStudies course counts for. One course can count for several items ("MEL 2026"
// is the BE20, C550 and C208B MEL course), and one item can have several courses (this year's and last year's
// version). Suggestions come from the Training Master workbook ("Online vs off-line" sheet) and from new versions
// of courses that are already linked; an admin ticks and accepts them.
import ExcelJS from 'exceljs';
import type { DB } from '../../db/db.js';
import { normaliseWorkbook } from '../../lib/importMaster.js';
import { itemParams } from '../../lib/validityRules.js';
import { addMonthsClamped, today, type ISODate } from '../../rules/dates.js';

/** The items a course counts for, in item order. */
export function courseItems(db: DB, connectionId: number, moduleId: string): number[] {
  return (db.prepare('SELECT item_id FROM lms_course_items WHERE connection_id = ? AND module_id = ? ORDER BY item_id').all(connectionId, moduleId) as { item_id: number }[]).map((r) => r.item_id);
}

/** Newest first: the day AeroStudies made the course, then the higher course number (AeroStudies counts up). */
export const NEWEST = 'k.created_on IS NULL, k.created_on DESC, CAST(k.module_id AS INTEGER) DESC, k.module_id DESC';
/** The same order the other way round. */
export const OLDEST = 'k.created_on IS NOT NULL, k.created_on, CAST(k.module_id AS INTEGER), k.module_id';

/** What a linked course is used for: the first time (and after a long lapse), renewing, or both. */
export type CountsAs = 'both' | 'initial' | 'recurrent';
export type Need = 'initial' | 'recurrent';

/** The guess for a new link, from the course's name: "... Initial 2025" and "... Recurrent 2025" are one each, a
 *  name with neither word (or both) is the same course for both. An admin can change it. */
export function guessCountsAs(name: string): CountsAs {
  const initial = /\binitial\b/i.test(name), recurrent = /\b(recurrent|refresher)\b/i.test(name);
  return initial === recurrent ? 'both' : initial ? 'initial' : 'recurrent';
}

/** Which course a pilot needs for an item on a day. Initial: they have never held it (no approved record), or its
 *  validity ended the rule's lapse (TPM 2.8.4: 24 months) or more ago. Recurrent otherwise: current, due, or expired
 *  inside the lapse. The same test as rules/engine.ts makes of a record, made before the course is given out. */
export function needFor(db: DB, pilotId: number, itemId: number, on: ISODate = today(), o: { exceptRecord?: number } = {}): { need: Need; expiresOn: ISODate | null; held: boolean } {
  const recs = db.prepare("SELECT id, expires_on FROM records WHERE pilot_id = ? AND item_id = ? AND status IN ('approved','superseded')").all(pilotId, itemId) as { id: number; expires_on: string | null }[];
  const held = recs.filter((r) => r.id !== o.exceptRecord);
  if (!held.length) return { need: 'initial', expiresOn: null, held: false };
  if (held.some((r) => !r.expires_on)) return { need: 'recurrent', expiresOn: null, held: true }; // no expiry: still held
  const expiresOn = held.map((r) => r.expires_on!).sort().at(-1)!;
  const item = db.prepare('SELECT rule FROM training_items WHERE id = ?').get(itemId) as { rule: string } | undefined;
  const lapse = itemParams(db, itemId)?.lapseMonths ?? (item?.rule === 'recurrent' ? 24 : 0);
  return { need: lapse > 0 && addMonthsClamped(expiresOn, lapse) <= on ? 'initial' : 'recurrent', expiresOn, held: true };
}

/** The published courses that count for an item, newest first, with what each is used for. */
function linksFor(db: DB, connectionId: number, itemId: number) {
  return db.prepare(`SELECT k.module_id, k.name, l.counts_as FROM lms_courses k JOIN lms_course_items l ON l.connection_id = k.connection_id AND l.module_id = k.module_id
    WHERE k.connection_id = ? AND l.item_id = ? AND k.active = 1 ORDER BY ${NEWEST}`).all(connectionId, itemId) as { module_id: string; name: string; counts_as: CountsAs }[];
}

/** The course given for a need, of an item's courses (newest first): the newest one used for that need (or for
 *  both). Someone renewing, where only an initial course is linked, gets the initial. Someone who needs the initial
 *  is never given a recurrent-only course: there is none to give. */
export function pickCourse<T extends { counts_as: CountsAs }>(links: T[], need: Need): T | undefined {
  return links.find((l) => l.counts_as === need || l.counts_as === 'both') ?? (need === 'recurrent' ? links.find((l) => l.counts_as === 'initial') : undefined);
}

export const NO_INITIAL = 'You need the initial course for this, and none is set up to start from here yet. Ask the office.';

/** The course a pilot is given for an item: by what they need (needFor), the newest that fits (pickCourse). */
export function courseForPilot(db: DB, connectionId: number, itemId: number, pilotId: number) {
  const links = linksFor(db, connectionId, itemId);
  const { need } = needFor(db, pilotId, itemId);
  return { need, linked: links.length > 0, course: pickCourse(links, need) };
}

/** What a link is used for (null: the course does not count for the item). */
export function countsAs(db: DB, connectionId: number, moduleId: string, itemId: number): CountsAs | null {
  return (db.prepare('SELECT counts_as FROM lms_course_items WHERE connection_id = ? AND module_id = ? AND item_id = ?').get(connectionId, moduleId, itemId) as { counts_as: CountsAs } | undefined)?.counts_as ?? null;
}

/** Which items a finished course is filed against for one pilot. One linked item: that one. Several: the ones on the
 *  pilot's requirements, so a C208B pilot's "MEL 2026" is filed as the C208B MEL and not as the BE20 one too. */
export function itemsToFile(db: DB, connectionId: number, moduleId: string, pilotId: number): { items: number[]; note?: string } {
  const linked = courseItems(db, connectionId, moduleId);
  if (linked.length <= 1) return { items: linked };
  const held = new Set((db.prepare("SELECT item_id FROM assignments WHERE pilot_id = ? AND status = 'active'").all(pilotId) as { item_id: number }[]).map((r) => r.item_id));
  const items = linked.filter((i) => held.has(i));
  if (items.length) return { items };
  const names = (db.prepare(`SELECT name FROM training_items WHERE id IN (${linked.map(() => '?').join(',')}) ORDER BY name`).all(...linked) as { name: string }[]).map((r) => r.name);
  return { items: [], note: `This course counts for ${names.join(', ')}, and none of them is on this pilot's requirements. Assign the right one to the pilot, and it is filed at the next sync.` };
}

/** Adds a link, used for what the course's name says (guessCountsAs). An existing link is left as it is. */
export function addLink(db: DB, connectionId: number, moduleId: string, itemId: number): number {
  const k = db.prepare('SELECT name FROM lms_courses WHERE connection_id = ? AND module_id = ?').get(connectionId, moduleId) as { name: string } | undefined;
  return db.prepare('INSERT OR IGNORE INTO lms_course_items (connection_id, module_id, item_id, counts_as) VALUES (?,?,?,?)').run(connectionId, moduleId, itemId, guessCountsAs(k?.name ?? '')).changes;
}

/** Sets the items a course counts for (empty: not used). Links that stay keep what they are used for. */
export function setCourseItems(db: DB, connectionId: number, moduleId: string, itemIds: number[]) {
  const del = db.prepare('DELETE FROM lms_course_items WHERE connection_id = ? AND module_id = ? AND item_id = ?');
  for (const i of courseItems(db, connectionId, moduleId)) if (!itemIds.includes(i)) del.run(connectionId, moduleId, i);
  for (const i of itemIds) addLink(db, connectionId, moduleId, i);
}

// ---------- suggestions ----------

/** For comparing names: case, spaces, dashes and punctuation ignored ("C550 Emergency Procedures Module &Exam"). */
export const sameName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** A course's name without its year, version, length or effective date, so "MEL 2026" and "MEL 2027", or
 *  "Fatigue Management 2025 (30min)" and "Fatigue Management 2026", are versions of one course. */
export function baseName(s: string): string {
  return s.toLowerCase()
    .replace(/\([^)]*\)/g, ' ')                  // (30min), (Eff. 11/26), (1.5 Hours)
    .replace(/\b(19|20)\d\d\b/g, ' ')            // 2025, 2026
    .replace(/\bv(er(sion)?)?\s*\d+(\.\d+)*\b/g, ' ') // v11.0, version 2
    .replace(/\beff\.?\s*\d+\/\d+\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '');
}

export interface MasterRow { item: string; modules: string[] }

/** The "Online vs off-line" sheet of the Training Master: each required item and the AeroStudies module(s) for it. */
export async function readMasterLinks(buf: Buffer): Promise<{ rows: MasterRow[]; warnings: string[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await normaliseWorkbook(buf)) as any);
  const ws = wb.getWorksheet('Online vs off-line');
  if (!ws) return { rows: [], warnings: ['This workbook has no "Online vs off-line" sheet, so it says nothing about AeroStudies courses.'] };
  const cell = (v: ExcelJS.CellValue): string => {
    if (v == null) return '';
    if (typeof v === 'object') {
      const o = v as any;
      if ('result' in o) return cell(o.result);
      if ('richText' in o) return o.richText.map((t: any) => t.text).join('');
      if ('text' in o) return String(o.text);
      return '';
    }
    return String(v).trim();
  };
  let header = 0;
  const cols = new Map<string, number>();
  for (let r = 1; r <= Math.min(ws.rowCount, 30) && !header; r++) {
    const row = ws.getRow(r);
    row.eachCell((c) => { if (cell(c.value) === 'Required item') header = r; });
    if (header) row.eachCell((c, n) => cols.set(cell(c.value), n));
  }
  if (!header) return { rows: [], warnings: ['The "Online vs off-line" sheet has no "Required item" column.'] };
  const itemCol = cols.get('Required item')!;
  const moduleCols = [...cols].filter(([name]) => /aerostudies module|other module/i.test(name)).map(([, n]) => n);
  const rows: MasterRow[] = [];
  for (let r = header + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const item = cell(row.getCell(itemCol).value);
    if (!item) continue;
    const modules = [...new Set(moduleCols.map((n) => cell(row.getCell(n).value)).filter((m) => m && !/^[—–-]+$/.test(m)))];
    if (modules.length) rows.push({ item, modules });
  }
  return { rows, warnings: [] };
}

export interface Suggestion { moduleId: string; course: string; itemId: number; item: string; why: 'master' | 'version'; from: string; countsAs: CountsAs }

interface CourseRow { module_id: string; name: string; active: number }

/** New versions: a published course with no items yet, named like a course that already counts for some, is
 *  suggested for the same items ("MEL 2027" for whatever "MEL 2026" counts for). */
export function versionSuggestions(db: DB, connectionId: number): Suggestion[] {
  const courses = db.prepare('SELECT module_id, name, active FROM lms_courses WHERE connection_id = ?').all(connectionId) as CourseRow[];
  const links = db.prepare('SELECT l.module_id, l.item_id, i.name AS item FROM lms_course_items l JOIN training_items i ON i.id = l.item_id WHERE l.connection_id = ? AND i.active = 1').all(connectionId) as { module_id: string; item_id: number; item: string }[];
  const linked = new Set(links.map((l) => l.module_id));
  const byBase = new Map<string, { course: string; itemId: number; item: string }[]>();
  const nameOf = new Map(courses.map((k) => [k.module_id, k.name]));
  for (const l of links) {
    const b = baseName(nameOf.get(l.module_id) ?? '');
    if (b) byBase.set(b, [...(byBase.get(b) ?? []), { course: nameOf.get(l.module_id)!, itemId: l.item_id, item: l.item }]);
  }
  const out: Suggestion[] = [];
  for (const k of courses) {
    if (!k.active || linked.has(k.module_id)) continue;
    const seen = new Set<number>();
    for (const m of byBase.get(baseName(k.name)) ?? []) {
      if (seen.has(m.itemId)) continue;
      seen.add(m.itemId);
      out.push({ moduleId: k.module_id, course: k.name, itemId: m.itemId, item: m.item, why: 'version', from: m.course, countsAs: guessCountsAs(k.name) });
    }
  }
  return out;
}

/** Links the Training Master asks for that are not made yet. A module name is matched to the published course of
 *  that exact name, or, if AeroStudies has none, to the published versions of it ("MEL 2027" for "MEL 2026"). */
export function masterSuggestions(db: DB, connectionId: number, rows: MasterRow[]) {
  const items = db.prepare('SELECT id, name FROM training_items WHERE active = 1').all() as { id: number; name: string }[];
  const itemBy = new Map(items.map((i) => [sameName(i.name), i]));
  const courses = (db.prepare('SELECT module_id, name, active FROM lms_courses WHERE connection_id = ?').all(connectionId) as CourseRow[]).filter((k) => k.active);
  const have = new Set((db.prepare('SELECT module_id, item_id FROM lms_course_items WHERE connection_id = ?').all(connectionId) as { module_id: string; item_id: number }[]).map((l) => `${l.module_id}|${l.item_id}`));
  const suggestions: Suggestion[] = [];
  const itemsNotFound: string[] = [];
  const modulesNotFound = new Set<string>();
  let alreadyLinked = 0;
  const taken = new Set<string>();
  for (const r of rows) {
    const item = itemBy.get(sameName(r.item));
    if (!item) { itemsNotFound.push(r.item); continue; }
    for (const m of r.modules) {
      let found = courses.filter((k) => sameName(k.name) === sameName(m));
      if (!found.length && baseName(m)) found = courses.filter((k) => baseName(k.name) === baseName(m));
      if (!found.length) { modulesNotFound.add(m); continue; }
      for (const k of found) {
        const key = `${k.module_id}|${item.id}`;
        if (taken.has(key)) continue;
        taken.add(key);
        if (have.has(key)) { alreadyLinked++; continue; }
        suggestions.push({ moduleId: k.module_id, course: k.name, itemId: item.id, item: item.name, why: 'master', from: m, countsAs: guessCountsAs(k.name) });
      }
    }
  }
  return { suggestions, itemsNotFound, modulesNotFound: [...modulesNotFound], alreadyLinked };
}
