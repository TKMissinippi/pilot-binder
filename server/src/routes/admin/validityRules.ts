// Validity rules: how long each item lasts.
import { computeExpiry, RuleError, type RuleKind } from '../../rules/engine.js';
import { recalcRule } from '../../lib/records.js';
import { getRule, listRules, paramsOf, syncItemsOfRule } from '../../lib/validityRules.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, realDate } from '../util.js';
import { getSettings } from '../../lib/settings.js';

export async function validityRuleRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);

  // ---------- Validity rules: how long each item lasts ----------
  const window = () => getSettings(db).renewalWindowDays;
  app.get('/validity-rules', async (req) => { g.allow(req, 'pilots.list'); return listRules(db, window()); });
  const RuleBody = z.object({
    name: z.string().trim().min(1).max(80), countsFrom: z.enum(['completion', 'issue']).default('completion'),
    n: z.number().int().min(1).max(3650), unit: z.enum(['months', 'years', 'days']), ends: z.enum(['end_of_month', 'same_day']),
    windowDays: z.number().int().min(0).max(365).nullable().default(null), lapseMonths: z.number().int().min(0).max(240).default(24),
  }).refine((b) => (b.unit === 'months' ? b.n <= 240 : b.unit === 'years' ? b.n <= 20 : true), { message: 'That cycle is too long', path: ['n'] });
  const ruleRow = (id: number) => listRules(db, window()).find((r) => r.id === id)!;
  const nameTaken = (name: string, id = 0) => !!db.prepare('SELECT 1 FROM validity_rules WHERE lower(name) = lower(?) AND id != ?').get(name, id);
  app.post('/validity-rules', async (req) => {
    g.allow(req, 'training.manage');
    const b = RuleBody.parse(req.body);
    if (nameTaken(b.name)) throw new HttpError(409, 'A rule with that name exists.');
    const id = Number(db.prepare('INSERT INTO validity_rules (name, counts_from, n, unit, ends, window_days, lapse_months, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(b.name, b.countsFrom, b.n, b.unit, b.ends, b.windowDays, b.lapseMonths, new Date().toISOString()).lastInsertRowid);
    g.log(req, 'validity_rule.created', 'validity_rule', id, b);
    return ruleRow(id);
  });
  app.post('/validity-rules/:id/duplicate', async (req) => {
    g.allow(req, 'training.manage');
    const r = getRule(db, idParam(req));
    if (!r || r.fixed) throw new HttpError(r ? 409 : 404, r ? 'Fixed rules are not copied. Make a company rule instead.' : 'No such rule');
    let name = `${r.name} (copy)`;
    for (let k = 2; nameTaken(name); k++) name = `${r.name} (copy ${k})`;
    const id = Number(db.prepare('INSERT INTO validity_rules (name, counts_from, n, unit, ends, window_days, lapse_months, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(name, r.countsFrom, r.n, r.unit, r.ends, r.windowDays, r.lapseMonths, new Date().toISOString()).lastInsertRowid);
    g.log(req, 'validity_rule.created', 'validity_rule', id, { copyOf: r.id, name });
    return ruleRow(id);
  });
  // Changing a rule in use: approved records keep their dates; new records use the new rule. With recalc ticked,
  // each current record that would now get a different date is queued as a correction for someone to approve.
  app.put('/validity-rules/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const before = listRules(db, window()).find((r) => r.id === id);
    if (!before) throw new HttpError(404, 'No such rule');
    if (before.fixed) throw new HttpError(409, `"${before.name}" is fixed and can't be changed.`);
    const b = RuleBody.parse(req.body);
    const recalc = z.object({ recalc: z.boolean().default(false) }).parse(req.body ?? {}).recalc;
    if (nameTaken(b.name, id)) throw new HttpError(409, 'A rule with that name exists.');
    const out = db.transaction(() => {
      db.prepare('UPDATE validity_rules SET name=?, counts_from=?, n=?, unit=?, ends=?, window_days=?, lapse_months=?, updated_at=? WHERE id=?')
        .run(b.name, b.countsFrom, b.n, b.unit, b.ends, b.windowDays, b.lapseMonths, new Date().toISOString(), id);
      syncItemsOfRule(db, id);
      return { queued: recalc ? recalcRule(db, key, id, `the validity rule "${b.name}" changed`, req.actor!.id) : 0 };
    })();
    g.log(req, 'validity_rule.updated', 'validity_rule', id, { before, after: b, items: before.items, records: before.records, queued: out.queued });
    return { ...ruleRow(id), queued: out.queued };
  });
  app.delete('/validity-rules/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const r = listRules(db, window()).find((x) => x.id === id);
    if (!r) throw new HttpError(404, 'No such rule');
    if (r.fixed) throw new HttpError(409, `"${r.name}" is fixed and can't be deleted.`);
    if (r.items) throw new HttpError(409, `${r.items} ${r.items === 1 ? 'item uses' : 'items use'} this rule. Duplicate it, point the items at the copy, then delete.`);
    db.prepare('DELETE FROM validity_rules WHERE id = ?').run(id);
    g.log(req, 'validity_rule.deleted', 'validity_rule', id, r);
    return { ok: true };
  });
  // Test a date: the real engine, with the rule as saved or as being edited.
  app.post('/validity-rules/test', async (req) => {
    g.allow(req, 'pilots.list');
    const b = z.object({
      ruleId: z.number().int().optional(), rule: RuleBody.optional(),
      completedOn: realDate().nullable().optional(), previousExpiry: realDate().nullable().optional(),
      documentExpiry: realDate().nullable().optional(),
      dob: realDate().nullable().optional(), licenceType: z.enum(['ATPL', 'CPL', 'MPL', 'PPL']).default('CPL'), singlePilotPax: z.boolean().default(false),
    }).parse(req.body);
    const saved = b.ruleId != null ? getRule(db, b.ruleId) : null;
    if (b.ruleId != null && !saved) throw new HttpError(404, 'No such rule');
    const r = b.rule ? { fixed: null, ...b.rule } : saved;
    if (!r) throw new HttpError(400, 'Give a rule');
    const item = r.fixed ? { rule: r.fixed as RuleKind } : { rule: 'recurrent' as RuleKind, params: paramsOf(r as any) };
    try {
      return computeExpiry({ item, pilot: { dob: b.dob ?? null, licenceType: b.licenceType, singlePilotPax: b.singlePilotPax }, completedOn: b.completedOn ?? null,
        previousExpiry: b.previousExpiry ?? null, documentExpiry: b.documentExpiry ?? null, settings: { renewalWindowDays: window() } });
    } catch (e) {
      if (e instanceof RuleError) throw new HttpError(400, e.message);
      throw e;
    }
  });
}
