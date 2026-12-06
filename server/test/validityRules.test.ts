// Validity rules (reviews/2026-12-05-tag-requirements-design.md, screen 3): fixed rules and company rules an admin
// names, edits and tests. Moving every item onto a rule changes no expiry date; changing a rule in use never changes
// an approved record in place.
import { describe, it, expect } from 'vitest';
import { testApp } from './helpers/app.js';
import { seedDemo } from '../src/lib/demo.js';
import { computeExpiry, type CycleParams } from '../src/rules/engine.js';
import { previewExpiry } from '../src/lib/records.js';
import { linkRules } from '../src/lib/validityRules.js';

async function world() {
  const t = await testApp();
  await seedDemo(t.db, t.ctx.key);
  t.addUser('boss@x.ca', 'admin');
  const a = await t.login('boss@x.ca');
  const item = (n: string) => t.db.prepare('SELECT i.*, v.name AS rule_name FROM training_items i LEFT JOIN validity_rules v ON v.id = i.validity_rule_id WHERE i.name = ?').get(n) as any;
  return { t, a, item };
}
const rnd = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const isoAdd = (d: string, days: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + days); return x.toISOString().slice(0, 10); };

describe('moving items onto validity rules', () => {
  it('gives every item a rule that matches its months and strict flag', async () => {
    const { t, a, item } = await world();
    expect(t.db.prepare('SELECT COUNT(*) n FROM training_items WHERE validity_rule_id IS NULL').get()).toEqual({ n: 0 });
    expect(item('Medical certificate').rule_name).toBe('Medical (CAR 404.04)');
    expect(item('Passport').rule_name).toBe('Date printed on the document');
    expect(item('Harassment')).toMatchObject({ rule: 'recurrent', months: 36 });
    expect(item('Harassment').rule_name).toBe('36 months, to the end of the month');
    const rules = (await a.get('/api/validity-rules')).body as any[];
    expect(rules.filter((r) => r.fixed).map((r) => r.name)).toEqual(['Medical (CAR 404.04)', 'Date printed on the document', 'Does not expire (initial only)', 'Kept on file, no date', 'To be confirmed']);
    // One company rule for each (months, strict) in use, each with the window in Settings and the 24-month lapse.
    const pairs = t.db.prepare("SELECT DISTINCT months, strict FROM training_items WHERE rule = 'recurrent'").all() as any[];
    expect(rules.filter((r) => !r.fixed)).toHaveLength(pairs.length);
    for (const r of rules.filter((x) => !x.fixed)) expect(r).toMatchObject({ unit: 'months', windowDays: null, lapseMonths: 24, countsFrom: 'completion' });
    expect(rules.find((r) => r.name === '12 months, to the end of the month').sentence).toBe('12 months from completion, valid to the end of the month (expires on the 1st of month 13). Early renewal within 90 days (the window in Settings) keeps the anniversary. After 24 months lapsed, the initial course is needed.');
    expect(linkRules(t.db)).toBe(0);
    await t.close();
  });

  it('changes no expiry date: every approved record recomputes to what the item computed before', async () => {
    const { t } = await world();
    const recs = t.db.prepare(`SELECT r.*, i.rule, i.months, i.strict FROM records r JOIN training_items i ON i.id = r.item_id
      WHERE r.status = 'approved' AND i.rule = 'recurrent' AND r.completed_on IS NOT NULL AND r.override_reason IS NULL`).all() as any[];
    expect(recs.length).toBeGreaterThan(50);
    let same = 0;
    for (const r of recs) {
      const now = previewExpiry(t.db, t.ctx.key, { pilotId: r.pilot_id, itemId: r.item_id, completedOn: r.completed_on, replacesId: r.id });
      // The same input without the rule: the item's months and strict flag, as before this change.
      t.db.prepare('UPDATE training_items SET validity_rule_id = NULL WHERE id = ?').run(r.item_id);
      const before = previewExpiry(t.db, t.ctx.key, { pilotId: r.pilot_id, itemId: r.item_id, completedOn: r.completed_on, replacesId: r.id });
      linkRules(t.db);
      expect(now).toEqual(before);
      if (now.expiresOn === r.expires_on) same++;
    }
    // And the stored dates themselves (the demo data was made through the same engine).
    expect(same).toBe(recs.length);
    await t.close();
  });

  it('the engine gives the same dates and steps with a matching rule as with months and strict, for any dates', () => {
    const r = rnd(42);
    for (let k = 0; k < 4000; k++) {
      const months = 1 + Math.floor(r() * 60);
      const strict = r() < 0.3;
      const done = isoAdd('2018-01-01', Math.floor(r() * 3000));
      const prev = r() < 0.2 ? null : isoAdd(done, Math.floor(r() * 900) - 800);
      const settings = { renewalWindowDays: [0, 30, 90, 120][Math.floor(r() * 4)] };
      const pilot = { licenceType: 'CPL' as const, singlePilotPax: false };
      const params: CycleParams = { countsFrom: 'completion', n: months, unit: 'months', ends: strict ? 'same_day' : 'end_of_month', windowDays: null, lapseMonths: 24 };
      const a = computeExpiry({ item: { rule: 'recurrent', months, strict }, pilot, completedOn: done, previousExpiry: prev, settings });
      const b = computeExpiry({ item: { rule: 'recurrent', months: 999, strict: !strict, params }, pilot, completedOn: done, previousExpiry: prev, settings });
      expect(b).toEqual(a);
    }
  });
});

