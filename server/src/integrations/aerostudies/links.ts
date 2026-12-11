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

export type Need = 'initial' | 'recurrent';

/** What a course's name says it is: "... Initial 2025" and "... Recurrent 2025" are one each; a name with neither
 *  word (or both) is the one course for both. Used to place a new link in its item's plan. */
export function guessCountsAs(name: string): 'both' | 'initial' | 'recurrent' {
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

/** One course in an item's plan. first: it is the course to start with. next_module_id: what comes after it (null:
 *  the same course again). */
export interface PlanLink { module_id: string; name: string; active: number; created_on: string | null; first: number; next_module_id: string | null }

/** The courses that count for an item, newest first, archived ones included (the plan may still point at them). */
export function planFor(db: DB, connectionId: number, itemId: number): PlanLink[] {
  return db.prepare(`SELECT k.module_id, k.name, k.active, k.created_on, l.first, l.next_module_id FROM lms_courses k JOIN lms_course_items l ON l.connection_id = k.connection_id AND l.module_id = k.module_id
    WHERE k.connection_id = ? AND l.item_id = ? ORDER BY ${NEWEST}`).all(connectionId, itemId) as PlanLink[];
}

/** The course given for a place in the plan: the newest published version of it among the item's courses ("MEL 2027"
 *  for "MEL 2026"), so a new year's course takes over without the plan being set again. links: newest first. */
export function currentVersion(links: PlanLink[], moduleId: string | null | undefined): PlanLink | undefined {
  const k = links.find((l) => l.module_id === moduleId);
  if (!k) return undefined;
  const base = baseName(k.name);
  return (base ? links.find((l) => l.active && baseName(l.name) === base) : undefined) ?? (k.active ? k : undefined);
}

/** The course to start with: for a pilot who has never held the item, or lapsed past its rule. */
export function firstCourse(links: PlanLink[]): PlanLink | undefined {
  return links.find((l) => l.active && l.first) ?? currentVersion(links, links.find((l) => l.first)?.module_id);
}

/** The course that comes after one: what its place in the plan says, or the same course again. */
export function courseAfter(links: PlanLink[], moduleId: string): PlanLink | undefined {
  const k = links.find((l) => l.module_id === moduleId);
  return k && currentVersion(links, k.next_module_id ?? k.module_id);
}

/** The course a pilot who is renewing is given: the one after the course they last finished for the item. When that
 *  is not known (a certificate entered by hand), the one after the first course. */
export function nextCourse(db: DB, links: PlanLink[], pilotId: number, itemId: number): PlanLink | undefined {
  const last = db.prepare(`SELECT c.module_id FROM records r LEFT JOIN lms_record_courses c ON c.record_id = r.id
    WHERE r.pilot_id = ? AND r.item_id = ? AND r.status IN ('approved','superseded') ORDER BY r.completed_on DESC, r.id DESC LIMIT 1`).get(pilotId, itemId) as { module_id: string | null } | undefined;
  const first = links.find((l) => l.first);
  return (last?.module_id ? courseAfter(links, last.module_id) : undefined) ?? (first ? courseAfter(links, first.module_id) : undefined) ?? firstCourse(links) ?? links.find((l) => l.active);
}

export const NO_INITIAL = 'You need the first course for this, and none is set up to start from here yet. Ask the office.';

/** The course a pilot is given for an item. Starting (needFor says initial): the first course, and nothing else: a
 *  pilot who needs the first course is never given a later one. Renewing: the next course in the plan. */
export function courseForPilot(db: DB, connectionId: number, itemId: number, pilotId: number, links = planFor(db, connectionId, itemId)) {
  const { need } = needFor(db, pilotId, itemId);
  return { need, linked: links.some((l) => l.active), course: need === 'initial' ? firstCourse(links) : nextCourse(db, links, pilotId, itemId) };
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

/** Adds a link and places it in the item's plan. A new version of a linked course takes that course's place. An
 *  "Initial" course comes first and is followed by the item's "Recurrent" one; a "Recurrent" one follows the
 *  initial. Anything else comes first if nothing does yet. An existing link is left as it is. */
export function addLink(db: DB, connectionId: number, moduleId: string, itemId: number): number {
  const k = db.prepare('SELECT name FROM lms_courses WHERE connection_id = ? AND module_id = ?').get(connectionId, moduleId) as { name: string } | undefined;
  const others = planFor(db, connectionId, itemId).filter((l) => l.module_id !== moduleId);
  const name = k?.name ?? '';
  const kind = guessCountsAs(name);
  const version = baseName(name) ? others.find((l) => baseName(l.name) === baseName(name)) : undefined;
  let first = 0, next: string | null = null;
  if (version) { first = version.first; next = version.next_module_id; }
  else if (kind === 'initial') { first = 1; next = others.find((l) => guessCountsAs(l.name) === 'recurrent')?.module_id ?? null; }
  else if (kind === 'both') first = others.some((l) => l.first) ? 0 : 1;
  const added = db.prepare('INSERT OR IGNORE INTO lms_course_items (connection_id, module_id, item_id, first, next_module_id) VALUES (?,?,?,?,?)').run(connectionId, moduleId, itemId, first, next).changes;
  if (added && !version) {
    const upd = (sql: string, ...a: unknown[]) => db.prepare(sql).run(...a);
    // An initial course takes over as the first from courses that are not initial ones; a recurrent one follows the initial.
    if (kind === 'initial') for (const l of others) if (l.first && guessCountsAs(l.name) !== 'initial') upd('UPDATE lms_course_items SET first = 0 WHERE connection_id = ? AND module_id = ? AND item_id = ?', connectionId, l.module_id, itemId);
    if (kind === 'recurrent') for (const l of others) if (!l.next_module_id && guessCountsAs(l.name) === 'initial') upd('UPDATE lms_course_items SET next_module_id = ? WHERE connection_id = ? AND module_id = ? AND item_id = ?', moduleId, connectionId, l.module_id, itemId);
  }
  return added;
}

/** Sets a course's place in an item's plan: whether it comes first (the only one that does), and what follows it. */
export function setPlace(db: DB, connectionId: number, moduleId: string, itemId: number, o: { first?: boolean; next?: string | null }): boolean {
  if (!db.prepare('SELECT 1 FROM lms_course_items WHERE connection_id = ? AND module_id = ? AND item_id = ?').get(connectionId, moduleId, itemId)) return false;
  if (o.first !== undefined) {
    if (o.first) db.prepare('UPDATE lms_course_items SET first = 0 WHERE connection_id = ? AND item_id = ?').run(connectionId, itemId);
    db.prepare('UPDATE lms_course_items SET first = ? WHERE connection_id = ? AND module_id = ? AND item_id = ?').run(o.first ? 1 : 0, connectionId, moduleId, itemId);
  }
  if (o.next !== undefined) {
    const next = o.next === moduleId ? null : o.next;
    if (next && !db.prepare('SELECT 1 FROM lms_course_items WHERE connection_id = ? AND module_id = ? AND item_id = ?').get(connectionId, next, itemId)) return false;
    db.prepare('UPDATE lms_course_items SET next_module_id = ? WHERE connection_id = ? AND module_id = ? AND item_id = ?').run(next, connectionId, moduleId, itemId);
  }
  return true;
}

/** Takes a course out of an item's plan. Courses that led to it repeat themselves instead. */
export function removeLink(db: DB, connectionId: number, moduleId: string, itemId: number) {
  db.prepare('DELETE FROM lms_course_items WHERE connection_id = ? AND module_id = ? AND item_id = ?').run(connectionId, moduleId, itemId);
  db.prepare('UPDATE lms_course_items SET next_module_id = NULL WHERE connection_id = ? AND item_id = ? AND next_module_id = ?').run(connectionId, itemId, moduleId);
}

/** Sets the items a course counts for (empty: not used). Links that stay keep their place in the plan. */
export function setCourseItems(db: DB, connectionId: number, moduleId: string, itemIds: number[]) {
  for (const i of courseItems(db, connectionId, moduleId)) if (!itemIds.includes(i)) removeLink(db, connectionId, moduleId, i);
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

/** initial: the module named as the item's initial one. */
export interface MasterRow { item: string; modules: string[]; initial?: string }

/** The "Online vs off-line" sheet of the Training Master: each required item and the AeroStudies module(s) for it. */
export async function readMasterLinks(buf: Buffer): Promise<{ rows: MasterRow[]; warnings: string[]; chain: Record<string, string | null> }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await normaliseWorkbook(buf)) as any);
  const ws = wb.getWorksheet('Online vs off-line');
  if (!ws) return { rows: [], chain: {}, warnings: ['This workbook has no "Online vs off-line" sheet, so it says nothing about AeroStudies courses.'] };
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
  if (!header) return { rows: [], chain: {}, warnings: ['The "Online vs off-line" sheet has no "Required item" column.'] };
  const itemCol = cols.get('Required item')!;
  const initialCol = [...cols].find(([name]) => /aerostudies module.*initial/i.test(name))?.[1];
  const moduleCols = [...cols].filter(([name]) => /aerostudies module|other module/i.test(name)).map(([, n]) => n);
  const rows: MasterRow[] = [];
  for (let r = header + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const item = cell(row.getCell(itemCol).value);
    if (!item) continue;
    const modules = [...new Set(moduleCols.map((n) => cell(row.getCell(n).value)).filter((m) => m && !/^[—–-]+$/.test(m)))];
    const initial = initialCol ? cell(row.getCell(initialCol).value) : '';
    if (modules.length) rows.push({ item, modules, ...(initial && !/^[—–-]+$/.test(initial) ? { initial } : {}) });
  }
  // The "Auto Recurrent setup" sheet: what AeroStudies assigns after each module ("Same Module Again", or
  // "Module: <name>"). By module name, as sameName() spells it; null: the same module again.
  const chain: Record<string, string | null> = {};
  const ar = wb.getWorksheet('Auto Recurrent setup');
  if (ar) {
    let h = 0, modCol = 0, nextCol = 0;
    for (let r = 1; r <= Math.min(ar.rowCount, 30) && !h; r++) {
      ar.getRow(r).eachCell((c, n) => { const v = cell(c.value); if (v === 'Aerostudies module') { h = r; modCol = n; } });
      if (h) ar.getRow(r).eachCell((c, n) => { if (/^step 8\b/i.test(cell(c.value))) nextCol = n; });
    }
    if (h && nextCol) for (let r = h + 1; r <= ar.rowCount; r++) {
      const m = cell(ar.getRow(r).getCell(modCol).value), a = cell(ar.getRow(r).getCell(nextCol).value);
      if (!m || !a) continue;
      const to = /^module:\s*(.+)$/i.exec(a);
      if (to) chain[sameName(m)] = to[1].trim(); else if (/same module/i.test(a)) chain[sameName(m)] = null;
    }
  }
  return { rows, warnings: [], chain };
}

