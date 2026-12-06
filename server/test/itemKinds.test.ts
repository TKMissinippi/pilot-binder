// Licences, certificates and training (reviews/2026-12-05-tag-requirements-design.md, screen 2): each item has a kind
// that admins can add to, and a description the pilot and the approver see. A kind is a label: it never changes who
// needs an item or how long it lasts.
import { describe, it, expect } from 'vitest';
import { testApp } from './helpers/app.js';
import { seedDemo } from '../src/lib/demo.js';
import { fillKinds, guessKind } from '../src/lib/itemKinds.js';
import { binderFor } from '../src/lib/binder.js';

const pdf = () => Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

async function world() {
  const t = await testApp();
  await seedDemo(t.db, t.ctx.key);
  t.addUser('boss@x.ca', 'admin');
  const a = await t.login('boss@x.ca');
  const item = (n: string) => t.db.prepare('SELECT i.id, k.key, k.name AS kind FROM training_items i LEFT JOIN item_kinds k ON k.id = i.kind_id WHERE i.name = ?').get(n) as { id: number; key: string; kind: string };
  return { t, a, item };
}

describe('kinds of item', () => {
  it('guesses a kind for every item from its rule, section and name', async () => {
    const { t, item } = await world();
    expect(t.db.prepare('SELECT COUNT(*) n FROM training_items WHERE kind_id IS NULL').get()).toEqual({ n: 0 });
    expect(item('Pilot licence').key).toBe('licence');
    expect(item('Aeromedical licence – Pilot 2026').key).toBe('licence');
    expect(item('Grace Lake AVOP').key).toBe('licence');
    expect(item('Medical certificate').key).toBe('medical');
    expect(item('Passport').key).toBe('identity');
    expect(item('Criminal record check').key).toBe('identity');
    expect(item('Driver’s licence').key).toBe('identity');
    expect(item('BE20 Recurrent Training and PPC/PCC').key).toBe('check');
    expect(item('Fly Garmin GTN Essential').key).toBe('course');
    expect(item('Harassment').key).toBe('company');
    expect(item('Signature').key).toBe('other');
    expect(guessKind({ name: 'Anything', rule: 'medical', personal: 1, sectionNum: '01' })).toBe('medical');
    await t.close();
  });

  it('leaves a kind an admin chose alone, and changes nothing else about the items', async () => {
    const { t, item } = await world();
    const before = t.db.prepare('SELECT id, name, rule, months, strict, personal, essential, supplied_by FROM training_items ORDER BY id').all();
    const tagsBefore = t.db.prepare('SELECT * FROM item_any_tags ORDER BY item_id, tag_id').all();
    const company = (t.db.prepare("SELECT id FROM item_kinds WHERE key = 'company'").get() as any).id;
    t.db.prepare('UPDATE training_items SET kind_id = ? WHERE name = ?').run(company, 'Passport');
    t.db.prepare("UPDATE training_items SET kind_id = NULL WHERE name = 'Harassment'").run();
    expect(fillKinds(t.db)).toBe(1);
    expect(item('Passport').key).toBe('company');
    expect(item('Harassment').key).toBe('company');
    expect(fillKinds(t.db)).toBe(0);
    expect(t.db.prepare('SELECT id, name, rule, months, strict, personal, essential, supplied_by FROM training_items ORDER BY id').all()).toEqual(before);
    expect(t.db.prepare('SELECT * FROM item_any_tags ORDER BY item_id, tag_id').all()).toEqual(tagsBefore);
    await t.close();
  });

  it('admins add, rename and delete their own kinds; built-in kinds and kinds in use stay', async () => {
    const { t, a } = await world();
    const kinds = (await a.get('/api/item-kinds')).body as any[];
    expect(kinds.map((k) => k.name)).toEqual(['Licence or permit', 'Medical', 'Identity or security document', 'Outside course certificate', 'Company training', 'Check or flight training', 'Other']);
    expect(kinds.reduce((n, k) => n + k.items, 0)).toBe((t.db.prepare('SELECT COUNT(*) n FROM training_items').get() as any).n);
    const made = await a.post('/api/item-kinds', { name: 'Dangerous goods card', rule: 'recurrent', months: 24, suppliedBy: 'pilot' });
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ name: 'Dangerous goods card', rule: 'recurrent', months: 24, suppliedBy: 'pilot', personal: null, items: 0 });
    expect((await a.post('/api/item-kinds', { name: 'dangerous GOODS card' })).status).toBe(409);
    const renamed = await a.put(`/api/item-kinds/${made.body.id}`, { name: 'DG card', rule: 'initial', months: 24 });
    expect(renamed.body).toMatchObject({ name: 'DG card', rule: 'initial', months: null });
    const builtin = kinds.find((k) => k.key === 'medical');
    expect((await a.del(`/api/item-kinds/${builtin.id}`)).status).toBe(409);
    const sections = (await a.get('/api/sections')).body as any[];
    const it = await a.post('/api/training', { name: 'DG wallet card 2027', sectionId: sections[6].id, rule: 'initial', kindId: made.body.id });
    expect(it.status).toBe(200);
    const del = await a.del(`/api/item-kinds/${made.body.id}`);
    expect(del.status).toBe(409);
    expect(del.body.error).toMatch(/1 item is this kind/);
    const other = kinds.find((k) => k.key === 'other');
    await a.put(`/api/training/${it.body.id}`, { name: 'DG wallet card 2027', sectionId: sections[6].id, rule: 'initial', kindId: other.id });
    expect((await a.del(`/api/item-kinds/${made.body.id}`)).status).toBe(200);
    const log = (await a.get('/api/audit?limit=20')).body;
    const text = JSON.stringify(log);
    expect(text).toMatch(/added the kind of item/);
    // Pilots and chief pilots can't change kinds.
    t.addUser('chief9@x.ca', 'chief_pilot');
    const c = await t.login('chief9@x.ca');
    expect((await c.post('/api/item-kinds', { name: 'Nope' })).status).toBe(403);
    await t.close();
  });
});

