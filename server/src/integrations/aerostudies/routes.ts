// The admin Integrations page's API for AeroStudies (admins only, through settings.manage). The browser only ever
// sees what is listed here: never the API Access ID, the client secret or a token.
import { offthread } from '../../lib/offthread.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { guard, HttpError, realDate } from '../../routes/util.js';
import { nowIso } from '../../db/db.js';
import { ensureLmsSchema } from './schema.js';
import { httpAdapter, loadAeroConfig, AeroError, type AeroAdapter } from './adapter.js';
import { accessFor, currentConnection, registerConnection, startApproval, finishApproval, disconnect, syncNow, syncSoon, noteEvent, matchPeople, redirectUriFor, AeroSetupError, type AeroDeps } from './sync.js';
import { SECTION_ORDER, ITEM_ORDER } from '../../lib/sections.js';
import { enrol, withdraw, signInLink } from './enrolments.js';
import { NEWEST, savePlan, versionSuggestions, masterSuggestions, masterPlan, setCourseItems, addLink, setPlace, planFor, courseForPilot, needFor } from './links.js';
import { overview, candidates, assignMany, assignmentList, updateAssignment, remindNow, lateCount, planView, DEFAULT_REMIND, DEFAULT_LATE_EVERY, NO_EXPIRY_DAYS, SOON_DAYS } from './assignments.js';
import { fmt, today } from '../../rules/dates.js';
import { preview as stepPreview, apply as stepApply, rememberTypes, DOC_KINDS } from './keepInStep.js';
import { getSettings } from '../../lib/settings.js';

const adapters = new WeakMap<AppContext, AeroAdapter>();
/** Tests swap in a stand-in here; the app always uses the real AeroStudies. */
export function setAeroAdapter(ctx: AppContext, a: AeroAdapter) { adapters.set(ctx, a); }
export function aeroDeps(ctx: AppContext): AeroDeps {
  let a = adapters.get(ctx);
  if (!a) { a = httpAdapter(loadAeroConfig()); adapters.set(ctx, a); }
  return { db: ctx.db, key: ctx.key, docs: ctx.docs, adapter: a, publicUrl: ctx.cfg.publicUrl };
}

/** Turns AeroStudies' and setup errors into plain answers for the page. */
async function plain<T>(f: () => Promise<T>): Promise<T> {
  try { return await f(); } catch (e) {
    if (e instanceof AeroError) throw new HttpError(400, e.message);
    if (e instanceof AeroSetupError) throw new HttpError(400, e.message);
    throw e;
  }
}