export interface Suggestion { moduleId: string; course: string; itemId: number; item: string; why: 'master' | 'version'; from: string }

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
      out.push({ moduleId: k.module_id, course: k.name, itemId: m.itemId, item: m.item, why: 'version', from: m.course });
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
        suggestions.push({ moduleId: k.module_id, course: k.name, itemId: item.id, item: item.name, why: 'master', from: m });
      }
    }
  }
  return { suggestions, itemsNotFound, modulesNotFound: [...modulesNotFound], alreadyLinked };
}

export interface Place { moduleId: string; itemId: number; first: boolean; next?: string | null }

/** The course plan the Training Master asks for, for every link it names (made already or suggested): the item's
 *  initial module comes first, and each module is followed by what the "Auto Recurrent setup" sheet assigns after it.
 *  next is left out when the sheet does not say, or names a module that does not count for the same item. */
export function masterPlan(db: DB, connectionId: number, rows: MasterRow[], chain: Record<string, string | null>): Place[] {
  const itemBy = new Map((db.prepare('SELECT id, name FROM training_items WHERE active = 1').all() as { id: number; name: string }[]).map((i) => [sameName(i.name), i]));
  const courses = (db.prepare('SELECT module_id, name, active FROM lms_courses WHERE connection_id = ?').all(connectionId) as CourseRow[]).filter((k) => k.active);
  const match = (m: string) => { const exact = courses.filter((k) => sameName(k.name) === sameName(m)); return exact.length || !baseName(m) ? exact : courses.filter((k) => baseName(k.name) === baseName(m)); };
  const out: Place[] = [];
  for (const r of rows) {
    const item = itemBy.get(sameName(r.item));
    if (!item) continue;
    const mine = [...new Map(r.modules.flatMap(match).map((k) => [k.module_id, k])).values()];
    const firsts = new Set((r.initial ? match(r.initial) : []).map((k) => k.module_id));
    for (const k of mine) {
      const key = Object.keys(chain).find((n) => n === sameName(k.name)) ?? Object.keys(chain).find((n) => baseName(n) && baseName(n) === baseName(k.name));
      const to = key === undefined ? undefined : chain[key];
      const next = to === undefined ? undefined : to === null ? null : mine.find((x) => sameName(x.name) === sameName(to))?.module_id ?? mine.find((x) => baseName(x.name) === baseName(to))?.module_id;
      out.push({ moduleId: k.module_id, itemId: item.id, first: firsts.has(k.module_id), ...(next !== undefined ? { next } : {}) });
    }
  }
  return out;
}

