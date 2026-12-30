import { describe, it, expect } from 'vitest';
import { openMemoryDb } from '../src/db/db.js';
import { seedDefaults } from '../src/bootstrap.js';
import { loadTagGraph, effectiveTags, tagsForPositions, positionsOf, tagSources } from '../src/lib/tags.js';
import { testApp } from './helpers/app.js';
import { applySync, requiredItemIds, waitingItems } from '../src/lib/assignment.js';
import { binderFor } from '../src/lib/binder.js';
import { pilotEffectiveTags } from '../src/lib/tags.js';

const effectiveNames = (t: { db: any }, pid: number) => names(t.db, pilotEffectiveTags(t.db, pid));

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

describe('Medevac on any aircraft, and a tag that changes nothing says why', () => {
  it('Medevac assigns the medevac items on a C550 pilot; Right seat on an F/O assigns nothing and says what it needs', async () => {
    const t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    const a = await t.login('admin@x.ca');
    const resp = t.addItem('Respirator', { section: '03', any: ['BE20 Captain', 'BE20 F/O', 'C550 Captain', 'C550 F/O', 'C208B Captain', 'C208B F/O'], all: ['Medevac'] });
    t.addItem('C550 Right Seat Conversion', { section: '21', any: ['C550 Captain'], all: ['Right seat'] });
    const jet = t.addPilot('Casey Jet', ['C550 F/O']);
    const given = (pid: number) => (t.db.prepare('SELECT tag_id FROM pilot_tags WHERE pilot_id = ?').all(pid) as { tag_id: number }[]).map((r) => r.tag_id);

    const put = await a.put(`/api/pilots/${jet.pid}/tags`, { tagIds: [...given(jet.pid), t.tagId('Medevac'), t.tagId('Right seat')] });
    expect(put.status).toBe(200);
    expect(put.body.changes).toEqual([{ itemId: resp, itemName: 'Respirator', change: 'assigned' }]);
    expect(put.body.autoSync).toBe(true);
    expect(put.body.waiting).toEqual([{ itemId: expect.any(Number), itemName: 'C550 Right Seat Conversion', needs: 'C550 Captain' }]);
    const w = await a.post(`/api/pilots/${jet.pid}/tags/waiting`, { tagIds: given(jet.pid) });
    expect(w.body.map((x: any) => x.itemName)).toEqual(['C550 Right Seat Conversion']);
    const binder = (await a.get(`/api/pilots/${jet.pid}`)).body;
    expect(binder.sections.flatMap((s: any) => s.items).find((i: any) => i.name === 'Respirator')).toMatchObject({ assignment: 'active', why: expect.stringContaining('Medevac') });
    await t.close();
  });
});

describe('pilots not rated on an aircraft yet', () => {
  it('still need every pilot item, and nothing for one aircraft; Medevac items wait on being a pilot', async () => {
    const t = await testApp();
    const ALL = ['BE20 Captain', 'BE20 F/O', 'C550 Captain', 'C550 F/O', 'C208B Captain', 'C208B F/O'];
    const crm = t.addItem('CRM certificate', { section: '23', any: ALL });
    t.addItem('BE20 PPC', { section: '15', any: ['BE20 Captain', 'BE20 F/O'] });
    const med = t.addItem('Respirator', { section: '03', any: ALL, all: ['Medevac'] });
    const fresh = t.addPilot('New Hire', ['Pilot']);
    expect([...requiredItemIds(t.db, fresh.pid)]).toEqual([crm]);
    applySync(t.db, fresh.pid, 'test');
    const binder = binderFor(t.db, fresh.pid);
    expect(binder.map((i) => i.name)).toEqual(['CRM certificate']);
    expect(binder[0].why).toBe('Required because of Pilot');
    // A ramp attendant with Medevac, not a pilot: the medevac item waits on being a pilot, said in one word.
    const ramp = t.addPilot('Ramp Only', ['Ramp Attendant', 'Medevac']);
    expect(requiredItemIds(t.db, ramp.pid).size).toBe(0);
    expect(waitingItems(t.db, ramp.pid)).toEqual([{ itemId: med, itemName: 'Respirator', needs: 'Pilot' }]);
    // A pilot who also works the ramp holds the combined job.
    const both = t.addPilot('Both Jobs', ['BE20 F/O', 'Ramp Attendant']);
    expect(effectiveNames(t, both.pid)).toEqual(expect.arrayContaining(['Pilot', 'Ramp Attendant', 'Pilot + Ramp Attendant']));
    await t.close();
  });
});

