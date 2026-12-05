// Switching a pilot's tags (King Air captain to C550 F/O and every other pair) keeps everything they hold.
// Against the real catalogue, so the counts are the Training Master's. Rules R1–R10 and the matrix in
// reviews/2026-12-05-tag-switch-design.md (project files).
import { describe, it, expect } from 'vitest';
import catalog from '../src/demo/catalog.json' with { type: 'json' };
import { openMemoryDb, type DB } from '../src/db/db.js';
import { seedDefaults } from '../src/bootstrap.js';
import { applySync, requiredItemIds } from '../src/lib/assignment.js';
import { loadTagGraph, pilotEffectiveTags, positionsOf, tagsForPositions } from '../src/lib/tags.js';
import { setPilotTags, setProfile } from '../src/lib/pilots.js';
import { binderFor, overallStatus } from '../src/lib/binder.js';
import { createRecord, decideRecord } from '../src/lib/records.js';
import { AEROMED_PILOT_2026 } from '../src/lib/catalogUpdates.js';

const KEY = Buffer.alloc(32, 7);
const TODAY = '2026-12-05';
const POSITIONS = ['BE20 Captain', 'BE20 F/O', 'C550 Garmin Captain', 'C550 Garmin F/O', 'C550 Proline Captain', 'C550 Proline F/O', 'C208B Captain', 'C208B F/O'];
const isPosition = (t: string) => POSITIONS.includes(t);

function world() {
  const db = openMemoryDb(); seedDefaults(db);
  const tag = (n: string) => (db.prepare('SELECT id FROM tags WHERE name = ?').get(n) as { id: number }).id;
  const sec = (n: string) => (db.prepare('SELECT id FROM sections WHERE num = ?').get(n) as { id: number }).id;
  for (const it of catalog as { name: string; section: string; rule: string; months: number | null; strict: boolean; any: string[]; all: string[]; personal: boolean }[]) {
    const id = Number(db.prepare('INSERT INTO training_items (name, section_id, rule, months, strict, personal) VALUES (?,?,?,?,?,?)').run(it.name, sec(it.section), it.rule, it.months, +it.strict, +it.personal).lastInsertRowid);
    for (const t of it.any) db.prepare('INSERT INTO item_any_tags VALUES (?,?)').run(id, tag(t));
    for (const t of it.all) db.prepare('INSERT INTO item_all_tags VALUES (?,?)').run(id, tag(t));
  }
  const clerk = Number(db.prepare("INSERT INTO users (email, name, role, status) VALUES ('clerk@x', 'Clerk', 'chief_pilot', 'active')").run().lastInsertRowid);
  const boss = Number(db.prepare("INSERT INTO users (email, name, role, status) VALUES ('boss@x', 'Boss', 'admin', 'active')").run().lastInsertRowid);
  const item = (n: string) => (db.prepare('SELECT id FROM training_items WHERE name = ?').get(n) as { id: number }).id;
  return { db, tag, item, clerk, boss };
}
type W = ReturnType<typeof world>;

