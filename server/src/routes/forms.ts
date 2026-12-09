// Check forms: templates (made in the app, or from the company's own blank PDF forms), their published versions,
// and filling and signing a form for a pilot. Templates are managed by admins; filling needs form.sign.
import { heldBack, heldWhy } from '../lib/mailer.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { offthread } from '../lib/offthread.js';
import { guard, idParam, HttpError, contentDisposition } from './util.js';
import { requireActor } from '../app.js';
import { audit } from '../security/audit.js';
import { nowIso } from '../db/db.js';
import {
  FieldDef, validateFormData, resultField, formResult, hasOwnResult, dateField, decodeSignature, gradeOptions, putFormFile, getFormFile, checkFields, publishTemplate,
  type TemplateRow, type VersionRow, type Signer,
} from '../lib/forms.js';
import { fillablePdf } from '../lib/formFillable.js';
import { readFormPdf, sanitizeFormPdf, MAX_FORM_PDF, MAX_FORM_FIELDS, FormPdfError } from '../lib/formPdf.js';
import { checkPages, coverageProblems, softPages, sameBox, type PageSeen, type Review as PageReviews } from '../lib/formCoverage.js';
import { brandFor } from '../lib/branding.js';
import { assertActivePilot, createRecord, decideRecord, previewExpiry } from '../lib/records.js';
import { makeApprovalNotices } from '../lib/approvalNotices.js';
import { Workflow, workflowOf, defaultWorkflow, checkWorkflow, whyNotSign, whoMatches, mayView, mayBringOutsider, liveSignatures, stepOf, mayOpenDocument, type SubmissionRow } from '../lib/formFlow.js';
import { encryptBuffer, decryptBuffer } from '../security/crypto.js';
import { hatFor, type Actor } from '../security/permissions.js';
import nodeCrypto from 'node:crypto';
import { randomToken, sha256 } from '../security/crypto.js';
import { sniffMime } from '../lib/documents.js';
import { safeName } from '../storage/types.js';
import { getProfile, MASKED_FIELDS } from '../lib/pilots.js';
import { today } from '../rules/dates.js';

// What an admin decided in the page-by-page check: boxes that are not answer boxes, pages complete as they are.
const Review = z.object({ pages: z.record(z.string().regex(/^\d{1,3}$/), z.object({ ok: z.boolean().optional(), dismissed: z.array(z.array(z.number()).length(4)).max(5000).optional() })).optional() });
const TemplateBody = z.object({ name: z.string().trim().min(1).max(120), itemId: z.number().int().nullable().optional(), fields: z.array(FieldDef).max(MAX_FORM_FIELDS), workflow: Workflow.optional(), review: Review.optional() });
/** Raised whenever the way pages are read changes, so stored readings are made again. */
const ANALYSIS_VERSION = 2;
/** How long an offline kit stays on an iPad (web/src/offline/vault.ts), and so the oldest form it can send. */
export const OFFLINE_DAYS = 14;
interface OfflineNote { note: string; detail: { filledAt: string; receivedAt: string; clientId: string; imported?: boolean; olderVersion?: number; currentVersion?: number | null } }

