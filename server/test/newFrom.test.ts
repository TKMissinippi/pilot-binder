// "New from": a newly required item can be given the date it is required from. Until then a pilot who hasn't done
// it sees "New, due by", is not made Not ready, and the dashboard doesn't count it missing. From that date it is
// missing like any other item.
import { describe, it, expect } from 'vitest';
import { testApp } from './helpers/app.js';
import { seedDemo } from '../src/lib/demo.js';
import { binderFor, currency, overallStatus, progressOf } from '../src/lib/binder.js';

describe('New from', () => {
  it('keeps a new essential item from making pilots Not ready until its date', async () => {
    const t = await testApp();
    await seedDemo(t.db, t.ctx.key);
    t.addUser('boss@x.ca', 'admin');
    const a = await t.login('boss@x.ca');
    const sections = (await a.get('/api/sections')).body as any[];
    const be20 = t.tagId('BE20');
    const today = new Date().toISOString().slice(0, 10);
    const inDays = (n: number) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const from = inDays(45);
    const r = await a.post('/api/training', { name: 'BE20 icing update 2027', sectionId: sections[10].id, rule: 'initial', essential: true, anyTags: [be20], requiredFrom: from });
    expect(r.status).toBe(200);
    expect(r.body.pilotsChanged).toBeGreaterThan(0);
    const pid = (t.db.prepare('SELECT pilot_id FROM assignments WHERE item_id = ? AND status = ? LIMIT 1').get(r.body.id, 'active') as any).pilot_id;
    const it = binderFor(t.db, pid).find((i) => i.itemId === r.body.id)!;
    expect(it).toMatchObject({ status: 'due60', newDueBy: from, record: null, daysLeft: null });
    // Not a blocker, not missing, still to do.
    expect(currency(t.db).find((c) => c.pilotId === pid)!.blockers.map((b) => b.item)).not.toContain('BE20 icing update 2027');
    const before = progressOf(binderFor(t.db, pid));
    expect(before.todo).toBeGreaterThan(0);
    const dash = (await a.get('/api/dashboard')).body;
    expect(dash.missing).toBeDefined();
    expect(JSON.stringify(dash.missing ?? [])).not.toContain('BE20 icing update 2027');
    // The pilot app says so.
    const email = (t.db.prepare('SELECT u.email FROM pilots p JOIN users u ON u.id = p.user_id WHERE p.id = ?').get(pid) as any).email;
    t.db.prepare("UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = 'boss@x.ca') WHERE email = ?").run(email);
    const p = await t.login(email);
    expect(((await p.get('/api/my/binder')).body.items as any[]).find((i) => i.itemId === r.body.id)).toMatchObject({ newDueBy: from, status: 'due60' });
    // On the date it becomes missing, and the pilot is Not ready.
    const later = binderFor(t.db, pid, from).find((i) => i.itemId === r.body.id)!;
    expect(later.status).toBe('missing');
    expect(later.newDueBy).toBeUndefined();
    expect(currency(t.db, from).find((c) => c.pilotId === pid)!.blockers.map((b) => b.item)).toContain('BE20 icing update 2027');
    expect(overallStatus(binderFor(t.db, pid, from))).toMatch(/expired|missing/);
    // Within 30 days of the date: due30.
    expect(binderFor(t.db, pid, inDays(20)).find((i) => i.itemId === r.body.id)!.status).toBe('due30');
    // Cleared: required now.
    const cur = ((await a.get('/api/training')).body as any[]).find((i) => i.id === r.body.id);
    expect(cur.required_from).toBe(from);
    await a.put(`/api/training/${r.body.id}`, { name: cur.name, sectionId: cur.section_id, rule: cur.rule, essential: true, anyTags: cur.anyTags, requiredFrom: null });
    expect(binderFor(t.db, pid).find((i) => i.itemId === r.body.id)!.status).toBe('missing');
    await t.close();
  });
});
