// Admin tools > Go-live checklist (lib/golive.ts). Admins see and record everything; the chief pilot sees it and
// can be the second person who checks the master key copies, so that check is never one person's word alone.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { guard, HttpError } from './util.js';
import { requireActor } from '../app.js';
import { goLiveItems, goLiveSummary, saveRecord, clearRecord, RECORDED, type KeyCopies } from '../lib/golive.js';
import { getJson } from '../lib/backupRun.js';
import { keyFingerprint } from '../security/crypto.js';
import { nowIso } from '../db/db.js';
import { VERSION } from '../version.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export async function goLiveRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db } = ctx;
  const g = guard(ctx);
  /** Admins, and the chief pilot (read, and the second key check). */
  const viewer = (req: FastifyRequest) => {
    const a = requireActor(req);
    if (a.role !== 'admin' && a.role !== 'chief_pilot') throw new HttpError(403, 'Only an admin or the chief pilot can open the go-live checklist.');
    return a;
  };
  const items = () => goLiveItems(db, ctx.cfg, { scanOn: ctx.scanner.mode !== 'off', mailOn: ctx.mailer.enabled, fingerprint: keyFingerprint(ctx.key) });

  app.get('/go-live', async (req) => {
    const a = viewer(req);
    const list = items();
    const key = getJson<KeyCopies>(db, 'key.copies');
    return {
      version: VERSION, items: list, summary: goLiveSummary(list), canRecord: a.role === 'admin',
      key: { fingerprint: keyFingerprint(ctx.key), confirmed: key ?? null, canBeSecond: !!key && !key.second && key.fingerprint === keyFingerprint(ctx.key) && key.byId !== a.id },
    };
  });

  // Something done outside the app (a drill, the outside security test, a test on staging), by whoever did it.
  app.post('/go-live/:id', async (req) => {
    const a = g.allow(req, 'settings.manage');
    const id = z.enum(RECORDED).parse((req.params as { id: string }).id);
    const b = z.object({
      date: isoDate.optional(), note: z.string().trim().max(500).optional(),
      hours: z.number().min(0).max(240).optional(), company: z.string().trim().max(120).optional(), fixed: z.boolean().optional(),
    }).strict().parse(req.body ?? {});
    if (b.date && b.date > nowIso().slice(0, 10)) throw new HttpError(400, 'That date is in the future.');
    if (id === 'pentest' && !b.company) throw new HttpError(400, 'Name the company that did the test.');
    if (id === 'pentest' && b.fixed == null) throw new HttpError(400, 'Say whether the serious findings are fixed.');
    saveRecord(db, id, { ...b, by: a.name, byId: a.id });
    g.log(req, 'golive.recorded', 'golive', id, b);
    return { ok: true };
  });
  app.delete('/go-live/:id', async (req) => {
    g.allow(req, 'settings.manage');
    const id = z.enum(RECORDED).parse((req.params as { id: string }).id);
    clearRecord(db, id);
    g.log(req, 'golive.cleared', 'golive', id);
    return { ok: true };
  });

  // The second person's check of the master key copies: a different signed-in person from the one who confirmed them.
  app.post('/key-copies/second', async (req) => {
    const a = viewer(req);
    const c = getJson<KeyCopies>(db, 'key.copies');
    if (!c) throw new HttpError(400, 'Nobody has confirmed the copies yet. An admin does that first, in Admin settings or here.');
    if (c.fingerprint !== keyFingerprint(ctx.key)) throw new HttpError(400, 'The key has changed since the copies were confirmed: they must be confirmed again first.');
    if (c.byId === a.id || (c.byId == null && c.by === a.name)) throw new HttpError(400, `You confirmed the copies yourself. The second check must be by someone else.`);
    if (c.second) throw new HttpError(400, `${c.second.by} already checked them.`);
    const rec: KeyCopies = { ...c, second: { at: nowIso(), by: a.name, byId: a.id } };
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('key.copies', ?)").run(JSON.stringify(rec));
    g.log(req, 'settings.key_copies_second_check', 'settings', 'key.copies', { first: c.by, second: a.name });
    return rec;
  });

  // The scope document for the outside security test (docs/PENTEST-SCOPE.md), to hand to the testers.
  app.get('/go-live/pentest-scope', async (req, reply) => {
    g.allow(req, 'settings.manage');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const f = [path.resolve(here, '../../../docs/PENTEST-SCOPE.md'), path.resolve(process.cwd(), 'docs/PENTEST-SCOPE.md')].find((p) => fs.existsSync(p));
    if (!f) throw new HttpError(404, 'The scope document is not on this server. It is docs/PENTEST-SCOPE.md in the Pilot Binder source.');
    const text = fs.readFileSync(f, 'utf8')
      .replaceAll('{{PUBLIC_URL}}', ctx.cfg.publicUrl).replaceAll('{{SIGN_URL}}', ctx.cfg.signDoor?.url ?? '(no signing address set up)').replaceAll('{{VERSION}}', VERSION);
    return reply.header('content-disposition', 'attachment; filename="Pilot Binder - penetration test scope.md"').type('text/markdown; charset=utf-8').send(text);
  });
}
