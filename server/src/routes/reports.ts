// Reports page: the 30/60/90-day expiry report and the item check. Same access as the dashboard; a training
// captain sees only their fleet's pilots and items, never medicals or passports (as on the dashboard).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard } from './util.js';
import { today } from '../rules/dates.js';
import { hatFor, type Actor } from '../security/permissions.js';
import { expiryReport, itemCheck, type Sees } from '../lib/reports.js';
import { SECTION_ORDER, ITEM_ORDER } from '../lib/sections.js';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** "1,2,3" (or repeated) to a list; empty means all. */
const list = <T extends z.ZodTypeAny>(item: T) => z.preprocess((v) => (v == null || v === '' ? [] : (Array.isArray(v) ? v : String(v).split(',')).filter((x) => x !== '')), z.array(item).max(500));

export async function reportRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db } = ctx;
  const g = guard(ctx);

  const pilotsFor = (a: Actor) => (db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all() as { id: number; name: string }[])
    .filter((p) => ctx.policy.can(a, 'pilot.view', { pilotId: p.id }));
  /** Pilots asked for, kept to those this person may see. */
  const chosen = (a: Actor, ids: number[]) => { const all = pilotsFor(a); return ids.length ? all.filter((p) => ids.includes(p.id)) : all; };
  const seesFor = (a: Actor) => {
    const captainItems = a.role === 'training_captain' ? ctx.policy.captainItems(a) : null;
    return (pilotId: number): Sees => (captainItems && hatFor(a, pilotId) === 'training_captain' ? captainItems : null);
  };

  // What the report screens offer: the sections, the items in them and the pilots this person may see.
  app.get('/reports/options', async (req) => {
    const a = g.allow(req, 'dashboard.view');
    const captainItems = a.role === 'training_captain' ? ctx.policy.captainItems(a) : null;
    const sections = db.prepare(`SELECT s.num, s.name FROM sections s ORDER BY ${SECTION_ORDER()}`).all() as { num: string; name: string }[];
    const items = (db.prepare(`SELECT i.id, i.name, s.num AS sectionNum, i.personal FROM training_items i JOIN sections s ON s.id = i.section_id
      WHERE i.active = 1 OR EXISTS (SELECT 1 FROM assignments a WHERE a.item_id = i.id AND a.status = 'active')
      ORDER BY ${SECTION_ORDER()}, ${ITEM_ORDER()}`).all() as { id: number; name: string; sectionNum: string; personal: number }[])
      .filter((i) => !captainItems || (!i.personal && captainItems(i.id)))
      .map(({ personal: _p, ...i }) => i);
    return { sections, items, pilots: pilotsFor(a) };
  });

  app.get('/reports/expiry', async (req) => {
    const a = g.allow(req, 'dashboard.view');
    const q = z.object({
      days: z.coerce.number().int().min(1).max(400).default(90), on: DATE.optional(),
      sections: list(z.string().regex(/^\d{1,3}$/)), pilots: list(z.coerce.number().int().positive()),
      expired: z.enum(['0', '1']).default('1'), missing: z.enum(['0', '1']).default('0'),
    }).parse(req.query);
    return expiryReport(db, chosen(a, q.pilots), { on: q.on ?? today(), days: q.days, sections: q.sections, expired: q.expired === '1', missing: q.missing === '1', sees: seesFor(a) });
  });

  app.get('/reports/items', async (req) => {
    const a = g.allow(req, 'dashboard.view');
    const q = z.object({
      items: list(z.coerce.number().int().positive()).refine((x) => x.length > 0, 'Choose at least one item.'),
      pilots: list(z.coerce.number().int().positive()), on: DATE.optional(), everyone: z.enum(['0', '1']).default('0'),
    }).parse(req.query);
    const captainItems = a.role === 'training_captain' ? ctx.policy.captainItems(a) : null;
    // A training captain can't ask about an item they may not see, even by its number.
    const personal = new Set((db.prepare('SELECT id FROM training_items WHERE personal = 1').all() as { id: number }[]).map((r) => r.id));
    const itemIds = q.items.filter((id) => !captainItems || (!personal.has(id) && captainItems(id)));
    return itemCheck(db, chosen(a, q.pilots), { on: q.on ?? today(), itemIds, everyone: q.everyone === '1', sees: seesFor(a) });
  });
}
