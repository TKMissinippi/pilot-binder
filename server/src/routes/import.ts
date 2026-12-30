import { offthread } from '../lib/offthread.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, HttpError } from './util.js';
import { getPilot, getProfile } from '../lib/pilots.js';
import { previewImport, holdPreview, takePreview, applyImport, templateWorkbook } from '../lib/importMaster.js';

export async function importRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const g = guard(ctx);

  app.post('/import/preview', async (req) => {
    const a = g.allow(req, 'import.run');
    const file = await req.file();
    if (!file) throw new HttpError(400, 'No file was sent.');
    const buf = await file.toBuffer();
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new HttpError(400, 'Send an .xlsx workbook.');
    let parsed;
    try { parsed = await offthread('parseWorkbook', buf); } catch { throw new HttpError(400, 'The workbook could not be read.'); }
    const preview = previewImport(ctx.db, parsed, (id) => !!getProfile(ctx.key, getPilot(ctx.db, id)!).dob);
    g.log(req, 'import.previewed', 'import', undefined, { file: file.filename, items: parsed.items.length, pilots: parsed.pilots.length, records: parsed.records.length });
    return { token: holdPreview(parsed, a.id), ...preview };
  });

  app.post('/import/apply', async (req) => {
    const a = g.allow(req, 'import.run');
    const b = z.object({ token: z.string().length(32), items: z.boolean().default(true), pilots: z.boolean().default(false), records: z.boolean().default(false), updateItems: z.array(z.string().max(200)).max(1000).default([]) }).parse(req.body);
    const parsed = takePreview(b.token, a.id);
    if (!parsed) throw new HttpError(400, 'This preview has expired. Upload the file again.');
    const r = applyImport(ctx.db, ctx.key, parsed, a.id, b);
    g.log(req, 'import.applied', 'import', undefined, { ...r, recordProblems: r.recordProblems.length });
    return r;
  });

  app.get('/import/template.xlsx', async (req, reply) => {
    g.allow(req, 'import.run');
    reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    reply.header('content-disposition', 'attachment; filename="PTR import template.xlsx"');
    return reply.send(await templateWorkbook());
  });
}
