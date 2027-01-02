// Admin settings, bringing something back from a backup, and the master key copies.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guard, idParam, HttpError } from '../util.js';
import { nowIso } from '../../db/db.js';
import { keyFingerprint } from '../../security/crypto.js';
import { getSettings, updateSettings, SettingsSchema } from '../../lib/settings.js';
import { syncAllPilots } from '../../lib/assignment.js';
import { singlePilotTags } from '../../lib/tags.js';
import { recalcMedicals } from '../../lib/records.js';
import { snapshotList, openSnapshot, compareWithSnapshot, restoreDeletedTag } from '../../lib/recover.js';
import { dismissRestoreReport } from '../../lib/afterRestore.js';
import path from 'node:path';
import { resyncer } from './shared.js';

export async function settingsRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, cfg, key } = ctx;
  const g = guard(ctx);
  const resync = resyncer(ctx);

  // ---------- Settings ----------
  app.get('/settings', async (req) => { g.allow(req, 'settings.manage'); return getSettings(db); });
  app.patch('/settings', async (req) => {
    g.allow(req, 'settings.manage');
    // zod fills defaults even under .partial(), so keep only the fields that were actually sent.
    const parsed = SettingsSchema.partial().strict().parse(req.body);
    const sent = new Set(Object.keys((req.body ?? {}) as object));
    const patch = Object.fromEntries(Object.entries(parsed).filter(([k]) => sent.has(k))) as typeof parsed;
    const before = getSettings(db);
    const next = updateSettings(db, patch);
    const changed = Object.fromEntries(Object.keys(patch).filter((k) => JSON.stringify((before as any)[k]) !== JSON.stringify((next as any)[k])).map((k) => [k, { from: (before as any)[k], to: (next as any)[k] }]));
    g.log(req, 'settings.updated', 'settings', 'app', changed);
    if (patch.autoSync === true && !before.autoSync) syncAllPilots(db, 'Auto-sync turned on');
    return next;
  });

  // ---------- Bring something back from a backup (lib/recover.ts) ----------
  const snapOf = (req: any) => {
    const stamp = String(req.params.stamp ?? '');
    if (!/^\d{8}-\d{6}$/.test(stamp)) throw new HttpError(400, 'Not a backup');
    return { stamp, snap: openSnapshot({ backupDir: cfg.backupDir, scratchDir: path.join(cfg.dataDir, 'tmp'), key, stamp }) };
  };
  app.get('/recover', async (req) => { g.allow(req, 'settings.manage'); return snapshotList(cfg.backupDir); });
  app.get('/recover/:stamp', async (req) => {
    g.allow(req, 'settings.manage');
    const { stamp, snap } = snapOf(req);
    const differences = compareWithSnapshot(db, snap, stamp);
    g.log(req, 'recover.compared', 'backup', stamp, { differences: differences.length });
    return { stamp, differences };
  });
  app.post('/recover/:stamp/tags/:id', async (req) => {
    g.allow(req, 'settings.manage');
    g.allow(req, 'tags.manage');
    const { stamp, snap } = snapOf(req);
    const id = idParam(req);
    const active = (db.prepare("SELECT id FROM pilots WHERE status = 'active'").all() as { id: number }[]).map((p) => p.id);
    const spp = (pid: number) => singlePilotTags(db, pid).length > 0;
    let recalculated = 0;
    const r = db.transaction(() => {
      const before = new Map(active.map((pid) => [pid, spp(pid)]));
      const t = restoreDeletedTag(db, snap, id);
      const n = resync(`Tag "${t.name}" brought back from backup ${stamp}`).size;
      for (const pid of active) if (spp(pid) !== before.get(pid)) recalculated += recalcMedicals(db, key, pid, `single-pilot flying (tag "${t.name}" restored)`, req.actor!.id);
      return { ...t, pilotsChanged: n };
    })();
    g.log(req, 'recover.tag_restored', 'tag', id, { backup: stamp, ...r, recalculatedMedicals: recalculated });
    return { ok: true, ...r, recalculated };
  });

  // After a full restore, the dashboard lists what was undone until an admin marks it done (lib/afterRestore.ts).
  app.post('/restore-report/dismiss', async (req) => {
    g.allow(req, 'settings.manage');
    const r = dismissRestoreReport(db, req.actor!.name);
    if (!r) throw new HttpError(404, 'There is nothing to mark done.');
    g.log(req, 'restore.report_done', 'backup', r.stamp, { stamp: r.stamp });
    return { ok: true };
  });

  // ---------- Master key copies (DISASTER-RECOVERY.md: two copies, two places, two people) ----------
  app.get('/key-copies', async (req) => {
    g.allow(req, 'settings.manage');
    const r = db.prepare("SELECT value FROM settings WHERE key = 'key.copies'").get() as { value: string } | undefined;
    return { fingerprint: keyFingerprint(key), confirmed: r ? JSON.parse(r.value) : null };
  });
  app.post('/key-copies', async (req) => {
    g.allow(req, 'settings.manage');
    const b = z.object({ where: z.string().trim().min(3, 'Fill in where the two copies are kept.').max(500), people: z.string().trim().min(3, 'Fill in who can get to the copies.').max(200) }).strict().parse(req.body);
    const rec = { ...b, fingerprint: keyFingerprint(key), at: nowIso(), by: req.actor!.name, byId: req.actor!.id }; // a new confirmation needs a new second check (routes/golive.ts)
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('key.copies', ?)").run(JSON.stringify(rec));
    g.log(req, 'settings.key_copies_confirmed', 'settings', 'key.copies', rec);
    return rec;
  });
}