export async function aerostudiesRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db } = ctx;
  ensureLmsSchema(db);
  const g = guard(ctx);
  const deps = () => aeroDeps(ctx);
  const base = '/integrations/aerostudies';

  // AeroStudies' System Callbacks: AeroStudies calls the redirect address when something happens (a course finished).
  // No session and no cross-site header (app.ts and the beta gate let this one POST through): AeroStudies has none
  // of ours and documents no signature. So nothing in the call is used: it only makes the binder sync now, reading
  // from AeroStudies over its own approved connection, and a forged call can't put anything in a binder. Answered at
  // once (the sync runs after), limited to 60 a minute, and the syncs it starts are merged into one at a time.
  await app.register(async (inbound) => {
    inbound.removeAllContentTypeParsers();
    inbound.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 256 * 1024 }, (req, body, done) => {
      const text = String(body ?? '');
      const type = String(req.headers['content-type'] ?? '');
      try {
        done(null, /json/i.test(type) || /^\s*[{[]/.test(text) ? JSON.parse(text) : /urlencoded/i.test(type) ? Object.fromEntries(new URLSearchParams(text)) : text);
      } catch { done(null, text); }
    });
    inbound.post(`${base}/callback`, { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
      const c = noteEvent(db, req.body);
      if (!c || c.status === 'disconnected') return reply.code(404).send({ error: 'Not set up.' });
      if (c.status === 'connected') syncSoon(deps(), req.log);
      return { ok: true };
    });
  });

  app.get(base, async (req) => {
    g.allow(req, 'settings.manage');
    const d = deps();
    const c = currentConnection(db);
    const setup = { ...d.adapter.setup(), redirectUri: redirectUriFor(ctx.cfg.publicUrl) };
    const items = db.prepare(`SELECT i.id, i.name, s.num AS section, i.rule, i.months FROM training_items i JOIN sections s ON s.id = i.section_id WHERE i.active = 1 ORDER BY ${SECTION_ORDER()}, ${ITEM_ORDER()}`).all();
    const pilots = db.prepare(`SELECT p.id, p.name FROM pilots p WHERE p.status = 'active' ORDER BY p.name`).all();
    if (!c) return { setup, connection: null, courses: [], plans: [], suggestions: [], people: [], completions: [], enrolments: [], items, pilots };
    // Published courses, and archived ones while something still counts on them or someone finished them. Each with the items it counts
    // for, and for which of those it is the one a pilot is given (the newest), when an item has more than one course.
    const links = db.prepare(`SELECT l.module_id, l.item_id FROM lms_course_items l JOIN lms_courses k ON k.connection_id = l.connection_id AND k.module_id = l.module_id
      WHERE l.connection_id = ? ORDER BY ${NEWEST}`).all(c.id) as { module_id: string; item_id: number }[];
    const courses = (db.prepare(`SELECT k.module_id, k.name, k.status, k.number, k.created_on, k.active,
      (SELECT COUNT(*) FROM lms_completions x WHERE x.connection_id = k.connection_id AND x.module_id = k.module_id AND x.state = 'filed') AS filed,
      (SELECT COUNT(*) FROM lms_completions x WHERE x.connection_id = k.connection_id AND x.module_id = k.module_id AND x.state = 'waiting_course') AS waiting
      FROM lms_courses k WHERE k.connection_id = ? AND (k.active = 1 OR EXISTS (SELECT 1 FROM lms_course_items l WHERE l.connection_id = k.connection_id AND l.module_id = k.module_id)
        OR EXISTS (SELECT 1 FROM lms_completions x WHERE x.connection_id = k.connection_id AND x.module_id = k.module_id AND x.state <> 'in_progress'))
      ORDER BY k.active DESC, k.name`).all(c.id) as { module_id: string; active: number }[]).map((k) => ({ ...k, item_ids: links.filter((l) => l.module_id === k.module_id).map((l) => l.item_id) }));
    // The course plan of each item that has courses: which comes first, and what follows each (links.ts). In plan
    // order: the first course, then the ones it leads to, then any others. given: a pilot can be given it (false: a
    // newer version of it is, or nothing leads to it).
    const plans = [...new Set(links.map((l) => l.item_id))].map((itemId) => ({ itemId, ...planView(planFor(db, c.id, itemId)) }));
    const people = db.prepare(`SELECT pp.lms_user_id, pp.email, pp.name, pp.pilot_id, p.name AS pilot, pp.matched_by,
      (SELECT COUNT(*) FROM lms_completions x WHERE x.connection_id = pp.connection_id AND x.lms_user_id = pp.lms_user_id AND x.state = 'waiting_person') AS waiting
      FROM lms_people pp LEFT JOIN pilots p ON p.id = pp.pilot_id WHERE pp.connection_id = ? ORDER BY pp.name COLLATE NOCASE, pp.lms_user_id`).all(c.id);
    const completions = db.prepare(`SELECT x.id, x.module_id, k.name AS course, x.lms_user_id, pp.name AS person, pp.email, p.id AS pilot_id, p.name AS pilot,
      x.percent, x.completed_at, x.state, x.note, x.record_id, r.status AS record_status, x.updated_at
      FROM lms_completions x LEFT JOIN lms_courses k ON k.connection_id = x.connection_id AND k.module_id = x.module_id
      LEFT JOIN lms_people pp ON pp.connection_id = x.connection_id AND pp.lms_user_id = x.lms_user_id LEFT JOIN pilots p ON p.id = pp.pilot_id
      LEFT JOIN records r ON r.id = x.record_id
      WHERE x.connection_id = ? ORDER BY x.updated_at DESC, x.id DESC LIMIT 300`).all(c.id);
    // Never the token or the link: they are the pilot's own way into the course.
    const enrolments = db.prepare(`SELECT e.id, e.pilot_id, p.name AS pilot, e.item_id, i.name AS item, e.module_id, k.name AS course, e.state, e.percent,
      e.completed_at, e.note, e.record_id, e.created_at, e.updated_at, e.checked_at
      FROM lms_enrolments e JOIN pilots p ON p.id = e.pilot_id JOIN training_items i ON i.id = e.item_id
      LEFT JOIN lms_courses k ON k.connection_id = e.connection_id AND k.module_id = e.module_id
      WHERE e.connection_id = ? ORDER BY e.state = 'enrolled' DESC, e.updated_at DESC, e.id DESC LIMIT 300`).all(c.id);
    const { client_enc: _c, tokens_enc: _t, state_hash: _s, state_user: _u, cursor: _k, tokens_json: _j, ...connection } = c;
    // AeroStudies' tokens (licences) left, as it last said: counts only.
    let tokens: unknown = null;
    try { tokens = c.tokens_json ? JSON.parse(c.tokens_json) : null; } catch { /* shown as unknown */ }
    return { setup: { ...setup, syncMinutes: loadAeroConfig().syncMinutes }, connection: { ...connection, autoApprove: !!c.auto_approve, autoAssign: !!c.auto_assign, keepInStep: !!c.keep_in_step, tokens }, renewalWindowDays: getSettings(db).renewalWindowDays || 90, courses, plans, suggestions: versionSuggestions(db, c.id), people, completions, enrolments, items, pilots };
  });

  // Step 2: the server registers itself with AeroStudies, with the API Access ID from its own secret settings.
  app.post(`${base}/register`, async (req) => {
    const a = g.allow(req, 'settings.manage');
    const id = await plain(() => registerConnection(deps(), a, 'Missinippi Airways'));
    g.log(req, 'aerostudies.registered', 'integration', id);
    return { ok: true };
  });

  // Step 3: where to send the person who approves it in AeroStudies (a Registrar).
  app.post(`${base}/approve`, async (req) => {
    const a = g.allow(req, 'settings.manage');
    const url = await plain(async () => startApproval(deps(), a));
    g.log(req, 'aerostudies.approval_started', 'integration', currentConnection(db)?.id);
    return { url };
  });

  // AeroStudies sends the browser back here after the approval. The one-time code is swapped for tokens on the server.
  app.get(`${base}/callback`, async (req, reply) => {
    const a = g.allow(req, 'settings.manage');
    const q = z.object({ code: z.string().max(2000).optional(), state: z.string().max(200).optional(), error: z.string().max(200).optional(), error_description: z.string().max(500).optional() }).parse(req.query);
    const back = (status: string, msg?: string) => reply.redirect(`/integrations?aerostudies=${status}${msg ? `&msg=${encodeURIComponent(msg.slice(0, 300))}` : ''}`);
    if (q.error || !q.code) {
      g.log(req, 'aerostudies.approval_refused', 'integration', currentConnection(db)?.id, { error: q.error ?? 'no code' });
      return back('error', q.error_description ?? (q.error === 'access_denied' ? 'The connection was not approved in AeroStudies.' : 'AeroStudies did not send an approval code.'));
    }
    try {
      const id = await finishApproval(deps(), a, q.code, q.state ?? null);
      g.log(req, 'aerostudies.connected', 'integration', id);
      void syncNow(deps()).catch(() => {});
      return back('connected');
    } catch (e) {
      if (!(e instanceof AeroError || e instanceof AeroSetupError)) throw e;
      g.log(req, 'aerostudies.approval_failed', 'integration', currentConnection(db)?.id, { error: e.message });
      return back('error', e.message);
    }
  });

  app.post(`${base}/sync`, { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    g.allow(req, 'settings.manage');
    const r = await syncNow(deps());
    g.log(req, 'aerostudies.sync', 'integration', currentConnection(db)?.id, r);
    return r;
  });

  app.patch(`${base}/settings`, async (req) => {
    g.allow(req, 'settings.manage');
    const b = z.object({ autoApprove: z.boolean().optional(), autoAssign: z.boolean().optional(), keepInStep: z.boolean().optional() }).parse(req.body);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    if (b.autoApprove !== undefined) db.prepare('UPDATE lms_connections SET auto_approve = ? WHERE id = ?').run(b.autoApprove ? 1 : 0, c.id);
    if (b.autoAssign !== undefined) db.prepare('UPDATE lms_connections SET auto_assign = ? WHERE id = ?').run(b.autoAssign ? 1 : 0, c.id);
    if (b.keepInStep !== undefined) db.prepare('UPDATE lms_connections SET keep_in_step = ?, step_at = NULL WHERE id = ?').run(b.keepInStep ? 1 : 0, c.id);
    g.log(req, 'aerostudies.settings', 'integration', c.id, b);
    return { ok: true };
  });

  // ---- Keep in step (keepInStep.ts): pilots' accounts and their licence, medical and passport dates ----
  const connected = () => {
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    if (c.status !== 'connected') throw new HttpError(400, 'AeroStudies needs to be approved first.');
    return c;
  };
  // The preview: what would change, read from AeroStudies now. Nothing is written to AeroStudies.
  app.get(`${base}/step`, { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    g.allow(req, 'settings.manage');
    const c = connected();
    const p = await plain(() => stepPreview(deps(), c));
    return { ...p, changes: p.changes.map(({ p: _internal, ...x }) => x), keepInStep: !!c.keep_in_step, stepAt: c.step_at ?? null, stepNote: c.step_note ?? null };
  });

  // Makes the ticked changes, each worked out again from what AeroStudies shows now.
  app.post(`${base}/step/apply`, { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'settings.manage');
    const b = z.object({ ids: z.array(z.string().min(1).max(100)).min(1).max(500) }).parse(req.body);
    const c = connected();
    const r = await plain(() => stepApply(deps(), c, b.ids, a));
    return r;
  });

  // Which AeroStudies document type a binder item is (null: not kept in step).
  app.put(`${base}/step/items/:itemId`, async (req) => {
    g.allow(req, 'settings.manage');
    const itemId = z.coerce.number().int().positive().parse((req.params as any).itemId);
    const b = z.object({ documentId: z.string().min(1).max(100).nullable() }).parse(req.body);
    const c = connected();
    if (!db.prepare(`SELECT 1 FROM training_items i JOIN item_kinds k ON k.id = i.kind_id WHERE i.id = ? AND k.key IN (${DOC_KINDS.map(() => '?').join(',')})`).get(itemId, ...DOC_KINDS)) throw new HttpError(404, 'Only licences, medicals and identity documents are synced.');
    const known = () => !!db.prepare('SELECT 1 FROM lms_doc_types WHERE connection_id = ? AND document_id = ?').get(c.id, b.documentId);
    if (b.documentId && !known()) {
      // Not seen yet: AeroStudies' list as it is now.
      const d = deps();
      const types = await plain(async () => d.adapter.directory.listDocTypes(await accessFor(d, c)));
      rememberTypes(db, c.id, types);
      if (!known()) throw new HttpError(404, 'AeroStudies has no such document type. Reload the page.');
    }
    if (b.documentId) db.prepare('INSERT INTO lms_item_docs (connection_id, item_id, document_id) VALUES (?,?,?) ON CONFLICT(connection_id, item_id) DO UPDATE SET document_id = excluded.document_id').run(c.id, itemId, b.documentId);
    else db.prepare('DELETE FROM lms_item_docs WHERE connection_id = ? AND item_id = ?').run(c.id, itemId);
    g.log(req, 'aerostudies.doc_type', 'integration', c.id, { itemId, documentId: b.documentId });
    return { ok: true };
  });

  // Makes a document type in AeroStudies named as the item, and links the item to it.
  app.post(`${base}/step/items/:itemId/create`, async (req) => {
    g.allow(req, 'settings.manage');
    const itemId = z.coerce.number().int().positive().parse((req.params as any).itemId);
    const c = connected();
    const item = db.prepare(`SELECT i.name FROM training_items i JOIN item_kinds k ON k.id = i.kind_id WHERE i.id = ? AND k.key IN (${DOC_KINDS.map(() => '?').join(',')})`).get(itemId, ...DOC_KINDS) as { name: string } | undefined;
    if (!item) throw new HttpError(404, 'Only licences, medicals and identity documents are synced.');
    const d = deps();
    const made = await plain(async () => {
      const t = await accessFor(d, c);
      // Not made twice: one of the same name is used.
      const there = (await d.adapter.directory.listDocTypes(t)).find((x) => x.name.trim().toLowerCase() === item.name.trim().toLowerCase());
      return there ?? d.adapter.directory.createDocType(t, item.name);
    });
    db.transaction(() => {
      db.prepare('INSERT INTO lms_doc_types (connection_id, document_id, name, seen_at) VALUES (?,?,?,?) ON CONFLICT(connection_id, document_id) DO UPDATE SET name = excluded.name, seen_at = excluded.seen_at').run(c.id, made.id, made.name, nowIso());
      db.prepare('INSERT INTO lms_item_docs (connection_id, item_id, document_id) VALUES (?,?,?) ON CONFLICT(connection_id, item_id) DO UPDATE SET document_id = excluded.document_id').run(c.id, itemId, made.id);
    })();
    g.log(req, 'aerostudies.doc_type', 'integration', c.id, { itemId, documentId: made.id, created: true });
    return { ok: true, documentId: made.id, name: made.name };
  });

  // Which binder training items a course counts for (none: not used). Its finished courses waiting for this are
  // filed on the next sync. { itemId } (one item) is still taken, as the page sent before.
  app.put(`${base}/courses/:moduleId`, async (req) => {
    g.allow(req, 'settings.manage');
    const moduleId = z.string().min(1).max(100).parse((req.params as any).moduleId);
    const b = z.union([z.object({ itemIds: z.array(z.number().int().positive()).max(50) }), z.object({ itemId: z.number().int().positive().nullable() })]).parse(req.body);
    const itemIds = [...new Set('itemIds' in b ? b.itemIds : b.itemId == null ? [] : [b.itemId])];
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    for (const i of itemIds) if (!db.prepare('SELECT 1 FROM training_items WHERE id = ?').get(i)) throw new HttpError(404, 'No such training item');
    if (!db.prepare('SELECT 1 FROM lms_courses WHERE connection_id = ? AND module_id = ?').get(c.id, moduleId)) throw new HttpError(404, 'No such course');
    setCourseItems(db, c.id, moduleId, itemIds);
    g.log(req, 'aerostudies.course_matched', 'integration', c.id, { moduleId, itemIds });
    // waiting: finished courses were waiting for this, so the page checks AeroStudies straight away to file them.
    return { ok: true, waiting: itemIds.length > 0 && !!db.prepare("SELECT 1 FROM lms_completions WHERE connection_id = ? AND module_id = ? AND state = 'waiting_course' LIMIT 1").get(c.id, moduleId) };
  });

  // A course's place in an item's plan: whether it is the first course, and what comes after it (null: itself again).
  app.put(`${base}/courses/:moduleId/items/:itemId`, async (req) => {
    g.allow(req, 'settings.manage');
    const p = z.object({ moduleId: z.string().min(1).max(100), itemId: z.coerce.number().int().positive() }).parse(req.params);
    const b = z.object({ first: z.literal(true).optional(), next: z.string().min(1).max(100).nullable().optional() }).parse(req.body);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    if (!setPlace(db, c.id, p.moduleId, p.itemId, b)) throw new HttpError(404, 'That course does not count for that item.');
    g.log(req, 'aerostudies.course_plan', 'integration', c.id, { moduleId: p.moduleId, itemId: p.itemId, ...b });
    return { ok: true };
  });

  // An item's whole course plan, saved in one go (the AeroStudies page's course editor). steps: first time, then each
  // renewal. after: what follows the last step (null: the last step again). keep: older versions that still count.
  app.put(`${base}/items/:itemId/plan`, async (req) => {
    g.allow(req, 'settings.manage');
    const itemId = z.coerce.number().int().positive().parse((req.params as any).itemId);
    const id = z.string().min(1).max(100);
    const b = z.object({ steps: z.array(id).max(20), after: id.nullable(), keep: z.array(id).max(50).default([]) }).parse(req.body);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    if (!db.prepare('SELECT 1 FROM training_items WHERE id = ?').get(itemId)) throw new HttpError(404, 'No such training item');
    if (!savePlan(db, c.id, itemId, b)) throw new HttpError(400, 'That plan names a course AeroStudies does not have, or goes back to a course that is not in it.');
    g.log(req, 'aerostudies.item_plan', 'integration', c.id, { itemId, ...b });
    // The page checks AeroStudies straight away when finished courses were waiting for one of these.
    const mine = db.prepare("SELECT 1 FROM lms_completions WHERE connection_id = ? AND module_id = ? AND state = 'waiting_course' LIMIT 1");
    return { ok: true, waiting: [...b.steps, ...b.keep].some((m) => !!mine.get(c.id, m)) };
  });

  // A check before pilots see it: for one item, which course each pilot who holds it would be given today, and why.
  app.get(`${base}/items/:itemId/check`, async (req) => {
    g.allow(req, 'settings.manage');
    const itemId = z.coerce.number().int().positive().parse((req.params as any).itemId);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    const plan = planFor(db, c.id, itemId);
    const pilots = db.prepare("SELECT p.id, p.name FROM pilots p JOIN assignments a ON a.pilot_id = p.id AND a.item_id = ? AND a.status = 'active' WHERE p.status = 'active' ORDER BY p.name").all(itemId) as { id: number; name: string }[];
    const day = today();
    return { pilots: pilots.map((p) => {
      const n = needFor(db, p.id, itemId);
      const why = !n.held ? 'Never held it' : !n.expiresOn ? 'On file, no expiry' : n.expiresOn > day ? `Valid until ${fmt(n.expiresOn)}` : n.need === 'initial' ? `Expired ${fmt(n.expiresOn)}, past the lapse limit` : `Expired ${fmt(n.expiresOn)}`;
      return { id: p.id, name: p.name, need: n.need, why, course: courseForPilot(db, c.id, itemId, p.id, plan).course?.name ?? null };
    }) };
  });

  // Suggested links from the Training Master ("Online vs off-line" sheet). Nothing is changed until they are accepted.
  app.post(`${base}/courses/suggest`, async (req) => {
    g.allow(req, 'settings.manage');
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    const file = await req.file();
    if (!file) throw new HttpError(400, 'No file was sent.');
    const buf = await file.toBuffer();
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new HttpError(400, 'Send the Training Master as an .xlsx workbook.');
    let read;
    try { read = await offthread('readMasterLinks', buf); } catch { throw new HttpError(400, 'The workbook could not be read.'); }
    const out = masterSuggestions(db, c.id, read.rows);
    const plan = masterPlan(db, c.id, read.rows, read.chain);
    g.log(req, 'aerostudies.links_suggested', 'integration', c.id, { file: file.filename, rows: read.rows.length, suggestions: out.suggestions.length });
    return { ...out, plan, rows: read.rows.length, warnings: read.warnings };
  });

  // Adds the links an admin ticked (from the Training Master or new course versions). Existing links are kept.
  app.post(`${base}/courses/links`, async (req) => {
    g.allow(req, 'settings.manage');
    const link = { moduleId: z.string().min(1).max(100), itemId: z.number().int().positive() };
    // plan: the places the Training Master gives (which course is first, what follows), set for the links that exist after adding.
    const b = z.object({ add: z.array(z.object(link)).max(2000), plan: z.array(z.object({ ...link, first: z.boolean(), next: z.string().min(1).max(100).nullable().optional() })).max(4000).optional() }).parse(req.body);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    const course = db.prepare('SELECT 1 FROM lms_courses WHERE connection_id = ? AND module_id = ?');
    const item = db.prepare('SELECT 1 FROM training_items WHERE id = ?');
    let added = 0;
    for (const l of b.add) {
      if (!course.get(c.id, l.moduleId)) throw new HttpError(404, 'No such course');
      if (!item.get(l.itemId)) throw new HttpError(404, 'No such training item');
      added += addLink(db, c.id, l.moduleId, l.itemId);
    }
    let placed = 0;
    for (const p of b.plan ?? []) if (p.first && setPlace(db, c.id, p.moduleId, p.itemId, { first: true })) placed++;
    for (const p of b.plan ?? []) if (p.next !== undefined && setPlace(db, c.id, p.moduleId, p.itemId, { next: p.next })) placed++;
    g.log(req, 'aerostudies.links_added', 'integration', c.id, { added, placed });
    return { ok: true, added, placed };
  });

  // Which pilot a person in AeroStudies is (when their e-mail did not match). null puts them back to e-mail matching.
  app.put(`${base}/people/:lmsUserId`, async (req) => {
    g.allow(req, 'settings.manage');
    const lmsUserId = z.string().min(1).max(100).parse((req.params as any).lmsUserId);
    const b = z.object({ pilotId: z.number().int().positive().nullable() }).parse(req.body);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    if (b.pilotId != null && !db.prepare("SELECT 1 FROM pilots WHERE id = ? AND status = 'active'").get(b.pilotId)) throw new HttpError(404, 'No such active pilot');
    const r = db.prepare('UPDATE lms_people SET pilot_id = ?, matched_by = ? WHERE connection_id = ? AND lms_user_id = ?').run(b.pilotId, b.pilotId ? 'manual' : null, c.id, lmsUserId);
    if (!r.changes) throw new HttpError(404, 'No such person');
    if (b.pilotId == null) matchPeople(db, ctx.key, c.id);
    g.log(req, 'aerostudies.person_matched', 'integration', c.id, { lmsUserId, pilotId: b.pilotId });
    return { ok: true, waiting: !!db.prepare("SELECT 1 FROM lms_completions x JOIN lms_people pp ON pp.connection_id = x.connection_id AND pp.lms_user_id = x.lms_user_id WHERE x.connection_id = ? AND x.lms_user_id = ? AND x.state = 'waiting_person' AND pp.pilot_id IS NOT NULL LIMIT 1").get(c.id, lmsUserId) };
  });

  // Leave a finished course out of the binder (a test, a duplicate), or bring it back.
  app.post(`${base}/completions/:id/skip`, async (req) => {
    g.allow(req, 'settings.manage');
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    const { skip } = z.object({ skip: z.boolean() }).parse(req.body);
    const x = db.prepare('SELECT state FROM lms_completions WHERE id = ?').get(id) as { state: string } | undefined;
    if (!x) throw new HttpError(404, 'Not found');
    if (x.state === 'filed') throw new HttpError(409, 'This one is already in the binder. Correct the record there instead.');
    if (x.state === 'in_progress') throw new HttpError(409, 'This course is not finished yet.');
    db.prepare("UPDATE lms_completions SET state = ?, note = ?, updated_at = ? WHERE id = ?").run(skip ? 'skipped' : 'waiting_course', skip ? 'Left out by an admin.' : null, nowIso(), id);
    g.log(req, skip ? 'aerostudies.skipped' : 'aerostudies.unskipped', 'integration', id);
    return { ok: true };
  });

  // Enrol a pilot in an AeroStudies course (AeroStudies' Training API). A course already open is reused. No sign-in
  // link is made here: that link signs its holder in as the pilot, so only the pilot's own Start the course gets one.
  app.post(`${base}/enrolments`, { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'settings.manage');
    const b = z.object({ pilotId: z.number().int().positive(), moduleId: z.string().min(1).max(100) }).parse(req.body);
    const r = await plain(() => enrol(deps(), { pilotId: b.pilotId, moduleId: b.moduleId, by: a.id }));
    g.log(req, r.reused ? 'aerostudies.enrolment_reused' : 'aerostudies.enrolled', 'integration', r.id, { pilotId: b.pilotId, moduleId: b.moduleId });
    return { id: r.id, reused: r.reused };
  });

  // ---------- Online courses: what the office assigns, with deadlines and reminders ----------

  // The whole page: what is assigned and where it stands, and every binder item with the course that renews it.
  app.get(`${base}/assignments`, async (req) => {
    g.allow(req, 'settings.manage');
    const c = currentConnection(db);
    let tokens: { kind: string; total: number; used: number; available: number }[] | null = null;
    try { tokens = c?.tokens_json ? JSON.parse(c.tokens_json) : null; } catch { /* shown as unknown */ }
    return {
      connected: c?.status === 'connected', status: c?.status ?? null, tokens,
      assigned: c ? assignmentList(db, c.id) : [], items: overview(db, c?.id ?? null),
      defaults: { remindDays: DEFAULT_REMIND, lateEvery: DEFAULT_LATE_EVERY, noExpiryDays: NO_EXPIRY_DAYS, soonDays: SOON_DAYS, renewalWindowDays: getSettings(db).renewalWindowDays || 90 },
    };
  });

  // The number beside "Online courses" in the menu.
  app.get(`${base}/assignments/late`, async (req) => {
    g.allow(req, 'settings.manage');
    return { late: lateCount(db) };
  });

  // Who can be given an item's course today, and which course each would get.
  app.get(`${base}/assignments/candidates/:itemId`, async (req) => {
    g.allow(req, 'settings.manage');
    const itemId = z.coerce.number().int().positive().parse((req.params as any).itemId);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    return { pilots: candidates(db, c.id, itemId) };
  });

  // Assigns an item's course to the pilots ticked, each with a deadline and reminders. The answer says what happened
  // for each pilot: one AeroStudies refuses does not stop the rest.
  app.post(`${base}/assignments`, { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'settings.manage');
    const b = z.object({
      itemId: z.number().int().positive(), pilotIds: z.array(z.number().int().positive()).min(1).max(100),
      due: z.discriminatedUnion('kind', [z.object({ kind: z.literal('expiry') }), z.object({ kind: z.literal('days'), days: z.number().int().min(1).max(730) }), z.object({ kind: z.literal('date'), date: realDate() })]),
      tellNow: z.boolean().default(true), remindDays: z.array(z.number().int().min(0).max(365)).max(10).default(DEFAULT_REMIND), lateEvery: z.number().int().min(1).max(60).nullable().default(DEFAULT_LATE_EVERY),
    }).parse(req.body);
    const results = await plain(() => assignMany(deps(), { ...b, by: a.id }));
    for (const r of results) if (r.ok && !(r.already && !r.id)) g.log(req, 'aerostudies.assigned', 'integration', r.id, { pilotId: r.pilotId, itemId: b.itemId, course: r.course, dueOn: r.dueOn, already: !!r.already });
    if (results.some((r) => r.ok && !r.already)) syncSoon(deps(), req.log); // the tokens left, and the first progress
    return { results };
  });

  // A new deadline, or other reminders, for a course that is open.
  app.patch(`${base}/enrolments/:id`, async (req) => {
    g.allow(req, 'settings.manage');
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    const b = z.object({ dueOn: realDate().nullable().optional(), remindDays: z.array(z.number().int().min(0).max(365)).max(10).optional(), lateEvery: z.number().int().min(1).max(60).nullable().optional() }).parse(req.body);
    await plain(async () => updateAssignment(db, id, b));
    g.log(req, 'aerostudies.deadline_changed', 'integration', id, b);
    return { ok: true };
  });

  app.post(`${base}/enrolments/:id/remind`, { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    g.allow(req, 'settings.manage');
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    await plain(async () => remindNow(db, ctx.cfg.publicUrl, id));
    g.log(req, 'aerostudies.reminded', 'integration', id);
    return { ok: true };
  });

  app.delete(`${base}/enrolments/:id`, async (req) => {
    g.allow(req, 'settings.manage');
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    await plain(() => withdraw(deps(), id));
    g.log(req, 'aerostudies.enrolment_withdrawn', 'integration', id);
    return { ok: true };
  });

  // The pilot's own: start (or go back to) the AeroStudies course for one of their binder items. The answer is the
  // link to take it at; it is only ever given to that pilot.
  app.post('/my/courses/:itemId/start', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const pilotId = req.actor?.pilotId ?? -1;
    const a = g.allow(req, 'pilot.view', { pilotId });
    const itemId = z.coerce.number().int().positive().parse((req.params as any).itemId);
    if (!db.prepare("SELECT 1 FROM assignments WHERE pilot_id = ? AND item_id = ? AND status = 'active'").get(pilotId, itemId)) throw new HttpError(400, 'That item is not one of your requirements.');
    const r = await plain(() => enrol(deps(), { pilotId, itemId, by: a.id }));
    g.log(req, r.reused ? 'aerostudies.course_reopened' : 'aerostudies.enrolled', 'integration', r.id, { pilotId, itemId });
    const url = await plain(() => signInLink(deps(), r.id, pilotId));
    return { url, course: r.course };
  });

  // The pilot is back from AeroStudies: check now, so a finished course reaches the approval queue at once.
  app.post('/my/courses/check', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const pilotId = req.actor?.pilotId ?? -1;
    g.allow(req, 'pilot.view', { pilotId });
    if (db.prepare("SELECT 1 FROM lms_enrolments WHERE pilot_id = ? AND state = 'enrolled'").get(pilotId) && currentConnection(db)?.status === 'connected') syncSoon(deps(), req.log);
    return { ok: true };
  });

  // Forgets the keys. Everything filed stays in the binders.
  app.delete(base, async (req) => {
    g.allow(req, 'settings.manage');
    const id = disconnect(db);
    if (!id) throw new HttpError(404, 'AeroStudies is not set up.');
    g.log(req, 'aerostudies.disconnected', 'integration', id);
    return { ok: true };
  });
}