/** Sets an item's whole course plan in one go. steps: the courses in the order a pilot is given them (the first time,
 *  then each renewal). after: what follows the last step (null: the last step again; otherwise one of the steps).
 *  keep: other courses that still count for the item when someone finishes them (older versions), given to nobody.
 *  Every other course stops counting for the item. An older version of a step follows the same plan as the step, so
 *  a pilot who last finished it gets what comes after the step. */
export function savePlan(db: DB, connectionId: number, itemId: number, plan: { steps: string[]; after: string | null; keep: string[] }): boolean {
  const steps = [...new Set(plan.steps)];
  const keep = [...new Set(plan.keep)].filter((m) => !steps.includes(m));
  if (plan.after != null && !steps.includes(plan.after)) return false;
  const known = db.prepare('SELECT name FROM lms_courses WHERE connection_id = ? AND module_id = ?');
  const names = new Map<string, string>();
  for (const m of [...steps, ...keep]) { const k = known.get(connectionId, m) as { name: string } | undefined; if (!k) return false; names.set(m, k.name); }
  const nextOf = (i: number) => (i < steps.length - 1 ? steps[i + 1] : plan.after === steps[i] ? null : plan.after);
  db.transaction(() => {
    for (const l of planFor(db, connectionId, itemId)) if (!steps.includes(l.module_id) && !keep.includes(l.module_id)) db.prepare('DELETE FROM lms_course_items WHERE connection_id = ? AND module_id = ? AND item_id = ?').run(connectionId, l.module_id, itemId);
    const put = db.prepare(`INSERT INTO lms_course_items (connection_id, module_id, item_id, first, next_module_id) VALUES (?,?,?,?,?)
      ON CONFLICT (connection_id, module_id, item_id) DO UPDATE SET first = excluded.first, next_module_id = excluded.next_module_id`);
    steps.forEach((m, i) => put.run(connectionId, m, itemId, i === 0 ? 1 : 0, nextOf(i)));
    for (const m of keep) {
      const b = baseName(names.get(m)!);
      const i = b ? steps.findIndex((s) => baseName(names.get(s)!) === b) : -1;
      put.run(connectionId, m, itemId, 0, i >= 0 ? nextOf(i) : null);
    }
  })();
  return true;
}
