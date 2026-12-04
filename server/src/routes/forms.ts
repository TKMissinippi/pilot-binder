import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError } from './util.js';
import { nowIso } from '../db/db.js';
import { FieldDef, validateFormData, decodeSignature, renderFormPdf, gradeOptions } from '../lib/forms.js';
import { assertActivePilot, createRecord, previewExpiry } from '../lib/records.js';

export async function formRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);

  app.get('/forms/templates', async (req) => {
    g.allow(req, 'pilots.list');
    return { grades: gradeOptions, templates: (db.prepare('SELECT * FROM form_templates ORDER BY name').all() as any[]).map((t) => ({ ...t, fields: JSON.parse(t.fields) })) };
  });
  const TemplateBody = z.object({ name: z.string().min(1).max(120), itemId: z.number().int().nullable().optional(), fields: z.array(FieldDef).min(1).max(60) });
  app.post('/forms/templates', async (req) => {
    g.allow(req, 'training.manage');
    const b = TemplateBody.parse(req.body);
    const id = Number(db.prepare('INSERT INTO form_templates (name, item_id, fields) VALUES (?,?,?)').run(b.name, b.itemId ?? null, JSON.stringify(b.fields)).lastInsertRowid);
    g.log(req, 'form_template.created', 'form_template', id, { name: b.name });
    return { id };
  });
  app.put('/forms/templates/:id', async (req) => {
    g.allow(req, 'training.manage');
    const id = idParam(req);
    const b = TemplateBody.parse(req.body);
    db.prepare('UPDATE form_templates SET name = ?, item_id = ?, fields = ? WHERE id = ?').run(b.name, b.itemId ?? null, JSON.stringify(b.fields), id);
    g.log(req, 'form_template.updated', 'form_template', id, { name: b.name });
    return { ok: true };
  });

  app.post('/forms/submissions', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const b = z.object({
      templateId: z.number().int(), pilotId: z.number().int(), itemId: z.number().int().nullable().optional(),
      completedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), result: z.enum(['pass', 'fail']),
      data: z.record(z.string(), z.unknown()), examinerSignature: z.string().max(450_000), candidateSignature: z.string().max(450_000).nullable().optional(),
    }).parse(req.body);
    const a = g.allow(req, 'form.sign', { pilotId: b.pilotId, itemId: b.itemId ?? undefined });
    if (a.pilotId === b.pilotId) throw new HttpError(403, 'You cannot sign your own check.');
    assertActivePilot(db, b.pilotId);
    const t = db.prepare('SELECT * FROM form_templates WHERE id = ?').get(b.templateId) as any;
    if (!t) throw new HttpError(404, 'No such form');
    const itemId = b.itemId ?? t.item_id ?? null;
    if (b.result === 'pass' && itemId == null) throw new HttpError(400, 'Choose which binder item this check renews.');
    if (itemId != null) g.allow(req, 'record.create', { pilotId: b.pilotId, itemId });
    const fields = JSON.parse(t.fields) as FieldDef[];
    const v = validateFormData(fields, b.data);
    if (v.problems.length) throw new HttpError(400, v.problems.join('; '));
    const pilot = db.prepare('SELECT name FROM pilots WHERE id = ?').get(b.pilotId) as { name: string };
    const signedAt = nowIso();
    const pdf = await renderFormPdf({ template: t.name, pilot: pilot.name, completedOn: b.completedOn, result: b.result, fields, data: v.data,
      examiner: a.name, examinerSig: decodeSignature(b.examinerSignature), candidateSig: b.candidateSignature ? decodeSignature(b.candidateSignature) : null, signedAt });
    if (itemId != null && b.result === 'pass') previewExpiry(db, key, { pilotId: b.pilotId, itemId, completedOn: b.completedOn });
    const sectionId = itemId ? (db.prepare('SELECT section_id FROM training_items WHERE id = ?').get(itemId) as any).section_id : null;
    const out = db.transaction(() => {
      const doc = ctx.docs.stage({ pilotId: b.pilotId, sectionId, filename: `${t.name} ${b.completedOn}.pdf`, data: pdf, uploadedBy: a.id });
      const subId = Number(db.prepare(`INSERT INTO form_submissions (template_id, pilot_id, data, status, signed_by, signed_at, signature_name, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(t.id, b.pilotId, JSON.stringify({ ...v.data, result: b.result, completedOn: b.completedOn, itemId, documentId: doc.id }), b.result === 'pass' ? 'signed' : 'rejected', a.id, signedAt, a.name, a.id, signedAt).lastInsertRowid);
      let recordId: number | null = null;
      if (b.result === 'pass') {
        const r = createRecord(db, key, { pilotId: b.pilotId, itemId: itemId!, completedOn: b.completedOn, documentId: doc.id, formSubmissionId: subId, note: `${t.name} signed by ${a.name}` }, a.id);
        recordId = r.id;
        db.prepare('UPDATE form_submissions SET record_id = ? WHERE id = ?').run(r.id, subId);
      }
      return { submissionId: subId, documentId: doc.id, recordId };
    })();
    g.log(req, b.result === 'pass' ? 'form.signed' : 'form.failed', 'form_submission', out.submissionId, { pilotId: b.pilotId, itemId, template: t.name, recordId: out.recordId });
    await ctx.docs.flush(out.documentId);
    return out;
  });

  app.get('/pilots/:id/forms', async (req) => {
    const id = idParam(req);
    g.allow(req, 'record.view', { pilotId: id });
    return (db.prepare(`SELECT s.id, t.name AS template, s.status, s.signed_at, s.signature_name, s.record_id, s.data FROM form_submissions s JOIN form_templates t ON t.id = s.template_id WHERE s.pilot_id = ? ORDER BY s.id DESC`).all(id) as any[])
      .map((s) => { const d = JSON.parse(s.data); return { ...s, data: undefined, result: d.result, completedOn: d.completedOn, itemId: d.itemId }; })
      .filter((s) => s.itemId == null || ctx.policy.can(req.actor!, 'record.view', { pilotId: id, itemId: s.itemId }));
  });
}
