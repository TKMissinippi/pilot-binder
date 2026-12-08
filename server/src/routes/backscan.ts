// Back-scanning the paper binders (administrators only): separator sheets to print, the upload of a scanned
// binder, what was found in it, correcting the split, and filing each document after checking it.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, contentDisposition } from './util.js';
import { makeGate, within } from '../lib/pace.js';
import { sniffMime } from '../lib/documents.js';
import { pdfActiveContent } from '../lib/scan.js';
import { safeName } from '../storage/types.js';
import { separatorSheets, createBatch, removeBatch, unpackText, unpackThumb, BATCH_MAX_BYTES } from '../lib/backscan.js';
import { setParts, suggestionsFor, partPdf, filePart, skipPart, keptUntil } from '../lib/backscanFile.js';
import { today } from '../rules/dates.js';

export async function backscanRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);
  const one = makeGate(1); // one large scan in memory at a time

  const csvIds = z.string().regex(/^\d+(,\d+)*$/).transform((s) => s.split(',').map(Number));

  app.get('/backscan/sheets', async (req, reply) => {
    g.allow(req, 'backscan.run');
    const q = z.object({
      pilotId: z.coerce.number().int().positive().optional(),
      sections: z.union([z.literal('all'), z.literal('none'), csvIds]).default('all'),
      breaks: z.coerce.number().int().min(0).max(50).default(0),
    }).parse(req.query);
    if (q.pilotId == null && q.breaks === 0) throw new HttpError(400, 'Choose a pilot or a number of break sheets.');
    let pilotFolder = 'breaks';
    if (q.pilotId != null) {
      const p = db.prepare('SELECT folder FROM pilots WHERE id = ?').get(q.pilotId) as { folder: string } | undefined;
      if (!p) throw new HttpError(404, 'No such pilot');
      pilotFolder = p.folder;
    }
    const pdf = await separatorSheets(db, { pilotId: q.pilotId, sectionIds: q.sections === 'none' ? [] : q.sections, breaks: q.breaks });
    g.log(req, 'backscan.sheets_printed', 'pilot', q.pilotId, { sections: q.sections === 'all' || q.sections === 'none' ? q.sections : q.sections.length, breaks: q.breaks });
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', contentDisposition('attachment', `${safeName(`Separator sheets - ${pilotFolder}`)}.pdf`));
    reply.header('cache-control', 'no-store');
    return reply.send(pdf);
  });

  app.post('/backscan', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'backscan.run');
    return one.run(async () => {
      const file = await within(req.file({ limits: { fileSize: BATCH_MAX_BYTES } }), 15 * 60_000, undefined, () => req.raw.destroy());
      if (!file) throw new HttpError(400, 'No file was sent.');
      const data = await file.toBuffer().catch((e) => {
        if ((e as any).code === 'FST_REQ_FILE_TOO_LARGE') throw new HttpError(413, `Scans must be ${BATCH_MAX_BYTES / 1024 / 1024} MB or smaller. Scan the binder in two parts.`);
        throw e;
      });
      if (file.file.truncated) throw new HttpError(413, `Scans must be ${BATCH_MAX_BYTES / 1024 / 1024} MB or smaller. Scan the binder in two parts.`);
      const f = file.fields as Record<string, any>;
      const pilotRaw = f.pilotId?.type === 'field' ? String(f.pilotId.value) : '';
      const pilotId = pilotRaw ? z.coerce.number().int().positive().parse(pilotRaw) : null;
      if (pilotId != null && !db.prepare('SELECT 1 FROM pilots WHERE id = ?').get(pilotId)) throw new HttpError(404, 'No such pilot');
      if (sniffMime(data) !== 'application/pdf') throw new HttpError(400, 'Send the scan as one PDF.');
      const active = pdfActiveContent(data);
      if (active.length) throw new HttpError(400, 'This PDF contains scripts, attachments or other active content, so it was not accepted. Scan the paper again straight to PDF.');
      const scan = await ctx.scanner.scan(data).catch((e) => {
        g.log(req, 'security.scan_failed', 'upload', undefined, { filename: file.filename, error: (e as Error).message.slice(0, 300) });
        throw new HttpError(503, 'The file could not be checked for viruses right now. Try again in a few minutes.');
      });
      if (!scan.clean) {
        g.log(req, 'security.malware_blocked', 'upload', undefined, { filename: file.filename, size: data.length, engine: scan.engine, threat: scan.threat });
        throw new HttpError(400, 'The virus scan flagged this file, so it was not accepted.');
      }
      const id = db.transaction(() => { // saved with its audit entry
        const id = createBatch(db, ctx.batches, { filename: safeName(file.filename || 'scan.pdf'), data, pilotId, uploadedBy: a.id });
        g.log(req, 'backscan.uploaded', 'backscan', id, { size: data.length, pilotId });
        return id;
      })();
      ctx.backscan?.kick();
      return { id };
    });
  });

  app.get('/backscan', async (req) => {
    g.allow(req, 'backscan.run');
    const batches = db.prepare(`SELECT b.id, b.filename, b.size, b.pages, b.read_pages, b.state, b.pilot_id, p.name AS pilot, b.last_error, b.created_at, b.read_at,
      u.name AS uploaded_by,
      (SELECT COUNT(*) FROM backscan_parts x WHERE x.batch_id = b.id) AS documents,
      (SELECT COUNT(*) FROM backscan_parts x WHERE x.batch_id = b.id AND x.state = 'proposed') AS to_confirm
      FROM backscan_batches b LEFT JOIN pilots p ON p.id = b.pilot_id LEFT JOIN users u ON u.id = b.uploaded_by
      ORDER BY b.id DESC LIMIT 200`).all();
    return { batches, reading: !!ctx.backscan };
  });

  function batchOr404(id: number) {
    const b = db.prepare(`SELECT b.id, b.filename, b.size, b.pages, b.read_pages, b.state, b.pilot_id, p.name AS pilot, b.last_error, b.created_at, b.read_at, b.done_at
      FROM backscan_batches b LEFT JOIN pilots p ON p.id = b.pilot_id WHERE b.id = ?`).get(id) as { id: number; state: string; done_at: string | null; [k: string]: unknown } | undefined;
    if (!b) throw new HttpError(404, 'No such back-scan');
    // A finished scan's file is kept a while, so a skip can still be undone: until when.
    return { ...b, kept_until: keptUntil(ctx.batches, b) };
  }

  app.get('/backscan/:id', async (req) => {
    g.allow(req, 'backscan.run');
    const id = idParam(req);
    const batch = batchOr404(id);
    const pages = db.prepare(`SELECT n, kind, pilot_id, section_id, words, confidence, thumb_enc IS NOT NULL AS thumb FROM backscan_pages WHERE batch_id = ? ORDER BY n`).all(id) as any[];
    for (const p of pages) p.thumb = !!p.thumb;
    const parts = db.prepare(`SELECT x.id, x.seq, x.pages, x.state, x.pilot_id, p.name AS pilot, x.section_id, s.num || ' ' || s.name AS section, x.document_id
      FROM backscan_parts x LEFT JOIN pilots p ON p.id = x.pilot_id LEFT JOIN sections s ON s.id = x.section_id WHERE x.batch_id = ? ORDER BY x.seq`).all(id) as any[];
    const textOf = db.prepare('SELECT text_enc FROM backscan_pages WHERE batch_id = ? AND n = ?');
    const now = today();
    for (const part of parts) {
      part.pages = JSON.parse(part.pages);
      // The first words of the document, so it can be recognised in a list.
      const first = textOf.get(id, part.pages[0]) as { text_enc: string | null } | undefined;
      part.preview = first?.text_enc ? unpackText(key, first.text_enc).words.slice(0, 30).map((w) => w.t).join(' ') : '';
      if (part.state === 'proposed') {
        const s = suggestionsFor(db, key, id, part.pages, part.pilot_id, now, part.section_id);
        part.suggest = { item: s.item ? { id: s.item.id, name: s.item.name, sure: s.item.sure, ...(s.item.noLongerRequired ? { noLongerRequired: true } : {}) } : null, sectionId: s.sectionId, otherSection: !!s.otherSection, pilot: s.pilot, expiry: s.expiry, issued: s.issued };
      }
    }
    g.log(req, 'backscan.viewed', 'backscan', id);
    return { batch, pages, parts };
  });

  app.get('/backscan/:id/pages/:n/thumb', async (req, reply) => {
    g.allow(req, 'backscan.run');
    const id = idParam(req);
    const n = z.coerce.number().int().positive().parse((req.params as any).n);
    const r = db.prepare('SELECT thumb_enc FROM backscan_pages WHERE batch_id = ? AND n = ?').get(id, n) as { thumb_enc: string | null } | undefined;
    if (!r?.thumb_enc) throw new HttpError(404, 'No picture of that page');
    reply.header('content-type', 'image/png');
    reply.header('cache-control', 'private, no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cross-origin-resource-policy', 'same-origin');
    return reply.send(unpackThumb(key, r.thumb_enc));
  });

  // Throwing away a scan (a wrong file, or to scan it again). Not once any of its documents has been filed.
  app.delete('/backscan/:id', async (req) => {
    g.allow(req, 'backscan.run');
    const id = idParam(req);
    batchOr404(id);
    if (db.prepare("SELECT 1 FROM backscan_parts WHERE batch_id = ? AND state = 'filed'").get(id)) throw new HttpError(409, 'Documents from this scan are already filed, so it is kept.');
    removeBatch(db, ctx.batches, id);
    g.log(req, 'backscan.discarded', 'backscan', id);
    return { ok: true };
  });

  // ---------- Confirming and filing ----------
  const page = z.number().int().positive();
  const idOrNull = z.number().int().positive().nullable();
  app.put('/backscan/:id/parts', async (req) => {
    g.allow(req, 'backscan.run');
    const id = idParam(req);
    batchOr404(id);
    const b = z.object({ parts: z.array(z.object({ pages: z.array(page).min(1).max(2000), pilotId: idOrNull, sectionId: idOrNull })).max(2000) }).parse(req.body);
    setParts(db, id, b.parts);
    g.log(req, 'backscan.split_changed', 'backscan', id, { documents: b.parts.length });
    return { ok: true };
  });

  function partOr404(partId: number) {
    const p = db.prepare('SELECT id, batch_id, pages, state FROM backscan_parts WHERE id = ?').get(partId) as { id: number; batch_id: number; pages: string; state: string } | undefined;
    if (!p) throw new HttpError(404, 'No such document');
    return p;
  }

  // The document's pages as one PDF, to check against the paper before filing.
  app.get('/backscan/parts/:id/pdf', async (req, reply) => {
    g.allow(req, 'backscan.run');
    const p = partOr404(idParam(req));
    const b = db.prepare('SELECT state FROM backscan_batches WHERE id = ?').get(p.batch_id) as { state: string };
    if (b.state !== 'ready') throw new HttpError(409, b.state === 'done' ? 'This scan is finished: open the filed document instead.' : 'The scan is still being read.');
    const pdf = await partPdf(db, ctx.batches, p.batch_id, JSON.parse(p.pages));
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', `inline; filename="paper-binder-${p.batch_id}-${p.id}.pdf"`);
    reply.header('cache-control', 'private, no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'");
    reply.header('cross-origin-resource-policy', 'same-origin');
    return reply.send(pdf);
  });

  const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  app.post('/backscan/parts/:id/file', async (req) => {
    const a = g.allow(req, 'backscan.run');
    const partId = idParam(req);
    const p = partOr404(partId);
    const f = z.object({
      pilotId: z.number().int().positive(), sectionId: idOrNull.optional(), itemId: idOrNull.optional(),
      completedOn: isoDate.nullable().optional(), expiresOn: isoDate.nullable().optional(),
    }).parse(req.body);
    const r = await one.run(() => filePart({ db, key, docs: ctx.docs, files: ctx.batches }, partId, f, { id: a.id, name: a.name }, (r) => {
      g.log(req, 'backscan.filed', 'document', r.documentId, { batchId: p.batch_id, pilotId: f.pilotId, itemId: f.itemId ?? null, recordId: r.recordId, status: r.status, pages: JSON.parse(p.pages).length });
      if (r.batchDone) g.log(req, 'backscan.finished', 'backscan', p.batch_id);
    }));
    const stored = await ctx.docs.flush(r.documentId);
    return { ...r, stored };
  });

  app.post('/backscan/parts/:id/skip', async (req) => {
    const a = g.allow(req, 'backscan.run');
    const partId = idParam(req);
    const { skip } = z.object({ skip: z.boolean().default(true) }).parse(req.body ?? {});
    const r = skipPart(db, ctx.batches, partId, a.id, skip);
    g.log(req, skip ? 'backscan.skipped' : 'backscan.unskipped', 'backscan', r.batch_id, { partId });
    if (r.batchDone) g.log(req, 'backscan.finished', 'backscan', r.batch_id);
    return r;
  });
}