describe('company rules', () => {
  const body = { name: '2 years, to the day, no early renewal', n: 2, unit: 'years', ends: 'same_day', windowDays: 0, lapseMonths: 0 };
  it('are made, tested with the real engine, duplicated, and deleted only when unused', async () => {
    const { t, a } = await world();
    const made = (await a.post('/api/validity-rules', body)).body;
    expect(made).toMatchObject({ name: body.name, items: 0, records: 0, columns: { rule: 'recurrent', months: 24, strict: true } });
    expect(made.sentence).toBe('2 years from completion, to the day. Early renewal restarts the cycle.');
    expect((await a.post('/api/validity-rules', { ...body, name: body.name.toUpperCase() })).status).toBe(409);
    // Test a date: renewed 30 days early, the cycle restarts (no window); a long lapse needs nothing special.
    const test = (x: object) => a.post('/api/validity-rules/test', x).then((r) => r.body);
    expect(await test({ ruleId: made.id, completedOn: '2026-03-15', previousExpiry: '2026-04-14' })).toMatchObject({ expiresOn: '2028-03-15' });
    expect((await test({ ruleId: made.id, completedOn: '2026-03-15', previousExpiry: '2026-04-14' })).steps).toContain('This rule keeps no anniversary for early renewal, so the cycle restarts.');
    expect((await test({ ruleId: made.id, completedOn: '2026-03-15', previousExpiry: '2020-01-01' })).needsReview).toBeUndefined();
    // Unsaved: what the form shows while being edited.
    expect(await test({ rule: { ...body, n: 90, unit: 'days', ends: 'end_of_month', windowDays: 30 }, completedOn: '2026-03-15' })).toMatchObject({ expiresOn: '2026-07-01' });
    expect(await test({ rule: { ...body, n: 12, unit: 'months', ends: 'end_of_month', windowDays: 30, lapseMonths: 12 }, completedOn: '2026-03-15', previousExpiry: '2026-04-10' })).toMatchObject({ expiresOn: '2027-04-10' });
    expect(await test({ rule: { ...body, n: 12, unit: 'months', ends: 'end_of_month', windowDays: 30, lapseMonths: 12 }, completedOn: '2026-03-15', previousExpiry: '2025-03-01' })).toMatchObject({ needsReview: true });
    // Fixed rules through the same tester.
    const fixed = ((await a.get('/api/validity-rules')).body as any[]);
    expect(await test({ ruleId: fixed.find((r) => r.fixed === 'document').id, documentExpiry: '2030-01-02' })).toMatchObject({ expiresOn: '2030-01-02' });
    expect(await test({ ruleId: fixed.find((r) => r.fixed === 'medical').id, completedOn: '2026-03-15', dob: '1990-06-01' })).toMatchObject({ expiresOn: '2027-04-01' });
    expect((await a.put(`/api/validity-rules/${fixed[0].id}`, body)).status).toBe(409);
    expect((await a.del(`/api/validity-rules/${fixed[0].id}`)).status).toBe(409);
    const copy = (await a.post(`/api/validity-rules/${made.id}/duplicate`)).body;
    expect(copy).toMatchObject({ name: `${body.name} (copy)`, n: 2, unit: 'years', windowDays: 0 });
    const inUse = fixed.find((r) => r.name === '12 months, to the end of the month');
    const del = await a.del(`/api/validity-rules/${inUse.id}`);
    expect(del.status).toBe(409);
    expect(del.body.error).toMatch(/items use this rule/);
    expect((await a.del(`/api/validity-rules/${copy.id}`)).status).toBe(200);
    t.addUser('chief7@x.ca', 'chief_pilot');
    const c = await t.login('chief7@x.ca');
    expect((await c.post('/api/validity-rules', { ...body, name: 'x' })).status).toBe(403);
    await t.close();
  });

  it('an item takes a rule; screens that send only months and strict keep it', async () => {
    const { t, a, item } = await world();
    const made = (await a.post('/api/validity-rules', body)).body;
    const cur = ((await a.get('/api/training')).body as any[]).find((i) => i.name === 'Harassment');
    const send = { name: cur.name, sectionId: cur.section_id, rule: cur.rule, months: cur.months, strict: cur.strict, essential: cur.essential, personal: cur.personal, active: cur.active, manualRef: cur.manual_ref, notes: cur.notes, anyTags: cur.anyTags, allTags: cur.allTags, alternates: cur.alternates, suppliedBy: cur.suppliedBy };
    expect((await a.put(`/api/training/${cur.id}`, { ...send, ...made.columns, validityRuleId: made.id })).status).toBe(200);
    expect(item('Harassment')).toMatchObject({ rule_name: body.name, rule: 'recurrent', months: 24, strict: 1 });
    const listed = ((await a.get('/api/training')).body as any[]).find((i) => i.id === cur.id);
    expect(listed.ruleLabel).toBe(body.name);
    // The essential-certificates picker sends rule, months and strict as listed: the rule stays.
    await a.put(`/api/training/${cur.id}`, { ...send, rule: listed.rule, months: listed.months, strict: listed.strict, essential: !cur.essential });
    expect(item('Harassment').rule_name).toBe(body.name);
    // Months changed by a screen without rules: the item moves to the matching rule.
    await a.put(`/api/training/${cur.id}`, { ...send, months: 12, strict: false });
    expect(item('Harassment').rule_name).toBe('12 months, to the end of the month');
    await t.close();
  });

  it('changing a rule in use keeps approved dates; ticked, it queues the new dates for approval', async () => {
    const { t, a, item } = await world();
    const rules = (await a.get('/api/validity-rules')).body as any[];
    const r12 = rules.find((r) => r.name === '12 months, to the end of the month');
    expect(r12.items).toBeGreaterThan(0);
    const approved = () => t.db.prepare("SELECT r.id, r.expires_on FROM records r JOIN training_items i ON i.id = r.item_id WHERE i.validity_rule_id = ? AND r.status = 'approved' ORDER BY r.id").all(r12.id);
    const before = approved();
    const pending = () => (t.db.prepare("SELECT COUNT(*) n FROM records WHERE status = 'pending'").get() as any).n;
    const p0 = pending();
    const change = { name: '12 months to the day, Ops', n: 12, unit: 'months', ends: 'same_day', windowDays: null, lapseMonths: 24 };
    const res = await a.put(`/api/validity-rules/${r12.id}`, change);
    expect(res.body).toMatchObject({ name: '12 months to the day, Ops', queued: 0 });
    expect(approved()).toEqual(before);
    expect(pending()).toBe(p0);
    const some = (t.db.prepare('SELECT name FROM training_items WHERE validity_rule_id = ? LIMIT 1').get(r12.id) as any).name;
    expect(item(some)).toMatchObject({ months: 12, strict: 1 });
    // Ticked: corrections queued for a second person, never an in-place edit.
    const again = await a.put(`/api/validity-rules/${r12.id}`, { ...change, name: '12 months to the day, checked', recalc: true });
    expect(again.body.queued).toBeGreaterThan(0);
    expect(approved()).toEqual(before);
    expect(pending()).toBe(p0 + again.body.queued);
    const q = t.db.prepare("SELECT note, replaces_id FROM records WHERE status = 'pending' ORDER BY id DESC LIMIT 1").get() as any;
    expect(q.note).toMatch(/Recalculated after the validity rule/);
    expect(q.replaces_id).not.toBeNull();
    // Asked again, nothing is queued twice.
    expect((await a.put(`/api/validity-rules/${r12.id}`, { ...change, name: '12 months to the day, checked', recalc: true })).body.queued).toBe(0);
    const log = JSON.stringify((await a.get('/api/audit?limit=5')).body);
    expect(log).toMatch(/changed the validity rule/);
    expect(log).toMatch(/approved records keep their dates/);
    await t.close();
  });
});

