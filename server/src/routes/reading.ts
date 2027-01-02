// Required reading (lib/reading.ts): the office publishes documents and manuals and sees who has read and signed
// them; everyone reads what they are asked to, page by page, and signs. The PDF itself is never sent to anyone:
// pages go out one at a time as pictures, marked not to be stored, and every page viewed is logged.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { guard, HttpError, idParam, contentDisposition } from './util.js';
import { nowIso } from '../db/db.js';
import { today, fmt, daysBetween, timeZone } from '../rules/dates.js';
import { requireActor } from '../app.js';
import { sniffMime } from '../lib/documents.js';
import { safeName } from '../storage/types.js';
import { decodeSignature } from '../lib/forms.js';
import { encryptBuffer, decryptBuffer, sha256 } from '../security/crypto.js';
import { offthread } from '../lib/offthread.js';
import { Writer } from '../lib/auditpack.js';
import { renderMemo } from '../lib/memo.js';
import { brandFor } from '../lib/branding.js';
import { departmentRows } from '../lib/departments.js';
import {
  AUDIENCE_ROLES, CATEGORIES, MAX_READING_BYTES, clearUnusedFiles, QUICK_SECONDS_PER_PAGE, PageCache, PagesSent, accessTo, currentRevision, currentRevisions, inAudience, loadFile, myReading,
  pageCount, parseAudience, people, progressOf, progressWhere, readingNotices, saveFile, stateOf, statementFor, sync,
  type AssignmentRow, type DocRow, type Read, type RevRow,
} from '../lib/reading.js';

const Audience = z.object({
  kind: z.enum(['everyone', 'roles', 'tags', 'departments']),
  roles: z.array(z.enum(AUDIENCE_ROLES as [string, ...string[]])).max(10).default([]),
  tags: z.array(z.number().int().positive()).max(200).default([]),
  departments: z.array(z.number().int().positive()).max(50).default([]),
}).refine((a) => a.kind !== 'roles' || a.roles.length > 0, 'Choose at least one role.')
  .refine((a) => a.kind !== 'tags' || a.tags.length > 0, 'Choose at least one tag.')
  .refine((a) => a.kind !== 'departments' || a.departments.length > 0, 'Choose at least one department.');
const Settings = z.object({
  title: z.string().trim().min(1).max(160),
  kind: z.enum(['sign', 'reference']),
  audience: Audience,
  dueDays: z.number().int().min(1).max(365).default(14),
  remindBefore: z.array(z.number().int().min(0).max(90)).max(6).default([7, 2]),
  remindEvery: z.number().int().min(1).max(60).nullable().default(3),
  tellChief: z.boolean().default(true),
  notCurrent: z.boolean().default(false),
  category: z.enum(CATEGORIES).nullable().default(null),
});
/** A memo typed in PTR: made into a PDF (lib/memo.ts) and kept with its revision so the next one starts from it. */
const Memo = z.object({ to: z.string().trim().max(300).default(''), from: z.string().trim().max(200).default(''), body: z.string().trim().min(1, 'Write the memo first.').max(40_000) });
const Revision = z.object({ memo: Memo.nullable().default(null), file: z.string().regex(/^[0-9a-f]{64}$/), rev: z.string().trim().min(1).max(40), note: z.string().trim().max(1000).nullable().default(null), resign: z.boolean().default(true) });

const ROLE_WORDS: Record<string, string> = { pilot: 'pilots', training_captain: 'training captains', chief_pilot: 'chief pilot', admin: 'admins' };

/** What kind of screen a request came from, for the reading log ("opened on iPhone"). */
export function deviceOf(ua: string | undefined): string {
  const u = ua ?? '';
  if (/iPad/.test(u) || (/Macintosh/.test(u) && /Mobile/.test(u))) return 'iPad';
  if (/iPhone|iPod/.test(u)) return 'iPhone';
  if (/Android/.test(u)) return /Mobile/.test(u) ? 'Android phone' : 'Android tablet';
  return 'Computer';
}

