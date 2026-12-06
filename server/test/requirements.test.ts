// What each tag requires: admins edit which tags each item hangs on; a dry-run review, one-transaction save with a
// re-sync, audit with Undo. Nothing a pilot holds is ever deleted (reviews/2026-12-05-tag-requirements-design.md).
import { describe, it, expect } from 'vitest';
import { testApp } from './helpers/app.js';
import { seedDemo } from '../src/lib/demo.js';
import { requiredItemIds } from '../src/lib/assignment.js';
import { binderFor } from '../src/lib/binder.js';
import { updateSettings } from '../src/lib/settings.js';

async function world() {
  const t = await testApp();
  await seedDemo(t.db, t.ctx.key);
  t.addUser('boss@x.ca', 'admin');
  t.addUser('chief2@x.ca', 'chief_pilot');
  const a = await t.login('boss@x.ca');
  const item = (n: string) => (t.db.prepare('SELECT id FROM training_items WHERE name = ?').get(n) as { id: number }).id;
  const pilots = (t.db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY id").all() as { id: number; name: string }[]);
  const view = async () => (await a.get('/api/tags/requirements')).body as { scopes: any[]; items: any[] };
  return { t, a, item, pilots, view };
}
const count = (t: any, table: string) => (t.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;
const held = (t: any, pid: number) => binderFor(t.db, pid).filter((i) => i.assignment === 'active' || i.record || i.pending).map(({ why, archivedAt, archivedReason, ...i }) => i).sort((x, y) => x.itemId - y.itemId);
const rowsSafe = (t: any) => ({ records: count(t, 'records'), documents: count(t, 'documents'), assignments: count(t, 'assignments'), forms: count(t, 'form_submissions') });

describe('what each tag requires', () => {
  it('derives the scopes from the tags and says who needs each item', async () => {
    const { t, view } = await world();
    const v = await view();
    const sc = Object.fromEntries(v.scopes.map((s) => [s.label, s]));
    expect(sc['All pilots'].positions).toHaveLength(8);
    expect(sc.BE20).toMatchObject({ kind: 'aircraft', positions: [t.tagId('BE20 Captain'), t.tagId('BE20 F/O')].sort((x, y) => x - y) });
    expect(sc.Captain.positions).toHaveLength(4);
    expect(sc.Medevac.kind).toBe('extra');
    expect(sc['Right seat'].kind).toBe('extra');
    const who = Object.fromEntries(v.items.map((i) => [i.name, i.who]));
    expect(who['Pilot licence']).toBe('All pilots');
    expect(who['Garmin GFC 600 autopilot']).toBe('BE20, C208B');
    expect(who['BE20 Right Seat Conversion']).toBe('BE20 Captain with Right seat');
    expect(who['Respirator']).toBe('All pilots with Medevac');
    await t.close();
  });

  it('the mock-up path: BE20 drops 1300 Differences and gains TKS Training; review, save, audit, Undo', async () => {
    const { t, a, item, pilots, view } = await world();
    const before = new Map(pilots.map((p) => [p.id, held(t, p.id)]));
    const rows = rowsSafe(t);
    const v = await view();
    const be20 = v.scopes.find((s) => s.label === 'BE20').positions as number[];
    const diff = v.items.find((i) => i.name === '1300 Differences'), tks = v.items.find((i) => i.name === 'TKS Training');
    const changes = [
      { itemId: diff.id, any: diff.any.filter((x: number) => !be20.includes(x)), all: diff.all },
      { itemId: tks.id, any: [...tks.any, ...be20], all: tks.all },
    ];
    const rv = (await a.post('/api/tags/requirements/review', { changes })).body;
    const r1300 = rv.items.find((i: any) => i.name === '1300 Differences');
    expect(r1300.after.who).toBe('Nobody');
    expect(r1300.nobodyAfter).toBe(true);
    expect(r1300.pilots.every((p: any) => p.change === 'removed')).toBe(true);
    const rTks = rv.items.find((i: any) => i.name === 'TKS Training');
    expect(rTks.after.who).toBe('BE20, C208B');
    expect(rTks.pilots.length).toBeGreaterThan(0);
    expect(rTks.pilots.every((p: any) => p.change === 'added')).toBe(true);
    // The review wrote nothing.
    expect(rowsSafe(t)).toEqual(rows);

    const save = await a.put('/api/tags/requirements', { changes, expect: rv.expect, scope: 'BE20' });
    expect(save.status).toBe(200);
    expect(save.body.reason).toBe('Requirements changed for BE20: − 1300 Differences, + TKS Training');
    const after = rowsSafe(t);
    expect(after.records).toBe(rows.records);
    expect(after.documents).toBe(rows.documents);
    expect(after.assignments).toBeGreaterThanOrEqual(rows.assignments);
    for (const p of pilots) expect([...requiredItemIds(t.db, p.id)].sort()).toEqual((t.db.prepare("SELECT item_id FROM assignments WHERE pilot_id = ? AND status = 'active' ORDER BY item_id").all(p.id) as any[]).map((r) => r.item_id).sort());
    const someone = r1300.pilots.find((p: any) => p.outcome === 'archived_with_record');
    if (someone) expect(binderFor(t.db, someone.pilotId).find((i) => i.itemId === item('1300 Differences'))).toMatchObject({ assignment: 'archived', status: 'on_file' });
    const newbie = rTks.pilots.find((p: any) => p.outcome === 'not_done')!;
    expect(binderFor(t.db, newbie.pilotId).find((i) => i.itemId === item('TKS Training'))).toMatchObject({ assignment: 'active', status: 'missing' });

    const hist = (await a.get('/api/tags/requirements/history')).body;
    expect(hist[0].text).toMatch(/changed what tags require for BE20: − 1300 Differences, \+ TKS Training\. \d+ pilots re-synced, no records deleted\./);
    // Undo goes through the same review, then every binder is back as it was.
    const undoReview = (await a.post('/api/tags/requirements/review', { changes: hist[0].undo })).body;
    expect(undoReview.items).toHaveLength(2);
    expect((await a.put('/api/tags/requirements', { changes: hist[0].undo, expect: undoReview.expect, scope: 'BE20', undoOf: hist[0].id })).status).toBe(200);
    for (const p of pilots) expect(held(t, p.id)).toEqual(before.get(p.id));
    await t.close();
  });

  it('a group tag such as Ramp Attendant adds its holders to an item; nobody who needed it loses it', async () => {
    const { t, a, pilots, view } = await world();
    t.db.prepare("INSERT INTO tags (name, kind, category) VALUES ('Ramp Attendant', 'independent', 'Department')").run();
    const ra = t.tagId('Ramp Attendant');
    const v = await view();
    expect(v.scopes.find((s) => s.label === 'Ramp Attendant')).toMatchObject({ kind: 'extra', group: true });
    expect(v.scopes.find((s) => s.label === 'Medevac')).toMatchObject({ kind: 'extra', group: false });
    const lic = v.items.find((i) => i.name === 'Pilot licence');
    const changes = [{ itemId: lic.id, any: [...lic.any, ra], all: lic.all }];
    const rv = (await a.post('/api/tags/requirements/review', { changes })).body;
    expect(rv.items[0].before.who).toBe('All pilots');
    expect(rv.items[0].after.who).toBe('All pilots, and anyone with Ramp Attendant');
    expect(rv.items[0].pilots).toEqual([]);
    expect((await a.put('/api/tags/requirements', { changes, expect: rv.expect, scope: 'Ramp Attendant' })).status).toBe(200);
    // A ramp attendant with no position picks it up; every pilot keeps it.
    const pid = pilots[0].id;
    await a.put(`/api/pilots/${pid}/tags`, { tagIds: [ra] });
    expect(requiredItemIds(t.db, pid).has(lic.id)).toBe(true);
    for (const p of pilots.slice(1)) expect(requiredItemIds(t.db, p.id).has(lic.id)).toBe(true);
    // An item nobody needed yet reads "Anyone with Ramp Attendant".
    const nobody = (await view()).items.find((i) => !i.any.length && !i.all.length);
    if (nobody) {
      const r2 = (await a.post('/api/tags/requirements/review', { changes: [{ itemId: nobody.id, any: [ra], all: [] }] })).body;
      expect(r2.items[0].after.who).toBe('Anyone with Ramp Attendant');
    }
    await t.close();
  });

  it('each tag says what ticking items for it does; a new tag works either way, and the setting is guarded', async () => {
    const { t, a, view } = await world();
    const base = (await a.post('/api/tags', { name: 'Thompson base', kind: 'independent', category: 'Base' })).body.id;
    const hems = (await a.post('/api/tags', { name: 'Night HEMS', kind: 'independent', category: 'Qualification', requires: 'narrows' })).body.id;
    const v = await view();
    expect(v.scopes.find((s) => s.tagId === base)).toMatchObject({ kind: 'extra', group: true });
    expect(v.scopes.find((s) => s.tagId === hems)).toMatchObject({ kind: 'extra', group: false });
    const tags = (await a.get('/api/tags')).body as any[];
    expect(tags.find((x) => x.id === base).adds).toBe(true);
    expect(tags.find((x) => x.id === hems).adds).toBe(false);
    expect(tags.find((x) => x.name === 'Medevac').adds).toBe(false);
    // Hang an item on the base tag; switching it to narrows is then refused until the item is unticked.
    const lic = v.items.find((i) => i.name === 'Pilot licence');
    const changes = [{ itemId: lic.id, any: [...lic.any, base], all: [] }];
    const rv = (await a.post('/api/tags/requirements/review', { changes })).body;
    await a.put('/api/tags/requirements', { changes, expect: rv.expect, scope: 'Thompson base' });
    const refused = await a.patch(`/api/tags/${base}`, { requires: 'narrows' });
    expect(refused.status).toBe(400);
    expect(refused.body.error ?? refused.body.message).toMatch(/1 item uses "Thompson base" the other way/);
    expect((await a.patch(`/api/tags/${hems}`, { requires: 'adds' })).status).toBe(200);
    expect((await view()).scopes.find((s) => s.tagId === hems).group).toBe(true);
    await t.close();
  });

  it('refuses a save whose review is stale, and saving an unchanged scope changes nothing', async () => {
    const { t, a, view } = await world();
    const v = await view();
    const lic = v.items.find((i) => i.name === 'Pilot licence');
    const same = (await a.post('/api/tags/requirements/review', { changes: [{ itemId: lic.id, any: lic.any, all: lic.all }] })).body;
    expect(same.items).toEqual([]);
    const tks = v.items.find((i) => i.name === 'TKS Training');
    const rv = (await a.post('/api/tags/requirements/review', { changes: [{ itemId: tks.id, any: [...tks.any, t.tagId('BE20 Captain')], all: [] }] })).body;
    // Someone else changes a pilot's tags in between.
    const pid = (t.db.prepare("SELECT id FROM pilots WHERE name = 'Alex Gauthier'").get() as { id: number }).id;
    await a.put(`/api/pilots/${pid}/tags`, { tagIds: [t.tagId('BE20'), t.tagId('Captain'), t.tagId('Medevac')] });
    const stale = await a.put('/api/tags/requirements', { changes: [{ itemId: tks.id, any: [...tks.any, t.tagId('BE20 Captain')], all: [] }], expect: rv.expect });
    expect(stale.status).toBe(409);
    await t.close();
  });

  it('only admins save; chief pilots can read; auto-sync off saves the ticks but leaves binders until Sync', async () => {
    const { t, a, view } = await world();
    const chief = await t.login('chief2@x.ca');
    expect((await chief.get('/api/tags/requirements')).status).toBe(200);
    const v = await view();
    const tks = v.items.find((i) => i.name === 'TKS Training');
    const changes = [{ itemId: tks.id, any: [...tks.any, t.tagId('BE20 Captain')], all: [] }];
    expect((await chief.post('/api/tags/requirements/review', { changes })).status).toBe(403);
    updateSettings(t.db, { autoSync: false });
    const assignments = count(t, 'assignments');
    const rv = (await a.post('/api/tags/requirements/review', { changes })).body;
    expect(rv.autoSync).toBe(false);
    const s = await a.put('/api/tags/requirements', { changes, expect: rv.expect, scope: 'BE20 Captain' });
    expect(s.body).toMatchObject({ autoSync: false, pilotsChanged: 0 });
    expect(count(t, 'assignments')).toBe(assignments);
    expect((t.db.prepare('SELECT COUNT(*) n FROM item_any_tags WHERE item_id = ? AND tag_id = ?').get(tks.id, t.tagId('BE20 Captain')) as { n: number }).n).toBe(1);
    await t.close();
  });

  it('record safety over random tick changes: nothing deleted, active = required, Undo restores every binder', async () => {
    const { t, a, pilots, view } = await world();
    const v = await view();
    let seed = 11;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let round = 0; round < 12; round++) {
      const before = new Map(pilots.map((p) => [p.id, held(t, p.id)]));
      const rows = rowsSafe(t);
      const scope = v.scopes[Math.floor(rnd() * v.scopes.length)];
      const cur = (await view()).items;
      const changes = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => cur[Math.floor(rnd() * cur.length)]).map((i) => {
        if (scope.kind === 'extra') return i.all.includes(scope.tagId) ? { itemId: i.id, any: [], all: [] } : { itemId: i.id, any: v.scopes[0].positions, all: [scope.tagId] };
        const on = !i.all.length && scope.positions.every((p: number) => i.any.includes(p));
        return { itemId: i.id, any: on ? i.any.filter((x: number) => !scope.positions.includes(x)) : [...new Set([...i.any, ...scope.positions])], all: i.all };
      });
      const rv = (await a.post('/api/tags/requirements/review', { changes })).body;
      const s = await a.put('/api/tags/requirements', { changes, expect: rv.expect, scope: scope.label });
      expect(s.status, JSON.stringify(s.body)).toBe(200);
      const after = rowsSafe(t);
      expect(after.records).toBe(rows.records);
      expect(after.documents).toBe(rows.documents);
      expect(after.forms).toBe(rows.forms);
      expect(after.assignments).toBeGreaterThanOrEqual(rows.assignments);
      for (const p of pilots) expect([...requiredItemIds(t.db, p.id)].sort()).toEqual((t.db.prepare("SELECT item_id FROM assignments WHERE pilot_id = ? AND status = 'active'").all(p.id) as any[]).map((r) => r.item_id).sort());
      const h = (await a.get('/api/tags/requirements/history')).body[0];
      const urv = (await a.post('/api/tags/requirements/review', { changes: h.undo })).body;
      expect((await a.put('/api/tags/requirements', { changes: h.undo, expect: urv.expect, undoOf: h.id })).status).toBe(200);
      for (const p of pilots) expect(held(t, p.id), `round ${round} ${scope.label}`).toEqual(before.get(p.id));
    }
    await t.close();
  }, 120_000);
});

