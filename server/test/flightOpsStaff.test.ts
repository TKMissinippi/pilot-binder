// Flight operations only, for now (Taiyo, 18 Dec 2026): PTR tracks pilots (and their aircraft), ramp attendants,
// flight followers and Flight Ops Staff. The other jobs and departments go on an upgrade when nothing uses them, and
// Flight Ops Staff get the 16 items of a flight ops staff member's crew licence report. Every name here is made up.
import { it, expect } from 'vitest';
import { testApp } from './helpers/app.js';
import { seedDemo } from '../src/lib/demo.js';
import { requiredItemIds } from '../src/lib/assignment.js';
import Database from 'better-sqlite3-multiple-ciphers';
import { openMemoryDb, type DB } from '../src/db/db.js';
import { MIGRATIONS } from '../src/db/schema.js';
import { applyCatalogUpdates, FLIGHT_OPS_STAFF_ITEMS } from '../src/lib/catalogUpdates.js';
import { SECTIONS } from '../src/lib/sections.js';

const jobs = (db: { prepare: (s: string) => { all: () => unknown[] } }) =>
  (db.prepare("SELECT name FROM tags WHERE kind = 'independent' AND category = 'Job' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

it('a new binder has the flight ops jobs only, in Flight Operations', async () => {
  const t = await testApp();
  expect(jobs(t.db)).toEqual(['Flight Follower', 'Flight Ops Staff', 'Pilot', 'Ramp Attendant']);
  expect((t.db.prepare('SELECT name FROM departments').all() as { name: string }[]).map((r) => r.name)).toEqual(['Flight Operations']);
  await t.close();
});

it('Flight Ops Staff need the 16 items of the licence report, and nothing a pilot needs', async () => {
  const t = await testApp();
  await seedDemo(t.db, t.ctx.key);
  const staff = (t.db.prepare("SELECT id FROM pilots WHERE name = 'Kerry Spence'").get() as { id: number }).id;
  const names = [...requiredItemIds(t.db, staff)].map((id) => (t.db.prepare('SELECT name FROM training_items WHERE id = ?').get(id) as { name: string }).name).sort();
  expect(names).toEqual([...FLIGHT_OPS_STAFF_ITEMS].sort());
  expect(names).toHaveLength(16);
  const ff = t.db.prepare("SELECT rule, months FROM training_items WHERE name = 'Flight Following course certificate'").get();
  expect(ff).toEqual({ rule: 'recurrent', months: 12 });
  // Pilots still get the shared items, and not Flight Following.
  const pilot = (t.db.prepare("SELECT id FROM pilots WHERE name = 'Alex Gauthier'").get() as { id: number }).id;
  const pilotItems = [...requiredItemIds(t.db, pilot)].map((id) => (t.db.prepare('SELECT name FROM training_items WHERE id = ?').get(id) as { name: string }).name);
  expect(pilotItems).toContain('WHMIS CCOHS');
  expect(pilotItems).not.toContain('Flight Following course certificate');
  await t.close();
});

it('an upgrade removes the unused jobs and departments, keeps one in use, and sets what Flight Ops Staff need', () => {
  const db = new Database(':memory:') as unknown as DB; // a binder just before migration 42
  db.pragma('foreign_keys = ON');
  for (const m of MIGRATIONS.slice(0, -1)) db.exec(m);
  for (const s of SECTIONS) db.prepare('INSERT OR IGNORE INTO sections (num, name) VALUES (?, ?)').run(s.num, s.name);
  const sec = (db.prepare("SELECT id FROM sections WHERE num = '02'").get() as { id: number }).id;
  db.prepare("INSERT INTO training_items (name, section_id, rule, months) VALUES ('WHMIS CCOHS', ?, 'recurrent', 24)").run(sec);
  // Someone is a mechanic: that job (and so Maintenance) stays.
  const u = Number(db.prepare("INSERT INTO users (email, name, role, status) VALUES ('m@x.ca', 'M', 'pilot', 'active')").run().lastInsertRowid);
  const p = Number(db.prepare("INSERT INTO pilots (user_id, name, folder) VALUES (?, 'M', 'M')").run(u).lastInsertRowid);
  db.prepare("INSERT INTO pilot_tags SELECT ?, id FROM tags WHERE name = 'Mechanic'").run(p);

  db.exec(MIGRATIONS[MIGRATIONS.length - 1]);
  expect(jobs(db)).toEqual(['Flight Follower', 'Flight Ops Staff', 'Mechanic', 'Pilot', 'Ramp Attendant']);
  expect((db.prepare('SELECT name FROM departments ORDER BY sort').all() as { name: string }[]).map((r) => r.name)).toEqual(['Flight Operations', 'Maintenance']);

  applyCatalogUpdates(db);
  const ticked = (db.prepare("SELECT i.name FROM item_any_tags x JOIN training_items i ON i.id = x.item_id JOIN tags t ON t.id = x.tag_id WHERE t.name = 'Flight Ops Staff' ORDER BY i.name").all() as { name: string }[]).map((r) => r.name);
  expect(ticked).toEqual(['Flight Following course certificate', 'WHMIS CCOHS']); // the items this binder has, and the new one
});

it('the Flight Ops Staff update waits for a binder with training items', () => {
  const db = openMemoryDb();
  applyCatalogUpdates(db);
  expect(db.prepare("SELECT 1 FROM settings WHERE key = 'catalog.update.flight-ops-staff'").get()).toBeUndefined();
});
