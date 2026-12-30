// One-time changes to the training requirements already in a database, each run once and remembered in settings.
// New installs get the same requirements from the catalog and the Training Master import.
import type { DB } from '../db/db.js';
import { POSITION_TAGS } from './sections.js';
import { getSettings } from './settings.js';
import { syncAllPilots } from './assignment.js';

export const AEROMED_PILOT_2026 = 'Aeromedical licence – Pilot 2026';
/** What a Flight Ops Staff member needs (Taiyo, 18 Dec 2026, from a flight ops staff member's crew licence report). */
export const FLIGHT_OPS_STAFF = 'Flight Ops Staff', FLIGHT_FOLLOWING = 'Flight Following course certificate';
export const FLIGHT_OPS_STAFF_ITEMS = [
  'Surface Contamination course certificate', 'CASAP', 'Company Indoctrination certificate', 'CRM certificate', 'Dangerous Goods course certificate',
  'Disabilities course certificate', FLIGHT_FOLLOWING, 'Harassment', 'Heavy lifting course certificate', 'Human Performance course certificate',
  'Primary Security Line', 'Radio licence', 'Safe movement of passengers course certificate', 'Safety Reporting System certificate', 'WHMIS CCOHS',
  'Work Place – YWG course certificate',
];
export const CRM_CERTIFICATE = 'CRM certificate', CRM_ANNUAL = 'CRM certificate – annual syllabus', CRM_INITIAL = 'CRM certificate – initial syllabus';