describe('Training Master import is opt-in for items the app already has', () => {
  it('shows tag differences and keeps the app\'s ticks unless the row is ticked', async () => {
    const ExcelJS = (await import('exceljs')).default;
    const { parseWorkbook, previewImport, applyImport } = await import('../src/lib/importMaster.js');
    const { t, a, view } = await world();
    const v = await view();
    const tks = v.items.find((i) => i.name === 'TKS Training');
    const changes = [{ itemId: tks.id, any: [...tks.any, t.tagId('BE20 Captain'), t.tagId('BE20 F/O')], all: [] }];
    const rv = (await a.post('/api/tags/requirements/review', { changes })).body;
    await a.put('/api/tags/requirements', { changes, expect: rv.expect, scope: 'BE20' });
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Role requirements');
    ws.addRow(['PTR section', 'Licence', 'Validity', 'Months', 'Rule', 'BE20 Captain', 'BE20 F/O', 'C550 Garmin Captain', 'C550 Garmin F/O', 'C550 Proline Captain', 'C550 Proline F/O', 'C208B Captain', 'C208B F/O']);
    ws.addRow(['14  C208B', 'TKS Training', '12 months', 12, 'Recurrent', 0, 0, 0, 0, 0, 0, 1, 1]);
    const parsed = await parseWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    const pv = previewImport(t.db, parsed);
    expect(pv.items.update[0].changes.join()).toMatch(/who needs it BE20 Captain, BE20 F\/O, C208B Captain, C208B F\/O → C208B Captain, C208B F\/O/);
    const tagsOf = () => (t.db.prepare('SELECT tag_id FROM item_any_tags WHERE item_id = ? ORDER BY tag_id').all(tks.id) as { tag_id: number }[]).map((r) => r.tag_id);
    const kept = tagsOf();
    applyImport(t.db, t.ctx.key, parsed, 1, { items: true, pilots: false, records: false });
    expect(tagsOf()).toEqual(kept);
    applyImport(t.db, t.ctx.key, parsed, 1, { items: true, pilots: false, records: false, updateItems: ['TKS Training'] });
    expect(tagsOf()).toEqual([t.tagId('C208B Captain'), t.tagId('C208B F/O')].sort((x, y) => x - y));
    await t.close();
  });
});
