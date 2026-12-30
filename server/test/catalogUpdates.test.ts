import { describe, it, expect } from 'vitest';
import { openMemoryDb } from '../src/db/db.js';
import { seedTags } from '../src/lib/tags.js';
import { applyCatalogUpdates, AEROMED_PILOT_2026, CRM_CERTIFICATE, CRM_ANNUAL, CRM_INITIAL } from '../src/lib/catalogUpdates.js';
import { setPilotTags } from '../src/lib/pilots.js';
import { tagsForPositions } from '../src/lib/tags.js';
import { syncAllPilots } from '../src/lib/assignment.js';

// A database set up before 5 Dec 2026: medevac items limited to BE20 positions, and the aeromedical licence medevac-only.
function oldDb() {
  const db = openMemoryDb();
  seedTags(db);
  const tag = (n: string) => (db.prepare('SELECT id FROM tags WHERE name = ?').get(n) as { id: number }).id;
  const sec = (db.prepare("SELECT id FROM sections WHERE num = '03'").get() as { id: number }).id;
  const item = (name: string, any: string[], all: string[]) => {
    const id = Number(db.prepare("INSERT INTO training_items (name, section_id, rule) VALUES (?, ?, 'initial')").run(name, sec).lastInsertRowid);
    for (const t of any) db.prepare('INSERT INTO item_any_tags VALUES (?,?)').run(id, tag(t));
    for (const t of all) db.prepare('INSERT INTO item_all_tags VALUES (?,?)').run(id, tag(t));
    return id;
  };
  const g1 = item('G1 Critical Incident Reporting', ['BE20 Captain', 'BE20 F/O'], ['Medevac']);
  const lic = item('Aeromedical licence', ['BE20 Captain', 'BE20 F/O'], ['Medevac']);
  const pilot = (name: string, tags: string[]) => {
    const pid = Number(db.prepare('INSERT INTO pilots (name, folder) VALUES (?, ?)').run(name, name).lastInsertRowid);
    const pos = tags.filter((t) => / (Captain|F\/O)$/.test(t));
    setPilotTags(db, pid, tagsForPositions(db, pos, tags.filter((t) => !pos.includes(t))));
    return pid;
  };
  const jet = pilot('Jet Medevac', ['C550 Captain', 'Medevac']);
  const plain = pilot('Plain Caravan', ['C208B F/O']);
  syncAllPilots(db, 'before');
  return { db, g1, lic, jet, plain };
}
const active = (db: any, pid: number) => (db.prepare("SELECT i.name FROM assignments a JOIN training_items i ON i.id = a.item_id WHERE a.pilot_id = ? AND a.status = 'active' ORDER BY i.name").all(pid) as { name: string }[]).map((r) => r.name);

describe('catalog update: Medevac on any aircraft, Aeromedical licence – Pilot 2026 for all pilots', () => {
  it('moves an existing database over and re-syncs the pilots, once', () => {
    const { db, lic, jet, plain } = oldDb();
    expect(active(db, jet)).toEqual([]);
    applyCatalogUpdates(db);
    expect((db.prepare('SELECT name FROM training_items WHERE id = ?').get(lic) as { name: string }).name).toBe(AEROMED_PILOT_2026);
    expect(active(db, jet)).toEqual([AEROMED_PILOT_2026, 'G1 Critical Incident Reporting']);
    expect(active(db, plain)).toEqual([AEROMED_PILOT_2026]);
    // The old licence is gone from every tag, Medevac included: the new one hangs on the six positions only.
    expect(db.prepare("SELECT COUNT(*) n FROM training_items WHERE name = 'Aeromedical licence'").get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) n FROM item_all_tags WHERE item_id = ?').get(lic)).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) n FROM item_any_tags WHERE item_id = ?').get(lic)).toEqual({ n: 6 });
    // Remembered: an admin who later edits the items is not overridden on the next start.
    db.prepare("DELETE FROM item_any_tags WHERE item_id = (SELECT id FROM training_items WHERE name = 'G1 Critical Incident Reporting') AND tag_id = (SELECT id FROM tags WHERE name = 'C208B F/O')").run();
    applyCatalogUpdates(db);
    expect(db.prepare("SELECT COUNT(*) n FROM item_any_tags a JOIN training_items i ON i.id = a.item_id WHERE i.name = 'G1 Critical Incident Reporting'").get()).toEqual({ n: 5 });
  });
});

describe('catalog update: one CRM certificate item', () => {
  it('renames the annual item, switches the initial-syllabus item off and keeps its records where they are', () => {
    const db = openMemoryDb();
    seedTags(db);
    const sec = (db.prepare("SELECT id FROM sections WHERE num = '23'").get() as { id: number }).id;
    const item = (name: string, months: number) => {
      const id = Number(db.prepare("INSERT INTO training_items (name, section_id, rule, months) VALUES (?, ?, 'recurrent', ?)").run(name, sec, months).lastInsertRowid);
      db.prepare("INSERT INTO item_any_tags SELECT ?, id FROM tags WHERE name = 'C208B F/O'").run(id);
      return id;
    };
    const initial = item(CRM_INITIAL, 36), annual = item(CRM_ANNUAL, 12);
    const pid = Number(db.prepare("INSERT INTO pilots (name, folder) VALUES ('Plain Caravan', 'Plain Caravan')").run().lastInsertRowid);
    setPilotTags(db, pid, tagsForPositions(db, ['C208B F/O'], []));
    syncAllPilots(db, 'before');
    expect(active(db, pid)).toEqual([CRM_ANNUAL, CRM_INITIAL].sort());
    applyCatalogUpdates(db);
    expect(db.prepare('SELECT name, months, active FROM training_items WHERE id = ?').get(annual)).toEqual({ name: CRM_CERTIFICATE, months: 12, active: 1 });
    expect(db.prepare('SELECT name, active FROM training_items WHERE id = ?').get(initial)).toEqual({ name: CRM_INITIAL, active: 0 });
    expect(active(db, pid)).toEqual([CRM_CERTIFICATE]);
    applyCatalogUpdates(db); // once
    expect(db.prepare("SELECT COUNT(*) n FROM training_items WHERE name <> 'Flight Following course certificate'").get()).toEqual({ n: 2 }); // the Flight Ops Staff update adds that one
  });
});
