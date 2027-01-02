// Binder sections, tags, and what each tag requires.
import type { FastifyInstance } from 'fastify';
import { auditSentence, type AuditRow } from '../../lib/auditText.js';
import { z } from 'zod';
import { guard, idParam, HttpError, changesBetween } from '../util.js';
import { previewSync } from '../../lib/assignment.js';
import { loadTagGraph, pilotEffectiveTags, wouldCycle, fleetOfCombined, singlePilotTags } from '../../lib/tags.js';
import { recalcMedicals } from '../../lib/records.js';
import { requirementsView, reviewChanges, saveChanges, RequirementsError } from '../../lib/requirements.js';
import { FLEETS, SECTION_ORDER } from '../../lib/sections.js';
import { resyncer } from './shared.js';

const Fleet = z.enum(FLEETS).nullable().optional();

export async function tagRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);
  const resync = resyncer(ctx);

  // ---------- Sections, tags, training descriptors ----------
  app.get('/sections', async (req) => { g.allow(req, 'pilots.list'); return db.prepare(`SELECT * FROM sections s ORDER BY ${SECTION_ORDER()}`).all(); });

  app.get('/tags', async (req) => {
    g.allow(req, 'pilots.list');
    const graph = loadTagGraph(db);
    const pilots = db.prepare("SELECT id FROM pilots WHERE status = 'active'").all() as { id: number }[];
    const counts = new Map<number, number>();
    for (const p of pilots) for (const t of pilotEffectiveTags(db, p.id, graph)) counts.set(t, (counts.get(t) ?? 0) + 1);
    const items = db.prepare('SELECT tag_id, COUNT(*) n FROM (SELECT tag_id FROM item_any_tags UNION ALL SELECT tag_id FROM item_all_tags) GROUP BY tag_id').all() as { tag_id: number; n: number }[];
    const itemCount = new Map(items.map((r) => [r.tag_id, r.n]));
    return [...graph.tags.values()].sort((x, y) => (x.category ?? 'z').localeCompare(y.category ?? 'z') || x.name.localeCompare(y.name)).map((t) => ({
      ...t, components: graph.comps.get(t.id) ?? [], pilots: counts.get(t.id) ?? 0, items: itemCount.get(t.id) ?? 0,
      directly: (db.prepare("SELECT COUNT(*) n FROM pilot_tags pt JOIN pilots p ON p.id = pt.pilot_id WHERE pt.tag_id = ? AND p.status = 'active'").get(t.id) as { n: number }).n,
    }));
  });
  const TagBody = z.object({
    name: z.string().trim().min(1, 'Give the tag a name.').max(60), kind: z.enum(['independent', 'combined']).default('independent'),
    category: z.string().max(40).nullable().optional(), color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(), fleet: Fleet, singlePilotPax: z.boolean().optional(),
    components: z.array(z.number().int()).max(10).default([]),
  });
  function saveComponents(id: number, kind: string, components: number[]) {
    db.prepare('DELETE FROM tag_components WHERE tag_id = ?').run(id);
    if (kind !== 'combined') return;
    if (components.length < 2) throw new HttpError(400, 'A combined tag needs at least two tags to combine.');
    const graph = loadTagGraph(db);
    if (components.some((c) => !graph.tags.has(c))) throw new HttpError(400, 'Unknown tag in the combination.');
    if (wouldCycle(graph, id, components)) throw new HttpError(400, 'That combination would loop back on itself.');
    for (const c of new Set(components)) db.prepare('INSERT INTO tag_components (tag_id, component_id) VALUES (?, ?)').run(id, c);
    // A combined tag takes its fleet from its parts (e.g. BE20 + Captain -> BE20) unless one was set.
    const fleets = new Set(components.map((c) => fleetOfCombined(loadTagGraph(db), c)).filter(Boolean));
    if (fleets.size === 1) db.prepare('UPDATE tags SET fleet = COALESCE(fleet, ?) WHERE id = ?').run([...fleets][0], id);
  }
  // Tag changes ask for confirmation first (?confirm=1) and say which pilots' training would change.
  function tagImpact(apply: () => void) {
    const before = new Map((db.prepare("SELECT id FROM pilots WHERE status = 'active'").all() as { id: number }[]).map((p) => [p.id, null]));
    let changes = new Map<number, unknown[]>();
    const sp = 'tag_preview';
    db.exec(`SAVEPOINT ${sp}`);
    try { apply(); changes = new Map([...before.keys()].map((id) => [id, previewSync(db, id)]).filter(([, c]) => (c as unknown[]).length) as [number, unknown[]][]); }
    finally { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); }
    const names = db.prepare('SELECT name FROM pilots WHERE id = ?');
    return [...changes].map(([id, c]) => ({ pilot: (names.get(id) as { name: string }).name, changes: c }));
  }
  app.post('/tags', async (req) => {
    g.allow(req, 'tags.manage');
    const b = TagBody.parse(req.body);
    if (db.prepare('SELECT 1 FROM tags WHERE name = ?').get(b.name)) throw new HttpError(409, 'That tag already exists.');
    const r = db.transaction(() => {
      const id = Number(db.prepare('INSERT INTO tags (name, kind, category, color, fleet, single_pilot_pax) VALUES (?,?,?,?,?,?)').run(b.name, b.kind, b.category ?? null, b.color ?? null, b.fleet ?? null, b.singlePilotPax ? 1 : 0).lastInsertRowid);
      saveComponents(id, b.kind, b.components);
      return { id, pilotsChanged: resync(`Tag "${b.name}" created`).size };
    })();
    g.log(req, 'tag.created', 'tag', r.id, b);
    return r;
  });
  app.patch('/tags/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    // Its own schema: no defaults, so a field left out stays as it is.
    const b = z.object({
      name: z.string().trim().min(1, 'Give the tag a name.').max(60).optional(), kind: z.enum(['independent', 'combined']).optional(), category: z.string().max(40).nullable().optional(),
      color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(), fleet: Fleet, components: z.array(z.number().int()).max(10).optional(),
      singlePilotPax: z.boolean().optional(),
    }).strict().parse(req.body);
    const t = db.prepare('SELECT * FROM tags WHERE id = ?').get(id) as any;
    if (!t) throw new HttpError(404, 'No such tag');
    if (b.name !== undefined && db.prepare('SELECT 1 FROM tags WHERE name = ? AND id <> ?').get(b.name, id)) throw new HttpError(409, 'That tag already exists.');
    const compsBefore = [...(loadTagGraph(db).comps.get(id) ?? [])];
    const kind = b.kind ?? t.kind;
    if (kind === 'independent' && t.kind === 'combined' && db.prepare('SELECT 1 FROM tag_components WHERE tag_id = ?').get(id) && b.components === undefined) b.components = [];
    const apply = () => {
      db.prepare('UPDATE tags SET name = ?, kind = ?, category = ?, color = ?, fleet = ? WHERE id = ?').run(b.name ?? t.name, kind, b.category === undefined ? t.category : b.category, b.color === undefined ? t.color : b.color, b.fleet === undefined ? t.fleet : b.fleet, id);
      if (b.components !== undefined || b.kind !== undefined) saveComponents(id, kind, b.components ?? (loadTagGraph(db).comps.get(id) ?? []));
      if (b.singlePilotPax !== undefined) db.prepare('UPDATE tags SET single_pilot_pax = ? WHERE id = ?').run(b.singlePilotPax ? 1 : 0, id);
    };
    if ((req.query as any).preview === '1') return { impact: tagImpact(apply) };
    const holders = (db.prepare("SELECT id FROM pilots WHERE status = 'active'").all() as { id: number }[]).map((p) => p.id);
    const spp = (pid: number) => singlePilotTags(db, pid).length > 0;
    let recalculated = 0;
    const r = db.transaction(() => {
      const before = new Map(holders.map((pid) => [pid, spp(pid)]));
      apply();
      const n = resync(`Tag "${t.name}" changed`).size;
      // Medicals follow when the single-pilot flag (or which pilots hold the tag) changes.
      for (const pid of holders) if (spp(pid) !== before.get(pid)) recalculated += recalcMedicals(db, key, pid, `single-pilot flying (tag "${t.name}")`, req.actor!.id);
      return n;
    })();
    const now = db.prepare('SELECT * FROM tags WHERE id = ?').get(id) as any;
    const asSaved = (x: any, comps: number[]) => ({ name: x.name, kind: x.kind, category: x.category, color: x.color, fleet: x.fleet, singlePilotPax: !!x.single_pilot_pax, components: comps });
    g.log(req, 'tag.updated', 'tag', id, { ...b, recalculatedMedicals: recalculated, changes: changesBetween(asSaved(t, compsBefore), asSaved(now, loadTagGraph(db).comps.get(id) ?? [])) });
    return { ok: true, pilotsChanged: r, recalculated };
  });
  // Deleting shows its impact first (?confirm=1 to go ahead). Assignments it drove are archived, not lost.
  app.delete('/tags/:id', async (req) => {
    g.allow(req, 'tags.manage');
    const id = idParam(req);
    const t = db.prepare('SELECT name FROM tags WHERE id = ?').get(id) as { name: string } | undefined;
    if (!t) throw new HttpError(404, 'No such tag');
    const usedIn = (db.prepare('SELECT t.name FROM tag_components c JOIN tags t ON t.id = c.tag_id WHERE c.component_id = ?').all(id) as { name: string }[]).map((r) => r.name);
    if (usedIn.length) throw new HttpError(400, `"${t.name}" is part of ${usedIn.join(', ')}. Change or delete ${usedIn.length > 1 ? 'those' : 'that'} first.`);
    const pilots = (db.prepare('SELECT COUNT(*) n FROM pilot_tags WHERE tag_id = ?').get(id) as { n: number }).n;
    const items = (db.prepare('SELECT COUNT(*) n FROM item_any_tags WHERE tag_id = ?').get(id) as { n: number }).n + (db.prepare('SELECT COUNT(*) n FROM item_all_tags WHERE tag_id = ?').get(id) as { n: number }).n;
    if ((req.query as any).confirm !== '1') return { needsConfirm: true, pilots, items, impact: tagImpact(() => db.prepare('DELETE FROM tags WHERE id = ?').run(id)) };
    const changes = db.transaction(() => {
      db.prepare('DELETE FROM tags WHERE id = ?').run(id);
      return resync(`Tag "${t.name}" deleted`);
    })();
    g.log(req, 'tag.deleted', 'tag', id, { name: t.name, pilots, items, pilotsChanged: changes.size });
    return { ok: true, pilotsChanged: changes.size };
  });

  // ---------- What each tag requires (lib/requirements.ts) ----------
  const Changes = z.array(z.object({ itemId: z.number().int(), any: z.array(z.number().int()).max(50), all: z.array(z.number().int()).max(10) })).min(1).max(500);
  const reqErr = <T>(f: () => T): T => { try { return f(); } catch (e) { if (e instanceof RequirementsError) throw new HttpError(e.status, e.message); throw e; } };
  // Read by chief pilots too; saving is admin only.
  app.get('/tags/requirements', async (req) => { g.allow(req, 'pilots.list'); return requirementsView(db); });
  app.post('/tags/requirements/review', async (req) => {
    g.allow(req, 'training.manage');
    const b = z.object({ changes: Changes }).parse(req.body);
    return reqErr(() => reviewChanges(db, b.changes));
  });
  app.put('/tags/requirements', async (req) => {
    g.allow(req, 'training.manage');
    const b = z.object({ changes: Changes, expect: z.string().min(8).max(64), scope: z.string().max(80).nullable().optional(), undoOf: z.number().int().optional() }).parse(req.body);
    const r = reqErr(() => saveChanges(db, b.changes, b.expect, b.scope ?? null));
    g.log(req, 'tag.requirements_changed', undefined, undefined, {
      scope: b.scope ?? null, undoOf: b.undoOf ?? null, reason: r.reason, pilotsChanged: r.pilotsChanged, archived: r.archived, autoSync: r.review.autoSync,
      items: r.review.items.map((i) => ({ itemId: i.itemId, name: i.name, before: { any: i.before.any, all: i.before.all }, after: { any: i.after.any, all: i.after.all } })),
    });
    return { ok: true, pilotsChanged: r.pilotsChanged, archived: r.archived, autoSync: r.review.autoSync, reason: r.reason };
  });
  // The last ten requirement changes, each with what Undo would send (the reverse, reviewed like any change).
  app.get('/tags/requirements/history', async (req) => {
    g.allow(req, 'pilots.list');
    const rows = db.prepare("SELECT * FROM audit_log WHERE action = 'tag.requirements_changed' ORDER BY id DESC LIMIT 10").all() as AuditRow[];
    return rows.map((r) => {
      const d = JSON.parse(r.detail ?? '{}');
      return { id: r.id, at: r.at, text: auditSentence(db, r), undo: (d.items ?? []).map((i: any) => ({ itemId: i.itemId, any: i.before.any, all: i.before.all })), undoOf: d.undoOf ?? null };
    });
  });
}