export async function formRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);
  const notices = makeApprovalNotices(db, ctx.policy, ctx.cfg.publicUrl);

  const templateOr404 = (id: number) => {
    const t = db.prepare('SELECT * FROM form_templates WHERE id = ?').get(id) as TemplateRow | undefined;
    if (!t) throw new HttpError(404, 'No such form');
    return t;
  };
  const pagesOf = (sha: string | null) => (sha ? JSON.parse((db.prepare('SELECT pages FROM form_files WHERE sha256 = ?').get(sha) as { pages: string }).pages) as { w: number; h: number }[] : null);
  /** What the app saw on each page of a blank form (lib/formDetect.ts): read once per file, off the main thread, and
   *  kept. Every page has an entry; a page that failed says so. */
  async function seenOn(sha: string, again = false): Promise<PageSeen[]> {
    const row = db.prepare('SELECT analysis FROM form_files WHERE sha256 = ?').get(sha) as { analysis: string | null };
    if (row.analysis && !again) { const a = JSON.parse(row.analysis) as { v: number; pages: PageSeen[] }; if (a.v === ANALYSIS_VERSION) return a.pages; }
    const file = getFormFile(db, key, sha)!;
    let pages: PageSeen[];
    try { pages = await offthread('detectPages', file.pdf); }
    catch (e) { pages = file.pages.map(() => ({ boxes: [], scanned: false, dpi: null, words: 0, lines: 0, error: String((e as Error).message ?? e).slice(0, 200) })); }
    // Exactly one entry per page of the file, whatever the reader returned.
    pages = file.pages.map((_, i) => pages[i] ?? { boxes: [], scanned: false, dpi: null, words: 0, lines: 0, error: 'this page was not read' });
    db.prepare('UPDATE form_files SET analysis = ? WHERE sha256 = ?').run(JSON.stringify({ v: ANALYSIS_VERSION, pages }), sha);
    return pages;
  }
  const reviewOf = (t: TemplateRow): PageReviews => (t.review ? JSON.parse(t.review) : {});
  /** The page-by-page check of a form made from a PDF, as it stands now. */
  async function pageChecks(t: TemplateRow) {
    if (!t.pdf_sha256) return null;
    const seen = await seenOn(t.pdf_sha256);
    return { seen, checks: checkPages(pagesOf(t.pdf_sha256)!.length, seen, JSON.parse(t.fields) as FieldDef[], reviewOf(t)) };
  }
  const nameTaken = (e: unknown) => /UNIQUE constraint failed: form_templates.name/.test(String((e as Error).message));

  // ---------- For filling: the current version of each published form ----------
  app.get('/forms/templates', async (req) => {
    const a = g.allow(req, 'pilots.list');
    const rows = db.prepare(`SELECT t.id, v.version, v.name, v.item_id, v.fields, v.pdf_sha256, v.workflow FROM form_templates t
      JOIN form_template_versions v ON v.template_id = t.id AND v.version = t.current_version WHERE t.status = 'published' ORDER BY v.name`).all() as any[];
    // Only the forms this person may start (they sign the first step); the pilot is checked when the form is signed.
    return {
      grades: gradeOptions,
      templates: rows.map((t) => ({ ...t, wf: workflowOf(t.workflow) })).filter((t) => a.role !== 'pilot' && a.role !== 'auditor' && whoMatches(db, a, t.wf.steps[0].who))
        .map((t) => ({ id: t.id, version: t.version, name: t.name, item_id: t.item_id, fields: JSON.parse(t.fields), fromPdf: !!t.pdf_sha256, steps: t.wf.steps.map((s: { name: string }) => s.name) })),
    };
  });

  // ---------- Managing templates (admins) ----------
  function manageView(t: TemplateRow) {
    const versions = db.prepare(`SELECT v.version, v.published_at, v.note, u.name AS published_by, (SELECT COUNT(*) FROM form_submissions s WHERE s.template_id = v.template_id AND s.template_version = v.version) AS used
      FROM form_template_versions v LEFT JOIN users u ON u.id = v.published_by WHERE v.template_id = ? ORDER BY v.version DESC`).all(t.id);
    const file = t.pdf_sha256 ? db.prepare('SELECT filename, size, pages FROM form_files WHERE sha256 = ?').get(t.pdf_sha256) as any : null;
    return {
      id: t.id, name: t.name, itemId: t.item_id, fields: JSON.parse(t.fields), review: reviewOf(t), status: t.status, version: t.current_version, changed: !!t.changed, updatedAt: t.updated_at,
      workflow: t.workflow ? workflowOf(t.workflow) : null,
      pdf: file ? { filename: file.filename, size: file.size, pages: JSON.parse(file.pages) } : null, versions,
      // The version in use, to show what publishing would change.
      published: t.current_version ? JSON.parse((db.prepare('SELECT fields FROM form_template_versions WHERE template_id = ? AND version = ?').get(t.id, t.current_version) as { fields: string }).fields) : null,
    };
  }
  app.get('/forms/templates/manage', async (req) => {
    g.allow(req, 'training.manage');
    return (db.prepare('SELECT * FROM form_templates ORDER BY name').all() as TemplateRow[]).map(manageView);
  });
  /** One form for the editor, with what the app saw on each page (the editor runs the page-by-page check live). */
  async function editView(t: TemplateRow) {
    const seen = t.pdf_sha256 ? await seenOn(t.pdf_sha256) : null;
    return { ...manageView(t), seen, soft: softPages(seen) };
  }
  app.get('/forms/templates/:id', async (req) => {
    g.allow(req, 'training.manage');
    return editView(templateOr404(idParam(req)));
  });

  function checkItem(itemId: number | null | undefined) {
    if (itemId != null && !db.prepare('SELECT 1 FROM training_items WHERE id = ?').get(itemId)) throw new HttpError(400, 'No such binder item');
  }

  app.post('/forms/templates', async (req) => {
    const a = g.allow(req, 'training.manage');
    const b = TemplateBody.parse(req.body);
    checkItem(b.itemId);
    const wf = b.workflow ?? defaultWorkflow();
    const problems = [...checkFields(b.fields, null), ...checkWorkflow(db, wf, b.fields)];
    if (problems.length) throw new HttpError(400, problems.join(' '));
    try {
      const id = Number(db.prepare("INSERT INTO form_templates (name, item_id, fields, status, changed, updated_at, workflow) VALUES (?,?,?, 'draft', 1, ?, ?)").run(b.name, b.itemId ?? null, JSON.stringify(b.fields), nowIso(), JSON.stringify(wf)).lastInsertRowid);
      g.log(req, 'form_template.created', 'form_template', id, { name: b.name, fields: b.fields.length, by: a.id });
      return { id };
    } catch (e) { if (nameTaken(e)) throw new HttpError(409, 'A form with that name already exists.'); throw e; }
  });

  app.put('/forms/templates/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    const b = TemplateBody.parse(req.body);
    checkItem(b.itemId);
    const pages = pagesOf(t.pdf_sha256);
    const wf = b.workflow ?? (t.workflow ? workflowOf(t.workflow) : null);
    const problems = [...checkFields(b.fields, pages?.length ?? null), ...(wf ? checkWorkflow(db, wf, b.fields) : [])];
    if (problems.length) throw new HttpError(400, problems.join(' '));
    try {
      db.prepare('UPDATE form_templates SET name = ?, item_id = ?, fields = ?, workflow = ?, review = ?, changed = 1, updated_at = ? WHERE id = ?').run(b.name, b.itemId ?? null, JSON.stringify(b.fields), wf ? JSON.stringify(wf) : null, b.review ? JSON.stringify(b.review) : t.review, nowIso(), id);
    } catch (e) { if (nameTaken(e)) throw new HttpError(409, 'A form with that name already exists.'); throw e; }
    // Who may sign and see a form is a permission: each change is in the audit log with the new lists.
    if (b.workflow && JSON.stringify(b.workflow) !== JSON.stringify(t.workflow ? workflowOf(t.workflow) : null)) g.log(req, 'form_template.permissions_changed', 'form_template', id, { name: b.name, workflow: b.workflow, before: t.workflow ? workflowOf(t.workflow) : null });
    // A page passed as "nothing to fill in" or boxes set aside as "not answer boxes" is a decision about the form's
    // completeness: it is in the audit log.
    if (b.review && JSON.stringify(b.review) !== (t.review ?? '{}')) g.log(req, 'form_template.pages_reviewed', 'form_template', id, { name: b.name, pages: Object.fromEntries(Object.entries(b.review.pages ?? {}).map(([k, v]) => [Number(k) + 1, { complete: !!v.ok, notAnswerBoxes: v.dismissed?.length ?? 0 }])) });
    g.log(req, 'form_template.updated', 'form_template', id, { name: b.name, fields: b.fields.length });
    return editView(templateOr404(id));
  });

  /** A blank PDF form from an upload: checked for viruses, scripts taken out, its fillable fields read. */
  async function blankForm(req: FastifyRequest) {
    const file = await req.file({ limits: { fileSize: MAX_FORM_PDF } });
    if (!file) throw new HttpError(400, 'No file was sent.');
    const data = await file.toBuffer().catch((e) => {
      if ((e as any).code === 'FST_REQ_FILE_TOO_LARGE') throw new HttpError(413, 'Blank forms must be 15 MB or smaller.');
      throw e;
    });
    if (file.file.truncated) throw new HttpError(413, 'Blank forms must be 15 MB or smaller.');
    if (sniffMime(data) !== 'application/pdf') throw new HttpError(400, 'Upload the blank form as a PDF.');
    const scan = await ctx.scanner.scan(data).catch((e) => {
      g.log(req, 'security.scan_failed', 'upload', undefined, { filename: file.filename, error: (e as Error).message.slice(0, 300) });
      throw new HttpError(503, 'The file could not be checked for viruses right now. Try again in a few minutes.');
    });
    if (!scan.clean) {
      g.log(req, 'security.malware_blocked', 'upload', undefined, { filename: file.filename, size: data.length, engine: scan.engine, threat: scan.threat });
      throw new HttpError(400, 'The virus scan flagged this file, so it was not accepted.');
    }
    try {
      const clean = await sanitizeFormPdf(data);
      const read = await readFormPdf(clean.pdf);
      const f = file.fields as Record<string, any>;
      const name = f.name?.type === 'field' ? String(f.name.value).trim().slice(0, 120) : '';
      return { ...clean, ...read, filename: safeName(file.filename || 'form.pdf'), name };
    } catch (e) { if (e instanceof FormPdfError) throw new HttpError(400, e.message); throw e; }
  }

  app.post('/forms/templates/upload', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'training.manage');
    const f = await blankForm(req);
    const name = f.name || f.title || f.filename.replace(/\.pdf$/i, '');
    try {
      const { id, sha } = db.transaction(() => { // saved with its audit entry
        const sha = putFormFile(db, key, { pdf: f.pdf, pages: f.pages, filename: f.filename, by: a.id });
        const id = Number(db.prepare("INSERT INTO form_templates (name, item_id, fields, status, pdf_sha256, changed, updated_at, workflow) VALUES (?, NULL, ?, 'draft', ?, 1, ?, ?)")
          .run(name.slice(0, 120), JSON.stringify(f.fields), sha, nowIso(), JSON.stringify(defaultWorkflow())).lastInsertRowid);
        g.log(req, 'form_template.uploaded', 'form_template', id, { name, filename: f.filename, pages: f.pages.length, fields: f.fields.length, perPage: f.pages.map((_, i) => f.fields.filter((x) => x.place?.page === i).length), problems: f.problems.length ? f.problems : undefined, scriptsRemoved: f.removed });
        return { id, sha };
      })();
      // Every page is looked at now, so the editor opens on the page-by-page check.
      const seen = await seenOn(sha);
      const checks = checkPages(f.pages.length, seen, f.fields, null);
      return { id, fields: f.fields.length, pages: f.pages.length, removed: f.removed, problems: f.problems, toCheck: checks.filter((c) => c.state !== 'ok').length };
    } catch (e) { if (nameTaken(e)) throw new HttpError(409, `A form called "${name}" already exists. Rename that one, or upload this as a new version of it.`); throw e; }
  });

  // A new edition of the blank form: fields are read again, keeping what the admin set for fields that are still there.
  app.put('/forms/templates/:id/pdf', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    const f = await blankForm(req);
    const old = JSON.parse(t.fields) as FieldDef[];
    // A field of the PDF is told apart by its name, and for a radio button or a repeat, by which one it is.
    const pdfId = (x: FieldDef) => `${x.pdfName}\u0000${x.pdfOption ?? ''}\u0000${x.pdfWidget ?? 0}`;
    const byPdf = new Map(old.filter((x) => x.pdfName).map((x) => [pdfId(x), x]));
    const used = new Set<string>();
    const merged: FieldDef[] = f.fields.map((n) => {
      const o = byPdf.get(pdfId(n));
      const keep = o ? { ...n, key: o.key, label: o.label, required: o.required, bind: o.bind, signer: o.signer ?? n.signer, ...(o.type === n.type || (n.type === 'text' && ['date', 'textarea'].includes(o.type)) ? { type: o.type } : {}) } : n;
      if (used.has(keep.key)) keep.key = `${keep.key.slice(0, 34)}_${used.size}`;
      used.add(keep.key);
      return keep;
    });
    // Fields added by hand (no field in the PDF) stay, if their page still exists.
    for (const x of old) if (!x.pdfName && !used.has(x.key) && (!x.place || x.place.page < f.pages.length)) { merged.push(x); used.add(x.key); }
    db.transaction(() => { // saved with its audit entry
    const sha = putFormFile(db, key, { pdf: f.pdf, pages: f.pages, filename: f.filename, by: a.id });
    // A different file is checked page by page afresh: what was decided about the old pages does not carry over.
    db.prepare('UPDATE form_templates SET fields = ?, pdf_sha256 = ?, review = CASE WHEN pdf_sha256 IS ? THEN review ELSE NULL END, changed = 1, updated_at = ? WHERE id = ?').run(JSON.stringify(merged), sha, sha, nowIso(), id);
    g.log(req, 'form_template.pdf_replaced', 'form_template', id, { filename: f.filename, pages: f.pages.length, fields: merged.length, kept: f.fields.filter((n) => byPdf.has(pdfId(n))).length, problems: f.problems.length ? f.problems : undefined, scriptsRemoved: f.removed });
    })();
    return editView(templateOr404(id));
  });

  // The blank form, for the editor's preview: the working copy, or a published version.
  app.get('/forms/templates/:id/pdf', async (req, reply) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    const q = z.object({ version: z.coerce.number().int().positive().optional() }).parse(req.query);
    const sha = q.version ? (db.prepare('SELECT pdf_sha256 FROM form_template_versions WHERE template_id = ? AND version = ?').get(id, q.version) as { pdf_sha256: string | null } | undefined)?.pdf_sha256 : t.pdf_sha256;
    if (!sha) throw new HttpError(404, 'This form has no PDF.');
    const f = getFormFile(db, key, sha)!;
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', contentDisposition('inline', f.filename));
    reply.header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'");
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(f.pdf);
  });

  // The blank form of a published version, for whoever may start it: the page the examiner fills in on the tablet.
  app.get('/forms/templates/:id/blank', async (req, reply) => {
    const a = g.allow(req, 'pilots.list');
    const id = idParam(req);
    const q = z.object({ version: z.coerce.number().int().positive() }).parse(req.query);
    const v = db.prepare(`SELECT v.pdf_sha256, v.workflow FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
      WHERE v.template_id = ? AND v.version = ? AND t.status = 'published'`).get(id, q.version) as { pdf_sha256: string | null; workflow: string | null } | undefined;
    if (!v?.pdf_sha256) throw new HttpError(404, 'This form has no PDF.');
    if (a.role === 'pilot' || a.role === 'auditor' || !whoMatches(db, a, workflowOf(v.workflow).steps[0].who)) throw new HttpError(403, 'You may not fill in this form.');
    const f = getFormFile(db, key, v.pdf_sha256)!;
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', contentDisposition('inline', f.filename));
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'self'");
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'private, max-age=3600');
    return reply.send(f.pdf);
  });

  // Phase 9: the answer boxes found on a blank form that has no fillable fields (lines, empty boxes and table cells,
  // tick boxes), named after the words beside them. Suggestions only: nothing is saved until the admin keeps them.
  // Boxes already taken by a field are left out. A scanned form is read with OCR, which takes a few seconds a page.
  app.post('/forms/templates/:id/detect', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    if (!t.pdf_sha256) throw new HttpError(400, 'This form has no PDF to look at.');
    const q = z.object({ again: z.coerce.boolean().optional() }).parse(req.query);
    const have = JSON.parse(t.fields) as FieldDef[];
    const seen = await seenOn(t.pdf_sha256, !!q.again);
    if (seen.every((pg) => pg.error)) {
      req.log.warn({ err: seen[0]?.error, template: id }, 'finding answer boxes failed');
      throw new HttpError(422, 'The boxes on this form could not be read. Draw them on the form instead.');
    }
    // Every box seen that is not a field yet, on every page; none left out.
    const used = new Set(have.map((f) => f.key));
    const fields = seen.flatMap((pg, i) => pg.boxes.filter((bx) => !have.some((f) => f.place?.page === i && sameBox(f.place, bx.place))))
      .map((bx) => { let k = bx.key, n = 2; while (used.has(k)) k = `${bx.key.slice(0, 34)}_${n++}`; used.add(k); return { ...bx, key: k }; });
    return { fields, pages: seen.length, scanned: seen.filter((pg) => pg.scanned).length, unread: seen.flatMap((pg, i) => (pg.error ? [i] : [])) };
  });

  app.post('/forms/templates/:id/publish', async (req) => {
    const a = g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    const problems = [...checkFields(JSON.parse(t.fields), pagesOf(t.pdf_sha256)?.length ?? null), ...(t.workflow ? checkWorkflow(db, workflowOf(t.workflow), JSON.parse(t.fields)) : [])];
    if (problems.length) throw new HttpError(400, problems.join(' '));
    // The page-by-page check has the final say: a form with a page that is not fully set up is not put into use.
    const pc = await pageChecks(t);
    const gaps = pc ? coverageProblems(pc.checks) : [];
    if (gaps.length) {
      g.log(req, 'form_template.publish_refused', 'form_template', id, { name: t.name, gaps });
      throw new HttpError(400, `This form is not ready to publish. ${gaps.join(' ')} Open "Page-by-page check" on the form and settle each page.`);
    }
    const { note } = z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {});
    let version: number;
    try { version = publishTemplate(db, id, a.id, note ?? null); } catch (e: any) { throw new HttpError(e.statusCode ?? 500, e.message); }
    g.log(req, 'form_template.published', 'form_template', id, { name: t.name, version, note: note?.trim() || undefined });
    return { version };
  });
  app.post('/forms/templates/:id/retire', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    db.prepare("UPDATE form_templates SET status = 'retired' WHERE id = ?").run(id);
    g.log(req, 'form_template.retired', 'form_template', id, { name: t.name });
    return { ok: true };
  });
  app.post('/forms/templates/:id/restore', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    db.prepare('UPDATE form_templates SET status = ? WHERE id = ?').run(t.current_version ? 'published' : 'draft', id);
    g.log(req, 'form_template.restored', 'form_template', id, { name: t.name });
    return { ok: true };
  });
  // Only a draft that was never published can be deleted; published ones are retired, so filled forms keep their template.
  app.delete('/forms/templates/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    if (t.current_version) throw new HttpError(409, 'This form has been published. Retire it instead; filled forms keep pointing at it.');
    db.prepare('DELETE FROM form_templates WHERE id = ?').run(id);
    g.log(req, 'form_template.deleted', 'form_template', id, { name: t.name });
    return { ok: true };
  });

  // ---------- Filling ----------
  // Answers a form can fill in by itself: the pilot's details (as this person may see them), the examiner, today.
  app.get('/forms/templates/:id/prefill', async (req) => {
    const id = idParam(req);
    const q = z.object({ pilotId: z.coerce.number().int().positive() }).parse(req.query);
    const a = g.allow(req, 'form.sign', { pilotId: q.pilotId });
    const v = currentVersion(id);
    const p = db.prepare('SELECT * FROM pilots WHERE id = ?').get(q.pilotId) as any;
    if (!p) throw new HttpError(404, 'No such pilot');
    return { values: prefillValues(a, JSON.parse(v.fields) as FieldDef[], p) };
  });
  function prefillValues(a: Actor, fields: FieldDef[], p: any) {
    // Personal details as this person may see them: hidden numbers (licence number) only in full, as on the profile.
    const prof: Record<string, any> = ctx.policy.can(a, 'pilot.viewProfile', { pilotId: p.id }) ? getProfile(key, p) : {};
    const full = a.role === 'admin';
    const value: Record<string, string> = {
      'pilot.name': p.name, 'pilot.licenceType': p.licence_type ?? '', 'pilot.licenceNumber': full || !MASKED_FIELDS.has('licenceNumber') ? prof.licenceNumber ?? '' : '',
      'pilot.base': full || !MASKED_FIELDS.has('base') ? prof.base ?? '' : '', 'examiner.name': a.name, today: today(),
    };
    const out: Record<string, string> = {};
    for (const f of fields) if (f.bind && value[f.bind]) out[f.key] = value[f.bind];
    return out;
  }

  // ---------- Filling with no signal ----------
  // What an examiner takes onto their iPad before going where there is no signal (web/src/offline): the answers each
  // chosen form fills in by itself for each chosen pilot. The forms, their blank PDFs and the pilots' binder items are
  // fetched with the routes the screens already use. Each download is in the audit log: pilot details left the office.
  app.post('/forms/offline-kit', async (req) => {
    const a = g.allow(req, 'pilots.list');
    if (a.role === 'pilot' || a.role === 'auditor') throw new HttpError(403, 'Check forms are filled in by examiners.');
    const b = z.object({ pilotIds: z.array(z.number().int().positive()).min(1).max(60), templateIds: z.array(z.number().int().positive()).min(1).max(40) }).parse(req.body);
    const pilots = [...new Set(b.pilotIds)].map((pid) => {
      g.allow(req, 'form.sign', { pilotId: pid });
      if (a.pilotId === pid) throw new HttpError(403, 'You cannot sign your own check.');
      assertActivePilot(db, pid);
      return db.prepare('SELECT * FROM pilots WHERE id = ?').get(pid) as any;
    });
    const versions = [...new Set(b.templateIds)].map((tid) => currentVersion(tid));
    const prefill: Record<number, Record<number, Record<string, string>>> = {};
    for (const p of pilots) prefill[p.id] = Object.fromEntries(versions.map((v) => [v.template_id, prefillValues(a, JSON.parse(v.fields) as FieldDef[], p)]));
    g.log(req, 'form.offline_kit', 'user', a.id, { pilots: pilots.map((p) => p.name), forms: versions.map((v) => `${v.name} (version ${v.version})`) });
    return { issuedAt: nowIso(), prefill };
  });

  // ---------- Filling outside PTR, with no signal ----------
  // The form for one pilot as a fillable PDF (lib/formFillable.ts): filled in and signed in any PDF app with no
  // signal, then imported (web/src/offline/importPdf.ts) and sent with POST /forms/submissions like any form filled
  // offline. In the audit log: pilot details left the office.
  app.get('/forms/templates/:id/fillable', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const me = g.allow(req, 'pilots.list');
    if (me.role === 'pilot' || me.role === 'auditor') throw new HttpError(403, 'Check forms are filled in by examiners.');
    const id = idParam(req);
    const q = z.object({ pilotId: z.coerce.number().int().positive(), itemId: z.coerce.number().int().positive().optional() }).parse(req.query);
    const a = g.allow(req, 'form.sign', { pilotId: q.pilotId });
    if (a.pilotId === q.pilotId) throw new HttpError(403, 'You cannot sign your own check.');
    assertActivePilot(db, q.pilotId);
    const v = currentVersion(id);
    const wf = workflowOf(v.workflow);
    const why = whyNotSign(db, ctx.policy, a, wf, { pilot_id: q.pilotId }, 0);
    if (why) throw new HttpError(403, why);
    const p = db.prepare('SELECT * FROM pilots WHERE id = ?').get(q.pilotId) as any;
    const fields = JSON.parse(v.fields) as FieldDef[];
    // The date of the check is written on the day it is done, not the day the form is downloaded.
    const values = prefillValues(a, fields.filter((f) => f.bind !== 'today'), p);
    const issuedAt = nowIso();
    const pdf = await fillablePdf({
      original: v.pdf_sha256 ? getFormFile(db, key, v.pdf_sha256)!.pdf : null, form: v.name, version: v.version, templateId: id, pilotId: p.id, pilot: p.name,
      itemId: q.itemId ?? v.item_id ?? null, fields, values, grades: gradeOptions, clientId: nodeCrypto.randomUUID(), issuedAt,
      ownDate: !!dateField(fields), ownResult: hasOwnResult(fields),
    });
    g.log(req, 'form.fillable_pdf', 'user', a.id, { pilot: p.name, pilotId: p.id, form: `${v.name} (version ${v.version})` });
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', contentDisposition('attachment', `${safeName(`${v.name} - ${p.name}`).slice(0, 100)}.pdf`));
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(pdf);
  });

  const versionOf = (templateId: number, version: number) => db.prepare('SELECT * FROM form_template_versions WHERE template_id = ? AND version = ?').get(templateId, version) as VersionRow;
  function currentVersion(templateId: number) {
    const v = db.prepare(`SELECT v.* FROM form_templates t JOIN form_template_versions v ON v.template_id = t.id AND v.version = t.current_version
      WHERE t.id = ? AND t.status = 'published'`).get(templateId) as VersionRow | undefined;
    if (!v) throw new HttpError(404, 'No such form, or it is not published.');
    return v;
  }

  // ---------- Signing, step by step ----------
  const Sig = z.string().max(450_000);
  const answersOf = (sub: SubmissionRow) => JSON.parse(sub.data) as Record<string, any>;
  const subOr404 = (id: number) => {
    const s = db.prepare('SELECT * FROM form_submissions WHERE id = ?').get(id) as SubmissionRow | undefined;
    if (!s) throw new HttpError(404, 'No such form');
    return s;
  };
  const fingerprint = (templateId: number, version: number, data: Record<string, unknown>) =>
    nodeCrypto.createHash('sha256').update(JSON.stringify({ templateId, version, data })).digest('hex');

  /** Checks the answers this step fills in (and only those), and the signatures it needs. */
  function checkStep(fields: FieldDef[], step: number, data: Record<string, unknown>, sig: { candidate: boolean }) {
    const mine = fields.filter((f) => stepOf(f) === step);
    const rf = resultField(fields), df = dateField(fields);
    // The form files itself, so its own date and result questions must be answered.
    const v = validateFormData(mine.map((f) => (f === rf || f === df ? { ...f, required: true } : f)), data, { today: today() });
    const candidateBox = mine.find((f) => f.type === 'signature' && f.signer === 'candidate' && f.required);
    if (candidateBox && !sig.candidate) v.problems.push(`${candidateBox.label}: the pilot must sign`);
    if (v.problems.length) throw new HttpError(400, v.problems.join('; '));
    return v.data;
  }
  function addSignature(subId: number, step: number, who: { id: number | null; name: string; role: string | null; candidate: boolean; email?: string | null; inviteId?: number | null; witnessId?: number | null }, png: Buffer, sha: string, at: string) {
    db.prepare('INSERT INTO form_signatures (submission_id, step, candidate, user_id, name, role, signed_at, png_enc, data_sha256, email, invite_id, witness_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(subId, step, who.candidate ? 1 : 0, who.id, who.name, who.role, at, encryptBuffer(key, png).toString('base64'), sha, who.email ?? null, who.inviteId ?? null, who.witnessId ?? null);
  }

  /** The last step is signed: print the form, file it, and on a pass enter the record (approved by a countersignature). */
  /** signer: who signed the last step. Only someone with an account (actor) can approve the record by signing it. */
  async function finalize(req: FastifyRequest, signer: { id: number | null; name: string; actor: Actor | null }, sub: SubmissionRow, t: VersionRow, wf: Workflow, offline?: OfflineNote) {
    const a = signer.actor;
    const fields = JSON.parse(t.fields) as FieldDef[];
    const data = answersOf(sub);
    const df = dateField(fields);
    const completedOn: string | null = (df && /^\d{4}-\d{2}-\d{2}$/.test(String(data[df.key] ?? '')) ? String(data[df.key]) : null) ?? data.completedOn ?? null;
    const own = hasOwnResult(fields);
    const result: 'pass' | 'fail' | null = own ? formResult(fields, data) : data.result ?? null;
    if (!completedOn) throw new HttpError(400, 'Enter the date of the check');
    if (completedOn > today()) throw new HttpError(400, 'The date of the check cannot be in the future. Check the year.');
    const rf = resultField(fields);
    if (!result) throw new HttpError(400, rf ? `${rf.label}: choose a pass or a fail` : own ? 'Tick Passed or Failed' : 'Choose the result');
    const itemId: number | null = data.itemId ?? t.item_id ?? null;
    if (result === 'pass' && itemId == null) throw new HttpError(400, 'Choose which binder item this check renews.');
    const pilot = db.prepare('SELECT name FROM pilots WHERE id = ?').get(sub.pilot_id) as { name: string };
    const signers: Signer[] = liveSignatures(db, sub.id).map((x) => ({
      step: x.step, stepName: wf.steps[x.step]?.name ?? `Step ${x.step + 1}`, candidate: !!x.candidate, name: x.name, at: x.signed_at,
      png: decryptBuffer(key, Buffer.from(x.png_enc, 'base64')),
      how: x.role !== 'outside' ? undefined : x.invite_id
        ? `outside signer, ${x.email}, by emailed link and code`
        : `outside signer${x.email ? `, ${x.email}` : ''}, in person, witnessed by ${(db.prepare('SELECT name FROM users WHERE id = ?').get(x.witness_id) as { name: string } | undefined)?.name ?? 'staff'}`,
    }));
    const answers = Object.fromEntries(fields.map((f) => [f.key, data[f.key]]).filter(([, v]) => v !== undefined)) as Record<string, string | boolean>;
    const pdf = t.pdf_sha256
      ? await offthread('fillFormPdf', { original: getFormFile(db, key, t.pdf_sha256)!.pdf, template: t.name, version: t.version, pilot: pilot.name, completedOn, result, fields, data: answers, signers, brand: brandFor(db, ctx.cfg.dataDir) })
      : await offthread('renderFormPdf', { template: t.name, pilot: pilot.name, completedOn, result, fields: fields.filter((f) => f.type !== 'signature'), data: answers, signers, brand: brandFor(db, ctx.cfg.dataDir) });
    if (itemId != null && result === 'pass') previewExpiry(db, key, { pilotId: sub.pilot_id, itemId, completedOn });
    const sectionId = itemId ? (db.prepare('SELECT section_id FROM training_items WHERE id = ?').get(itemId) as any).section_id : null;
    const starter = db.prepare('SELECT id, name FROM users WHERE id = ?').get(sub.created_by) as { id: number; name: string };
    const out = db.transaction(() => {
      const now = db.prepare('SELECT step FROM form_submissions WHERE id = ?').get(sub.id) as { step: number | null };
      if (now.step !== sub.step) throw new HttpError(409, 'Someone else signed or sent back this form a moment ago. Open it again.');
      const doc = ctx.docs.stage({ pilotId: sub.pilot_id, sectionId, filename: `${t.name} ${completedOn}.pdf`, data: pdf, uploadedBy: sub.created_by });
      db.prepare(`UPDATE form_submissions SET data = ?, status = ?, step = NULL, sent_back = NULL, document_id = ?, signed_by = ?, signed_at = ?, signature_name = ? WHERE id = ?`)
        .run(JSON.stringify({ ...data, result, completedOn, itemId, documentId: doc.id }), result === 'pass' ? 'signed' : 'rejected', doc.id, signer.id, nowIso(), signer.name, sub.id);
      let recordId: number | null = null, expiresOn: string | null = null, approved = false;
      if (result === 'pass') {
        const signedBy = signers.filter((x) => !x.candidate).map((x) => (wf.steps.length > 1 ? `${x.name} (${x.stepName})` : x.name)).join(', ');
        const r = createRecord(db, key, { pilotId: sub.pilot_id, itemId: itemId!, completedOn, documentId: doc.id, formSubmissionId: sub.id, note: `${t.name} (version ${t.version}) signed by ${signedBy}${offline ? `. ${offline.note}` : ''}` }, starter.id);
        recordId = r.id; expiresOn = r.expiresOn ?? null;
        db.prepare('UPDATE form_submissions SET record_id = ? WHERE id = ?').run(r.id, sub.id);
        // The countersignature is the second person's check: it approves the record if that person may approve it.
        const c = { pilotId: sub.pilot_id, itemId: itemId!, record: { entered_by: starter.id, pilot_id: sub.pilot_id } };
        if (a && wf.steps.length > 1 && a.id !== starter.id && ctx.policy.can(a, 'record.approve', c)) {
          decideRecord(db, r.id, a.id, true, `Countersigned on the form (step ${wf.steps.length}, ${wf.steps[wf.steps.length - 1].name}).`);
          approved = true;
        }
      }
      // The audit entries are saved with the change, in the same transaction.
      audit(db, { actorId: signer.id, actorLabel: signer.actor ? signer.name : `outside signer: ${signer.name}`, action: result === 'pass' ? 'form.signed' : 'form.failed', entity: 'form_submission', entityId: sub.id, ip: req.ip, detail: { pilotId: sub.pilot_id, itemId, template: t.name, version: t.version, recordId, final: true, ...(offline ? { offline: offline.detail } : {}) } });
      if (approved) g.log(req, 'record.approved', 'record', recordId!, { pilotId: sub.pilot_id, itemId, expiresOn, via: 'form countersignature', submissionId: sub.id, ...(a?.pilotId != null && a.pilotId === sub.pilot_id ? { aboutSelf: true } : {}) });
      return { submissionId: sub.id, documentId: doc.id, recordId, expiresOn, approved };
    })();
    await ctx.docs.flush(out.documentId);
    ctx.text?.kick();
    return { ...out, final: true as const, waitingFor: null };
  }

  // Starts a form for a pilot and signs its first step. A one-step form is final at once.
  app.post('/forms/submissions', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const b = z.object({
      templateId: z.number().int(), version: z.number().int().optional(), pilotId: z.number().int(), itemId: z.number().int().nullable().optional(),
      completedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), result: z.enum(['pass', 'fail']).optional(),
      data: z.record(z.string(), z.unknown()), examinerSignature: Sig, candidateSignature: Sig.nullable().optional(),
      // Filled in with no signal and sent later (web/src/offline/outbox.ts): the form's own id, made on the iPad, and
      // when it was signed there.
      clientId: z.string().regex(/^[0-9a-f-]{36}$/).optional(), filledAt: z.string().datetime().optional(),
      // Filled in on a PDF downloaded from PTR (GET /forms/templates/:id/fillable), then imported.
      imported: z.boolean().optional(),
    }).refine((x) => !x.filledAt || (x.clientId && x.version != null), 'A form filled in offline needs its id and version').parse(req.body);
    const a = g.allow(req, 'form.sign', { pilotId: b.pilotId, itemId: b.itemId ?? undefined });
    if (a.pilotId === b.pilotId) throw new HttpError(403, 'You cannot sign your own check.');
    // Sent again (the signal dropped before the answer came back): what the first send did, never a second form.
    if (b.clientId) {
      const was = db.prepare('SELECT * FROM form_submissions WHERE client_id = ?').get(b.clientId) as (SubmissionRow & { status: string }) | undefined;
      if (was) {
        if (was.created_by !== a.id || was.pilot_id !== b.pilotId) throw new HttpError(409, 'This form was already sent by someone else.');
        const d = answersOf(was);
        const rec = was.record_id ? db.prepare('SELECT expires_on FROM records WHERE id = ?').get(was.record_id) as { expires_on: string | null } | undefined : undefined;
        const wf0 = workflowOf(versionOf(was.template_id, was.template_version).workflow);
        return { submissionId: was.id, final: was.step == null, waitingFor: was.step == null ? null : wf0.steps[was.step]?.name ?? null, recordId: was.record_id ?? null,
          expiresOn: rec?.expires_on ?? null, documentId: d.documentId ?? null, approved: false, alreadySent: true };
      }
    }
    assertActivePilot(db, b.pilotId);
    // Filled in offline: when it was signed. Never later than now (a few minutes allowed for the iPad's clock), and
    // not older than an offline kit can be kept.
    const filledAt = b.filledAt ?? null;
    if (filledAt) {
      const ms = Date.parse(filledAt);
      if (ms > Date.now() + 10 * 60_000) throw new HttpError(400, "The iPad's clock is ahead: the form says it was signed later than now. Set the date and time on the iPad, then send it again.");
      if (ms < Date.now() - OFFLINE_DAYS * 86_400_000) throw new HttpError(400, `This form was signed more than ${OFFLINE_DAYS} days ago. Fill in a new form, or file the paper copy.`);
    }
    // A form opened before a new version was published is refused, so nobody signs answers to a form they did not see.
    // A form signed offline was already signed on the version it showed, even if the form was updated or retired
    // since: it is filed on that version, and the record says so for whoever approves it.
    const latest: VersionRow | null = filledAt ? (() => { try { return currentVersion(b.templateId); } catch { return null; } })() : currentVersion(b.templateId);
    let t = latest!;
    if (filledAt && (!latest || b.version !== latest.version)) {
      t = versionOf(b.templateId, b.version!);
      if (!t) throw new HttpError(409, `Version ${b.version} of this form is not on file. Fill in the form again.`);
    } else if (b.version != null && b.version !== t.version) throw new HttpError(409, `This form was updated to version ${t.version} while it was open. Open it again; your answers are not lost from the screen.`);
    const older = !!filledAt && t.version !== latest?.version;
    const offline: OfflineNote | undefined = filledAt ? {
      note: `Filled in offline${b.imported ? ' on a downloaded PDF' : ''} on ${filledAt.slice(0, 16).replace('T', ' ')} UTC, ${b.imported ? 'imported' : 'received'} ${nowIso().slice(0, 16).replace('T', ' ')} UTC${older ? `, on version ${t.version} of the form (${latest ? `version ${latest.version} is current` : 'the form has been retired since'})` : ''}`,
      detail: { filledAt, receivedAt: nowIso(), clientId: b.clientId!, ...(b.imported ? { imported: true } : {}), ...(older ? { olderVersion: t.version, currentVersion: latest?.version ?? null } : {}) },
    } : undefined;
    const wf = workflowOf(t.workflow);
    const why = whyNotSign(db, ctx.policy, a, wf, { pilot_id: b.pilotId }, 0);
    if (why) throw new HttpError(403, why);
    const fields = JSON.parse(t.fields) as FieldDef[];
    const answers = checkStep(fields, 0, b.data, { candidate: !!b.candidateSignature });
    const itemId = b.itemId ?? t.item_id ?? null;
    if (itemId != null) g.allow(req, 'record.create', { pilotId: b.pilotId, itemId });
    const examinerSig = decodeSignature(b.examinerSignature);
    const candidateSig = b.candidateSignature ? decodeSignature(b.candidateSignature) : null;
    const data = { ...answers, ...(b.completedOn ? { completedOn: b.completedOn } : {}), ...(b.result ? { result: b.result } : {}), itemId };
    if (b.completedOn && b.completedOn > today()) throw new HttpError(400, 'The date of the check cannot be in the future. Check the year.');
    // On a one-step form, check now what the final step needs, before anything is stored.
    if (wf.steps.length === 1) {
      if (!hasOwnResult(fields) && !b.result) throw new HttpError(400, 'Choose the result');
      if (!dateField(fields) && !b.completedOn) throw new HttpError(400, 'Enter the date of the check');
      if ((hasOwnResult(fields) ? formResult(fields, answers) : b.result) === 'pass' && itemId == null) throw new HttpError(400, 'Choose which binder item this check renews.');
    }
    const pilot = db.prepare('SELECT name FROM pilots WHERE id = ?').get(b.pilotId) as { name: string };
    const at = filledAt ?? nowIso();
    const subId = db.transaction(() => {
      const id = Number(db.prepare(`INSERT INTO form_submissions (template_id, template_version, pilot_id, data, status, step, created_by, created_at, client_id, filled_offline_at) VALUES (?,?,?,?, 'draft', 0, ?, ?, ?, ?)`)
        .run(t.template_id, t.version, b.pilotId, JSON.stringify(data), a.id, nowIso(), b.clientId ?? null, filledAt).lastInsertRowid);
      const sha = fingerprint(t.template_id, t.version, data);
      addSignature(id, 0, { id: a.id, name: a.name, role: a.role, candidate: false }, examinerSig, sha, at);
      if (candidateSig) addSignature(id, 0, { id: null, name: pilot.name, role: null, candidate: true }, candidateSig, sha, at);
      if (wf.steps.length > 1) db.prepare('UPDATE form_submissions SET step = 1 WHERE id = ?').run(id);
      return id;
    })();
    if (wf.steps.length === 1) {
      try { return await finalize(req, { id: a.id, name: a.name, actor: a }, subOr404(subId), t, wf, offline); }
      catch (e) { db.prepare('DELETE FROM form_signatures WHERE submission_id = ?').run(subId); db.prepare('DELETE FROM form_submissions WHERE id = ?').run(subId); throw e; }
    }
    g.log(req, 'form.step_signed', 'form_submission', subId, { pilotId: b.pilotId, template: t.name, version: t.version, step: 1, stepName: wf.steps[0].name, next: wf.steps[1].name, ...(offline ? { offline: offline.detail } : {}) });
    tellCandidate(subId, b.pilotId, t, wf, 1);
    return { submissionId: subId, final: false, waitingFor: wf.steps[1].name, recordId: null, expiresOn: null };
  });

  /** Forms waiting for this person's signature, and forms they started that are waiting for someone else. */
  app.get('/forms/inbox', async (req) => {
    const a = requireActor(req);
    const rows = db.prepare(`SELECT s.*, v.name AS template, v.workflow, p.name AS pilot FROM form_submissions s
      JOIN form_template_versions v ON v.template_id = s.template_id AND v.version = s.template_version JOIN pilots p ON p.id = s.pilot_id
      WHERE s.step IS NOT NULL ORDER BY s.created_at`).all() as (SubmissionRow & { template: string; workflow: string | null; pilot: string })[];
    const toSign = [], waiting = [];
    for (const r of rows) {
      const wf = workflowOf(r.workflow);
      const row = { id: r.id, template: r.template, version: r.template_version, pilot: r.pilot, pilotId: r.pilot_id, step: r.step!, stepName: wf.steps[r.step!]?.name, steps: wf.steps.length, sentBack: r.sent_back, startedAt: r.created_at };
      if (!whyNotSign(db, ctx.policy, a, wf, r, r.step!)) toSign.push(row);
      else if (mayBringOutsider(db, a, wf, r)) toSign.push({ ...row, outside: true });
      else if (liveSignatures(db, r.id).some((x) => x.user_id === a.id) || r.created_by === a.id) waiting.push(row);
    }
    return { toSign, waiting };
  });

  /** One form: for the person whose turn it is, people who signed it, and (once complete) the people allowed to see it. */
  app.get('/forms/submissions/:id', async (req) => {
    const id = idParam(req);
    const a = requireActor(req);
    const sub = subOr404(id);
    const t = versionOf(sub.template_id, sub.template_version);
    const wf = workflowOf(t.workflow);
    const sigs = liveSignatures(db, id);
    const why = sub.step != null ? whyNotSign(db, ctx.policy, a, wf, sub, sub.step) : 'This form is complete.';
    const signedIt = sigs.some((x) => x.user_id === a.id || x.witness_id === a.id);
    // A pilot who sees only how current they are (Admin settings) opens their own form only while it waits for them.
    const limited = ctx.policy.currencyOnly(a, sub.pilot_id);
    const ok = sub.step != null ? !why || (signedIt && !limited) || a.role === 'admin' : mayView(db, a, wf) && ctx.policy.can(a, 'record.view', { pilotId: sub.pilot_id });
    if (!ok) throw new HttpError(403, 'Not allowed: this form is for the people on its sign-off steps.');
    const pilot = db.prepare('SELECT name FROM pilots WHERE id = ?').get(sub.pilot_id) as { name: string };
    g.log(req, 'form.viewed', 'form_submission', id, { pilotId: sub.pilot_id });
    const history = db.prepare(`SELECT step, candidate, name, signed_at, withdrawn_at, withdrawn_reason, (SELECT name FROM users WHERE id = withdrawn_by) AS withdrawn_by FROM form_signatures WHERE submission_id = ? ORDER BY id`).all(id);
    return {
      id, pilotId: sub.pilot_id, pilot: pilot.name, template: { id: sub.template_id, version: t.version, name: t.name, item_id: t.item_id, fields: JSON.parse(t.fields), fromPdf: !!t.pdf_sha256 },
      steps: wf.steps.map((s) => ({ name: s.name })), step: sub.step, sentBack: sub.sent_back, data: answersOf(sub), status: sub.status, documentId: sub.document_id, recordId: sub.record_id,
      signatures: sigs.map((x) => ({ step: x.step, candidate: !!x.candidate, name: x.name, at: x.signed_at })), history,
      // What this step's fields can fill in by themselves: the signer's name and today's date.
      prefill: sub.step == null ? {} : Object.fromEntries((JSON.parse(t.fields) as FieldDef[]).filter((f) => stepOf(f) === sub.step && (f.bind === 'examiner.name' || f.bind === 'today'))
        .map((f) => [f.key, f.bind === 'today' ? today() : a.name])),
      canSign: sub.step != null && !why, why: sub.step != null ? why : null,
      canSendBack: sub.step != null && sub.step > 0 && (!why || a.role === 'admin' || mayBringOutsider(db, a, wf, sub)),
      // An outside person's step: who may bring them in (invite, or sign here in person), and the invitation sent.
      outside: sub.step != null && !!wf.steps[sub.step]?.who.outside, canBringOutsider: mayBringOutsider(db, a, wf, sub),
      invite: sub.step == null ? null : (db.prepare(`SELECT name, email, created_at AS sentAt, expires_at AS expiresAt, code_sent_at AS codeSentAt FROM form_invites
        WHERE submission_id = ? AND step = ? AND used_at IS NULL AND revoked_at IS NULL ORDER BY id DESC LIMIT 1`).get(id, sub.step) ?? null),
      emailWorks: ctx.mailer.enabled, grades: gradeOptions,
    };
  });

  // The next step: its answers and signature. The last step makes the form final.
  app.post('/forms/submissions/:id/sign', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const id = idParam(req);
    const a = requireActor(req);
    const b = z.object({
      step: z.number().int(), data: z.record(z.string(), z.unknown()).default({}), signature: Sig, candidateSignature: Sig.nullable().optional(),
      // An outside person signing in person on this tablet: their name (and email, for the record).
      outsider: z.object({ name: z.string().trim().min(2).max(120), email: z.string().trim().email().max(200).optional().or(z.literal('')) }).optional(),
    }).parse(req.body);
    const sub = subOr404(id);
    if (sub.step == null) throw new HttpError(409, 'This form is already complete.');
    if (b.step !== sub.step) throw new HttpError(409, 'This form moved on while it was open. Open it again.');
    const t = versionOf(sub.template_id, sub.template_version);
    const wf = workflowOf(t.workflow);
    if (wf.steps[sub.step].who.outside) {
      if (!b.outsider) throw new HttpError(400, 'Type the name of the person signing.');
      if (!mayBringOutsider(db, a, wf, { id, step: sub.step })) throw new HttpError(403, 'Only an admin, or someone who signed an earlier step, can have the outside person sign here.');
      return signStep(req, { sub, t, wf, data: b.data, png: decodeSignature(b.signature), candidatePng: b.candidateSignature ? decodeSignature(b.candidateSignature) : null,
        who: { id: null, name: b.outsider.name, role: 'outside', email: b.outsider.email || null, witnessId: a.id }, logActor: a });
    }
    const why = whyNotSign(db, ctx.policy, a, wf, sub, sub.step);
    if (why) throw new HttpError(403, why);
    // A pilot signing their own candidate step signs under the name on their binder, not their login.
    const name = hatFor(a, sub.pilot_id) === 'pilot'
      ? ((db.prepare('SELECT name FROM pilots WHERE id = ?').get(sub.pilot_id) as { name: string } | undefined)?.name ?? a.name)
      : a.name;
    return signStep(req, { sub, t, wf, data: b.data, png: decodeSignature(b.signature), candidatePng: b.candidateSignature ? decodeSignature(b.candidateSignature) : null,
      who: { id: a.id, name, role: a.role }, logActor: a });
  });

  /** Signs the step a form is waiting at, for whoever was found allowed: the answers for that step, the signature(s),
   *  then on to the next step, or the form is final. Nothing is half-done if filing fails. */
  /** When a form reaches the pilot's own step, a reminder in their app (and on their phone, if they turned that on). */
  function tellCandidate(subId: number, pilotId: number, t: { name: string }, wf: Workflow, step: number) {
    tellSigners(subId, pilotId, t, wf, step);
    if (!wf.steps[step]?.who.candidate) return;
    const u = db.prepare(`SELECT u.id, u.email FROM pilots p JOIN users u ON u.id = p.user_id AND u.status = 'active' WHERE p.id = ?`).get(pilotId) as { id: number; email: string } | undefined;
    if (!u) return;
    db.prepare(`INSERT OR IGNORE INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?,?,'app',?,?,?,?,'delivered')`)
      .run(u.id, u.email, `Please sign: ${t.name}`, `Your ${t.name} is waiting for your signature (step ${step + 1}, ${wf.steps[step].name}). Open My Binder and tap Forms to sign.`,
        `form:${subId}:${step}:${Date.now()}`, nowIso());
  }

  /** When a form reaches a staff step (a countersignature, say), the people who can sign it are told. */
  function tellSigners(subId: number, pilotId: number, t: { name: string }, wf: Workflow, step: number) {
    const s = wf.steps[step];
    if (!s || s.who.candidate || s.who.outside) return;
    const sub = subOr404(subId);
    const pilot = (db.prepare('SELECT name FROM pilots WHERE id = ?').get(pilotId) as { name: string }).name;
    const who = notices.staffActors().filter((a) => !whyNotSign(db, ctx.policy, a, wf, sub, step)).map((a) => a.id);
    notices.formWaiting(subId, step, s.name, t.name, pilot, who);
  }

  async function signStep(req: FastifyRequest, o: {
    sub: SubmissionRow; t: VersionRow; wf: Workflow; data: Record<string, unknown>; png: Buffer; candidatePng: Buffer | null;
    who: { id: number | null; name: string; role: string; email?: string | null; inviteId?: number | null; witnessId?: number | null }; logActor: Actor | null;
  }) {
    const { sub, t, wf } = o;
    const id = sub.id;
    const a = o.logActor;
    assertActivePilot(db, sub.pilot_id);
    const step = sub.step!;
    const fields = JSON.parse(t.fields) as FieldDef[];
    const answers = checkStep(fields, step, o.data, { candidate: !!o.candidatePng });
    const sig = o.png;
    const candidateSig = o.candidatePng;
    const pilot = db.prepare('SELECT name FROM pilots WHERE id = ?').get(sub.pilot_id) as { name: string };
    const data = { ...answersOf(sub), ...answers };
    const last = step === wf.steps.length - 1;
    const at = nowIso();
    db.transaction(() => {
      const now = db.prepare('SELECT step FROM form_submissions WHERE id = ?').get(id) as { step: number | null };
      if (now.step !== step) throw new HttpError(409, 'Someone else signed or sent back this form a moment ago. Open it again.');
      db.prepare('UPDATE form_submissions SET data = ? WHERE id = ?').run(JSON.stringify(data), id);
      const sha = fingerprint(sub.template_id, sub.template_version, data);
      addSignature(id, step, { ...o.who, candidate: false }, sig, sha, at);
      if (candidateSig) addSignature(id, step, { id: null, name: pilot.name, role: null, candidate: true }, candidateSig, sha, at);
      if (o.who.inviteId) db.prepare('UPDATE form_invites SET used_at = ? WHERE id = ?').run(at, o.who.inviteId);
      if (!last) db.prepare('UPDATE form_submissions SET step = ?, sent_back = NULL WHERE id = ?').run(step + 1, id);
    })();
    // The pilot's "Please sign" reminder for this step is done with once the step is signed.
    db.prepare("UPDATE notifications SET read_at = ? WHERE channel = 'app' AND read_at IS NULL AND dedupe_key LIKE ?").run(at, `form:${id}:${step}:%`);
    notices.formStepDone(id, step);
    const label = o.who.role === 'outside' ? `outside signer: ${o.who.name}${o.who.witnessId ? ` (in person, witnessed by ${a?.name})` : ' (by invitation)'}` : o.who.name;
    audit(db, { actorId: o.who.id ?? o.who.witnessId ?? null, actorLabel: label, action: 'form.step_signed', entity: 'form_submission', entityId: id, ip: req.ip,
      detail: { pilotId: sub.pilot_id, template: t.name, step: step + 1, stepName: wf.steps[step].name, ...(last ? { last: true } : { next: wf.steps[step + 1].name }) } });
    if (!last) { tellCandidate(id, sub.pilot_id, t, wf, step + 1); return { submissionId: id, final: false, waitingFor: wf.steps[step + 1].name, recordId: null, expiresOn: null }; }
    try {
      const done = await finalize(req, { id: o.who.id, name: o.who.name, actor: o.who.id != null ? a : null }, { ...sub, data: JSON.stringify(data) }, t, wf);
      // Approved by the countersignature: the examiner who started it and the pilot hear the result.
      if (done.approved && done.recordId != null) notices.recordDecided(done.recordId);
      return done;
    }
    catch (e) {
      // Nothing is half-filed: the signature just added is taken back and the form waits at this step again.
      db.prepare("UPDATE form_signatures SET withdrawn_at = ?, withdrawn_by = ?, withdrawn_reason = 'Filing failed' WHERE submission_id = ? AND step = ? AND withdrawn_at IS NULL").run(nowIso(), a?.id ?? null, id, step);
      if (o.who.inviteId) db.prepare('UPDATE form_invites SET used_at = NULL WHERE id = ?').run(o.who.inviteId);
      throw e;
    }
  }

  // Sends the form back one step with a reason: that step's signatures are withdrawn (kept in the history) and it can be changed.
  app.post('/forms/submissions/:id/send-back', async (req) => {
    const id = idParam(req);
    const a = requireActor(req);
    const b = z.object({ reason: z.string().trim().min(1, 'Say why it is being sent back.').max(500) }).parse(req.body);
    const sub = subOr404(id);
    if (sub.step == null) throw new HttpError(409, 'This form is already complete.');
    if (sub.step === 0) throw new HttpError(409, 'Nothing has been signed yet.');
    const t = versionOf(sub.template_id, sub.template_version);
    const wf = workflowOf(t.workflow);
    const why = whyNotSign(db, ctx.policy, a, wf, sub, sub.step);
    if (why && a.role !== 'admin' && !mayBringOutsider(db, a, wf, { id, step: sub.step })) throw new HttpError(403, why);
    const back = sub.step - 1;
    db.transaction(() => {
      db.prepare('UPDATE form_signatures SET withdrawn_at = ?, withdrawn_by = ?, withdrawn_reason = ? WHERE submission_id = ? AND step = ? AND withdrawn_at IS NULL').run(nowIso(), a.id, b.reason, id, back);
      db.prepare('UPDATE form_submissions SET step = ?, sent_back = ? WHERE id = ?').run(back, `${a.name}: ${b.reason}`, id);
      db.prepare('UPDATE form_invites SET revoked_at = ? WHERE submission_id = ? AND used_at IS NULL AND revoked_at IS NULL').run(nowIso(), id);
    })();
    notices.formStepDone(id, sub.step);
    notices.formSentBack(id, back, t.name, (db.prepare('SELECT name FROM pilots WHERE id = ?').get(sub.pilot_id) as { name: string }).name, a.id, a.name, b.reason);
    // Back on the pilot's own step: their "Please sign" again. A staff step: the signers were just told above.
    if (wf.steps[back]?.who.candidate) tellCandidate(id, sub.pilot_id, t, wf, back);
    g.log(req, 'form.sent_back', 'form_submission', id, { pilotId: sub.pilot_id, template: t.name, toStep: back + 1, stepName: wf.steps[back].name, reason: b.reason });
    return { step: back, waitingFor: wf.steps[back].name };
  });

  // ---------- Outside signers ----------
  const INVITE_DAYS = 7, CODE_MINUTES = 10, MAX_CODES = 5, MAX_ATTEMPTS = 5, VERIFIED_MINUTES = 30;
  const plus = (ms: number) => new Date(Date.now() + ms).toISOString();
  const maskEmail = (e: string) => e.replace(/^(.)(.*)(@.*)$/, (_m, a: string, b: string, c: string) => `${a}${'•'.repeat(Math.min(6, b.length))}${c}`);

  // Invites the outside person for the step the form is waiting at: a one-time link by email. Sending a new one cancels the old.
  app.post('/forms/submissions/:id/invite', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const id = idParam(req);
    const a = requireActor(req);
    const b = z.object({ name: z.string().trim().min(2).max(120), email: z.string().trim().email().max(200) }).parse(req.body);
    const sub = subOr404(id);
    const t = versionOf(sub.template_id, sub.template_version);
    const wf = workflowOf(t.workflow);
    if (!mayBringOutsider(db, a, wf, sub)) throw new HttpError(403, 'Only an admin, or someone who signed an earlier step, can invite the outside person.');
    if (!ctx.mailer.enabled) throw new HttpError(409, 'Email is not set up, so the outside person can only sign here in person.');
    const token = randomToken();
    const now = nowIso();
    const inviteId = db.transaction(() => {
      db.prepare('UPDATE form_invites SET revoked_at = ? WHERE submission_id = ? AND used_at IS NULL AND revoked_at IS NULL').run(now, id);
      const invite = Number(db.prepare('INSERT INTO form_invites (submission_id, step, token_hash, name, email, expires_at, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, sub.step, sha256(token), b.name, b.email.toLowerCase(), plus(INVITE_DAYS * 86_400_000), a.id, now).lastInsertRowid);
      g.log(req, 'form.outside_invited', 'form_submission', id, { pilotId: sub.pilot_id, template: t.name, step: sub.step! + 1, name: b.name, email: b.email, inviteId: invite });
      return invite;
    })();
    const pilot = (db.prepare('SELECT name FROM pilots WHERE id = ?').get(sub.pilot_id) as { name: string }).name;
    // The signing address when there is one: the main address needs a company Microsoft account (INSTALL.md, D2).
    const link = `${(ctx.cfg.signDoor?.url ?? ctx.cfg.publicUrl).replace(/\/$/, '')}/outside-sign#${token}`;
    let emailed = true, why: string | undefined;
    try {
      await ctx.mailer.send(b.email, `Please sign: ${t.name} for ${pilot}`,
        `Hello ${b.name},\n\n${a.name} asks you to sign step ${sub.step! + 1} (${wf.steps[sub.step!].name}) of the ${t.name} for ${pilot}, in Missinippi Airways' PTR.\n\n`
        + `Open this link within ${INVITE_DAYS} days:\n${link}\n\nWhen you open it, a six-digit code is emailed to this address to confirm it is you. The link works for this one form only, and you need no account.\n\n`
        + 'If you were not expecting this, ignore this email.');
    } catch (e) { emailed = false; why = `The email could not be sent (${(e as Error).message})`; }
    if (heldBack(ctx.mailer, b.email)) { emailed = false; why = heldWhy(ctx.mailer); }
    if (!emailed) g.log(req, 'form.outside_invite_not_emailed', 'form_submission', id, { inviteId, why });
    // In the beta (no real email) the link is shown to pass on, as for staff invitations.
    return { emailed, why, link: emailed ? undefined : link };
  });

  const Token = z.object({ token: z.string().min(20).max(100) });
  const outsideLimit = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  /** The invitation behind a link, if it can still be used: not expired, not used, not cancelled, the form still waiting at its step. */
  function inviteOf(token: string) {
    const inv = db.prepare('SELECT * FROM form_invites WHERE token_hash = ?').get(sha256(token)) as any;
    const gone = new HttpError(410, 'This link no longer works. It may have been used, replaced by a newer one, or expired. Ask the person who sent it for a new link.');
    if (!inv || inv.used_at || inv.revoked_at || inv.expires_at < nowIso()) throw gone;
    const sub = subOr404(inv.submission_id);
    if (sub.step !== inv.step) throw gone;
    return { inv, sub };
  }
  const outsideLog = (req: FastifyRequest, inv: any, action: string, detail: Record<string, unknown> = {}) =>
    audit(db, { actorId: null, actorLabel: `outside signer: ${inv.name} <${inv.email}>`, action, entity: 'form_submission', entityId: inv.submission_id, ip: req.ip, detail: { inviteId: inv.id, ...detail } });

  // Opens the link: before the code is confirmed, only who it is for and where the code goes.
  app.post('/outside/form', outsideLimit, async (req) => {
    const { inv, sub } = inviteOf(Token.parse(req.body).token);
    const t = versionOf(sub.template_id, sub.template_version);
    const wf = workflowOf(t.workflow);
    const pilot = (db.prepare('SELECT name FROM pilots WHERE id = ?').get(sub.pilot_id) as { name: string }).name;
    const head = { name: inv.name, email: maskEmail(inv.email), template: t.name, pilot, stepName: wf.steps[inv.step].name, codeSent: !!inv.code_sent_at };
    if (!inv.verified_until || inv.verified_until < nowIso()) return { ...head, verified: false };
    outsideLog(req, inv, 'form.viewed');
    return {
      ...head, verified: true, step: inv.step, steps: wf.steps.map((x) => ({ name: x.name })), data: answersOf(sub),
      fields: (JSON.parse(t.fields) as FieldDef[]).filter((f) => f.type !== 'signature' && stepOf(f) <= inv.step), fromPdf: !!t.pdf_sha256, grades: gradeOptions,
      signatures: liveSignatures(db, sub.id).map((x) => ({ step: x.step, candidate: !!x.candidate, name: x.name, at: x.signed_at })),
    };
  });

  // Emails the six-digit code. At most five per link, one every 30 seconds.
  app.post('/outside/code', outsideLimit, async (req) => {
    const { inv } = inviteOf(Token.parse(req.body).token);
    if (inv.codes_sent >= MAX_CODES) throw new HttpError(429, 'Too many codes were sent for this link. Ask for a new link.');
    if (inv.code_sent_at && Date.parse(inv.code_sent_at) > Date.now() - 30_000) throw new HttpError(429, 'A code was just sent. Wait half a minute before asking again.');
    const code = String(nodeCrypto.randomInt(0, 1_000_000)).padStart(6, '0');
    db.prepare('UPDATE form_invites SET code_hash = ?, code_expires_at = ?, code_sent_at = ?, codes_sent = codes_sent + 1, attempts = 0 WHERE id = ?')
      .run(sha256(`${inv.id}:${code}`), plus(CODE_MINUTES * 60_000), nowIso(), inv.id);
    await ctx.mailer.send(inv.email, 'Your code for PTR', `Your code is ${code}\n\nIt works for ${CODE_MINUTES} minutes. If you did not ask for it, ignore this email.`)
      .catch((e) => { throw new HttpError(503, `The code could not be emailed (${(e as Error).message}). Try again in a few minutes.`); });
    outsideLog(req, inv, 'form.outside_code_sent');
    // The beta sends no real email, so there it shows the code on the page (made-up data only).
    return { sent: true, ...(heldBack(ctx.mailer, inv.email) ? { betaCode: code } : {}) };
  });

  app.post('/outside/verify', outsideLimit, async (req) => {
    const b = Token.extend({ code: z.string().regex(/^\d{6}$/, 'Six digits') }).parse(req.body);
    const { inv } = inviteOf(b.token);
    if (!inv.code_hash || inv.code_expires_at < nowIso()) throw new HttpError(400, 'Ask for a new code: this one has expired.');
    if (inv.attempts >= MAX_ATTEMPTS) throw new HttpError(429, 'Too many wrong codes. Ask for a new code.');
    const ok = nodeCrypto.timingSafeEqual(Buffer.from(sha256(`${inv.id}:${b.code}`)), Buffer.from(inv.code_hash));
    if (!ok) {
      db.prepare('UPDATE form_invites SET attempts = attempts + 1 WHERE id = ?').run(inv.id);
      outsideLog(req, inv, 'form.outside_code_wrong');
      throw new HttpError(400, 'That code is not right.');
    }
    db.prepare('UPDATE form_invites SET verified_until = ?, code_hash = NULL WHERE id = ?').run(plus(VERIFIED_MINUTES * 60_000), inv.id);
    outsideLog(req, inv, 'form.outside_verified');
    return { ok: true };
  });

  app.post('/outside/sign', { bodyLimit: 2 * 1024 * 1024, ...outsideLimit }, async (req) => {
    const b = Token.extend({ data: z.record(z.string(), z.unknown()).default({}), signature: Sig }).parse(req.body);
    const { inv, sub } = inviteOf(b.token);
    if (!inv.verified_until || inv.verified_until < nowIso()) throw new HttpError(401, 'Confirm the code from your email first.');
    const t = versionOf(sub.template_id, sub.template_version);
    const wf = workflowOf(t.workflow);
    const r = await signStep(req, { sub, t, wf, data: b.data, png: decodeSignature(b.signature), candidatePng: null,
      who: { id: null, name: inv.name, role: 'outside', email: inv.email, inviteId: inv.id }, logActor: null });
    return { final: r.final, waitingFor: r.waitingFor };
  });

  // ---------- Void and re-sign ----------
  // A signed form filed wrong (Passed ticked but read as not passed, a wrong date): an admin voids it with a reason.
  // It stays on file, marked voided, so an audit sees what happened; it no longer counts. A record it made that is
  // still waiting for approval is sent back with the same reason. An approved record is corrected the usual way
  // (History > Correct), so a void never quietly changes an expiry that is in use.
  app.post('/forms/submissions/:id/void', async (req) => {
    const id = idParam(req);
    if (!req.actor?.roles.includes('admin')) throw new HttpError(403, 'Only an admin can void a signed form.');
    const a = g.allow(req, 'record.view', { pilotId: subOr404(id).pilot_id });
    const b = z.object({ reason: z.string().trim().min(5, 'Say why it is being voided, in a few words.').max(500) }).parse(req.body);
    const sub = subOr404(id);
    if (sub.step != null) throw new HttpError(409, 'This form is not finished. Send it back or let it be signed instead.');
    if ((sub as any).voided_at) throw new HttpError(409, 'This form is already voided.');
    const rec = sub.record_id ? db.prepare('SELECT id, status, item_id FROM records WHERE id = ?').get(sub.record_id) as { id: number; status: string; item_id: number } : undefined;
    if (rec && (rec.status === 'approved' || rec.status === 'superseded'))
      throw new HttpError(409, 'The record made from this form is already approved. Correct it from the item\'s History instead, so its expiry is changed openly.');
    db.transaction(() => {
      if (rec?.status === 'pending') {
        db.prepare("UPDATE records SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(a.id, nowIso(), `Form voided: ${b.reason}`, rec.id);
      }
      db.prepare('UPDATE form_submissions SET voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?').run(nowIso(), a.id, b.reason, id);
      audit(db, { actorId: a.id, actorLabel: a.name, action: 'form.voided', entity: 'form_submission', entityId: id, ip: req.ip, detail: { pilotId: sub.pilot_id, reason: b.reason, recordId: rec?.id ?? null, recordSentBack: rec?.status === 'pending' } });
    })();
    const t = versionOf(sub.template_id, sub.template_version);
    const cur = db.prepare("SELECT current_version, status FROM form_templates WHERE id = ?").get(sub.template_id) as { current_version: number | null; status: string };
    // What the fresh copy starts from: the old answers, without signatures (they are signed again).
    const fields = JSON.parse(t.fields) as FieldDef[];
    const answers = Object.fromEntries(Object.entries(answersOf(sub)).filter(([k]) => fields.some((f) => f.key === k && f.type !== 'signature')));
    const old = answersOf(sub);
    return { ok: true, templateId: sub.template_id, sameVersion: cur.status === 'published' && cur.current_version === sub.template_version, answers, itemId: old.itemId ?? null, completedOn: old.completedOn ?? null, result: old.result ?? null };
  });

  app.get('/pilots/:id/forms', async (req) => {
    const id = idParam(req);
    const a = g.allow(req, 'record.view', { pilotId: id });
    return (db.prepare(`SELECT s.id, s.template_id, v.name AS template, s.template_version AS version, s.status, s.step, s.signed_at, s.signature_name, s.record_id, s.document_id, s.data, v.workflow,
      s.voided_at, s.void_reason, (SELECT name FROM users WHERE id = s.voided_by) AS voided_by, (SELECT status FROM records WHERE id = s.record_id) AS record_status
      FROM form_submissions s JOIN form_template_versions v ON v.template_id = s.template_id AND v.version = s.template_version WHERE s.pilot_id = ? ORDER BY s.id DESC`).all(id) as any[])
      .filter((s) => mayView(db, a, workflowOf(s.workflow)))
      .map((s) => {
        const d = JSON.parse(s.data); const wf = workflowOf(s.workflow);
        // Where it is filed in the binder: the item it renews (or was a check for) and that item's section.
        const at = d.itemId != null ? db.prepare('SELECT i.name, s.num || \' \' || s.name AS section FROM training_items i JOIN sections s ON s.id = i.section_id WHERE i.id = ?').get(d.itemId) as { name: string; section: string } | undefined : undefined;
        const documentId = s.step == null && s.document_id && mayOpenDocument(db, ctx.policy, a, s.document_id) ? s.document_id : null;
        return { ...s, data: undefined, workflow: undefined, document_id: documentId, result: s.step == null ? d.result : null, completedOn: d.completedOn ?? null, itemId: d.itemId, item: at?.name ?? null, section: at?.section ?? null, waitingFor: s.step != null ? wf.steps[s.step]?.name ?? null : null };
      })
      .filter((s) => s.itemId == null || ctx.policy.can(a, 'record.view', { pilotId: id, itemId: s.itemId }));
  });
}
