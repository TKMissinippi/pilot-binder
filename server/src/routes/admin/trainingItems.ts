// Licences, certificates and training items, and the kinds they come in.
import { columnsFor, getRule, ruleForColumns, setItemRule } from '../../lib/validityRules.js';
import { listKinds } from '../../lib/itemKinds.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, changesBetween, realDate } from '../util.js';
import { itemTagIds } from '../../lib/assignment.js';
import { loadTagGraph, pilotEffectiveTags } from '../../lib/tags.js';
import { ruleLabel, loadCatalog, defaultSuppliedBy } from '../../lib/binder.js';
import { SECTION_ORDER, ITEM_ORDER } from '../../lib/sections.js';
import { resyncer } from './shared.js';

export async function trainingItemRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db } = ctx;
  const g = guard(ctx);
  const resync = resyncer(ctx);

  app.get('/training', async (req) => {
    g.allow(req, 'pilots.list');
    const items = db.prepare(`SELECT i.*, s.num AS section_num, s.name AS section_name, k.name AS kind_name, v.name AS validity_rule_name,
      (SELECT COUNT(*) FROM assignments a WHERE a.item_id = i.id AND a.status = 'active') AS assigned
      FROM training_items i JOIN sections s ON s.id = i.section_id LEFT JOIN item_kinds k ON k.id = i.kind_id LEFT JOIN validity_rules v ON v.id = i.validity_rule_id ORDER BY ${SECTION_ORDER()}, ${ITEM_ORDER()}`).all() as any[];
    const tags = itemTagIds(db);
    const cat = loadCatalog(db);
    return items.map((i) => ({
      ...i, strict: !!i.strict, essential: !!i.essential, personal: !!i.personal, active: !!i.active, ruleLabel: i.validity_rule_name ?? ruleLabel(i.rule, i.months, !!i.strict),
      suppliedBy: i.supplied_by ?? null, suppliedByAuto: cat.office.has(i.id) ? 'office' : defaultSuppliedBy({ personal: i.personal, rule: i.rule, sectionNum: i.section_num }),
      anyTags: tags.any(i.id), allTags: tags.all(i.id),
      alternates: (cat.alts.get(i.id) ?? []).map((r) => r.alt_item_id),
    }));
  });

  /** A training item as its form shows it, to record what an edit changed. */
  const itemAsSaved = (id: number): Record<string, unknown> => {
    const i = db.prepare('SELECT * FROM training_items WHERE id = ?').get(id) as any;
    const ids = (sql: string) => (db.prepare(sql).all(id) as { t: number }[]).map((r) => r.t);
    return {
      name: i.name, sectionId: i.section_id, rule: i.rule, months: i.months, strict: !!i.strict, essential: !!i.essential, personal: !!i.personal,
      manualRef: i.manual_ref, notes: i.notes, active: !!i.active, kindId: i.kind_id, description: i.description, validityRuleId: i.validity_rule_id,
      requiredFrom: i.required_from, suppliedBy: i.supplied_by,
      anyTags: ids('SELECT tag_id t FROM item_any_tags WHERE item_id = ?'), allTags: ids('SELECT tag_id t FROM item_all_tags WHERE item_id = ?'),
      alternates: ids('SELECT alt_item_id t FROM item_alternates WHERE item_id = ?'),
    };
  };
  const ItemBody = z.object({
    name: z.string().trim().min(1, 'Give the item a name.').max(160), sectionId: z.number().int(), rule: z.enum(['recurrent', 'medical', 'document', 'initial', 'evidence', 'confirm']),
    months: z.number().int().min(1).max(240).nullable().optional(), strict: z.boolean().default(false), essential: z.boolean().default(true), personal: z.boolean().default(false),
    manualRef: z.string().max(200).nullable().optional(), notes: z.string().max(2000).nullable().optional(), active: z.boolean().default(true),
    // What kind of thing it is (Licence or permit, Medical...), and what it is and what to send, shown to pilots and approvers.
    kindId: z.number().int().nullable().optional(), description: z.string().max(600).nullable().optional(),
    // How long it lasts (Validity rules). Without it, the rule matching rule, months and strict is used.
    validityRuleId: z.number().int().optional(),
    // "New from": pilots who have not done it are not made Not ready by it before this date.
    requiredFrom: realDate().nullable().optional(),
    // Who files it: null works it out from the item (lib/binder.ts defaultSuppliedBy).
    suppliedBy: z.enum(['pilot', 'office']).nullable().optional(),
    anyTags: z.array(z.number().int()).default([]), allTags: z.array(z.number().int()).default([]), alternates: z.array(z.number().int()).default([]),
  }).refine((b) => b.rule !== 'recurrent' || !!b.months, { message: 'A recurrent item needs a number of months', path: ['months'] });

  function saveItem(id: number | null, b: z.infer<typeof ItemBody>) {
    if (db.prepare('SELECT 1 FROM training_items WHERE name = ? AND id IS NOT ?').get(b.name, id)) throw new HttpError(409, 'An item with that name exists.');
    if (!db.prepare('SELECT 1 FROM sections WHERE id = ?').get(b.sectionId)) throw new HttpError(400, 'No such section');
    if (b.kindId != null && !db.prepare('SELECT 1 FROM item_kinds WHERE id = ?').get(b.kindId)) throw new HttpError(400, 'No such kind');
    if (b.validityRuleId != null && !getRule(db, b.validityRuleId)) throw new HttpError(400, 'No such validity rule');
    const linked = id == null ? null : (db.prepare('SELECT v.* FROM training_items i JOIN validity_rules v ON v.id = i.validity_rule_id WHERE i.id = ?').get(id) as any);
    return db.transaction(() => {
      if (id == null) {
        id = Number(db.prepare('INSERT INTO training_items (name, section_id, rule, months, strict, essential, personal, manual_ref, notes, active, supplied_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .run(b.name, b.sectionId, b.rule, b.months ?? null, +b.strict, +b.essential, +b.personal, b.manualRef ?? null, b.notes ?? null, +b.active, b.suppliedBy ?? null).lastInsertRowid);
      } else {
        // Moved to another section: it has no place there yet, so it goes after the placed items (Binder layout).
        db.prepare('UPDATE training_items SET sort = NULL WHERE id = ? AND section_id <> ?').run(id, b.sectionId);
        db.prepare('UPDATE training_items SET name=?, section_id=?, rule=?, months=?, strict=?, essential=?, personal=?, manual_ref=?, notes=?, active=? WHERE id=?')
          .run(b.name, b.sectionId, b.rule, b.months ?? null, +b.strict, +b.essential, +b.personal, b.manualRef ?? null, b.notes ?? null, +b.active, id);
        // Who files it is only changed when sent: the recover screen (lib/recover.ts) does not send it.
        if (b.suppliedBy !== undefined) db.prepare('UPDATE training_items SET supplied_by = ? WHERE id = ?').run(b.suppliedBy, id);
        for (const t of ['item_any_tags', 'item_all_tags', 'item_alternates']) db.prepare(`DELETE FROM ${t} WHERE item_id = ?`).run(id);
      }
      // Kind and description are only changed when sent, so older callers (the essential-certificates picker) keep them.
      if (b.kindId !== undefined) db.prepare('UPDATE training_items SET kind_id = ? WHERE id = ?').run(b.kindId, id);
      if (b.description !== undefined) db.prepare('UPDATE training_items SET description = ? WHERE id = ?').run(b.description?.trim() || null, id);
      // The validity rule: the one chosen; else the item keeps its rule while rule, months and strict still say the
      // same (the essential-certificates picker and the recover screen send those); else the rule that matches them.
      if (b.requiredFrom !== undefined) db.prepare('UPDATE training_items SET required_from = ? WHERE id = ?').run(b.requiredFrom, id);
      if (b.validityRuleId != null) setItemRule(db, id!, b.validityRuleId);
      else {
        const c = linked ? columnsFor({ fixed: linked.fixed, n: linked.n, unit: linked.unit, ends: linked.ends }) : null;
        if (c && c.rule === b.rule && (c.rule !== 'recurrent' || (c.months === (b.months ?? null) && c.strict === b.strict))) setItemRule(db, id!, linked.id);
        else { const r = ruleForColumns(db, { rule: b.rule, months: b.months ?? null, strict: b.strict }); if (r) setItemRule(db, id!, r); else db.prepare('UPDATE training_items SET validity_rule_id = NULL WHERE id = ?').run(id); }
      }
      // An item can't be its own alternate. Only alternates are item ids: a tag whose id happens to equal the item's
      // is kept (it was dropped, so saving an item could take its tag away without a word).
      const ins = (t: string, col: string, vals: number[]) => { const s = db.prepare(`INSERT OR IGNORE INTO ${t} (item_id, ${col}) VALUES (?, ?)`); for (const v of vals) if (t !== 'item_alternates' || v !== id) s.run(id, v); };
      ins('item_any_tags', 'tag_id', b.anyTags); ins('item_all_tags', 'tag_id', b.allTags); ins('item_alternates', 'alt_item_id', b.alternates);
      const changes = resync(`Training item "${b.name}" ${id == null ? 'created' : 'changed'}`);
      return { id: id!, pilotsChanged: changes.size };
    })();
  }
  app.post('/training', async (req) => {
    g.allow(req, 'training.manage');
    const b = ItemBody.parse(req.body);
    const r = saveItem(null, b);
    g.log(req, 'training.created', 'training_item', r.id, b);
    return r;
  });
  app.put('/training/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    if (!db.prepare('SELECT 1 FROM training_items WHERE id = ?').get(id)) throw new HttpError(404, 'No such item');
    const b = ItemBody.parse(req.body);
    const before = itemAsSaved(id);
    const r = saveItem(id, b);
    g.log(req, 'training.updated', 'training_item', id, { ...b, changes: changesBetween(before, itemAsSaved(id)) });
    return r;
  });
  // Kinds of item (Licence or permit, Medical...): admins can add their own and change the defaults a kind fills in.
  app.get('/item-kinds', async (req) => { g.allow(req, 'pilots.list'); return listKinds(db); });
  const KindBody = z.object({
    name: z.string().trim().min(1).max(80), personal: z.boolean().nullable().default(null), suppliedBy: z.enum(['pilot', 'office']).nullable().optional(),
    rule: z.enum(['recurrent', 'medical', 'document', 'initial', 'evidence', 'confirm']).nullable().default(null), months: z.number().int().min(1).max(240).nullable().default(null),
  });
  app.post('/item-kinds', async (req) => {
    g.allow(req, 'training.manage');
    const b = KindBody.parse(req.body);
    if (db.prepare('SELECT 1 FROM item_kinds WHERE lower(name) = lower(?)').get(b.name)) throw new HttpError(409, 'A kind with that name exists.');
    const id = Number(db.prepare('INSERT INTO item_kinds (name, sort, personal, supplied_by, rule, months) VALUES (?, 80, ?, ?, ?, ?)')
      .run(b.name, b.personal == null ? null : +b.personal, b.suppliedBy, b.rule, b.rule === 'recurrent' ? b.months : null).lastInsertRowid);
    g.log(req, 'item_kind.created', 'item_kind', id, b);
    return listKinds(db).find((k) => k.id === id);
  });
  app.put('/item-kinds/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const before = listKinds(db).find((k) => k.id === id);
    if (!before) throw new HttpError(404, 'No such kind');
    const b = KindBody.parse(req.body);
    if (db.prepare('SELECT 1 FROM item_kinds WHERE lower(name) = lower(?) AND id != ?').get(b.name, id)) throw new HttpError(409, 'A kind with that name exists.');
    db.prepare('UPDATE item_kinds SET name = ?, personal = ?, supplied_by = ?, rule = ?, months = ? WHERE id = ?')
      .run(b.name, b.personal == null ? null : +b.personal, b.suppliedBy, b.rule, b.rule === 'recurrent' ? b.months : null, id);
    g.log(req, 'item_kind.updated', 'item_kind', id, { before, after: b });
    return listKinds(db).find((k) => k.id === id);
  });
  // A kind with items is never deleted: rename it, or move its items to another kind first.
  app.delete('/item-kinds/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const k = listKinds(db).find((x) => x.id === id);
    if (!k) throw new HttpError(404, 'No such kind');
    if (k.key) throw new HttpError(409, `"${k.name}" is built in. Rename it instead.`);
    if (k.items) throw new HttpError(409, `${k.items} ${k.items === 1 ? 'item is' : 'items are'} this kind. Move them to another kind first.`);
    db.prepare('DELETE FROM item_kinds WHERE id = ?').run(id);
    g.log(req, 'item_kind.deleted', 'item_kind', id, k);
    return { ok: true };
  });

  // Who would get / lose an item with these tags, before saving.
  app.post('/training/preview', async (req) => {
    g.allow(req, 'training.manage');
    const b = z.object({ itemId: z.number().int().nullable(), anyTags: z.array(z.number().int()), allTags: z.array(z.number().int()) }).parse(req.body);
    const pilots = db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all() as { id: number; name: string }[];
    const graph = loadTagGraph(db);
    const has = db.prepare("SELECT 1 FROM assignments WHERE pilot_id = ? AND item_id = ? AND status = 'active'");
    const gain: string[] = [], lose: string[] = [], keep: string[] = [];
    for (const p of pilots) {
      const t = pilotEffectiveTags(db, p.id, graph);
      const need = b.anyTags.length + b.allTags.length > 0 && (b.anyTags.length === 0 || b.anyTags.some((x) => t.has(x))) && b.allTags.every((x) => t.has(x));
      const now = b.itemId != null && !!has.get(p.id, b.itemId);
      (need && !now ? gain : !need && now ? lose : need ? keep : []).push(p.name);
    }
    return { gain, lose, keep: keep.length };
  });
}