describe('a record waiting for approval when the rules change', () => {
  it('is approved with the date the rules give now, and the approver is shown the new date first', async () => {
    const { pdfBytes } = await import('./helpers/app.js');
    const t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    const ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'], months: 12 });
    const p = t.addPilot('Pat One', ['BE20 Captain']), q = t.addPilot('Quinn Two', ['BE20 Captain']), r = t.addPilot('Remy Three', ['BE20 Captain']);
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) SELECT id, ?, 'active', 'x' FROM pilots").run(ppc);
    const admin = await t.login('admin@x.ca');
    const rule = (await admin.post('/api/validity-rules', { name: 'PPC cycle', n: 12, unit: 'months', ends: 'end_of_month' })).body.id;
    const section = (t.db.prepare("SELECT id FROM sections WHERE num = '15'").get() as any).id;
    expect((await admin.put(`/api/training/${ppc}`, { name: 'BE20 PPC', sectionId: section, rule: 'recurrent', months: 12, validityRuleId: rule, anyTags: [t.tagId('BE20 Captain')] })).status).toBe(200);
    const send = async (who: typeof p) => (await (await t.login(who.email)).upload('/api/my/submit', pdfBytes(), 'ppc.pdf', { itemId: String(ppc), completedOn: '2026-11-10' })).body.recordId as number;
    const pr = await send(p);
    expect((await admin.post(`/api/records/${pr}/decide`, { approve: true })).body.expiresOn).toBe('2027-12-01');
    const qr = await send(q), rr = await send(r); // waiting when the rule changes

    expect((await admin.put(`/api/validity-rules/${rule}`, { name: 'PPC cycle', n: 6, unit: 'months', ends: 'end_of_month', recalc: true })).body.queued).toBe(1);

    const queue = (await admin.get('/api/approvals')).body;
    expect(queue.find((x: any) => x.id === qr)).toMatchObject({ expires_on: '2027-12-01', expires_now: '2027-06-01' });
    const fix = queue.find((x: any) => x.pilot_id === p.pid); // Pat's queued correction already has the new date
    expect(fix.expires_on).toBe('2027-06-01');
    expect(fix.expires_now).toBeUndefined();

    const d = await admin.post(`/api/records/${qr}/decide`, { approve: true });
    expect(d.body).toMatchObject({ status: 'approved', expiresOn: '2027-06-01', expiryWorkedOutAgain: { from: '2027-12-01', to: '2027-06-01' } });
    const rec = t.db.prepare('SELECT expires_on, explanation FROM records WHERE id = ?').get(qr) as any;
    expect(rec.expires_on).toBe('2027-06-01');
    expect(rec.explanation).toMatch(/Worked out again when approved: the rules changed after it was sent \(it showed 2027-12-01\)/);
    const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'record.approved' AND entity_id = ?").get(String(qr)) as any;
    expect(JSON.parse(log.detail)).toMatchObject({ expiresOn: '2027-06-01', expiryWorkedOutAgain: { from: '2027-12-01', to: '2027-06-01' } });

    // Approving several at once does the same.
    expect((await admin.post('/api/records/approve-batch', { ids: [rr] })).body.approved).toBe(1);
    expect((t.db.prepare('SELECT expires_on FROM records WHERE id = ?').get(rr) as any).expires_on).toBe('2027-06-01');

    // Sending back changes nothing.
    const sr = await send(p);
    await admin.put(`/api/validity-rules/${rule}`, { name: 'PPC cycle', n: 24, unit: 'months', ends: 'end_of_month' });
    const before = (t.db.prepare('SELECT expires_on FROM records WHERE id = ?').get(sr) as any).expires_on;
    await admin.post(`/api/records/${sr}/decide`, { approve: false, note: 'Wrong file' });
    expect((t.db.prepare('SELECT expires_on, status FROM records WHERE id = ?').get(sr) as any)).toEqual({ expires_on: before, status: 'rejected' });
    await t.close();
  });
});
