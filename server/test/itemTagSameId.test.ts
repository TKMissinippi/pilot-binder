// Saving a training item keeps every tag it was given, even one whose id is the same number as the item's.
import { it, expect } from 'vitest';
import { testApp } from './helpers/app.js';
import { seedDemo } from '../src/lib/demo.js';

it('saving an item keeps a tag whose id equals the item id; an item still cannot be its own alternate', async () => {
  const t = await testApp();
  await seedDemo(t.db, t.ctx.key);
  t.addUser('boss@x.ca', 'admin');
  const a = await t.login('boss@x.ca');
  const tag = (t.db.prepare("SELECT id FROM tags WHERE name = 'BE20 Captain'").get() as { id: number }).id;
  const cur = ((await a.get('/api/training')).body as any[]).find((i) => i.id === tag);
  expect(cur).toBeTruthy();
  const body = { name: cur.name, sectionId: cur.section_id, rule: cur.rule, months: cur.months, strict: cur.strict, essential: cur.essential, personal: cur.personal, active: cur.active, manualRef: cur.manual_ref, notes: cur.notes, suppliedBy: cur.suppliedBy };
  expect((await a.put(`/api/training/${tag}`, { ...body, anyTags: [tag], allTags: [], alternates: [tag] })).status).toBe(200);
  expect(t.db.prepare('SELECT tag_id FROM item_any_tags WHERE item_id = ?').all(tag)).toEqual([{ tag_id: tag }]);
  expect(t.db.prepare('SELECT * FROM item_alternates WHERE item_id = ?').all(tag)).toEqual([]);
  await t.close();
});
