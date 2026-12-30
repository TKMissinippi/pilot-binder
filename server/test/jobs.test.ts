// Jobs (Pilot, Medic, Mechanic...): everyone with a position holds the Pilot job, so anything aimed at Pilot reaches
// every pilot; a mechanic with a binder is not a pilot for required reading, crew currency or pilot items.
import { it, expect } from 'vitest';
import { testApp } from './helpers/app.js';
import { seedDemo } from '../src/lib/demo.js';
import { effectiveTags, fliesOf, jobNamesOf, loadTagGraph, pilotEffectiveTags } from '../src/lib/tags.js';
import { inAudience, people } from '../src/lib/reading.js';
import { requiredItemIds } from '../src/lib/assignment.js';

it('a position brings the Pilot job; jobs reach reading, currency, reports and combined tags', async () => {
  const t = await testApp();
  await seedDemo(t.db, t.ctx.key);
  t.addUser('boss@x.ca', 'admin');
  const a = await t.login('boss@x.ca');
  const added = (await a.post('/api/departments/jobs', { name: 'Mechanic', departmentId: null })).body.id as number; // jobs outside flight ops are added by the office
  expect(added).toBeGreaterThan(0);
  const g = loadTagGraph(t.db);
  const id = (n: string) => [...g.tags.values()].find((x) => x.name === n)!.id;
  expect(jobNamesOf(g, effectiveTags(g, [id('BE20'), id('Captain')]))).toEqual(['Pilot']);
  expect(fliesOf(g, effectiveTags(g, [id('Mechanic')]))).toBe(false);

  const sam = (t.db.prepare("SELECT id FROM pilots WHERE name = 'Sam Okafor'").get() as { id: number }).id;
  const mech = (await a.post('/api/pilots', { name: 'Chris Moar', email: 'chris@x.ca', tagIds: [id('Mechanic')] })).body.pilotId;
  expect(requiredItemIds(t.db, mech).size).toBe(0); // none of the pilots' items

  // A combined tag made with Pilot applies to a pilot who also holds the other part, without the Pilot job given.
  const both = (await a.post('/api/tags', { name: 'Pilot Ramp Attendant', kind: 'combined', category: 'Department', components: [id('Pilot'), id('Ramp Attendant')] })).body.id;
  await a.put(`/api/pilots/${sam}/tags`, { tagIds: [...t.db.prepare('SELECT tag_id FROM pilot_tags WHERE pilot_id = ?').all(sam).map((r: any) => r.tag_id), id('Ramp Attendant')] });
  expect(pilotEffectiveTags(t.db, sam).has(both)).toBe(true);
  expect(pilotEffectiveTags(t.db, mech).has(both)).toBe(false);

  // Required reading: "Pilots" means pilots, not everyone with a binder; By job reaches the mechanic.
  const ppl = people(t.db);
  const samP = ppl.find((p) => p.pilotId === sam)!; const mechP = ppl.find((p) => p.pilotId === mech)!;
  expect(inAudience(samP, { kind: 'roles', roles: ['pilot'], tags: [] })).toBe(true);
  expect(inAudience(mechP, { kind: 'roles', roles: ['pilot'], tags: [] })).toBe(false);
  expect(inAudience(mechP, { kind: 'tags', roles: [], tags: [id('Mechanic')] })).toBe(true);
  expect(inAudience(samP, { kind: 'tags', roles: [], tags: [id('Pilot')] })).toBe(true);

  // Crew currency lists pilots only; the expiry report knows each person's jobs.
  const cur = (await a.get('/api/currency')).body as any[];
  expect(cur.some((r) => r.pilotId === sam)).toBe(true);
  expect(cur.some((r) => r.pilotId === mech)).toBe(false);
  const opts = (await a.get('/api/reports/options')).body;
  expect(opts.pilots.find((p: any) => p.id === mech).jobs).toEqual(['Mechanic']);
  expect(opts.pilots.find((p: any) => p.id === sam).jobs).toEqual(['Pilot', 'Ramp Attendant']);

  // What each tag requires lists the jobs first, marked as jobs.
  const scopes = (await a.get('/api/tags/requirements')).body.scopes as any[];
  expect(scopes.filter((s) => s.job).map((s) => s.label)).toEqual(['Flight Follower', 'Flight Ops Staff', 'Mechanic', 'Pilot', 'Ramp Attendant']);
  await t.close();
});
