// Records and the approval queue. Nobody approves a record they entered, and an approved record is never
// edited: a correction is a new pending record that replaces it once someone else approves it.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { loadText } from '../lib/doctext.js';
import { suggest } from '../lib/suggest.js';
import { today } from '../rules/dates.js';
import { guard, idParam, HttpError } from './util.js';
import { createRecord, previewExpiry, decideRecord, correctRecord, fixPendingDates, refreshPendingExpiry, expiryNow } from '../lib/records.js';
import { hatFor, type Actor } from '../security/permissions.js';
import { mayOpenDocument } from '../lib/formFlow.js';
import { suppliedByOf } from '../lib/binder.js';
import { makeApprovalNotices } from '../lib/approvalNotices.js';
import { officeForm, officePrefill, checkOffice, printForm, type OfficeForm } from '../lib/formOffice.js';
import { nowIso } from '../db/db.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const RecordBody = z.object({
  pilotId: z.number().int(), itemId: z.number().int(), completedOn: isoDate.nullable().optional(), documentExpiry: isoDate.nullable().optional(),
  documentId: z.number().int().nullable().optional(), note: z.string().max(1000).nullable().optional(),
  overrideExpiry: isoDate.nullable().optional(), overrideReason: z.string().max(500).nullable().optional(),
});