export async function readingRoutes(app: FastifyInstance) {
  const { db, key } = app.ctx;
  const g = guard(app.ctx);
  const cache = new PageCache();
  const drawing = new Map<string, Promise<Buffer>>(); // pages being drawn now, so two people opening one draw it once
  const pagesSent = new PagesSent();
  const publicUrl = app.ctx.cfg.publicUrl;

  const docOr404 = (id: number) => {
    const d = db.prepare('SELECT * FROM reading_docs WHERE id = ?').get(id) as DocRow | undefined;
    if (!d) throw new HttpError(404, 'No such document.');
    return d;
  };
  const revOr404 = (id: number) => {
    const r = db.prepare('SELECT * FROM reading_revisions WHERE id = ?').get(id) as RevRow | undefined;
    if (!r) throw new HttpError(404, 'No such document.');
    return r;
  };
  /** The draft being prepared: newer than anything published. An older one is a draft that was replaced after someone
   *  had opened it, kept only because the reading log points to it. */
  const draftOf = (docId: number) => db.prepare(`SELECT * FROM reading_revisions WHERE doc_id = ? AND published_at IS NULL
    AND id > COALESCE((SELECT MAX(id) FROM reading_revisions WHERE doc_id = ? AND published_at IS NOT NULL), 0) ORDER BY id DESC LIMIT 1`).get(docId, docId) as RevRow | undefined;
  const fileOr400 = (sha: string) => {
    const f = db.prepare('SELECT pages, filename, size FROM reading_files WHERE sha256 = ?').get(sha) as { pages: number; filename: string; size: number } | undefined;
    if (!f) throw new HttpError(400, 'Upload the PDF again: that file was not found.');
    return f;
  };
  const settingsView = (d: DocRow) => ({
    id: d.id, title: d.title, kind: d.kind, audience: parseAudience(d.audience), dueDays: d.due_days, remindBefore: JSON.parse(d.remind_before) as number[],
    remindEvery: d.remind_every, tellChief: !!d.tell_chief, notCurrent: !!d.not_current, status: d.status, category: d.category,
  });
  const filenameOf = (sha: string) => (db.prepare('SELECT filename FROM reading_files WHERE sha256 = ?').get(sha) as { filename: string } | undefined)?.filename ?? null;
  const revView = (r: RevRow | undefined, filename: (sha: string) => string | null = filenameOf) => r ? { id: r.id, rev: r.rev, file: r.file_sha256, note: r.note, pages: r.pages, resign: !!r.resign, publishedAt: r.published_at, memo: r.memo ? JSON.parse(r.memo) as z.infer<typeof Memo> : null, filename: filename(r.file_sha256) } : null;

  /** Brings assignments in step and tells the people newly asked, together: nobody is asked without being told. Run
   *  before anything is listed. */
  const syncNow = () => db.transaction(() => {
    const newly = sync(db);
    if (newly.length) readingNotices(db, { newly, publicUrl });
    return newly;
  }).immediate();

  // ---------------- the office ----------------

  /** Everyone a document would go to, for the "31 people today" line before publishing. */
  app.post('/reading/audience', async (req) => {
    g.allow(req, 'reading.manage');
    const a = Audience.parse(req.body);
    const list = people(db).filter((p) => inAudience(p, { kind: a.kind, roles: a.roles as any, tags: a.tags, departments: a.departments }));
    return { count: list.length, names: list.map((p) => p.name) };
  });

  app.post('/reading/upload', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'reading.manage');
    const file = await req.file({ limits: { fileSize: MAX_READING_BYTES } });
    if (!file) throw new HttpError(400, 'No file was sent.');
    const data = await file.toBuffer().catch((e) => {
      if ((e as any).code === 'FST_REQ_FILE_TOO_LARGE') throw new HttpError(413, 'Documents must be 40 MB or smaller.');
      throw e;
    });
    if (file.file.truncated) throw new HttpError(413, 'Documents must be 40 MB or smaller.');
    if (sniffMime(data) !== 'application/pdf') throw new HttpError(400, 'Upload the document as a PDF.');
    const scan = await app.ctx.scanner.scan(data).catch((e) => {
      g.log(req, 'security.scan_failed', 'upload', undefined, { filename: file.filename, error: (e as Error).message.slice(0, 300) });
      throw new HttpError(503, 'The file could not be checked for viruses right now. Try again in a few minutes.');
    });
    if (!scan.clean) {
      g.log(req, 'security.malware_blocked', 'upload', undefined, { filename: file.filename, size: data.length, engine: scan.engine, threat: scan.threat });
      throw new HttpError(400, 'The virus scan flagged this file, so it was not accepted.');
    }
    let pages: number;
    try { pages = await pageCount(data); } catch { throw new HttpError(400, 'This PDF could not be opened. If it has a password, save a copy without one and upload that.'); }
    if (!pages) throw new HttpError(400, 'This PDF has no pages.');
    const filename = safeName(file.filename || 'document.pdf');
    const sha = db.transaction(() => {
      const s = saveFile(db, key, { pdf: data, pages, filename, by: a.id });
      g.log(req, 'reading.file_uploaded', 'reading_file', s.slice(0, 16), { filename, pages, size: data.length });
      return s;
    })();
    return { file: sha, pages, filename, size: data.length, existing: inLibrary(sha) };
  });

  /** A document in the library already made from this file, so the same PDF is not added twice. */
  function inLibrary(sha: string) {
    const r = db.prepare(`SELECT d.id, d.title, r.rev FROM reading_revisions r JOIN reading_docs d ON d.id = r.doc_id WHERE r.file_sha256 = ? ORDER BY r.id DESC LIMIT 1`).get(sha) as { id: number; title: string; rev: string } | undefined;
    return r ?? null;
  }

  /** A memo typed on the page, set on the letterhead as a PDF. Returns the file like an upload does. */
  app.post('/reading/memo', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'reading.manage');
    const b = Memo.extend({ title: z.string().trim().min(1, 'Give the memo a subject.').max(160), rev: z.string().trim().min(1).max(40) }).parse(req.body);
    const brand = brandFor(db, app.ctx.cfg.dataDir);
    const { pdf, pages } = await renderMemo({ title: b.title, rev: b.rev, to: b.to, from: b.from || a.name, date: today(), body: b.body, company: brand.name }, brand.logo);
    const filename = safeName(`${b.title.slice(0, 80)} (${b.rev}).pdf`);
    const sha = db.transaction(() => saveFile(db, key, { pdf, pages, filename, by: a.id }))();
    return { file: sha, pages, filename, size: pdf.length, existing: null };
  });

  app.get('/reading', async (req) => {
    g.allow(req, 'reading.view');
    syncNow();
    const onDate = today();
    const docs = db.prepare("SELECT * FROM reading_docs ORDER BY CASE status WHEN 'draft' THEN 1 WHEN 'published' THEN 0 ELSE 2 END, updated_at DESC").all() as DocRow[];
    const all = people(db);
    const current = currentRevisions(db);
    // draftOf for every document: the newest unpublished revision, if newer than the published one.
    const drafts = new Map<number, RevRow>();
    for (const r of db.prepare('SELECT * FROM reading_revisions WHERE published_at IS NULL ORDER BY id').all() as RevRow[]) if (r.id > (current.get(r.doc_id)?.id ?? 0)) drafts.set(r.doc_id, r);
    const files = new Map((db.prepare('SELECT sha256, filename FROM reading_files').all() as { sha256: string; filename: string }[]).map((f) => [f.sha256, f.filename]));
    const filename = (sha: string) => files.get(sha) ?? null;
    const asked = new Map<number, Pick<AssignmentRow, 'doc_id' | 'user_id' | 'revision_id' | 'due_on' | 'signed_at'>[]>();
    for (const x of db.prepare('SELECT doc_id, user_id, revision_id, due_on, signed_at FROM reading_assignments WHERE withdrawn_at IS NULL OR signed_at IS NOT NULL ORDER BY id').all() as Pick<AssignmentRow, 'doc_id' | 'user_id' | 'revision_id' | 'due_on' | 'signed_at'>[])
      (asked.get(x.doc_id) ?? asked.set(x.doc_id, []).get(x.doc_id)!).push(x);
    const read = progressWhere(db, 'signed_at IS NULL AND withdrawn_at IS NULL');
    // Who opened the published revision of each manual. Looked up by person, which is how the log is indexed.
    const openedBy = new Map<number, number[]>();
    for (const v of db.prepare(`SELECT DISTINCT v.revision_id, v.user_id FROM users u CROSS JOIN reading_views v ON v.user_id = u.id AND v.revision_id IN
      (SELECT MAX(r.id) FROM reading_revisions r JOIN reading_docs d ON d.id = r.doc_id WHERE d.kind = 'reference' AND r.published_at IS NOT NULL GROUP BY r.doc_id)`).all() as { revision_id: number; user_id: number }[])
      (openedBy.get(v.revision_id) ?? openedBy.set(v.revision_id, []).get(v.revision_id)!).push(v.user_id);
    const list = docs.map((d) => {
      const cur = current.get(d.id);
      const as = asked.get(d.id) ?? [];
      const open = as.filter((x) => !x.signed_at);
      const signedUsers = new Set(as.filter((x) => x.signed_at).map((x) => x.user_id));
      const outstanding = new Set(open.map((x) => x.user_id));
      for (const u of outstanding) signedUsers.delete(u);
      const reading = open.filter((x) => read(x.user_id, x.revision_id).pages > 0 && x.due_on >= onDate).length;
      const overdue = open.filter((x) => x.due_on < onDate).length;
      const nextDue = open.map((x) => x.due_on).sort()[0] ?? null;
      // Of the people it is for: the office or an auditor looking at it is not one of them.
      const aud = parseAudience(d.audience);
      const audience = d.kind === 'reference' ? new Set(all.filter((p) => inAudience(p, aud)).map((p) => p.id)) : null;
      const opened = audience && cur ? (openedBy.get(cur.id) ?? []).filter((u) => audience.has(u)).length : null;
      const audienceCount = audience?.size ?? null;
      return {
        ...settingsView(d), current: revView(cur, filename), draft: revView(drafts.get(d.id), filename), publishedAt: cur?.published_at ?? null,
        signed: signedUsers.size, total: signedUsers.size + outstanding.size, reading, overdue, nextDue, opened, audienceCount,
      };
    });
    const pub = list.filter((d) => d.status === 'published');
    // Everyone past their due date, a line for each document they owe, the longest late first.
    const late = (db.prepare(`SELECT a.user_id, a.doc_id, a.revision_id, a.due_on, a.reminded_at, u.name, d.title, d.not_current, r.rev, r.pages FROM reading_assignments a
      JOIN reading_docs d ON d.id = a.doc_id JOIN reading_revisions r ON r.id = a.revision_id JOIN users u ON u.id = a.user_id
      WHERE a.signed_at IS NULL AND a.withdrawn_at IS NULL AND d.status = 'published' AND a.due_on < ? ORDER BY a.due_on, u.name`).all(onDate) as { user_id: number; doc_id: number; revision_id: number; due_on: string; reminded_at: string | null; name: string; title: string; not_current: number; rev: string; pages: number }[])
      .map((x) => ({ userId: x.user_id, name: x.name, docId: x.doc_id, title: x.title, rev: x.rev, pages: x.pages, dueOn: x.due_on, daysLate: daysBetween(x.due_on, onDate), pagesSeen: read(x.user_id, x.revision_id).pages, notCurrent: !!x.not_current, remindedAt: x.reminded_at }));
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    return {
      docs: list, late,
      totals: {
        overdue: new Set(late.map((l) => l.userId)).size, // people, as on the Late tab
        onTime: pub.filter((d) => d.kind === 'sign').reduce((n, d) => n + (d.total - d.signed - d.overdue), 0),
        signed30: (db.prepare("SELECT COUNT(*) n FROM reading_assignments WHERE signed_at >= ?").get(since) as { n: number }).n,
        manuals: pub.filter((d) => d.kind === 'reference').length,
      },
    };
  });

  app.post('/reading', async (req) => {
    const a = g.allow(req, 'reading.manage');
    const b = Settings.extend({ revision: Revision, publish: z.boolean().default(false) }).parse(req.body);
    const f = fileOr400(b.revision.file);
    const at = nowIso();
    const id = Number(db.prepare(`INSERT INTO reading_docs (title, kind, audience, due_days, remind_before, remind_every, tell_chief, not_current, status, created_by, created_at, updated_at, category)
      VALUES (?,?,?,?,?,?,?,?, 'draft', ?,?,?,?)`).run(b.title, b.kind, JSON.stringify(b.audience), b.dueDays, JSON.stringify(b.remindBefore), b.remindEvery, b.tellChief ? 1 : 0, b.notCurrent ? 1 : 0, a.id, at, at, b.category).lastInsertRowid);
    const revId = Number(db.prepare('INSERT INTO reading_revisions (doc_id, rev, note, file_sha256, pages, resign, created_at, memo) VALUES (?,?,?,?,?,1,?,?)').run(id, b.revision.rev, b.revision.note, b.revision.file, f.pages, at, b.revision.memo ? JSON.stringify(b.revision.memo) : null).lastInsertRowid);
    g.log(req, 'reading.created', 'reading_doc', id, { title: b.title, kind: b.kind, category: b.category, memo: !!b.revision.memo, audience: b.audience, dueDays: b.dueDays, notCurrent: b.notCurrent, rev: b.revision.rev, pages: f.pages, file: f.filename });
    if (b.publish) return publish(req, id, revId);
    return { id, status: 'draft' };
  });

  /** Publishes a document's draft revision: from now on it is the one people read (and, with resign, sign). */
  const publish = (req: FastifyRequest, docId: number, revId: number) => db.transaction(() => publishNow(req, docId, revId)).immediate();
  function publishNow(req: FastifyRequest, docId: number, revId: number) {
    const a = requireActor(req);
    const d = docOr404(docId);
    const r = revOr404(revId);
    if (r.doc_id !== docId || r.published_at) throw new HttpError(409, 'That revision is already published.');
    const at = nowIso();
    const first = !currentRevision(db, docId);
    db.prepare('UPDATE reading_revisions SET published_at = ?, published_by = ?, resign = ? WHERE id = ?').run(at, a.id, first ? 1 : r.resign, revId);
    db.prepare("UPDATE reading_docs SET status = 'published', updated_at = ? WHERE id = ?").run(at, docId);
    const newly = sync(db);
    const mine = newly.filter((n) => n.docId === docId);
    readingNotices(db, { newly, publicUrl });
    g.log(req, 'reading.published', 'reading_doc', docId, { title: d.title, rev: r.rev, pages: r.pages, signAgain: first ? true : !!r.resign, asked: mine[0]?.userIds.length ?? 0, kind: d.kind });
    return { id: docId, status: 'published', asked: mine[0]?.userIds.length ?? 0 };
  }

  app.patch('/reading/:id', async (req) => {
    g.allow(req, 'reading.manage');
    const id = idParam(req);
    const d = docOr404(id);
    const b = Settings.parse(req.body);
    db.prepare('UPDATE reading_docs SET title = ?, kind = ?, audience = ?, due_days = ?, remind_before = ?, remind_every = ?, tell_chief = ?, not_current = ?, category = ?, updated_at = ? WHERE id = ?')
      .run(b.title, b.kind, JSON.stringify(b.audience), b.dueDays, JSON.stringify(b.remindBefore), b.remindEvery, b.tellChief ? 1 : 0, b.notCurrent ? 1 : 0, b.category, nowIso(), id);
    const before = settingsView(d);
    g.log(req, 'reading.changed', 'reading_doc', id, { title: b.title, changes: Object.entries(b).filter(([k, v]) => JSON.stringify((before as any)[k]) !== JSON.stringify(v)).map(([k, v]) => ({ field: k, from: (before as any)[k], to: v })) });
    if (d.status === 'published') syncNow();
    return { ok: true };
  });

  /** A new revision: kept as a draft, or published at once. */
  app.post('/reading/:id/revision', async (req) => {
    g.allow(req, 'reading.manage');
    const id = idParam(req);
    const d = docOr404(id);
    const b = Revision.extend({ publish: z.boolean().default(false) }).parse(req.body);
    const f = fileOr400(b.file);
    const old = draftOf(id);
    if (old) db.prepare('DELETE FROM reading_revisions WHERE id = ? AND published_at IS NULL AND NOT EXISTS (SELECT 1 FROM reading_views v WHERE v.revision_id = reading_revisions.id)').run(old.id);
    const revId = Number(db.prepare('INSERT INTO reading_revisions (doc_id, rev, note, file_sha256, pages, resign, created_at, memo) VALUES (?,?,?,?,?,?,?,?)').run(id, b.rev, b.note, b.file, f.pages, b.resign ? 1 : 0, nowIso(), b.memo ? JSON.stringify(b.memo) : null).lastInsertRowid);
    g.log(req, 'reading.revision_added', 'reading_doc', id, { title: d.title, rev: b.rev, pages: f.pages, file: f.filename, signAgain: b.resign, note: b.note });
    if (b.publish) return publish(req, id, revId);
    return { id, revisionId: revId, status: d.status };
  });

  app.post('/reading/:id/publish', async (req) => {
    g.allow(req, 'reading.manage');
    const id = idParam(req);
    const draft = draftOf(id);
    if (!draft) throw new HttpError(409, 'There is nothing new to publish.');
    return publish(req, id, draft.id);
  });

  app.post('/reading/:id/archive', async (req) => {
    g.allow(req, 'reading.manage');
    const id = idParam(req);
    const d = docOr404(id);
    const b = z.object({ archived: z.boolean() }).parse(req.body);
    const status = b.archived ? 'archived' : currentRevision(db, id) ? 'published' : 'draft';
    db.prepare('UPDATE reading_docs SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), id);
    g.log(req, b.archived ? 'reading.archived' : 'reading.restored', 'reading_doc', id, { title: d.title });
    syncNow(); // put back in use: the people asked again are told, with their new due date
    return { ok: true, status };
  });

  /** Ask the people still outstanding again, now: all of them, or one person (userId). */
  app.post('/reading/:id/remind', { config: { rateLimit: { max: 60, timeWindow: '10 minutes' } } }, async (req) => {
    g.allow(req, 'reading.manage');
    const id = idParam(req);
    const d = docOr404(id);
    const only = z.object({ userId: z.number().int().positive().optional() }).parse(req.body ?? {}).userId;
    syncNow();
    const open = (db.prepare(`SELECT a.id, a.user_id, a.due_on, r.rev, u.email, u.status FROM reading_assignments a JOIN reading_revisions r ON r.id = a.revision_id JOIN users u ON u.id = a.user_id
      WHERE a.doc_id = ? AND a.signed_at IS NULL AND a.withdrawn_at IS NULL`).all(id) as { id: number; user_id: number; due_on: string; rev: string; email: string; status: string }[]).filter((o) => only === undefined || o.user_id === only);
    const at = nowIso();
    const ins = db.prepare(`INSERT OR IGNORE INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status, link) VALUES (?,?,?,?,?,?,?,?,?)`);
    const base = publicUrl?.replace(/\/$/, '');
    const onDate = today();
    db.transaction(() => {
      for (const o of open) {
        const late = o.due_on < onDate;
        const subject = late ? `Overdue: ${d.title}` : `Reminder: ${d.title}`;
        const body = `Please read and sign ${d.title} (${o.rev}). ${late ? `It was due ${fmt(o.due_on)}.` : `It is due ${fmt(o.due_on)}.`}\nOpen it from Required reading in the app.`;
        ins.run(o.user_id, o.email, 'app', subject, body, `notice|app|reading:nudge:${o.id}:${at}|${o.user_id}`, at, 'delivered', '/my-reading');
        ins.run(o.user_id, o.email, 'email', subject, base ? `${body}\n\nOpen it: ${base}/my-reading` : body, `notice|email|reading:nudge:${o.id}:${at}|${o.user_id}`, at, 'queued', '/my-reading');
        db.prepare('UPDATE reading_assignments SET reminded_at = ? WHERE id = ?').run(at, o.id);
      }
      g.log(req, 'reading.reminded', 'reading_doc', id, { title: d.title, people: open.length, ...(only === undefined ? {} : { userId: only }) });
    }).immediate();
    return { reminded: open.length };
  });

  /** The company's calendar day of a moment: signing in the evening of the due date is on time. */
  const dayOf = (at: string) => today(new Date(at));

  /** One person's line on a document's trail. */
  function personRow(a: AssignmentRow, rev: RevRow, name: string, onDate: string, p: Read) {
    const state = stateOf(a, p.pages > 0, onDate);
    const signedOn = a.signed_at ? dayOf(a.signed_at) : null;
    return {
      userId: a.user_id, name, assignedAt: a.assigned_at, dueOn: a.due_on, firstOpened: p.firstOpened, pagesSeen: p.pages, pages: rev.pages,
      seconds: p.seconds, signedAt: a.signed_at, rev: rev.rev, state, remindedAt: a.reminded_at,
      quick: !!a.signed_at && p.seconds < rev.pages * QUICK_SECONDS_PER_PAGE,
      daysLate: !a.signed_at && a.due_on < onDate ? daysBetween(a.due_on, onDate) : signedOn && signedOn > a.due_on ? daysBetween(a.due_on, signedOn) : 0,
    };
  }

  /** Everyone who opened a revision, with how much of it they read. */
  const readersOf = (revId: number, names: Map<number, string>) => (db.prepare(`SELECT v.user_id, COUNT(DISTINCT v.page) AS pages, SUM(v.seconds) AS seconds, MIN(v.at) AS first, MAX(v.at) AS last
    FROM users u CROSS JOIN reading_views v ON v.user_id = u.id AND v.revision_id = ? GROUP BY v.user_id`).all(revId) as { user_id: number; pages: number; seconds: number; first: string; last: string }[])
    .map((v) => ({ userId: v.user_id, name: names.get(v.user_id) ?? '?', pagesSeen: v.pages, seconds: v.seconds, firstOpened: v.first, lastAt: v.last }));

  app.get('/reading/:id', async (req) => {
    g.allow(req, 'reading.view');
    const id = idParam(req);
    syncNow();
    const d = docOr404(id);
    const onDate = today();
    const revs = db.prepare('SELECT * FROM reading_revisions WHERE doc_id = ? ORDER BY id DESC').all(id) as RevRow[];
    const revById = new Map(revs.map((r) => [r.id, r]));
    const names = new Map((db.prepare('SELECT id, name FROM users').all() as { id: number; name: string }[]).map((u) => [u.id, u.name]));
    const as = db.prepare('SELECT * FROM reading_assignments WHERE doc_id = ? ORDER BY id DESC').all(id) as AssignmentRow[];
    // One line per person: what is asked of them now, or else their latest signature.
    const byUser = new Map<number, AssignmentRow>();
    for (const a of as) {
      if (a.withdrawn_at && !a.signed_at) continue;
      const cur = byUser.get(a.user_id);
      if (!cur || (!a.signed_at && cur.signed_at)) byUser.set(a.user_id, a);
    }
    const read = progressWhere(db, 'doc_id = ?', id);
    const rows = [...byUser.values()].map((a) => personRow(a, revById.get(a.revision_id)!, names.get(a.user_id) ?? '?', onDate, read(a.user_id, a.revision_id))).sort((x, y) => x.name.localeCompare(y.name));
    const cur = currentRevision(db, id);
    const views = d.kind === 'reference' && cur ? readersOf(cur.id, names) : [];
    return {
      ...settingsView(d), current: revView(cur), draft: revView(draftOf(id)),
      revisions: revs.filter((r) => r.published_at).map((r) => ({ ...revView(r)!, signed: as.filter((a) => a.revision_id === r.id && a.signed_at).length })),
      people: rows, readers: views,
    };
  });

  /** Everything one person did with a document, in order: given it, reminded, each page opened, signed. */
  app.get('/reading/:id/people/:userId', async (req) => {
    g.allow(req, 'reading.view');
    const id = idParam(req);
    const userId = Number((req.params as { userId: string }).userId);
    if (!Number.isInteger(userId) || userId <= 0) throw new HttpError(400, 'Bad id');
    const d = docOr404(id);
    const user = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(userId) as { id: number; name: string; email: string } | undefined;
    if (!user) throw new HttpError(404, 'No such person.');
    const revs = new Map((db.prepare('SELECT * FROM reading_revisions WHERE doc_id = ?').all(id) as RevRow[]).map((r) => [r.id, r]));
    const as = db.prepare('SELECT * FROM reading_assignments WHERE doc_id = ? AND user_id = ? ORDER BY id').all(id, userId) as AssignmentRow[];
    const events: { at: string; kind: string; text: string; rev?: string; page?: number; seconds?: number; device?: string | null }[] = [];
    for (const a of as) {
      const r = revs.get(a.revision_id)!;
      events.push({ at: a.assigned_at, kind: 'assigned', text: `Asked to read and sign ${r.rev}, due ${fmt(a.due_on)}`, rev: r.rev });
      for (const n of db.prepare("SELECT created_at, subject FROM notifications WHERE user_id = ? AND channel = 'app' AND (dedupe_key LIKE ? OR dedupe_key LIKE ?) ORDER BY created_at")
        .all(userId, `notice|app|reading:remind:${a.id}:%`, `notice|app|reading:nudge:${a.id}:%`) as { created_at: string; subject: string }[])
        events.push({ at: n.created_at, kind: 'reminder', text: `Reminder sent: ${n.subject}` });
      if (a.signed_at) events.push({ at: a.signed_at, kind: 'signed', text: a.statement ?? 'Signed', rev: r.rev });
      if (a.withdrawn_at && !a.signed_at) events.push({ at: a.withdrawn_at, kind: 'withdrawn', text: 'No longer asked of them' });
    }
    for (const v of db.prepare(`SELECT v.page, v.at, v.seconds, v.device, r.rev FROM reading_views v JOIN reading_revisions r ON r.id = v.revision_id WHERE r.doc_id = ? AND v.user_id = ? ORDER BY v.id`).all(id, userId) as { page: number; at: string; seconds: number; device: string | null; rev: string }[])
      events.push({ at: v.at, kind: 'page', text: `Page ${v.page}`, page: v.page, seconds: v.seconds, device: v.device, rev: v.rev });
    events.sort((a, b) => a.at.localeCompare(b.at));
    const last = as.filter((a) => !a.withdrawn_at || a.signed_at).at(-1);
    const signed = [...as].reverse().find((a) => a.signed_at);
    return {
      doc: { id: d.id, title: d.title }, person: { id: user.id, name: user.name },
      summary: last ? personRow(last, revs.get(last.revision_id)!, user.name, today(), progressWhere(db, 'id = ?', last.id)(userId, last.revision_id)) : null,
      signature: signed ? { at: signed.signed_at, statement: signed.statement, sha256: signed.signature_sha256, rev: revs.get(signed.revision_id)!.rev, png: signatureOf(signed.id) } : null,
      events,
    };
  });
  const signatureOf = (assignmentId: number) => {
    const r = db.prepare('SELECT signature_enc FROM reading_assignments WHERE id = ?').get(assignmentId) as { signature_enc: string | null };
    if (!r?.signature_enc) return null;
    return `data:image/png;base64,${decryptBuffer(key, Buffer.from(r.signature_enc, 'base64')).toString('base64')}`;
  };

  /** The trail as a PDF for an inspector: the document, its revisions, and every person's line. */
  app.get('/reading/:id/export', async (req, reply) => {
    const a = g.allow(req, 'reading.view');
    const id = idParam(req);
    syncNow();
    const d = docOr404(id);
    const onDate = today();
    const revs = db.prepare('SELECT * FROM reading_revisions WHERE doc_id = ? AND published_at IS NOT NULL ORDER BY id').all(id) as RevRow[];
    const revById = new Map(revs.map((r) => [r.id, r]));
    const names = new Map((db.prepare('SELECT id, name FROM users').all() as { id: number; name: string }[]).map((u) => [u.id, u.name]));
    const as = db.prepare('SELECT * FROM reading_assignments WHERE doc_id = ? ORDER BY id').all(id) as AssignmentRow[];
    const doc = await PDFDocument.create();
    doc.setTitle(`Required reading: ${d.title}`);
    const w = new Writer(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold), `Required reading: ${d.title} · made ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC by ${a.name}`);
    w.text(`Required reading: ${d.title}`, { size: 16, bold: true, gap: 6 });
    const aud = parseAudience(d.audience);
    const tagNames = aud.kind === 'tags' ? (db.prepare(`SELECT name FROM tags WHERE id IN (${aud.tags.map(() => '?').join(',') || 'NULL'})`).all(...aud.tags) as { name: string }[]).map((t) => t.name)
      : aud.kind === 'departments' ? departmentRows(db).filter((x) => (aud.departments ?? []).includes(x.id)).map((x) => x.name) : [];
    w.text(`${d.kind === 'sign' ? 'Must be read and signed' : 'Reference only, no sign-off'}. For: ${aud.kind === 'everyone' ? 'everyone' : aud.kind === 'roles' ? aud.roles.map((r) => ROLE_WORDS[r] ?? r).join(', ') : tagNames.join(', ')}.${d.kind === 'sign' ? ` Due ${d.due_days} days after a person gets it.${d.not_current ? ' Overdue counts as not current.' : ''}` : ''}`, { color: [0.35, 0.35, 0.4], gap: 4 });
    w.text(`Pages were shown one at a time, view only, and each page opened was logged. ${d.kind === 'sign' ? 'Signing was possible only after every page had been seen. Signatures cannot be changed or deleted. ' : ''}Times are ${timeZone().split('/').pop()!.replace(/_/g, ' ')} time.`, { color: [0.35, 0.35, 0.4], gap: 10 });
    w.bar('Revisions');
    w.table([{ h: 'Revision', w: 60 }, { h: 'Published', w: 90 }, { h: 'Pages', w: 40 }, { h: 'Everyone signed again', w: 80 }, { h: 'What changed', w: 220 }],
      revs.map((r) => [r.rev, r.published_at ? fmt(dayOf(r.published_at)) : '—', String(r.pages), r.resign ? 'Yes' : 'No', r.note ?? '']));
    const signatures = as.filter((x) => x.signed_at).length;
    if (d.kind === 'sign' || signatures) w.bar('People', `${signatures} signature${signatures === 1 ? '' : 's'}`);
    const read = progressWhere(db, 'doc_id = ?', id);
    const rows = as.filter((x) => x.signed_at || !x.withdrawn_at).map((x) => personRow(x, revById.get(x.revision_id)!, names.get(x.user_id) ?? '?', onDate, read(x.user_id, x.revision_id)))
      .sort((p, q) => p.name.localeCompare(q.name) || (p.signedAt ?? '').localeCompare(q.signedAt ?? ''));
    const STATE: Record<string, string> = { signed: 'Signed', reading: 'Reading', not_opened: 'Not opened', overdue: 'Overdue', withdrawn: 'No longer asked' };
    const mins = (s: number) => (s < 60 ? `${s} s` : `${Math.round(s / 60)} min`);
    const stamp = (at: string) => `${dayOf(at)} ${new Date(at).toLocaleTimeString('en-CA', { timeZone: timeZone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;
    if (d.kind === 'sign' || signatures) w.table([{ h: 'Name', w: 90 }, { h: 'Rev', w: 40 }, { h: 'Given', w: 60 }, { h: 'Due', w: 60 }, { h: 'Pages seen', w: 50 }, { h: 'Time reading', w: 50 }, { h: 'Signed', w: 90 }, { h: 'Status', w: 60 }],
      rows.map((p) => [p.name, p.rev, fmt(dayOf(p.assignedAt)), fmt(p.dueOn), `${p.pagesSeen} of ${p.pages}`, mins(p.seconds), p.signedAt ? stamp(p.signedAt) : '—', `${STATE[p.state]}${p.quick ? ' (quick read)' : ''}${p.daysLate ? `, ${p.daysLate} day${p.daysLate === 1 ? '' : 's'} late` : ''}`]));
    if (d.kind === 'reference') {
      const cur = currentRevision(db, id);
      const readers = cur ? readersOf(cur.id, names).sort((p, q) => p.name.localeCompare(q.name)) : [];
      w.bar(`Opened ${cur?.rev ?? ''}`.trim(), `${readers.length} ${readers.length === 1 ? 'person' : 'people'}`);
      w.table([{ h: 'Name', w: 150 }, { h: 'Pages seen', w: 70 }, { h: 'Time reading', w: 70 }, { h: 'First opened', w: 100 }, { h: 'Last opened', w: 100 }],
        readers.map((r) => [r.name, `${r.pagesSeen} of ${cur!.pages}`, mins(r.seconds), stamp(r.firstOpened), stamp(r.lastAt)]));
    }
    g.log(req, 'reading.exported', 'reading_doc', id, { title: d.title, people: rows.length });
    const bytes = Buffer.from(await doc.save());
    return reply.header('content-type', 'application/pdf').header('cache-control', 'no-store')
      .header('content-disposition', contentDisposition('attachment', `Required reading - ${d.title} - ${onDate}.pdf`)).send(bytes);
  });

  /** A person's required reading, for their binder in the office app. */
  app.get('/pilots/:id/reading', async (req) => {
    g.allow(req, 'reading.view');
    const pilotId = idParam(req);
    const p = db.prepare('SELECT user_id FROM pilots WHERE id = ?').get(pilotId) as { user_id: number | null } | undefined;
    if (!p) throw new HttpError(404, 'No such pilot.');
    syncNow();
    if (p.user_id == null) return { toSign: [], signed: [], library: [], notCurrent: [] };
    const mine = myReading(db, p.user_id);
    const blockers = db.prepare(`SELECT d.title FROM reading_assignments a JOIN reading_docs d ON d.id = a.doc_id WHERE a.user_id = ? AND a.signed_at IS NULL AND a.withdrawn_at IS NULL
      AND a.due_on < ? AND d.status = 'published' AND d.not_current = 1`).all(p.user_id, today()) as { title: string }[];
    const read = progressWhere(db, 'user_id = ? AND signed_at IS NOT NULL', p.user_id);
    const dueOf = new Map((db.prepare('SELECT revision_id, due_on FROM reading_assignments WHERE user_id = ? AND signed_at IS NOT NULL ORDER BY id DESC').all(p.user_id) as { revision_id: number; due_on: string }[]).map((a) => [a.revision_id, a.due_on]));
    const signed = mine.signed.map((s) => {
      const pr = read(p.user_id!, s.revisionId);
      const dueOn = dueOf.get(s.revisionId)!;
      return { ...s, seconds: pr.seconds, pagesSeen: pr.pages, dueOn, daysLate: Math.max(0, daysBetween(dueOn, dayOf(s.signedAt))) };
    });
    return { userId: p.user_id, toSign: mine.toSign, signed, library: mine.library, notCurrent: blockers.map((b) => b.title) };
  });

  // ---------------- the reader ----------------

  app.get('/my/reading', async (req) => {
    const a = requireActor(req);
    syncNow();
    return myReading(db, a.id);
  });

  const revParam = (req: FastifyRequest) => idParam(req);
  const mayManage = (req: FastifyRequest) => app.ctx.policy.can(requireActor(req), 'reading.view');

  app.get('/reading/rev/:id', async (req) => {
    const a = requireActor(req);
    const revId = revParam(req);
    const mode = accessTo(db, a.id, revId, mayManage(req));
    if (!mode) throw new HttpError(404, 'No such document.');
    const r = revOr404(revId);
    const d = docOr404(r.doc_id);
    const p = progressOf(db, a.id, revId);
    const as = mode === 'sign' ? db.prepare('SELECT due_on FROM reading_assignments WHERE user_id = ? AND revision_id = ? AND signed_at IS NULL AND withdrawn_at IS NULL').get(a.id, revId) as { due_on: string } : null;
    return {
      revisionId: r.id, docId: d.id, title: d.title, rev: r.rev, note: r.note, pages: r.pages, mode, kind: d.kind, seen: p.seen, seconds: p.seconds,
      // The page they were last on, so the document opens there again.
      lastPage: (db.prepare('SELECT page FROM reading_views WHERE user_id = ? AND revision_id = ? ORDER BY id DESC LIMIT 1').get(a.id, revId) as { page: number } | undefined)?.page ?? null,
      dueOn: as?.due_on ?? null, statement: statementFor(a.name, d.title, r.rev), reader: a.name, preview: mode === 'read' && d.kind === 'sign' && !db.prepare('SELECT 1 FROM reading_assignments WHERE user_id = ? AND revision_id = ? AND signed_at IS NOT NULL').get(a.id, revId),
    };
  });

  app.get('/reading/rev/:id/page/:n', { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } }, async (req, reply) => {
    const a = requireActor(req);
    const revId = revParam(req);
    const n = Number((req.params as { n: string }).n);
    if (!accessTo(db, a.id, revId, mayManage(req))) throw new HttpError(404, 'No such document.');
    const r = revOr404(revId);
    if (!Number.isInteger(n) || n < 1 || n > r.pages) throw new HttpError(404, 'No such page.');
    const k = `${r.file_sha256}:${n}`;
    let png = cache.get(k);
    if (!png) {
      let job = drawing.get(k);
      if (!job) {
        job = (async () => Buffer.from((await offthread('readingPage', loadFile(db, key, r.file_sha256), n)).png))().finally(() => drawing.delete(k));
        drawing.set(k, job);
      }
      png = await job;
      cache.set(k, png);
      // Drawing takes a moment: it is not sent if it was taken away from them meanwhile.
      if (!accessTo(db, a.id, revId, mayManage(req))) throw new HttpError(404, 'No such document.');
    }
    pagesSent.sent(a.id, revId, n);
    // Not to be kept by the browser or anything in between: the page is drawn again when it is next opened.
    return reply.header('content-type', 'image/png').header('cache-control', 'no-store, private').header('x-robots-tag', 'noindex').send(png);
  });

  /** A page was on screen for this long. Sent as the reader leaves each page (and on closing). */
  app.post('/reading/rev/:id/view', { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }, async (req) => {
    const a = requireActor(req);
    const revId = revParam(req);
    const b = z.object({ page: z.number().int().min(1), seconds: z.number().int().min(0).max(3600) }).parse(req.body);
    if (!accessTo(db, a.id, revId, mayManage(req))) throw new HttpError(404, 'No such document.');
    const r = revOr404(revId);
    if (b.page > r.pages) throw new HttpError(400, 'No such page.');
    const seconds = pagesSent.seconds(a.id, revId, b.page, b.seconds);
    if (seconds === null) throw new HttpError(409, 'Open this page again, so the time on it can be counted.'); // the reader fetches it again by itself
    db.prepare('INSERT INTO reading_views (revision_id, user_id, page, at, seconds, device) VALUES (?,?,?,?,?,?)').run(revId, a.id, b.page, nowIso(), seconds, deviceOf(req.headers['user-agent']));
    const p = progressOf(db, a.id, revId);
    return { seen: p.seen };
  });

  app.post('/reading/rev/:id/sign', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const a = requireActor(req);
    const revId = revParam(req);
    const b = z.object({ signature: z.string().max(450_000) }).parse(req.body);
    if (accessTo(db, a.id, revId, false) !== 'sign') throw new HttpError(409, 'There is nothing to sign here: it may already be signed.');
    const r = revOr404(revId);
    const d = docOr404(r.doc_id);
    const p = progressOf(db, a.id, revId);
    const missing = Array.from({ length: r.pages }, (_, i) => i + 1).filter((n) => !p.seen.includes(n));
    if (missing.length) throw new HttpError(409, `Read every page first: ${missing.length} page${missing.length === 1 ? '' : 's'} still to go (${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}).`);
    const png = decodeSignature(b.signature);
    const statement = statementFor(a.name, d.title, r.rev);
    const at = nowIso();
    const asg = db.prepare('SELECT id, due_on FROM reading_assignments WHERE user_id = ? AND revision_id = ? AND signed_at IS NULL AND withdrawn_at IS NULL').get(a.id, revId) as { id: number; due_on: string };
    // The signature and its line in the audit log are saved together, or neither is.
    db.transaction(() => {
      db.prepare('UPDATE reading_assignments SET signed_at = ?, statement = ?, signature_enc = ?, signature_sha256 = ?, signed_ip = ?, signed_device = ? WHERE id = ?')
        .run(at, statement, encryptBuffer(key, png).toString('base64'), sha256(png), req.ip, deviceOf(req.headers['user-agent']), asg.id);
      // The "to read" notices are done with once it is signed.
      db.prepare("UPDATE notifications SET read_at = ? WHERE user_id = ? AND channel = 'app' AND read_at IS NULL AND (dedupe_key LIKE ? OR dedupe_key LIKE ? OR dedupe_key LIKE ?)")
        .run(at, a.id, `notice|app|reading:new:${asg.id}:%`, `notice|app|reading:remind:${asg.id}:%`, `notice|app|reading:nudge:${asg.id}:%`);
      db.prepare("UPDATE notifications SET status = 'not_needed' WHERE user_id = ? AND channel = 'email' AND status = 'queued' AND (dedupe_key LIKE ? OR dedupe_key LIKE ?)")
        .run(a.id, `notice|email|reading:remind:${asg.id}:%`, `notice|email|reading:nudge:${asg.id}:%`);
      g.log(req, 'reading.signed', 'reading_doc', d.id, { title: d.title, rev: r.rev, pages: r.pages, seconds: p.seconds, statement, late: asg.due_on < today(), signature: sha256(png).slice(0, 16) });
    }).immediate();
    const next = myReading(db, a.id).toSign[0] ?? null;
    return { signedAt: at, statement, next };
  });

  // Daily: reminders before the due date and after it is missed, and the chief pilot told about anyone overdue.
  let timer: NodeJS.Timeout | null = null;
  app.addHook('onReady', async () => {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    const run = () => {
      try {
        const mark = (db.prepare("SELECT value FROM settings WHERE key = 'job.readingReminders'").get() as { value: string } | undefined)?.value;
        const day = today();
        const hour = Number(new Intl.DateTimeFormat('en-CA', { timeZone: app.ctx.cfg.timezone, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
        syncNow();
        clearUnusedFiles(db);
        if (mark === day || hour < 7) return;
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('job.readingReminders', ?)").run(day);
        const r = readingNotices(db, { publicUrl, remind: true });
        if (r.sent) app.log.info(r, 'reading reminders');
      } catch (e) { app.log.error(e, 'reading reminders failed'); }
    };
    timer = setInterval(run, 10 * 60_000);
    timer.unref();
  });
  app.addHook('onClose', async () => { if (timer) clearInterval(timer); });
}