describe('descriptions', () => {
  it('is saved with the item, kept when other screens save it, and shown to the pilot and the approver', async () => {
    const { t, a, item } = await world();
    const lic = item('Aeromedical licence – Pilot 2026');
    const list = () => a.get('/api/training').then((r) => (r.body as any[]).find((i) => i.id === lic.id));
    const cur = await list();
    expect(cur).toMatchObject({ kind_name: 'Licence or permit', description: null });
    const text = 'Your Transport Canada aeromedical licence. Send both sides of the card.';
    const body = { name: cur.name, sectionId: cur.section_id, rule: cur.rule, months: cur.months, strict: cur.strict, essential: cur.essential, personal: cur.personal, active: cur.active, manualRef: cur.manual_ref, notes: 'office only', anyTags: cur.anyTags, allTags: cur.allTags, alternates: cur.alternates, suppliedBy: cur.suppliedBy };
    const r = await a.put(`/api/training/${lic.id}`, { ...body, description: text });
    expect(r.status).toBe(200);
    expect(r.body.pilotsChanged).toBe(0);
    expect((await list()).description).toBe(text);
    // The essential-certificates picker sends no description: it stays.
    await a.put(`/api/training/${lic.id}`, { ...body, essential: !cur.essential });
    expect((await list())).toMatchObject({ description: text, kind_name: 'Licence or permit' });
    expect((await a.put(`/api/training/${lic.id}`, { ...body, description: 'x'.repeat(601) })).status).toBe(400);

    // The pilot app.
    const pilot = t.db.prepare("SELECT p.id, u.email FROM pilots p JOIN users u ON u.id = p.user_id JOIN assignments a ON a.pilot_id = p.id AND a.item_id = ? AND a.status = 'active' LIMIT 1").get(lic.id) as { id: number; email: string };
    expect(binderFor(t.db, pilot.id).find((i) => i.itemId === lic.id)?.description).toBe(text);
    t.db.prepare("UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = 'boss@x.ca') WHERE email = ?").run(pilot.email);
    const p = await t.login(pilot.email);
    const mine = (await p.get('/api/my/binder')).body;
    expect(mine.items.find((i: any) => i.itemId === lic.id).description).toBe(text);
    expect(mine.items.find((i: any) => i.itemId !== lic.id).description).toBeNull();
    // The office notes never reach the pilot.
    expect(JSON.stringify(mine)).not.toContain('office only');

    // The approval queue.
    const sub = await p.upload('/api/my/submit', pdf(), 'licence.pdf', { itemId: String(lic.id), completedOn: '2026-11-20' });
    expect(sub.status).toBe(200);
    const row = ((await a.get('/api/approvals')).body as any[]).find((x) => x.id === sub.body.recordId);
    expect(row.item_description).toBe(text);
    await t.close();
  });
});
