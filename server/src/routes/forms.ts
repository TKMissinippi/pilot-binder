// Check forms: templates (made in the app, or from the company's own blank PDF forms), their published versions,
// and filling and signing a form for a pilot. Templates are managed by admins; filling needs form.sign.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, contentDisposition } from './util.js';
import { nowIso } from '../db/db.js';
import {
  FieldDef, validateFormData, resultField, resultOf, dateField, decodeSignature, renderFormPdf, gradeOptions, putFormFile, getFormFile, checkFields, publishTemplate,
  type TemplateRow, type VersionRow,
} from '../lib/forms.js';
import { readFormPdf, sanitizeFormPdf, fillFormPdf, MAX_FORM_PDF, FormPdfError, type Signer } from '../lib/formPdf.js';
import { assertActivePilot, createRecord, previewExpiry } from '../lib/records.js';
import { sniffMime } from '../lib/documents.js';
import { safeName } from '../storage/types.js';
import { getProfile, MASKED_FIELDS } from '../lib/pilots.js';
import { today } from '../rules/dates.js';

const TemplateBody = z.object({ name: z.string().trim().min(1).max(120), itemId: z.number().int().nullable().optional(), fields: z.array(FieldDef).max(200) });

export async function formRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);

  const templateOr404 = (id: number) => {
    const t = db.prepare('SELECT * FROM form_templates WHERE id = ?').get(id) as TemplateRow | undefined;
    if (!t) throw new HttpError(404, 'No such form');
    return t;
  };
  const pagesOf = (sha: string | null) => (sha ? JSON.parse((db.prepare('SELECT pages FROM form_files WHERE sha256 = ?').get(sha) as { pages: string }).pages) as { w: number; h: number }[] : null);
  const nameTaken = (e: unknown) => /UNIQUE constraint failed: form_templates.name/.test(String((e as Error).message));

  // ---------- For filling: the current version of each published form ----------
  app.get('/forms/templates', async (req) => {
    g.allow(req, 'pilots.list');
    const rows = db.prepare(`SELECT t.id, v.version, v.name, v.item_id, v.fields, v.pdf_sha256 FROM form_templates t
      JOIN form_template_versions v ON v.template_id = t.id AND v.version = t.current_version WHERE t.status = 'published' ORDER BY v.name`).all() as any[];
    return { grades: gradeOptions, templates: rows.map((t) => ({ id: t.id, version: t.version, name: t.name, item_id: t.item_id, fields: JSON.parse(t.fields), fromPdf: !!t.pdf_sha256 })) };
  });

  // ---------- Managing templates (admins) ----------
  function manageView(t: TemplateRow) {
    const versions = db.prepare(`SELECT v.version, v.published_at, u.name AS published_by, (SELECT COUNT(*) FROM form_submissions s WHERE s.template_id = v.template_id AND s.template_version = v.version) AS used
      FROM form_template_versions v LEFT JOIN users u ON u.id = v.published_by WHERE v.template_id = ? ORDER BY v.version DESC`).all(t.id);
    const file = t.pdf_sha256 ? db.prepare('SELECT filename, size, pages FROM form_files WHERE sha256 = ?').get(t.pdf_sha256) as any : null;
    return {
      id: t.id, name: t.name, itemId: t.item_id, fields: JSON.parse(t.fields), status: t.status, version: t.current_version, changed: !!t.changed, updatedAt: t.updated_at,
      pdf: file ? { filename: file.filename, size: file.size, pages: JSON.parse(file.pages) } : null, versions,
    };
  }
  app.get('/forms/templates/manage', async (req) => {
    g.allow(req, 'training.manage');
    return (db.prepare('SELECT * FROM form_templates ORDER BY name').all() as TemplateRow[]).map(manageView);
  });
  app.get('/forms/templates/:id', async (req) => {
    g.allow(req, 'training.manage');
    return manageView(templateOr404(idParam(req)));
  });

  function checkItem(itemId: number | null | undefined) {
    if (itemId != null && !db.prepare('SELECT 1 FROM training_items WHERE id = ?').get(itemId)) throw new HttpError(400, 'No such binder item');
  }

  app.post('/forms/templates', async (req) => {
    const a = g.allow(req, 'training.manage');
    const b = TemplateBody.parse(req.body);
    checkItem(b.itemId);
    const problems = checkFields(b.fields, null);
    if (problems.length) throw new HttpError(400, problems.join(' '));
    try {
      const id = Number(db.prepare("INSERT INTO form_templates (name, item_id, fields, status, changed, updated_at) VALUES (?,?,?, 'draft', 1, ?)").run(b.name, b.itemId ?? null, JSON.stringify(b.fields), nowIso()).lastInsertRowid);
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
    const problems = checkFields(b.fields, pages?.length ?? null);
    if (problems.length) throw new HttpError(400, problems.join(' '));
    try {
      db.prepare('UPDATE form_templates SET name = ?, item_id = ?, fields = ?, changed = 1, updated_at = ? WHERE id = ?').run(b.name, b.itemId ?? null, JSON.stringify(b.fields), nowIso(), id);
    } catch (e) { if (nameTaken(e)) throw new HttpError(409, 'A form with that name already exists.'); throw e; }
    g.log(req, 'form_template.updated', 'form_template', id, { name: b.name, fields: b.fields.length });
    return manageView(templateOr404(id));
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
    const sha = putFormFile(db, key, { pdf: f.pdf, pages: f.pages, filename: f.filename, by: a.id });
    try {
      const id = Number(db.prepare("INSERT INTO form_templates (name, item_id, fields, status, pdf_sha256, changed, updated_at) VALUES (?, NULL, ?, 'draft', ?, 1, ?)")
        .run(name.slice(0, 120), JSON.stringify(f.fields), sha, nowIso()).lastInsertRowid);
      g.log(req, 'form_template.uploaded', 'form_template', id, { name, filename: f.filename, pages: f.pages.length, fields: f.fields.length, scriptsRemoved: f.removed });
      return { id, fields: f.fields.length, pages: f.pages.length, removed: f.removed };
    } catch (e) { if (nameTaken(e)) throw new HttpError(409, `A form called "${name}" already exists. Rename that one, or upload this as a new version of it.`); throw e; }
  });

  // A new edition of the blank form: fields are read again, keeping what the admin set for fields that are still there.
  app.put('/forms/templates/:id/pdf', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    const f = await blankForm(req);
    const old = JSON.parse(t.fields) as FieldDef[];
    const byPdf = new Map(old.filter((x) => x.pdfName).map((x) => [x.pdfName!, x]));
    const used = new Set<string>();
    const merged: FieldDef[] = f.fields.map((n) => {
      const o = byPdf.get(n.pdfName!);
      const keep = o ? { ...n, key: o.key, label: o.label, required: o.required, bind: o.bind, signer: o.signer ?? n.signer, ...(o.type === n.type || (n.type === 'text' && ['date', 'textarea'].includes(o.type)) ? { type: o.type } : {}) } : n;
      if (used.has(keep.key)) keep.key = `${keep.key.slice(0, 34)}_${used.size}`;
      used.add(keep.key);
      return keep;
    });
    // Fields added by hand (no field in the PDF) stay, if their page still exists.
    for (const x of old) if (!x.pdfName && !used.has(x.key) && (!x.place || x.place.page < f.pages.length)) { merged.push(x); used.add(x.key); }
    const sha = putFormFile(db, key, { pdf: f.pdf, pages: f.pages, filename: f.filename, by: a.id });
    db.prepare('UPDATE form_templates SET fields = ?, pdf_sha256 = ?, changed = 1, updated_at = ? WHERE id = ?').run(JSON.stringify(merged), sha, nowIso(), id);
    g.log(req, 'form_template.pdf_replaced', 'form_template', id, { filename: f.filename, pages: f.pages.length, fields: merged.length, kept: f.fields.filter((n) => byPdf.has(n.pdfName!)).length, scriptsRemoved: f.removed });
    return manageView(templateOr404(id));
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

  app.post('/forms/templates/:id/publish', async (req) => {
    const a = g.allow(req, 'training.manage');
    const id = idParam(req);
    const t = templateOr404(id);
    const problems = checkFields(JSON.parse(t.fields), pagesOf(t.pdf_sha256)?.length ?? null);
    if (problems.length) throw new HttpError(400, problems.join(' '));
    let version: number;
    try { version = publishTemplate(db, id, a.id); } catch (e: any) { throw new HttpError(e.statusCode ?? 500, e.message); }
    g.log(req, 'form_template.published', 'form_template', id, { name: t.name, version });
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
    // Personal details as this person may see them: hidden numbers (licence number) only in full, as on the profile.
    const prof: Record<string, any> = ctx.policy.can(a, 'pilot.viewProfile', { pilotId: q.pilotId }) ? getProfile(key, p) : {};
    const full = a.role === 'admin';
    const value: Record<string, string> = {
      'pilot.name': p.name, 'pilot.licenceType': p.licence_type ?? '', 'pilot.licenceNumber': full || !MASKED_FIELDS.has('licenceNumber') ? prof.licenceNumber ?? '' : '',
      'pilot.base': full || !MASKED_FIELDS.has('base') ? prof.base ?? '' : '', 'examiner.name': a.name, today: today(),
    };
    const out: Record<string, string> = {};
    for (const f of JSON.parse(v.fields) as FieldDef[]) if (f.bind && value[f.bind]) out[f.key] = value[f.bind];
    return { values: out };
  });

  function currentVersion(templateId: number) {
    const v = db.prepare(`SELECT v.* FROM form_templates t JOIN form_template_versions v ON v.template_id = t.id AND v.version = t.current_version
      WHERE t.id = ? AND t.status = 'published'`).get(templateId) as VersionRow | undefined;
    if (!v) throw new HttpError(404, 'No such form, or it is not published.');
    return v;
  }

  app.post('/forms/submissions', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const b = z.object({
      templateId: z.number().int(), version: z.number().int().optional(), pilotId: z.number().int(), itemId: z.number().int().nullable().optional(),
      completedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), result: z.enum(['pass', 'fail']).optional(),
      data: z.record(z.string(), z.unknown()), examinerSignature: z.string().max(450_000), candidateSignature: z.string().max(450_000).nullable().optional(),
    }).parse(req.body);
    const a = g.allow(req, 'form.sign', { pilotId: b.pilotId, itemId: b.itemId ?? undefined });
    if (a.pilotId === b.pilotId) throw new HttpError(403, 'You cannot sign your own check.');
    assertActivePilot(db, b.pilotId);
    const t = currentVersion(b.templateId);
    // A form opened before a new version was published is refused, so nobody signs answers to a form they did not see.
    if (b.version != null && b.version !== t.version) throw new HttpError(409, `This form was updated to version ${t.version} while it was open. Open it again; your answers are not lost from the screen.`);
    const fields = JSON.parse(t.fields) as FieldDef[];
    // The form files itself: the date of the check and the result are read from the form when it asks for them.
    const rf = resultField(fields), df = dateField(fields);
    const v = validateFormData(fields.map((f) => (f === rf || f === df ? { ...f, required: true } : f)), b.data);
    const completedOn = (df && /^\d{4}-\d{2}-\d{2}$/.test(String(v.data[df.key])) ? String(v.data[df.key]) : null) ?? b.completedOn ?? null;
    const result = rf ? resultOf(v.data[rf.key]) : b.result ?? null;
    if (!completedOn && !v.problems.length) v.problems.push('Enter the date of the check');
    if (!result && !v.problems.length) v.problems.push(rf ? `${rf.label}: choose a pass or a fail` : 'Choose the result');
    if (v.problems.length) throw new HttpError(400, v.problems.join('; '));
    const itemId = b.itemId ?? t.item_id ?? null;
    if (result === 'pass' && itemId == null) throw new HttpError(400, 'Choose which binder item this check renews.');
    if (itemId != null) g.allow(req, 'record.create', { pilotId: b.pilotId, itemId });
    const candidateBox = fields.find((f) => f.type === 'signature' && f.signer === 'candidate' && f.required);
    if (candidateBox && !b.candidateSignature) v.problems.push(`${candidateBox.label}: the pilot must sign`);
    if (v.problems.length) throw new HttpError(400, v.problems.join('; '));
    const pilot = db.prepare('SELECT name FROM pilots WHERE id = ?').get(b.pilotId) as { name: string };
    const signedAt = nowIso();
    const examinerSig = decodeSignature(b.examinerSignature);
    const candidateSig = b.candidateSignature ? decodeSignature(b.candidateSignature) : null;
    let pdf: Buffer;
    if (t.pdf_sha256) {
      const signers: Signer[] = [{ role: 'examiner', name: a.name, png: examinerSig, at: signedAt }];
      if (candidateSig) signers.push({ role: 'candidate', name: pilot.name, png: candidateSig, at: signedAt });
      pdf = await fillFormPdf({ original: getFormFile(db, key, t.pdf_sha256)!.pdf, template: t.name, version: t.version, pilot: pilot.name, completedOn: completedOn!, result: result!, fields, data: v.data, signers });
    } else {
      pdf = await renderFormPdf({ template: t.name, pilot: pilot.name, completedOn: completedOn!, result: result!, fields: fields.filter((f) => f.type !== 'signature'), data: v.data,
        examiner: a.name, examinerSig, candidateSig, signedAt });
    }
    if (itemId != null && result! === 'pass') previewExpiry(db, key, { pilotId: b.pilotId, itemId, completedOn: completedOn! });
    const sectionId = itemId ? (db.prepare('SELECT section_id FROM training_items WHERE id = ?').get(itemId) as any).section_id : null;
    const out = db.transaction(() => {
      const doc = ctx.docs.stage({ pilotId: b.pilotId, sectionId, filename: `${t.name} ${completedOn!}.pdf`, data: pdf, uploadedBy: a.id });
      const subId = Number(db.prepare(`INSERT INTO form_submissions (template_id, template_version, pilot_id, data, status, signed_by, signed_at, signature_name, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(t.template_id, t.version, b.pilotId, JSON.stringify({ ...v.data, result: result!, completedOn: completedOn!, itemId, documentId: doc.id }), result! === 'pass' ? 'signed' : 'rejected', a.id, signedAt, a.name, a.id, signedAt).lastInsertRowid);
      let recordId: number | null = null, expiresOn: string | null = null;
      if (result! === 'pass') {
        const r = createRecord(db, key, { pilotId: b.pilotId, itemId: itemId!, completedOn: completedOn!, documentId: doc.id, formSubmissionId: subId, note: `${t.name} (version ${t.version}) signed by ${a.name}` }, a.id);
        recordId = r.id; expiresOn = r.expiresOn ?? null;
        db.prepare('UPDATE form_submissions SET record_id = ? WHERE id = ?').run(r.id, subId);
      }
      return { submissionId: subId, documentId: doc.id, recordId, expiresOn };
    })();
    g.log(req, result! === 'pass' ? 'form.signed' : 'form.failed', 'form_submission', out.submissionId, { pilotId: b.pilotId, itemId, template: t.name, version: t.version, recordId: out.recordId });
    await ctx.docs.flush(out.documentId);
    ctx.text?.kick();
    return out;
  });

  app.get('/pilots/:id/forms', async (req) => {
    const id = idParam(req);
    g.allow(req, 'record.view', { pilotId: id });
    return (db.prepare(`SELECT s.id, t.name AS template, s.template_version AS version, s.status, s.signed_at, s.signature_name, s.record_id, s.data FROM form_submissions s JOIN form_templates t ON t.id = s.template_id WHERE s.pilot_id = ? ORDER BY s.id DESC`).all(id) as any[])
      .map((s) => { const d = JSON.parse(s.data); return { ...s, data: undefined, result: d.result, completedOn: d.completedOn, itemId: d.itemId }; })
      .filter((s) => s.itemId == null || ctx.policy.can(req.actor!, 'record.view', { pilotId: id, itemId: s.itemId }));
  });
}