export async function recordRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);
  const notices = makeApprovalNotices(db, ctx.policy, ctx.cfg.publicUrl);

  /** Attaching an existing document needs the same permission as opening it, so nobody reaches a document (or the
   *  text read from it) by attaching it to a record of an item they cover. */
  const attachable = (a: Actor, documentId: number, pilotId: number) => {
    const d = db.prepare('SELECT pilot_id FROM documents WHERE id = ?').get(documentId) as { pilot_id: number } | undefined;
    if (!d || d.pilot_id !== pilotId) throw new HttpError(400, 'That document belongs to someone else.');
    if (!mayOpenDocument(db, ctx.policy, a, documentId)) throw new HttpError(403, 'You can only attach a document you are allowed to open.');
  };

  app.post('/records/preview', async (req) => {
    const b = RecordBody.parse(req.body);
    g.allow(req, 'record.create', { pilotId: b.pilotId, itemId: b.itemId });
    return previewExpiry(db, key, b, { whatIf: true });
  });

  app.post('/records', async (req) => {
    const b = RecordBody.parse(req.body);
    const a = g.allow(req, 'record.create', { pilotId: b.pilotId, itemId: b.itemId });
    if (hatFor(a, b.pilotId) === 'pilot' && suppliedByOf(db, b.itemId) !== 'pilot') throw new HttpError(403, 'The office files this item, so it is entered by the office.');
    if (b.overrideExpiry) g.allow(req, 'record.override', { pilotId: b.pilotId, itemId: b.itemId });
    if (b.documentId) attachable(a, b.documentId, b.pilotId);
    const r = createRecord(db, key, b, a.id);
    g.log(req, 'record.created', 'record', r.id, { pilotId: b.pilotId, itemId: b.itemId, completedOn: b.completedOn, expiresOn: r.expiresOn, override: b.overrideReason ?? undefined });
    return r;
  });

  const recordCtx = (id: number) => {
    const r = db.prepare('SELECT * FROM records WHERE id = ?').get(id) as any;
    if (!r) throw new HttpError(404, 'No such record');
    return { r, c: { pilotId: r.pilot_id, itemId: r.item_id, record: { entered_by: r.entered_by, pilot_id: r.pilot_id } } };
  };

  /** The form printed again with its office boxes filled in (checked against their rules). */
  async function printOffice(of: OfficeForm, a: Actor, given: Record<string, string | boolean>) {
    const values = checkOffice(of.office.map((f) => ({ ...f })), given);
    const data = JSON.parse(of.sub.data) as Record<string, any>;
    if (!data.completedOn || !data.result) throw new HttpError(409, 'This form was filed before it could have office boxes. Approve it without them.');
    const answers = Object.fromEntries(of.fields.map((f) => [f.key, f.key in values ? values[f.key] : data[f.key]]).filter(([, v]) => v !== undefined)) as Record<string, string | boolean>;
    const at = nowIso();
    const pdf = await printForm(db, key, ctx.cfg.dataDir, { sub: of.sub, t: of.t, wf: of.wf, completedOn: data.completedOn, result: data.result, answers, office: { name: a.name, at } });
    const labelled = Object.fromEntries(of.office.map((f) => [f.label, values[f.key] ?? '']));
    return { pdf, values, labelled, at, documentId: null as number | null };
  }
  /** Files the form with its office boxes in place of the copy that was sent (kept, and named on the form). */
  function fileOffice(of: OfficeForm, o: Awaited<ReturnType<typeof printOffice>>, r: { id: number; pilot_id: number; document_id: number | null }, by: number) {
    const old = r.document_id != null ? db.prepare('SELECT section_id, filename FROM documents WHERE id = ?').get(r.document_id) as { section_id: number | null; filename: string } | undefined : undefined;
    const data = JSON.parse(of.sub.data) as Record<string, any>;
    const doc = ctx.docs.stage({ pilotId: r.pilot_id, sectionId: old?.section_id ?? null, filename: old?.filename ?? `${of.t.name} ${data.completedOn}.pdf`, data: o.pdf, uploadedBy: of.sub.created_by });
    o.documentId = doc.id;
    db.prepare('UPDATE records SET document_id = ? WHERE id = ?').run(doc.id, r.id);
    db.prepare('UPDATE form_submissions SET document_id = ?, sent_document_id = COALESCE(sent_document_id, ?), data = ?, office = ? WHERE id = ?')
      .run(doc.id, r.document_id, JSON.stringify({ ...data, documentId: doc.id }), JSON.stringify({ values: o.values, by, at: o.at }), of.sub.id);
  }

  app.post('/records/:id/decide', async (req) => {
    const id = idParam(req);
    const { r, c } = recordCtx(id);
    g.allow(req, 'record.view', c);
    // Their own entry: only where their access is set to approve its own entries (Access levels), and it is marked.
    const ownEntry = r.entered_by === req.actor!.id;
    const aboutSelf = req.actor!.pilotId != null && req.actor!.pilotId === r.pilot_id;
    if (aboutSelf && !ctx.policy.can(req.actor!, 'record.approve', c)) throw new HttpError(403, 'This record is about you, so someone else must approve it.');
    if (ownEntry && !ctx.policy.can(req.actor!, 'record.approve', c)) throw new HttpError(403, 'You entered this record, so someone else must approve it.');
    const a = g.allow(req, 'record.approve', c);
    // fix: approving with the date on the document instead of the one entered (only when approving).
    // office: the answers to the form's office boxes (lib/formOffice.ts), needed to approve a form that has them.
    const b = z.object({ approve: z.boolean(), note: z.string().max(1000).optional(),
      fix: z.object({ completedOn: isoDate.nullable().optional(), documentExpiry: isoDate.nullable().optional() }).optional(),
      office: z.record(z.string(), z.union([z.string().max(4000), z.boolean()])).optional() }).parse(req.body);
    if (b.fix && !b.approve) throw new HttpError(400, 'A date is corrected only when approving.');
    if (b.fix?.completedOn && b.fix.completedOn > today()) throw new HttpError(400, 'The completed date cannot be in the future.');
    // A form with office boxes is printed again with them filled in, before anything is changed.
    const of = b.approve ? officeForm(db, id) : null;
    const office = of ? await printOffice(of, a, b.office ?? {}) : null;
    const out = db.transaction(() => {
      if (office) {
        // Printed from the form as it was when the approval started: nobody decided it in the meantime.
        const now = db.prepare('SELECT status, document_id FROM records WHERE id = ?').get(id) as { status: string; document_id: number | null };
        if (now.status !== 'pending') throw new HttpError(400, 'This record has already been decided.');
        if (now.document_id !== r.document_id) throw new HttpError(409, 'The form changed a moment ago. Open the queue again.');
        fileOffice(of!, office, r, a.id);
      }
      const fixed = b.fix ? fixPendingDates(db, key, id, b.fix, a.name) : null;
      // The rules may have changed since it was sent (a validity rule, the item's length): approve with today's date.
      const refreshed = b.approve && !fixed?.changed.length ? refreshPendingExpiry(db, key, id) : null;
      return { ...decideRecord(db, id, a.id, b.approve, b.note, { ownEntry }), fixed, refreshed };
    })();
    if (office) {
      g.log(req, 'form.office_filled', 'form_submission', of!.sub.id, { pilotId: r.pilot_id, recordId: id, template: of!.t.name, version: of!.t.version, values: office.labelled, sentDocumentId: r.document_id, documentId: office.documentId });
      await ctx.docs.flush(office.documentId!);
      ctx.text?.kick();
    }
    if (out.fixed?.changed.length) g.log(req, 'record.date_corrected', 'record', id, { pilotId: r.pilot_id, itemId: r.item_id, changed: out.fixed.changed, before: out.fixed.before, expiresOn: out.fixed.expiresOn });
    const expiresOn = out.fixed?.changed.length ? out.fixed.expiresOn : out.refreshed ? out.refreshed.to : r.expires_on;
    notices.recordDecided(id); // the sender (and the pilot) hear the result, with the reason when sent back
    g.log(req, b.approve ? 'record.approved' : 'record.rejected', 'record', id, { pilotId: r.pilot_id, itemId: r.item_id, expiresOn, note: b.note, ...(out.refreshed ? { expiryWorkedOutAgain: out.refreshed } : {}), ...(ownEntry ? { ownEntry: true } : {}), ...(aboutSelf && b.approve ? { aboutSelf: true } : {}) });
    return { status: out.status, expiresOn, ...(out.refreshed ? { expiryWorkedOutAgain: out.refreshed } : {}) };
  });

  app.post('/records/approve-batch', async (req) => {
    const b = z.object({ ids: z.array(z.number().int()).min(1).max(500) }).parse(req.body);
    const done: number[] = []; const skipped: { id: number; why: string }[] = [];
    for (const id of b.ids) {
      try {
        const { r, c } = recordCtx(id);
        if (!req.actor || !ctx.policy.can(req.actor, 'record.approve', c)) { skipped.push({ id, why: req.actor?.pilotId != null && req.actor.pilotId === r.pilot_id ? 'it is about you' : r.entered_by === req.actor?.id ? 'you entered it' : 'not allowed' }); continue; }
        if (officeForm(db, id)) { skipped.push({ id, why: 'it has office boxes to fill in' }); continue; }
        const ownEntry = r.entered_by === req.actor.id; // allowed above only where their access is set to
        const aboutSelf = req.actor.pilotId != null && req.actor.pilotId === r.pilot_id;
        const refreshed = db.transaction(() => { const x = refreshPendingExpiry(db, key, id); decideRecord(db, id, req.actor!.id, true, undefined, { ownEntry }); return x; })();
        notices.recordDecided(id);
        g.log(req, 'record.approved', 'record', id, { pilotId: r.pilot_id, itemId: r.item_id, batch: true, ...(refreshed ? { expiryWorkedOutAgain: refreshed } : {}), ...(ownEntry ? { ownEntry: true } : {}), ...(aboutSelf ? { aboutSelf: true } : {}) });
        done.push(id);
      } catch (e) { skipped.push({ id, why: (e as Error).message }); }
    }
    return { approved: done.length, skipped };
  });

  app.post('/records/:id/correct', async (req) => {
    const id = idParam(req);
    const { r, c } = recordCtx(id);
    const a = g.allow(req, 'record.create', c);
    // A pilot corrects only what they send themselves; checks and training the office files are corrected by staff.
    if (hatFor(a, r.pilot_id) === 'pilot' && suppliedByOf(db, r.item_id) !== 'pilot') throw new HttpError(403, 'The office files this item, so ask the office to correct it.');
    const b = RecordBody.omit({ pilotId: true, itemId: true }).partial().parse(req.body);
    if (b.overrideExpiry) g.allow(req, 'record.override', c);
    if (r.status !== 'approved') throw new HttpError(400, 'Only an approved record can be corrected. A pending one can be sent back instead.');
    if ((db.prepare('SELECT status FROM pilots WHERE id = ?').get(r.pilot_id) as { status: string }).status !== 'active') throw new HttpError(400, 'This binder is offboarded and read-only.');
    if (db.prepare("SELECT 1 FROM records WHERE replaces_id = ? AND status = 'pending'").get(id)) throw new HttpError(409, 'A correction of this record is already waiting for approval.');
    if (b.documentId) attachable(a, b.documentId, r.pilot_id);
    const out = db.transaction(() => correctRecord(db, key, id, b, a.id))();
    g.log(req, 'record.correction_created', 'record', out.id, { replaces: id, pilotId: r.pilot_id, itemId: r.item_id });
    return out;
  });

  // The approval queue: what this person can act on, and what is waiting for someone else.
  app.get('/approvals', async (req) => {
    const a: Actor = g.allow(req, 'pilots.list');
    const rows = db.prepare(`SELECT r.id, r.pilot_id, p.name AS pilot, r.item_id, i.name AS item, i.description AS item_description, s.num || ' ' || s.name AS section, i.rule, r.completed_on, r.expires_on, r.explanation,
      r.version, r.replaces_id, r.document_id, r.note, r.override_reason, r.created_at, r.source, r.entered_by AS entered_by_id, u.name AS entered_by, r.form_submission_id,
      (SELECT expires_on FROM records x WHERE x.pilot_id = r.pilot_id AND x.item_id = r.item_id AND x.status = 'approved' ORDER BY id DESC LIMIT 1) AS current_expires_on,
      (SELECT state FROM document_text WHERE document_id = r.document_id) AS text_state,
      (SELECT mime FROM documents WHERE id = r.document_id) AS document_mime
      FROM records r JOIN pilots p ON p.id = r.pilot_id JOIN training_items i ON i.id = r.item_id JOIN sections s ON s.id = i.section_id JOIN users u ON u.id = r.entered_by
      WHERE r.status = 'pending' ORDER BY r.created_at`).all() as any[];
    const visible = rows.filter((r) => ctx.policy.can(a, 'record.view', { pilotId: r.pilot_id, itemId: r.item_id }));
    const items = db.prepare("SELECT id, name FROM training_items").all() as { id: number; name: string }[];
    const now = today();
    /** What the document itself says, beside what was entered (only for people who may see the document). */
    const readFrom = (r: any) => {
      if (!r.document_id || r.text_state !== 'done') return null;
      let t;
      try { t = loadText(db, key, r.document_id); } catch { return null; }
      if (!t) return null;
      const s = suggest(t, items, now);
      return {
        item: s.item ? { name: s.item.name, matches: s.item.id === r.item_id } : null,
        expiry: s.expiry ? { ...s.expiry, differs: r.rule === 'document' && !r.override_reason && r.expires_on !== s.expiry.date } : null,
        issued: s.issued ? { ...s.issued, differs: !!r.completed_on && r.completed_on !== s.issued.date } : null,
      };
    };
    return visible.map((r) => {
      const c = { pilotId: r.pilot_id, itemId: r.item_id, record: { entered_by: r.entered_by_id, pilot_id: r.pilot_id } };
      const seeDoc = ctx.policy.can(a, 'document.view', c) && mayOpenDocument(db, ctx.policy, a, r.document_id);
      // TPM 2.8.4: lapsed 24 months or more, so this has to be the initial course. Said in the steps; shown as a warning.
      const initialCourse = /TPM 2\.8\.4|requires the initial training course/.test(r.explanation ?? '');
      // A rule changed since it was sent: the date it will get when approved (refreshPendingExpiry).
      const n = expiryNow(db, key, { ...r, status: 'pending' });
      const canApprove = ctx.policy.can(a, 'record.approve', c);
      const expiresNow = n && n.expiresOn !== r.expires_on ? n.expiresOn : undefined;
      // A form with office boxes: the boxes, where they sit on the form, and what is filled in for this approver.
      const of = r.form_submission_id && canApprove ? officeForm(db, r.id) : null;
      const office = of ? { fields: of.office, prefill: officePrefill(of.office, a.name), onPage: !!of.t.pdf_sha256 && r.document_mime === 'application/pdf' } : null;
      return { ...r, ...(expiresNow !== undefined ? { expires_now: expiresNow } : {}), office, initialCourse, read: seeDoc ? readFrom(r) : null, canApprove, canSeeDocument: seeDoc, document_id: seeDoc ? r.document_id : null, document_mime: seeDoc ? r.document_mime : null, text_state: seeDoc ? r.text_state : null };
    });
  });
}