/** Stores tags the way the editor and the importer do: loose parts when exact, else the positions. */
const tagIdsFor = (w: W, tags: string[]) => tagsForPositions(w.db, tags.filter(isPosition), tags.filter((t) => !isPosition(t)));
function setTags(w: W, pid: number, tags: string[]) {
  return w.db.transaction(() => { setPilotTags(w.db, pid, tagIdsFor(w, tags)); return applySync(w.db, pid, 'Tags changed'); })();
}
let n = 0;
function pilotWith(w: W, tags: string[]) {
  const pid = Number(w.db.prepare('INSERT INTO pilots (name, folder, licence_type) VALUES (?, ?, ?)').run(`P${++n}`, `P${n}`, 'CPL').lastInsertRowid);
  setProfile(w.db, KEY, pid, { dob: '1985-06-15' });
  setTags(w, pid, tags);
  return pid;
}
/** An approved record for every active item, dated so everything is current on TODAY. */
function holdEverything(w: W, pid: number) {
  for (const it of binderFor(w.db, pid, TODAY)) {
    const r = createRecord(w.db, KEY, it.rule === 'document' ? { pilotId: pid, itemId: it.itemId, completedOn: '2026-06-01', documentExpiry: '2030-01-01' } : { pilotId: pid, itemId: it.itemId, completedOn: '2026-06-01' }, w.clerk);
    decideRecord(w.db, r.id, w.boss, true);
  }
}
const active = (w: W, pid: number) => new Set((w.db.prepare("SELECT item_id FROM assignments WHERE pilot_id = ? AND status = 'active'").all(pid) as { item_id: number }[]).map((r) => r.item_id));
// What the binder shows as held: active items, and archived ones with something on file (an archived item never done
// is not history; the binder hides it).
const snapshot = (w: W, pid: number) => binderFor(w.db, pid, TODAY).filter((i) => i.assignment === 'active' || i.record || i.pending).map(({ why, ...i }) => i).sort((a, b) => a.itemId - b.itemId);
const records = (w: W, pid: number) => w.db.prepare('SELECT * FROM records WHERE pilot_id = ? ORDER BY id').all(pid);
const positionsHeld = (w: W, pid: number) => positionsOf(loadTagGraph(w.db), pilotEffectiveTags(w.db, pid)).map((t) => t.name).sort();
const count = (w: W, table: string) => (w.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;

// 32 single-position sets (each position alone, with Medevac, with Right seat, with both) and four dual sets.
const SETS: string[][] = [
  ...POSITIONS.flatMap((p) => [[p], [p, 'Medevac'], [p, 'Right seat'], [p, 'Medevac', 'Right seat']]),
  ['BE20 F/O', 'C550 Garmin F/O'], ['BE20 Captain', 'C550 Garmin F/O'], ['BE20 Captain', 'C208B F/O'], ['C550 Proline Captain', 'C208B Captain'],
];
const label = (s: string[]) => s.join(' + ');

describe('tag switches keep what the pilot holds (every pair of tag sets)', () => {
  for (const A of SETS) {
    it(`from ${label(A)} to each of the other ${SETS.length - 1}`, () => {
      const w = world();
      const pid = pilotWith(w, A);
      holdEverything(w, pid);
      const before = active(w, pid);
      // One pending record on an item every position shares, one on an item only this fleet has, and one N/A mark.
      const shared = w.item('CRM certificate – annual syllabus');
      const own = [...before].find((id) => !requiredItemIds(w.db, pid, tagIdsFor(w, ['C550 Proline F/O'])).has(id) || !requiredItemIds(w.db, pid, tagIdsFor(w, ['BE20 F/O'])).has(id))!;
      const pendShared = createRecord(w.db, KEY, { pilotId: pid, itemId: shared, completedOn: '2026-11-30' }, w.clerk).id;
      const pendOwn = createRecord(w.db, KEY, { pilotId: pid, itemId: own, completedOn: '2026-11-30' }, w.clerk).id;
      const naItem = w.item('Thompson AVOP');
      w.db.prepare("UPDATE assignments SET na_reason = 'Never flies to Thompson', na_by = ?, na_at = ? WHERE pilot_id = ? AND item_id = ?").run(w.boss, TODAY, pid, naItem);
      const snapA = snapshot(w, pid);
      const recsA = records(w, pid);
      const byItemA = new Map(snapA.map((i) => [i.itemId, i]));

      for (const B of SETS) {
        if (B === A) continue;
        const rows = { records: count(w, 'records'), assignments: count(w, 'assignments') };
        setTags(w, pid, B);
        const msg = `${label(A)} -> ${label(B)}`;
        // I1: nothing deleted, no record touched.
        expect(count(w, 'records'), msg).toBe(rows.records);
        expect(count(w, 'assignments'), msg).toBeGreaterThanOrEqual(rows.assignments);
        expect(records(w, pid), msg).toEqual(recsA);
        // I2: active = exactly what B requires.
        const need = requiredItemIds(w.db, pid);
        expect([...active(w, pid)].sort(), msg).toEqual([...need].sort());
        const after = binderFor(w.db, pid, TODAY);
        const byItem = new Map(after.map((i) => [i.itemId, i]));
        for (const i of after) {
          const was = byItemA.get(i.itemId);
          if (before.has(i.itemId) && need.has(i.itemId)) {
            // I3: shared items untouched.
            expect({ r: i.record, s: i.status, p: i.pending, na: i.na }, `${msg}: ${i.name}`).toEqual({ r: was!.record, s: was!.status, p: was!.pending, na: was!.na });
          } else if (before.has(i.itemId)) {
            // I4: only the old position's: archived, record kept, out of the overall status.
            expect(i.assignment, `${msg}: ${i.name}`).toBe('archived');
            expect(i.record?.id ?? i.pending, `${msg}: ${i.name}`).toBeTruthy();
          } else if (need.has(i.itemId)) {
            // I5: new to this pilot: nothing on file, so not done.
            expect(i.assignment).toBe('active');
            expect(i.record, `${msg}: ${i.name}`).toBeNull();
            expect(['missing', 'confirm'], `${msg}: ${i.name}`).toContain(i.status);
          }
        }
        expect(overallStatus(after), msg).toBe(overallStatus(after.filter((i) => need.has(i.itemId))));
        // I8: exactly the positions named in B.
        expect(positionsHeld(w, pid), msg).toEqual(B.filter(isPosition).sort());
        expect(byItem.has(w.item(AEROMED_PILOT_2026)) && need.has(w.item(AEROMED_PILOT_2026)), msg).toBe(true);
        // I6: back to A gives the identical binder.
        setTags(w, pid, A);
        expect(snapshot(w, pid), `${msg} -> back`).toEqual(snapA);
      }
      // I7: both pending records still approvable by a second person.
      decideRecord(w.db, pendShared, w.boss, true);
      decideRecord(w.db, pendOwn, w.boss, true);
      expect((w.db.prepare("SELECT COUNT(*) n FROM records WHERE id IN (?, ?) AND status = 'approved'").get(pendShared, pendOwn) as { n: number }).n).toBe(2);
    }, 120_000);
  }
});

describe('named switches (counts from the Training Master)', () => {
  const S: [string, string[], string[], number, number, number][] = [
    ['S1 King Air captain to C550 Garmin F/O', ['BE20 Captain'], ['C550 Garmin F/O'], 51, 16, 17],
    ['S2 with Medevac kept', ['BE20 Captain', 'Medevac'], ['C550 Garmin F/O', 'Medevac'], 60, 16, 17],
    ['S3 Medevac removed', ['BE20 Captain', 'Medevac'], ['C550 Garmin F/O'], 51, 16, 26],
    ['S4 right seat, captain to F/O', ['BE20 Captain', 'Right seat'], ['C550 Garmin F/O', 'Right seat'], 51, 16, 18],
    ['S5 right seat, captain to captain', ['BE20 Captain', 'Right seat'], ['C550 Garmin Captain', 'Right seat'], 51, 17, 18],
    ['S6 seat change', ['BE20 Captain'], ['BE20 F/O'], 68, 0, 0],
    ['S7 seat change with right seat', ['BE20 Captain', 'Right seat'], ['BE20 F/O', 'Right seat'], 68, 0, 1],
    ['S8 avionics change', ['C550 Garmin Captain', 'Right seat'], ['C550 Proline Captain', 'Right seat'], 68, 0, 0],
    ['S9 to Caravan captain', ['BE20 Captain'], ['C208B Captain'], 53, 15, 15],
    ['S10 Caravan captain to King Air F/O', ['C208B Captain'], ['BE20 F/O'], 53, 15, 15],
    ['S11 jet captain to Caravan F/O', ['C550 Proline Captain'], ['C208B F/O'], 51, 17, 16],
    ['S12 add a second position, other seat', ['BE20 Captain'], ['BE20 Captain', 'C550 Garmin F/O'], 68, 16, 0],
    ['S13 drop the first position', ['BE20 Captain', 'C550 Garmin F/O'], ['C550 Garmin F/O'], 67, 0, 17],
    ['S15 Medevac removed only', ['BE20 Captain', 'Medevac'], ['BE20 Captain'], 68, 0, 9],
    ['S16 Medevac added', ['C550 Garmin F/O'], ['C550 Garmin F/O', 'Medevac'], 67, 9, 0],
    ['S17 every tag removed', ['BE20 Captain'], [], 0, 0, 68],
  ];
  for (const [name, A, B, stay, added, gone] of S) {
    it(name, () => {
      const w = world();
      const pid = pilotWith(w, A);
      holdEverything(w, pid);
      const before = active(w, pid);
      const changes = setTags(w, pid, B);
      const after = active(w, pid);
      expect([...after].filter((x) => before.has(x)).length).toBe(stay);
      expect(changes.filter((c) => c.change !== 'archived').length).toBe(added);
      expect(changes.filter((c) => c.change === 'archived').length).toBe(gone);
      const lic = w.item(AEROMED_PILOT_2026);
      if (B.some(isPosition)) expect(after.has(lic) && before.has(lic)).toBe(true);
      expect(positionsHeld(w, pid)).toEqual(B.filter(isPosition).sort());
    });
  }
  it('S12 then S13 ends where S1 does, and the stored tags are loose parts again', () => {
    const w = world();
    const direct = pilotWith(w, ['BE20 Captain']); setTags(w, direct, ['C550 Garmin F/O']);
    const viaDual = pilotWith(w, ['BE20 Captain']); setTags(w, viaDual, ['BE20 Captain', 'C550 Garmin F/O']); setTags(w, viaDual, ['C550 Garmin F/O']);
    expect([...active(w, viaDual)].sort()).toEqual([...active(w, direct)].sort());
    const names = (pid: number) => (w.db.prepare('SELECT t.name FROM pilot_tags p JOIN tags t ON t.id = p.tag_id WHERE p.pilot_id = ? ORDER BY t.name').all(pid) as { name: string }[]).map((r) => r.name);
    expect(names(viaDual)).toEqual(['C550 Garmin', 'F/O']);
  });
  it('S16 a respirator already on file counts at once when Medevac is added', () => {
    const w = world();
    const pid = pilotWith(w, ['C550 Garmin F/O']);
    const r = createRecord(w.db, KEY, { pilotId: pid, itemId: w.item('Respirator'), completedOn: '2026-06-01' }, w.clerk);
    decideRecord(w.db, r.id, w.boss, true);
    setTags(w, pid, ['C550 Garmin F/O', 'Medevac']);
    expect(binderFor(w.db, pid, TODAY).find((i) => i.name === 'Respirator')).toMatchObject({ assignment: 'active', status: 'current' });
  });
});

describe('restoring an item', () => {
  it('counts from the restore, so an item needed again and not done gets a new "New requirement" notice', () => {
    const w = world();
    const pid = pilotWith(w, ['C550 Garmin F/O']);
    const item = w.item('Respirator');
    setTags(w, pid, ['C550 Garmin F/O', 'Medevac']);
    w.db.prepare("UPDATE assignments SET assigned_at = '2025-01-01T00:00:00.000Z' WHERE pilot_id = ? AND item_id = ?").run(pid, item);
    setTags(w, pid, ['C550 Garmin F/O']);
    const changes = setTags(w, pid, ['C550 Garmin F/O', 'Medevac']);
    expect(changes.find((c) => c.itemId === item)?.change).toBe('restored');
    const row = w.db.prepare('SELECT status, assigned_at FROM assignments WHERE pilot_id = ? AND item_id = ?').get(pid, item) as { status: string; assigned_at: string };
    expect(row.status).toBe('active');
    expect(row.assigned_at > '2026-01-01').toBe(true);
  });
});
