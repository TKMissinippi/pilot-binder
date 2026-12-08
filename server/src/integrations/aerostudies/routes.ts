// The admin Integrations page's API for AeroStudies (admins only, through settings.manage). The browser only ever
// sees what is listed here: never the API Access ID, the client secret or a token.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { guard, HttpError } from '../../routes/util.js';
import { nowIso } from '../../db/db.js';
import { ensureLmsSchema } from './schema.js';
import { httpAdapter, loadAeroConfig, AeroError, type AeroAdapter } from './adapter.js';
import { currentConnection, registerConnection, startApproval, finishApproval, disconnect, syncNow, syncSoon, noteEvent, matchPeople, redirectUriFor, AeroSetupError, type AeroDeps } from './sync.js';
import { SECTION_ORDER, ITEM_ORDER } from '../../lib/sections.js';
import { enrol, withdraw } from './enrolments.js';
import { NEWEST, versionSuggestions, masterSuggestions, readMasterLinks, setCourseItems, addLink, pickCourse, needFor, type CountsAs, type Need } from './links.js';
import { fmt } from '../../rules/dates.js';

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
    if (!c) return { setup, connection: null, courses: [], suggestions: [], people: [], completions: [], enrolments: [], items, pilots };
    // Published courses, and archived ones only while something still counts on them. Each with the items it counts
    // for, and for which of those it is the one a pilot is given (the newest), when an item has more than one course.
    const links = db.prepare(`SELECT l.module_id, l.item_id, l.counts_as, k.active FROM lms_course_items l JOIN lms_courses k ON k.connection_id = l.connection_id AND k.module_id = l.module_id
      WHERE l.connection_id = ? ORDER BY ${NEWEST}`).all(c.id) as { module_id: string; item_id: number; counts_as: CountsAs; active: number }[];
    // For each item: the course given to a pilot who needs the initial, and to one who is renewing (links.ts pickCourse).
    const perItem = new Map<number, typeof links>();
    for (const l of links) if (l.active) perItem.set(l.item_id, [...(perItem.get(l.item_id) ?? []), l]);
    const given = new Map<number, Record<Need, string | undefined>>();
    for (const [itemId, ls] of perItem) given.set(itemId, { initial: pickCourse(ls, 'initial')?.module_id, recurrent: pickCourse(ls, 'recurrent')?.module_id });
    const courses = (db.prepare(`SELECT k.module_id, k.name, k.status, k.number, k.created_on, k.active,
      (SELECT COUNT(*) FROM lms_completions x WHERE x.connection_id = k.connection_id AND x.module_id = k.module_id AND x.state = 'filed') AS filed,
      (SELECT COUNT(*) FROM lms_completions x WHERE x.connection_id = k.connection_id AND x.module_id = k.module_id AND x.state = 'waiting_course') AS waiting
      FROM lms_courses k WHERE k.connection_id = ? AND (k.active = 1 OR EXISTS (SELECT 1 FROM lms_course_items l WHERE l.connection_id = k.connection_id AND l.module_id = k.module_id))
      ORDER BY k.active DESC, k.name`).all(c.id) as { module_id: string; active: number }[]).map((k) => {
      // gives: which pilots get this course for the item. several: the item has more than one published course.
      // noInitial: nothing is linked for a pilot who needs the initial, so they cannot start it from the binder.
      const mine = links.filter((l) => l.module_id === k.module_id).map((l) => {
        const g = given.get(l.item_id);
        return { itemId: l.item_id, countsAs: l.counts_as, gives: k.active ? (['initial', 'recurrent'] as Need[]).filter((n) => g?.[n] === k.module_id) : [], several: (perItem.get(l.item_id)?.length ?? 0) > 1, noInitial: !!k.active && !g?.initial };
      });
      return { ...k, item_ids: mine.map((l) => l.itemId), links: mine };
    });
    const people = db.prepare(`SELECT pp.lms_user_id, pp.email, pp.name, pp.pilot_id, p.name AS pilot, pp.matched_by,
      (SELECT COUNT(*) FROM lms_completions x WHERE x.connection_id = pp.connection_id AND x.lms_user_id = pp.lms_user_id AND x.state = 'waiting_person') AS waiting
      FROM lms_people pp LEFT JOIN pilots p ON p.id = pp.pilot_id WHERE pp.connection_id = ? ORDER BY pp.pilot_id IS NOT NULL, pp.name`).all(c.id);
    const completions = db.prepare(`SELECT x.id, x.module_id, k.name AS course, x.lms_user_id, pp.name AS person, pp.email, p.id AS pilot_id, p.name AS pilot,
      x.percent, x.completed_at, x.state, x.note, x.record_id, x.updated_at
      FROM lms_completions x LEFT JOIN lms_courses k ON k.connection_id = x.connection_id AND k.module_id = x.module_id
      LEFT JOIN lms_people pp ON pp.connection_id = x.connection_id AND pp.lms_user_id = x.lms_user_id LEFT JOIN pilots p ON p.id = pp.pilot_id
      WHERE x.connection_id = ? ORDER BY x.updated_at DESC, x.id DESC LIMIT 300`).all(c.id);
    // Never the token or the link: they are the pilot's own way into the course.
    const enrolments = db.prepare(`SELECT e.id, e.pilot_id, p.name AS pilot, e.item_id, i.name AS item, e.module_id, k.name AS course, e.state, e.percent,
      e.completed_at, e.note, e.record_id, e.created_at, e.updated_at, e.checked_at
      FROM lms_enrolments e JOIN pilots p ON p.id = e.pilot_id JOIN training_items i ON i.id = e.item_id
      LEFT JOIN lms_courses k ON k.connection_id = e.connection_id AND k.module_id = e.module_id
      WHERE e.connection_id = ? ORDER BY e.state = 'enrolled' DESC, e.updated_at DESC, e.id DESC LIMIT 300`).all(c.id);
    const { client_enc: _c, tokens_enc: _t, state_hash: _s, state_user: _u, cursor: _k, ...connection } = c;
    return { setup: { ...setup, syncMinutes: loadAeroConfig().syncMinutes }, connection: { ...connection, autoApprove: !!c.auto_approve }, courses, suggestions: versionSuggestions(db, c.id), people, completions, enrolments, items, pilots };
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
    const b = z.object({ autoApprove: z.boolean() }).parse(req.body);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    db.prepare('UPDATE lms_connections SET auto_approve = ? WHERE id = ?').run(b.autoApprove ? 1 : 0, c.id);
    g.log(req, 'aerostudies.settings', 'integration', c.id, b);
    return { ok: true };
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
    return { ok: true };
  });

  // What a linked course is used for, for one of its items: the initial, the recurrent, or both.
  app.put(`${base}/courses/:moduleId/items/:itemId`, async (req) => {
    g.allow(req, 'settings.manage');
    const p = z.object({ moduleId: z.string().min(1).max(100), itemId: z.coerce.number().int().positive() }).parse(req.params);
    const b = z.object({ countsAs: z.enum(['both', 'initial', 'recurrent']) }).parse(req.body);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    const r = db.prepare('UPDATE lms_course_items SET counts_as = ? WHERE connection_id = ? AND module_id = ? AND item_id = ?').run(b.countsAs, c.id, p.moduleId, p.itemId);
    if (!r.changes) throw new HttpError(404, 'That course does not count for that item.');
    g.log(req, 'aerostudies.course_used_for', 'integration', c.id, { moduleId: p.moduleId, itemId: p.itemId, countsAs: b.countsAs });
    return { ok: true };
  });

  // A check before pilots see it: for one item, which course each pilot who holds it would be given today, and why.
  app.get(`${base}/items/:itemId/check`, async (req) => {
    g.allow(req, 'settings.manage');
    const itemId = z.coerce.number().int().positive().parse((req.params as any).itemId);
    const c = currentConnection(db);
    if (!c) throw new HttpError(404, 'AeroStudies is not set up.');
    const ls = db.prepare(`SELECT k.module_id, k.name, l.counts_as FROM lms_courses k JOIN lms_course_items l ON l.connection_id = k.connection_id AND l.module_id = k.module_id
      WHERE k.connection_id = ? AND l.item_id = ? AND k.active = 1 ORDER BY ${NEWEST}`).all(c.id, itemId) as { module_id: string; name: string; counts_as: CountsAs }[];
    const pilots = db.prepare("SELECT p.id, p.name FROM pilots p JOIN assignments a ON a.pilot_id = p.id AND a.item_id = ? AND a.status = 'active' WHERE p.status = 'active' ORDER BY p.name").all(itemId) as { id: number; name: string }[];
    const day = new Date().toISOString().slice(0, 10);
    return { pilots: pilots.map((p) => {
      const n = needFor(db, p.id, itemId);
      const why = !n.held ? 'Never held it' : !n.expiresOn ? 'On file, no expiry' : n.expiresOn > day ? `Valid until ${fmt(n.expiresOn)}` : n.need === 'initial' ? `Expired ${fmt(n.expiresOn)}, past the lapse limit` : `Expired ${fmt(n.expiresOn)}`;
      return { id: p.id, name: p.name, need: n.need, why, course: pickCourse(ls, n.need)?.name ?? null };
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
    try { read = await readMasterLinks(buf); } catch { throw new HttpError(400, 'The workbook could not be read.'); }
    const out = masterSuggestions(db, c.id, read.rows);
    g.log(req, 'aerostudies.links_suggested', 'integration', c.id, { file: file.filename, rows: read.rows.length, suggestions: out.suggestions.length });
    return { ...out, rows: read.rows.length, warnings: read.warnings };
  });

  // Adds the links an admin ticked (from the Training Master or new course versions). Existing links are kept.
  app.post(`${base}/courses/links`, async (req) => {
    g.allow(req, 'settings.manage');
    const b = z.object({ add: z.array(z.object({ moduleId: z.string().min(1).max(100), itemId: z.number().int().positive() })).min(1).max(2000) }).parse(req.body);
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
    g.log(req, 'aerostudies.links_added', 'integration', c.id, { added });
    return { ok: true, added };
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
    return { ok: true };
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

  // Enrol a pilot in an AeroStudies course (AeroStudies' Training API). Uses one AeroStudies token; a course already open is reused.
  app.post(`${base}/enrolments`, { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'settings.manage');
    const b = z.object({ pilotId: z.number().int().positive(), moduleId: z.string().min(1).max(100) }).parse(req.body);
    const r = await plain(() => enrol(deps(), { pilotId: b.pilotId, moduleId: b.moduleId, by: a.id }));
    g.log(req, r.reused ? 'aerostudies.enrolment_reused' : 'aerostudies.enrolled', 'integration', r.id, { pilotId: b.pilotId, moduleId: b.moduleId });
    return { id: r.id, reused: r.reused, hasLink: !!r.link };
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
    if (!r.link) throw new HttpError(502, 'AeroStudies did not send a link to the course. Try again in a minute, or ask the office.');
    g.log(req, r.reused ? 'aerostudies.course_reopened' : 'aerostudies.enrolled', 'integration', r.id, { pilotId, itemId });
    return { url: r.link, course: r.course };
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
