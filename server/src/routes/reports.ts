// Reports page: the 30/60/90-day expiry report and the item check. Same access as the dashboard; a training
// captain sees only their fleet's pilots and items, never medicals or passports (as on the dashboard).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, contentDisposition, HttpError, realDate } from './util.js';
import { buildExpiryPdf } from '../lib/reportPdf.js';
import { reportFromExport, type ExportRow } from '../lib/trainingExport.js';
import { rowsFromText } from '../lib/trainingReportPdf.js';
import { offthread } from '../lib/offthread.js';
import crypto from 'node:crypto';
import { today } from '../rules/dates.js';
import { hatFor, type Actor } from '../security/permissions.js';
import { expiryReport, isAircraftTraining, isLeftOut, itemCheck, practicalLeftOut, setPracticalLeftOut, type Sees } from '../lib/reports.js';
import { SECTION_ORDER, ITEM_ORDER } from '../lib/sections.js';
import { effectiveTags, fleetsOf, jobNamesOf, loadTagGraph, type TagGraph } from '../lib/tags.js';

const DATE = realDate();
/** "1,2,3" (or repeated) to a list; empty means all. */
const list = <T extends z.ZodTypeAny>(item: T) => z.preprocess((v) => (v == null || v === '' ? [] : (Array.isArray(v) ? v : String(v).split(',')).filter((x) => x !== '')), z.array(item).max(500));

