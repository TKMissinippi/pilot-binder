import { describe, it, expect } from 'vitest';
import { openMemoryDb } from '../src/db/db.js';
import { seedDefaults } from '../src/bootstrap.js';
import { loadTagGraph, effectiveTags, tagsForPositions, positionsOf, tagSources } from '../src/lib/tags.js';
import { testApp } from './helpers/app.js';

const setup = () => { const db = openMemoryDb(); seedDefaults(db); const id = (n: string) => (db.prepare('SELECT id FROM tags WHERE name = ?').get(n) as { id: number }).id; return { db, id }; };
const names = (db: any, ids: Iterable<number>) => [...ids].map((i) => (db.prepare('SELECT name FROM tags WHERE id = ?').get(i) as any).name).sort();

describe('combined tags', () => {
  it('BE20 + Captain makes BE20 Captain', () => {
    const { db, id } = setup();
    const g = loadTagGraph(db);
    expect(names(db, positionsOf(g, effectiveTags(g, [id('BE20'), id('Captain'), id('Medevac')])).map((t) => t.id))).toEqual(['BE20 Captain']);
  });

  it('one seat on two aircraft combines into both positions', () => {
    const { db, id } = setup();
    const g = loadTagGraph(db);
    const eff = effectiveTags(g, [id('BE20'), id('C208B'), id('F/O')]);
    expect(names(db, positionsOf(g, eff).map((t) => t.id))).toEqual(['BE20 F/O', 'C208B F/O']);
  });

  it('positions given directly do not combine their parts into extra positions', () => {
    const { db, id } = setup();
    const g = loadTagGraph(db);
    const eff = effectiveTags(g, [id('C208B Captain'), id('BE20 F/O')]);
    expect(names(db, positionsOf(g, eff).map((t) => t.id))).toEqual(['BE20 F/O', 'C208B Captain']);
    // ...but the parts are still held, so an item aimed at "BE20" or "Captain" still applies.
    expect(eff.has(id('BE20'))).toBe(true);
    expect(eff.has(id('Captain'))).toBe(true);
    const how = Object.fromEntries(tagSources(g, [id('C208B Captain'), id('BE20 F/O')]).map((t) => [t.name, t.how]));
    expect(how).toMatchObject({ 'C208B Captain': 'given', BE20: 'implied', Captain: 'implied' });
  });

  it('turns spreadsheet positions into parts when exact, otherwise keeps the positions', () => {
    const { db } = setup();
    expect(names(db, tagsForPositions(db, ['BE20 Captain'], ['Medevac']))).toEqual(['BE20', 'Captain', 'Medevac']);
    expect(names(db, tagsForPositions(db, ['BE20 F/O', 'C208B F/O']))).toEqual(['BE20', 'C208B', 'F/O']);
    expect(names(db, tagsForPositions(db, ['C208B Captain', 'BE20 F/O']))).toEqual(['BE20 F/O', 'C208B Captain']);
  });
});

describe('tag admin over the API', () => {
  it('creates a combined tag, shows who it would affect, and refuses to delete a tag that is part of one', async () => {
    const t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    const a = await t.login('admin@x.ca');
    t.addPilot('Pat One', ['BE20 Captain', 'Medevac']);
    const combo = await a.post('/api/tags', { name: 'BE20 Medevac Captain', kind: 'combined', category: 'Position', components: [t.tagId('BE20 Captain'), t.tagId('Medevac')] });
    expect(combo.status).toBe(200);
    const item = t.addItem('Medevac PIC briefing', { any: ['BE20 Medevac Captain'] });
    await a.post(`/api/pilots/1/sync`);
    expect(t.db.prepare("SELECT status FROM assignments WHERE item_id = ?").get(item)).toEqual({ status: 'active' });
    const tags = (await a.get('/api/tags')).body;
    expect(tags.find((x: any) => x.name === 'BE20 Medevac Captain')).toMatchObject({ kind: 'combined', pilots: 1, fleet: 'BE20' });
    const del = await a.del(`/api/tags/${t.tagId('Medevac')}`);
    expect(del.status).toBe(400);
    expect(del.body.error).toContain('BE20 Medevac Captain');
    const loop = await a.patch(`/api/tags/${t.tagId('BE20 Captain')}`, { components: [t.tagId('BE20 Medevac Captain'), t.tagId('Captain')] });
    expect(loop.status).toBe(400);
    const preview = await a.patch(`/api/tags/${combo.body.id}?preview=1`, { components: [t.tagId('BE20 Captain'), t.tagId('Right seat')] });
    expect(preview.body.impact).toEqual([{ pilot: 'Pat One', changes: [{ itemId: item, itemName: 'Medevac PIC briefing', change: 'archived' }] }]);
    expect(t.db.prepare('SELECT COUNT(*) n FROM tag_components WHERE tag_id = ? AND component_id = ?').get(combo.body.id, t.tagId('Medevac'))).toEqual({ n: 1 }); // preview changed nothing
    await t.close();
  });
});

describe('a tag that changes nothing says why', () => {
  it('Medevac on a C550 pilot assigns nothing and names what the medevac items need; on a BE20 pilot it assigns them', async () => {
    const t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    const a = await t.login('admin@x.ca');
    const resp = t.addItem('Respirator', { section: '03', any: ['BE20 Captain', 'BE20 F/O'], all: ['Medevac'] });
    t.addItem('C550 Right Seat Conversion', { section: '21', any: ['C550 Garmin Captain', 'C550 Proline Captain'], all: ['Right seat'] });
    const jet = t.addPilot('Casey Jet', ['C550 Proline F/O']);
    const king = t.addPilot('Alex King', ['BE20 Captain']);
    const given = (pid: number) => (t.db.prepare('SELECT tag_id FROM pilot_tags WHERE pilot_id = ?').all(pid) as { tag_id: number }[]).map((r) => r.tag_id);

    const put = await a.put(`/api/pilots/${jet.pid}/tags`, { tagIds: [...given(jet.pid), t.tagId('Medevac'), t.tagId('Right seat')] });
    expect(put.status).toBe(200);
    expect(put.body.changes).toEqual([]);
    expect(put.body.autoSync).toBe(true);
    expect(put.body.waiting).toEqual([
      { itemId: expect.any(Number), itemName: 'Respirator', needs: 'BE20 Captain or BE20 F/O' },
      { itemId: expect.any(Number), itemName: 'C550 Right Seat Conversion', needs: 'C550 Garmin Captain or C550 Proline Captain' },
    ].sort((x, y) => x.needs.localeCompare(y.needs)));
    const w = await a.post(`/api/pilots/${jet.pid}/tags/waiting`, { tagIds: given(jet.pid) });
    expect(w.body.map((x: any) => x.itemName).sort()).toEqual(['C550 Right Seat Conversion', 'Respirator']);

    const ok = await a.put(`/api/pilots/${king.pid}/tags`, { tagIds: [...given(king.pid), t.tagId('Medevac')] });
    expect(ok.body.changes).toEqual([{ itemId: resp, itemName: 'Respirator', change: 'assigned' }]);
    expect(ok.body.waiting).toEqual([]);
    await t.close();
  });
});
