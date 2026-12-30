// Storage health (SharePoint and the server copy).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam } from '../util.js';
import { nowIso } from '../../db/db.js';
import { reconcile, openStorageIssues } from '../../lib/reconcile.js';
import { copyRecords, lastRecordsCopy } from '../../lib/recordsCopy.js';
import { SharePointStore } from '../../storage/sharepoint.js';

export async function storageRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, cfg } = ctx;
  const g = guard(ctx);

  // ---------- Storage health (SharePoint + server copy) ----------
  app.get('/storage', async (req) => {
    g.allow(req, 'settings.manage');
    const counts = db.prepare("SELECT state, COUNT(*) n FROM documents GROUP BY state").all();
    const last = db.prepare("SELECT value FROM settings WHERE key = 'reconcile.last'").get() as { value: string } | undefined;
    const text = db.prepare('SELECT state, COUNT(*) n FROM document_text GROUP BY state').all() as { state: string; n: number }[];
    const textFailed = db.prepare("SELECT t.document_id AS id, d.filename, t.last_error, t.updated_at FROM document_text t JOIN documents d ON d.id = t.document_id WHERE t.state = 'failed' ORDER BY t.document_id DESC LIMIT 20").all();
    const store = ctx.docs.store as { sharing?: () => Promise<{ who: string[]; wide: string[] } | null> };
    const sharing = cfg.storage.kind === 'sharepoint' && store.sharing ? await store.sharing().catch(() => null) : null;
    return { kind: cfg.storage.kind, check: await ctx.docs.store.check(), counts, sharing, recordsCopy: cfg.recordsFolder ? { folder: cfg.recordsFolder, last: lastRecordsCopy(db) } : null, stuck: ctx.docs.stuck(), lastReconcile: last ? JSON.parse(last.value) : null, issues: openStorageIssues(db),
      text: { on: !!ctx.text, counts: Object.fromEntries(text.map((r) => [r.state, r.n])), failed: textFailed } };
  });
  app.post('/storage/reconcile', { config: { rateLimit: { max: 3, timeWindow: '10 minutes' } } }, async (req) => {
    g.allow(req, 'settings.manage');
    await ctx.docs.flushPending();
    const r = await reconcile(db, ctx.docs, ctx.key);
    g.log(req, 'storage.reconcile_run', 'storage', undefined, r);
    return r;
  });
  // The readable records copy in SharePoint, now rather than tonight.
  app.post('/storage/records-copy', { config: { rateLimit: { max: 3, timeWindow: '10 minutes' } } }, async (req, reply) => {
    g.allow(req, 'settings.manage');
    if (!cfg.recordsFolder || cfg.storage.kind !== 'sharepoint') return reply.code(400).send({ error: 'The records copy needs SharePoint storage (PB_STORAGE=sharepoint).' });
    const r = await copyRecords(db, new SharePointStore({ ...cfg.storage, rootFolder: cfg.recordsFolder, encryptFiles: false }), { tz: cfg.timezone });
    g.log(req, 'storage.records_copied', 'storage', undefined, { ok: r.ok, files: r.files.length, error: r.error });
    return r;
  });
  // Read failed documents again (for example after an update to the reader).
  app.post('/storage/text/retry', async (req) => {
    g.allow(req, 'settings.manage');
    const n = db.prepare("UPDATE document_text SET state = 'pending', attempts = 0, last_error = NULL WHERE state = 'failed'").run().changes;
    ctx.text?.kick();
    g.log(req, 'document.text_retry', 'storage', undefined, { documents: n });
    return { documents: n };
  });
  app.post('/storage/issues/:id/resolve', async (req) => {
    const a = g.allow(req, 'settings.manage');
    const id = idParam(req);
    const b = z.object({ note: z.string().min(1).max(500) }).parse(req.body);
    db.prepare('UPDATE storage_issues SET resolved_at = ?, resolved_by = ?, action = COALESCE(action || \'; \', \'\') || ? WHERE id = ? AND resolved_at IS NULL').run(nowIso(), a.id, b.note, id);
    g.log(req, 'storage.issue_resolved', 'storage_issue', id, b);
    return { ok: true };
  });
}