export async function reportRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db } = ctx;
  const g = guard(ctx);

  /** The active pilots this person may see, and each one's tags. Everything is read fresh for each request, once for
   *  all pilots: asking policy.can about one pilot at a time reads every tag again for each of them. Nothing is kept
   *  for the next request, so taking away someone's access works at once. */
  const peopleFor = (a: Actor) => {
    const all = db.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all() as { id: number; name: string }[];
    let graph: TagGraph | undefined; let direct: Map<number, number[]> | undefined;
    const tagGraph = () => (graph ??= loadTagGraph(db));
    const tagsOf = (pilotId: number) => {
      if (!direct) {
        direct = new Map();
        for (const r of db.prepare('SELECT pilot_id, tag_id FROM pilot_tags').all() as { pilot_id: number; tag_id: number }[]) (direct.get(r.pilot_id) ?? direct.set(r.pilot_id, []).get(r.pilot_id)!).push(r.tag_id);
      }
      return effectiveTags(tagGraph(), direct.get(pilotId) ?? []);
    };
    // A training captain (and nothing higher): their own binder, and pilots who fly their aircraft. The same rule as
    // pilot.view in security/permissions.ts, and a test compares the two for every kind of access.
    const covers = (p: { id: number }) => { const flown = fleetsOf(tagGraph(), tagsOf(p.id)); return a.fleets.some((f) => flown.has(f)); };
    const pilots = all.filter((p) => (a.role === 'training_captain' ? p.id === a.pilotId || covers(p) : ctx.policy.can(a, 'pilot.view', { pilotId: p.id })));
    return { pilots, jobsOf: (pilotId: number) => jobNamesOf(tagGraph(), tagsOf(pilotId)) };
  };
  /** Pilots asked for, kept to those this person may see. */
  const chosen = (a: Actor, ids: number[]) => { const all = peopleFor(a).pilots; return ids.length ? all.filter((p) => ids.includes(p.id)) : all; };
  const seesFor = (a: Actor) => {
    const captainItems = a.role === 'training_captain' ? ctx.policy.captainItems(a) : null;
    return (pilotId: number): Sees => (captainItems && hatFor(a, pilotId) === 'training_captain' ? captainItems : null);
  };

  // What the report screens offer: the sections, the items in them and the pilots this person may see.
  app.get('/reports/options', async (req) => {
    const a = g.allow(req, 'dashboard.view');
    const captainItems = a.role === 'training_captain' ? ctx.policy.captainItems(a) : null;
    const sections = db.prepare(`SELECT s.num, s.name FROM sections s ORDER BY ${SECTION_ORDER()}`).all() as { num: string; name: string }[];
    const items = (db.prepare(`SELECT i.id, i.name, s.num AS sectionNum, i.personal, k.key AS kindKey FROM training_items i JOIN sections s ON s.id = i.section_id
      LEFT JOIN item_kinds k ON k.id = i.kind_id
      WHERE i.active = 1 OR EXISTS (SELECT 1 FROM assignments a WHERE a.item_id = i.id AND a.status = 'active')
      ORDER BY ${SECTION_ORDER()}, ${ITEM_ORDER()}`).all() as { id: number; name: string; sectionNum: string; personal: number; kindKey: string | null }[])
      .filter((i) => !captainItems || (!i.personal && captainItems(i.id)))
      // aircraft: in the Practical training report (checks, flight and ground training, no online courses) unless changed.
      .map(({ personal, kindKey, ...i }) => ({ ...i, aircraft: isAircraftTraining({ name: i.name, kindKey, personal }) }));
    // Each person's jobs, so the report can pick everyone with one job in a tap.
    const people = peopleFor(a);
    const pilots = people.pilots.map((p) => ({ ...p, jobs: people.jobsOf(p.id) }));
    // The people left out of the Practical training report, and whether this person may change the list. A training
    // captain is told only of those they may see: the others' names are not theirs to read.
    const leftOut = practicalLeftOut(db).filter((n) => a.role !== 'training_captain' || pilots.some((p) => isLeftOut([n], p.name)));
    return { sections, items, pilots, leftOut, canEditLeftOut: ctx.policy.can(a, 'training.manage') };
  });

  const expiryQuery = z.object({
    days: z.coerce.number().int().min(1).max(400).default(90), on: DATE.optional(),
    sections: list(z.string().regex(/^\d{1,3}$/)), pilots: list(z.coerce.number().int().positive()), items: list(z.coerce.number().int().positive()),
    // practical: the Practical training report, titled as such (the items come in `items`, as chosen on the Reports page).
    preset: z.enum(['', 'practical']).default(''),
    expired: z.enum(['0', '1']).default('1'), missing: z.enum(['0', '1']).default('0'),
  });
  const runExpiry = (a: Actor, q: z.infer<typeof expiryQuery>) => {
    const leftOut = q.preset === 'practical' ? practicalLeftOut(db) : [];
    return expiryReport(db, chosen(a, q.pilots).filter((p) => !isLeftOut(leftOut, p.name)), { on: q.on ?? today(), days: q.days, sections: q.sections, items: q.items, expired: q.expired === '1', missing: q.missing === '1', sees: seesFor(a) });
  };

  app.get('/reports/expiry', async (req) => {
    const a = g.allow(req, 'dashboard.view');
    return runExpiry(a, expiryQuery.parse(req.query));
  });

  // The same report as a printed report (PDF): training to plan, by training and by pilot.
  app.get('/reports/expiry.pdf', async (req, reply) => {
    const a = g.allow(req, 'dashboard.view');
    const q = expiryQuery.parse(req.query);
    const r = runExpiry(a, q);
    const names = Object.fromEntries((db.prepare('SELECT num, name FROM sections').all() as { num: string; name: string }[]).map((s) => [s.num, `${s.num} ${s.name}`]));
    const pdf = await buildExpiryPdf(db, r, { generatedBy: a.name, dataDir: ctx.cfg.dataDir, sectionNames: names, allSections: !q.sections.length, allPilots: !q.pilots.length, expired: q.expired === '1', missing: q.missing === '1',
      practical: q.preset === 'practical', items: q.items.length });
    g.log(req, 'report.exported', 'report', undefined, { kind: 'expiry', days: q.days, sections: q.sections, pilots: q.pilots.length, items: q.items.length, preset: q.preset || undefined });
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', contentDisposition('attachment', `${q.preset === 'practical' ? 'Practical training' : 'Training'} to plan ${q.days} days ${r.on}.pdf`));
    return reply.send(Buffer.from(pdf));
  });

  // A training report from another system made into the same printed report, with the look-ahead and Report choice
  // of the page. Skyline's Pilot Training Report as an Excel export, or a Skyline report as a PDF: printed and scanned
  // (read by OCR on this server) or saved straight to PDF (lib/trainingReportPdf.ts). Nothing from the file is kept.
  // An Excel file answers with the PDF at once. A PDF can take minutes to read (a minute or so for every ten scanned
  // pages), longer than a web request may stay open, so it answers 202 with a job, asked after until it is ready.
  type ScanJob = { owner: number; done: number; total: number; started: number; pdf?: Buffer; name?: string; error?: string };
  const scanJobs = new Map<string, ScanJob>();
  const JOB_KEPT_MS = 30 * 60_000;
  const forget = () => { for (const [id, j] of scanJobs) if (Date.now() - j.started > JOB_KEPT_MS) scanJobs.delete(id); };
  // A report nobody came back for (the window was closed) holds people's names and dates: it goes after half an hour
  // by itself, not only when the next file is sent.
  const sweep = setInterval(forget, 60_000);
  sweep.unref();
  app.addHook('onClose', async () => { clearInterval(sweep); scanJobs.clear(); });

  const makeReport = async (a: Actor, q: z.infer<typeof expiryQuery>, rows: ExportRow[], from: string) => {
    const r = reportFromExport(rows, { on: q.on ?? today(), days: q.days, expired: q.expired === '1', practical: q.preset === 'practical', leftOut: practicalLeftOut(db) });
    const pdf = await buildExpiryPdf(db, r, { generatedBy: a.name, dataDir: ctx.cfg.dataDir, sectionNames: {}, allSections: true, allPilots: true,
      expired: q.expired === '1', missing: r.missing.length > 0, practical: q.preset === 'practical', items: new Set([...r.rows, ...r.missing].map((x) => x.itemId)).size, source: from });
    return { pdf: Buffer.from(pdf), name: `${q.preset === 'practical' ? 'Practical training' : 'Training'} to plan ${q.days} days ${r.on} (from export).pdf` };
  };

  app.post('/reports/expiry/import.pdf', async (req, reply) => {
    const a = g.allow(req, 'dashboard.view');
    const q = expiryQuery.parse(req.query);
    const file = await req.file();
    if (!file) throw new HttpError(400, 'No file was sent.');
    const buf = await file.toBuffer();
    const fileName = file.filename || 'Training report';
    // Checked for viruses before it is opened, like every other upload.
    const scan = await ctx.scanner.scan(buf).catch((e) => {
      g.log(req, 'security.scan_failed', 'upload', undefined, { filename: file.filename, error: (e as Error).message.slice(0, 300) });
      throw new HttpError(503, 'The file could not be checked for viruses right now. Try again in a few minutes.');
    });
    if (!scan.clean) {
      g.log(req, 'security.malware_blocked', 'upload', undefined, { filename: file.filename, size: buf.length, engine: scan.engine, threat: scan.threat });
      throw new HttpError(400, 'The virus scan flagged this file, so it was not accepted.');
    }
    if (buf.subarray(0, 1024).includes('%PDF')) {
      forget();
      if ([...scanJobs.values()].filter((j) => !j.pdf && !j.error).length >= 3) throw new HttpError(429, 'Other reports are being read right now. Try again in a few minutes.');
      const id = crypto.randomUUID();
      const job: ScanJob = { owner: a.id, done: 0, total: 0, started: Date.now() };
      scanJobs.set(id, job);
      void (async () => {
        try {
          const text = await offthread('readTextProgress', buf, 'application/pdf', (p) => { job.done = p.done; job.total = p.total; });
          const rows = rowsFromText(text);
          const scanned = text.pages.some((p) => p.source === 'ocr');
          Object.assign(job, await makeReport(a, q, rows, `${fileName} (${scanned ? 'scanned report, read by PTR' : 'report PDF'}, ${text.pages.length} page${text.pages.length === 1 ? '' : 's'}, ${rows.length} rows)`));
          g.log(req, 'report.exported', 'report', undefined, { kind: 'expiry-import', days: q.days, rows: rows.length, pages: text.pages.length, scanned, preset: q.preset || undefined });
        } catch (e) {
          job.error = (e as Error).message || 'The PDF could not be read.';
        }
      })();
      return reply.code(202).send({ job: id });
    }
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new HttpError(400, 'Send the training report as an .xlsx file or a PDF.');
    let rows;
    // Read off the server's thread (lib/offthread.ts): a big sheet needs a lot of memory while it is read.
    try { rows = await offthread('parseTrainingExport', buf); } catch (e) { throw new HttpError(400, (e as any).statusCode === 422 ? 'The workbook could not be read. It may be too big: export fewer people or a shorter period and try again.' : (e as Error).message); }
    const out = await makeReport(a, q, rows, `${fileName} (training export, ${rows.length} rows)`);
    g.log(req, 'report.exported', 'report', undefined, { kind: 'expiry-import', days: q.days, rows: rows.length, preset: q.preset || undefined });
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', contentDisposition('attachment', out.name));
    return reply.send(out.pdf);
  });

  // How far a PDF report has been read: { done, total } while reading, then the report itself (once).
  app.get('/reports/expiry/import/:job', async (req, reply) => {
    const a = g.allow(req, 'dashboard.view');
    const { job: id } = z.object({ job: z.string().uuid() }).parse(req.params);
    const job = scanJobs.get(id);
    if (!job || job.owner !== a.id) throw new HttpError(404, 'This report is no longer here. Pick the file again.');
    if (job.error) { scanJobs.delete(id); throw new HttpError(400, job.error); }
    if (!job.pdf) return { done: job.done, total: job.total };
    scanJobs.delete(id);
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', contentDisposition('attachment', job.name!));
    return reply.send(job.pdf);
  });

  // Who is left out of the Practical training report (office staff the chief pilot doesn't train), by name.
  app.put('/reports/practical/left-out', async (req) => {
    g.allow(req, 'training.manage');
    const b = z.object({ names: z.array(z.string().max(120)).max(200) }).parse(req.body);
    const names = setPracticalLeftOut(db, b.names);
    g.log(req, 'report.leftOutChanged', 'report', undefined, { names });
    return { names };
  });

  app.get('/reports/items', async (req) => {
    const a = g.allow(req, 'dashboard.view');
    const q = z.object({
      items: list(z.coerce.number().int().positive()).refine((x) => x.length > 0, 'Choose at least one item.'),
      pilots: list(z.coerce.number().int().positive()), on: DATE.optional(), everyone: z.enum(['0', '1']).default('0'),
    }).parse(req.query);
    const captainItems = a.role === 'training_captain' ? ctx.policy.captainItems(a) : null;
    // A training captain can't ask about an item they may not see, even by its number.
    const personal = new Set((db.prepare('SELECT id FROM training_items WHERE personal = 1').all() as { id: number }[]).map((r) => r.id));
    const itemIds = q.items.filter((id) => !captainItems || (!personal.has(id) && captainItems(id)));
    return itemCheck(db, chosen(a, q.pilots), { on: q.on ?? today(), itemIds, everyone: q.everyone === '1', sees: seesFor(a) });
  });
}
