// Back-scanning the paper binders (administrators only): separator sheets to print, the upload of a scanned
// binder, what was found in it, correcting the split, and filing each document after checking it.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError, contentDisposition, realDate } from './util.js';
import { makeGate, within } from '../lib/pace.js';
import { sniffMime } from '../lib/documents.js';
import { pdfActiveContent } from '../lib/scan.js';
import { safeName } from '../storage/types.js';
import { separatorSheets, createBatch, removeBatch, unpackText, unpackThumb, BATCH_MAX_BYTES, parseDuplex, duplexSheets, separatorBacks, proposeParts, type Duplex } from '../lib/backscan.js';
import { offthread } from '../lib/offthread.js';
import { setParts, suggestionsFor, likelyStarts, partPdf, filePart, skipPart, keptUntil } from '../lib/backscanFile.js';
import { today } from '../rules/dates.js';

export async function backscanRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key } = ctx;
  const g = guard(ctx);
  const one = makeGate(1); // one large scan in memory at a time

  const page = z.number().int().positive();
  const idOrNull = z.number().int().positive().nullable();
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

  // One PDF, or for paper scanned double-sided in two passes: the fronts and the backs as two files (joined here,
  // fronts first), or one file with all the fronts then all the backs (field duplex = 'two' or 'one').
  app.post('/backscan', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const a = g.allow(req, 'backscan.run');
    return one.run(async () => {
      const tooBig = () => new HttpError(413, `Scans must be ${BATCH_MAX_BYTES / 1024 / 1024} MB or smaller. Scan the binder in two parts.`);
      const files: { field: string; filename: string; data: Buffer }[] = [];
      const fields: Record<string, string> = {};
      await within((async () => {
        for await (const part of req.parts({ limits: { fileSize: BATCH_MAX_BYTES, files: 2 } })) {
          if (part.type === 'field') { fields[part.fieldname] = String(part.value); continue; }
          const data = await part.toBuffer().catch((e) => { if ((e as any).code === 'FST_REQ_FILE_TOO_LARGE') throw tooBig(); throw e; });
          if (part.file.truncated) throw tooBig();
          files.push({ field: part.fieldname, filename: part.filename, data });
        }
      })(), 15 * 60_000, undefined, () => req.raw.destroy());
      const mode = z.enum(['', 'one', 'two']).catch('').parse(fields.duplex ?? '');
      const main = files.find((f) => f.field === 'file');
      const backs = files.find((f) => f.field === 'backs');
      if (!main) throw new HttpError(400, 'No file was sent.');
      if (mode === 'two' && !backs) throw new HttpError(400, 'Send the backs too: the second scan, after turning the stack over.');
      if (mode !== 'two' && backs) throw new HttpError(400, 'Send one PDF, or choose double-sided in two passes.');
      if (files.reduce((n, f) => n + f.data.length, 0) > BATCH_MAX_BYTES) throw tooBig();
      const pilotId = fields.pilotId ? z.coerce.number().int().positive().parse(fields.pilotId) : null;
      if (pilotId != null && !db.prepare('SELECT 1 FROM pilots WHERE id = ?').get(pilotId)) throw new HttpError(404, 'No such pilot');
      for (const f of files) {
        const which = mode === 'two' ? (f.field === 'backs' ? 'The backs file' : 'The fronts file') : 'This PDF';
        if (sniffMime(f.data) !== 'application/pdf') throw new HttpError(400, mode === 'two' ? `${which} is not a PDF. Send each scan as one PDF.` : 'Send the scan as one PDF.');
        if (pdfActiveContent(f.data).length) throw new HttpError(400, `${which} contains scripts, attachments or other active content, so it was not accepted. Scan the paper again straight to PDF.`);
        const scan = await ctx.scanner.scan(f.data).catch((e) => {
          g.log(req, 'security.scan_failed', 'upload', undefined, { filename: f.filename, error: (e as Error).message.slice(0, 300) });
          throw new HttpError(503, 'The file could not be checked for viruses right now. Try again in a few minutes.');
        });
        if (!scan.clean) {
          g.log(req, 'security.malware_blocked', 'upload', undefined, { filename: f.filename, size: f.data.length, engine: scan.engine, threat: scan.threat });
          throw new HttpError(400, 'The virus scan flagged this file, so it was not accepted.');
        }
      }
      let data = main.data;
      let duplex: Duplex | null = null;
      if (mode === 'two') {
        const j = await offthread('joinScans', main.data, backs!.data).catch(() => { throw new HttpError(400, 'The two scans could not be put together. Scan each pass again straight to PDF.'); });
        data = j.pdf;
        duplex = { fronts: j.fronts, backs: 'reversed', confirmed: false, combined: false };
      } else if (mode === 'one') duplex = { fronts: null, backs: 'reversed', confirmed: false, combined: true };
      const filename = safeName(main.filename || 'scan.pdf');
      const id = db.transaction(() => { // saved with its audit entry
        const id = createBatch(db, ctx.batches, { filename, data, pilotId, uploadedBy: a.id, duplex });
        g.log(req, 'backscan.uploaded', 'backscan', id, { size: data.length, pilotId, ...(duplex ? { duplex: mode === 'two' ? 'two files' : 'one file', ...(duplex.fronts != null ? { fronts: duplex.fronts } : {}) } : {}) });
        return id;
      })();
      ctx.backscan?.kick();
      return { id };
    });
  });

  app.get('/backscan', async (req) => {
    g.allow(req, 'backscan.run');
    const batches = (db.prepare(`SELECT b.id, b.filename, b.size, b.pages, b.read_pages, b.state, b.pilot_id, p.name AS pilot, b.last_error, b.created_at, b.read_at, b.duplex,
      u.name AS uploaded_by,
      (SELECT COUNT(*) FROM backscan_parts x WHERE x.batch_id = b.id) AS documents,
      (SELECT COUNT(*) FROM backscan_parts x WHERE x.batch_id = b.id AND x.state = 'proposed') AS to_confirm
      FROM backscan_batches b LEFT JOIN pilots p ON p.id = b.pilot_id LEFT JOIN users u ON u.id = b.uploaded_by
      ORDER BY b.id DESC LIMIT 200`).all() as { duplex: string | null }[]).map((b) => ({ ...b, duplex: parseDuplex(b.duplex) }));
    return { batches, reading: !!ctx.backscan };
  });

  function batchOr404(id: number) {
    const b = db.prepare(`SELECT b.id, b.filename, b.size, b.pages, b.read_pages, b.state, b.pilot_id, p.name AS pilot, b.last_error, b.created_at, b.read_at, b.done_at, b.duplex
      FROM backscan_batches b LEFT JOIN pilots p ON p.id = b.pilot_id WHERE b.id = ?`).get(id) as { id: number; state: string; pages: number | null; done_at: string | null; duplex: string | null; [k: string]: unknown } | undefined;
    if (!b) throw new HttpError(404, 'No such back-scan');
    // A finished scan's file is kept a while, so a skip can still be undone: until when.
    return { ...b, duplex: parseDuplex(b.duplex), kept_until: keptUntil(ctx.batches, b) };
  }

  app.get('/backscan/:id', async (req) => {
    g.allow(req, 'backscan.run');
    const id = idParam(req);
    const batch = batchOr404(id);
    const rows = db.prepare(`SELECT n, kind, pilot_id, section_id, words, confidence, thumb_enc IS NOT NULL AS thumb FROM backscan_pages WHERE batch_id = ? ORDER BY n`).all(id) as any[];
    for (const p of rows) p.thumb = !!p.thumb;
    // A two-pass double-sided scan: its pages in the order of the paper, each with its sheet and side, and the sheets.
    const d = batch.duplex;
    const total = Math.max(batch.pages ?? 0, rows.length);
    const sheets = d ? duplexSheets(total, d) : null;
    const byN = new Map(rows.map((p) => [p.n, p]));
    let pages = rows;
    if (sheets) {
      const sepBacks = separatorBacks(sheets, byN);
      pages = [];
      for (const sh of sheets) for (const [n, side] of [[sh.front, 'front'], [sh.back, 'back']] as const) {
        const p = n != null ? byN.get(n) : null;
        if (p) pages.push({ ...p, sheet: sh.sheet, side, ...(sepBacks.has(p.n) ? { separator_back: true } : {}) });
      }
    }
    pages.forEach((p, i) => { p.pos = i + 1; });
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
        part.suggest = { item: s.item ? { id: s.item.id, name: s.item.name, sure: s.item.sure, ...(s.item.noLongerRequired ? { noLongerRequired: true } : {}) } : null, sectionId: s.sectionId, otherSection: !!s.otherSection, ...(s.sectionByName ? { sectionByName: true } : {}), pilot: s.pilot, expiry: s.expiry, issued: s.issued };
      }
    }
    g.log(req, 'backscan.viewed', 'backscan', id);
    return { batch, pages, parts, ...(sheets ? { sheets } : {}) };
  });

  // A two-pass double-sided scan: which way round the backs are, where they start (one file), and confirming the
  // pairs, which splits the scan into documents. Undone (back to checking the pairs) only while nothing is filed.
  app.put('/backscan/:id/pairing', async (req) => {
    g.allow(req, 'backscan.run');
    const id = idParam(req);
    const batch = batchOr404(id);
    const d = batch.duplex;
    if (!d) throw new HttpError(400, 'This scan was not uploaded as double-sided in two passes.');
    if (batch.state !== 'ready') throw new HttpError(409, batch.state === 'reading' ? 'The scan is still being read.' : 'This scan is finished.');
    const b = z.object({ backs: z.enum(['reversed', 'in_order']).optional(), fronts: z.number().int().positive().optional(), confirmed: z.boolean().optional() }).parse(req.body);
    if (db.prepare("SELECT 1 FROM backscan_parts WHERE batch_id = ? AND state <> 'proposed'").get(id)) throw new HttpError(409, 'Documents from this scan are already filed or skipped, so its pairing can no longer change.');
    if (b.fronts != null) {
      if (!d.combined) throw new HttpError(400, 'The fronts and backs came as two files, so where the backs start is known.');
      if (b.fronts >= (batch.pages ?? 0)) throw new HttpError(400, 'Leave at least one page for the backs.');
      d.fronts = b.fronts;
    }
    if (b.backs) d.backs = b.backs;
    if (b.confirmed != null) d.confirmed = b.confirmed;
    db.transaction(() => {
      db.prepare('UPDATE backscan_batches SET duplex = ? WHERE id = ?').run(JSON.stringify(d), id);
      proposeParts(db, id);
    })();
    g.log(req, b.confirmed ? 'backscan.paired' : b.confirmed === false ? 'backscan.unpaired' : 'backscan.pairing_changed', 'backscan', id, { backs: d.backs, fronts: d.fronts });
    return { ok: true, duplex: d };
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

  // One page of the scan as a PDF of its own: the large picture of it on the screen where a scan is split by hand.
  app.get('/backscan/:id/pages/:n/pdf', async (req, reply) => {
    g.allow(req, 'backscan.run');
    const id = idParam(req);
    const n = z.coerce.number().int().positive().parse((req.params as any).n);
    const batch = batchOr404(id);
    if (batch.state !== 'ready') throw new HttpError(409, batch.state === 'reading' ? 'The scan is still being read.' : 'This scan is finished.');
    if (!db.prepare('SELECT 1 FROM backscan_pages WHERE batch_id = ? AND n = ?').get(id, n)) throw new HttpError(404, 'No such page');
    const pdf = await partPdf(db, ctx.batches, id, [n]);
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', `inline; filename="paper-binder-${id}-page-${n}.pdf"`);
    reply.header('cache-control', 'private, no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'");
    reply.header('cross-origin-resource-policy', 'same-origin');
    return reply.send(pdf);
  });

  // Where a new document seems to start, for a stack scanned with no separator sheets: hints to accept or not.
  app.get('/backscan/:id/starts', async (req) => {
    g.allow(req, 'backscan.run');
    const id = idParam(req);
    const batch = batchOr404(id);
    if (batch.state !== 'ready') throw new HttpError(409, batch.state === 'reading' ? 'The scan is still being read.' : 'This scan is finished.');
    return { starts: likelyStarts(db, key, id) };
  });

  // What each group of pages looks like, before the split is saved: asked as the scan is split by hand, so every
  // document shows where it would go as soon as it is cut out. Reads the text already read; changes nothing.
  app.post('/backscan/:id/suggest', async (req) => {
    g.allow(req, 'backscan.run');
    const id = idParam(req);
    const batch = batchOr404(id);
    if (batch.state !== 'ready') throw new HttpError(409, batch.state === 'reading' ? 'The scan is still being read.' : 'This scan is finished.');
    const b = z.object({ parts: z.array(z.object({ pages: z.array(page).min(1).max(2000), pilotId: idOrNull.optional(), sectionId: idOrNull.optional() })).max(500) }).parse(req.body);
    const known = new Set((db.prepare('SELECT n FROM backscan_pages WHERE batch_id = ?').all(id) as { n: number }[]).map((r) => r.n));
    const textOf = db.prepare('SELECT text_enc FROM backscan_pages WHERE batch_id = ? AND n = ?');
    const now = today();
    return {
      parts: b.parts.map((p) => {
        for (const n of p.pages) if (!known.has(n)) throw new HttpError(400, `There is no page ${n} in this scan.`);
        const s = suggestionsFor(db, key, id, p.pages, p.pilotId ?? null, now, p.sectionId ?? null);
        const first = textOf.get(id, p.pages[0]) as { text_enc: string | null } | undefined;
        return {
          pages: p.pages,
          preview: first?.text_enc ? unpackText(key, first.text_enc).words.slice(0, 12).map((w) => w.t).join(' ') : '',
          item: s.item ? { id: s.item.id, name: s.item.name, sure: s.item.sure } : null,
          sectionId: s.sectionId, otherSection: !!s.otherSection, pilot: s.pilot, expiry: s.expiry, issued: s.issued,
        };
      }),
    };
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

  const isoDate = realDate();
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