const UPDATES: { key: string; reason: string; ready?: (db: DB) => boolean; run: (db: DB) => void }[] = [
  {
    // Taiyo, 5 Dec 2026: the Medevac tag makes someone a medevac pilot on any aircraft, not only BE20. The medevac
    // items keep needing Medevac and a position, now any position. The aeromedical licence is now "Aeromedical
    // licence – Pilot 2026" for every pilot and is no longer a medevac item.
    key: 'catalog.update.medevac-any-aircraft',
    reason: 'Medevac on any aircraft; Aeromedical licence – Pilot 2026 for all pilots',
    run(db) {
      const medevac = db.prepare("SELECT id FROM tags WHERE name = 'Medevac'").get() as { id: number } | undefined;
      if (medevac) {
        const items = (db.prepare('SELECT item_id FROM item_all_tags WHERE tag_id = ?').all(medevac.id) as { item_id: number }[]).map((r) => r.item_id);
        const add = db.prepare('INSERT OR IGNORE INTO item_any_tags (item_id, tag_id) SELECT ?, id FROM tags WHERE name = ?');
        for (const id of items) for (const p of POSITION_TAGS) add.run(id, p.name);
      }
      const old = db.prepare("SELECT id FROM training_items WHERE name = 'Aeromedical licence'").get() as { id: number } | undefined;
      if (old && !db.prepare('SELECT 1 FROM training_items WHERE name = ?').get(AEROMED_PILOT_2026)) {
        db.prepare('UPDATE training_items SET name = ? WHERE id = ?').run(AEROMED_PILOT_2026, old.id);
        db.prepare('DELETE FROM item_all_tags WHERE item_id = ?').run(old.id);
        db.prepare('DELETE FROM item_any_tags WHERE item_id = ?').run(old.id);
        const ins = db.prepare('INSERT OR IGNORE INTO item_any_tags (item_id, tag_id) SELECT ?, id FROM tags WHERE name = ?');
        for (const p of POSITION_TAGS) ins.run(old.id, p.name);
      }
    },
  },
  {
    // Taiyo, 8 Dec 2026: one CRM item. The hire checklist has one CRM Certificate line, and the AeroStudies courses
    // run as one loop (CRM-Initial, CRM-1st year, CRM-2nd year, each 12 months), so the initial syllabus comes round
    // every 36 months inside it. The annual item becomes "CRM certificate" (12 months) and keeps its records. The
    // initial-syllabus item is switched off: its records stay on it as history and are not moved, because their
    // 36-month dates would be wrong on a 12-month item. Its AeroStudies courses move to the one item.
    key: 'catalog.update.one-crm-certificate',
    reason: 'One CRM certificate item (12 months) instead of initial and annual syllabus',
    run(db) {
      const id = (name: string) => (db.prepare('SELECT id FROM training_items WHERE name = ?').get(name) as { id: number } | undefined)?.id;
      const annual = id(CRM_ANNUAL), initial = id(CRM_INITIAL);
      if (annual && !id(CRM_CERTIFICATE)) db.prepare('UPDATE training_items SET name = ? WHERE id = ?').run(CRM_CERTIFICATE, annual);
      const one = id(CRM_CERTIFICATE);
      if (!one || !initial) return;
      db.prepare('UPDATE training_items SET active = 0 WHERE id = ?').run(initial);
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lms_course_items'").get()) return;
      const cols = (db.prepare("SELECT name FROM pragma_table_info('lms_course_items')").all() as { name: string }[]).map((c) => c.name);
      // The initial item's first course (CRM-Initial) is the first of the one item.
      if (cols.includes('first') && db.prepare('SELECT 1 FROM lms_course_items WHERE item_id = ? AND first = 1').get(initial)) db.prepare('UPDATE lms_course_items SET first = 0 WHERE item_id = ?').run(one);
      db.prepare('UPDATE OR IGNORE lms_course_items SET item_id = ? WHERE item_id = ?').run(one, initial);
      db.prepare('DELETE FROM lms_course_items WHERE item_id = ?').run(initial);
    },
  },
  {
    // Taiyo, 18 Dec 2026: what Flight Ops Staff (the job added by migration 42) needs, from a flight ops staff member's
    // crew licence report: 16 items, 15 of them already in the catalogue. Flight Following is new: a 12-month course
    // (completed 3 Sep 2026, next due 1 Oct 2027 on the report), filed with the company training. Waits until the
    // binder has its training items (a new install gets them from the Training Master import), so it is not used up
    // on an empty database. Items a binder does not have are skipped; an admin can tick them under What each tag requires.
    key: 'catalog.update.flight-ops-staff',
    reason: 'What Flight Ops Staff need',
    ready: (db) => !!db.prepare("SELECT 1 FROM tags WHERE name = ? AND category = 'Job'").get(FLIGHT_OPS_STAFF) && !!db.prepare('SELECT 1 FROM training_items LIMIT 1').get(),
    run(db) {
      if (!db.prepare('SELECT 1 FROM training_items WHERE name = ?').get(FLIGHT_FOLLOWING)) {
        const section = (db.prepare("SELECT id FROM sections WHERE num = '04'").get() as { id: number } | undefined)?.id
          ?? (db.prepare("SELECT section_id id FROM training_items WHERE name = 'Company Indoctrination certificate'").get() as { id: number } | undefined)?.id;
        if (section != null) db.prepare("INSERT INTO training_items (name, section_id, rule, months) VALUES (?, ?, 'recurrent', 12)").run(FLIGHT_FOLLOWING, section);
      }
      const tick = db.prepare("INSERT OR IGNORE INTO item_any_tags (item_id, tag_id) SELECT i.id, t.id FROM training_items i, tags t WHERE i.name = ? AND t.name = ? AND t.category = 'Job'");
      for (const name of FLIGHT_OPS_STAFF_ITEMS) tick.run(name, FLIGHT_OPS_STAFF);
    },
  },
];

/** Runs the updates this database has not had yet, then re-syncs pilots' training if auto-sync is on. */
export function applyCatalogUpdates(db: DB) {
  const done = db.prepare('SELECT 1 FROM settings WHERE key = ?');
  const mark = db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
  for (const u of UPDATES) {
    if (done.get(u.key) || (u.ready && !u.ready(db))) continue;
    db.transaction(() => {
      u.run(db);
      mark.run(u.key, JSON.stringify({ at: new Date().toISOString() }));
      if (getSettings(db).autoSync) syncAllPilots(db, u.reason);
    })();
  }
}
