// One backup run, as the scheduler and the `backup` command do it, and what the backup health looks like.
//
//   nightly  snapshot -> full trial restore (every document decrypted) -> off-site copy -> off-site check
//            (on Sundays also a full trial restore of the off-site copy, downloaded into a scratch folder)
//   hourly   snapshot -> quick check (database decrypted and checked, document copies present) -> off-site copy
//
// Results are kept in settings (backup.last, backup.lastFull, backup.offsite) for the dashboard and for
// /healthz/backup, which monitoring outside the server can watch: if this server stops, its own alert emails
// stop too, so something else has to notice.
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/db.js';
import type { Config } from '../config.js';
import { getSettings } from './settings.js';
import { createBackup, verifyBackupPaced, collectServerSettings, type VerifyReport } from './backup.js';
import { makeTargets, syncOffsite, checkOffsite, pullOffsite, type Check } from './offsite.js';
import { audit } from '../security/audit.js';
import { makeRoom, diskReport } from './diskRoom.js';

export type RunKind = 'nightly' | 'hourly' | 'manual';
type Cfg = Pick<Config, 'dataDir' | 'backupDir' | 'offsite' | 'storage'>;

const setJson = (db: DB, key: string, v: unknown) => db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(v));
export const getJson = <T = any>(db: DB, key: string): T | undefined => {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return r ? JSON.parse(r.value) as T : undefined;
};

export async function runBackup(db: DB, cfg: Cfg, key: Buffer, kind: RunKind, o: { offsiteFull?: boolean; now?: Date } = {}) {
  const s = getSettings(db);
  const problems: string[] = [];
  const full = kind !== 'hourly';
  const actor = kind === 'manual' ? 'system:backup (manual)' : kind === 'hourly' ? 'system:backup (hourly)' : 'system:backup';
  const scratchDir = path.join(cfg.dataDir, 'tmp');
  let stamp: string | null = null;
  try {
    // Clear what a cut-short run left, and thin the last 48 hours' snapshots if the disk is getting full (diskRoom.ts).
    const room = makeRoom({ dataDir: cfg.dataDir, backupDir: cfg.backupDir, keepDays: s.backupKeepDays, keepMonths: s.backupKeepMonths });
    if (room.thinned) audit(db, { actorLabel: actor, action: 'backup.thinned', detail: { snapshots: room.thinned, freeBytes: room.freeBytes, totalBytes: room.totalBytes } });
    if (!room.ok) throw new Error(room.message);
    const b = await createBackup(db, { dataDir: cfg.dataDir, backupDir: cfg.backupDir, key, storage: cfg.storage.kind, keepDays: s.backupKeepDays, keepMonths: s.backupKeepMonths, serverSettings: collectServerSettings(), hourly: !full });
    stamp = b.stamp;
    const v: VerifyReport = await verifyBackupPaced({ backupDir: cfg.backupDir, key, scratchDir, stamp: b.stamp, quick: !full });
    const rec = { at: new Date().toISOString(), ...b, ok: v.ok, verified: v.ok, quick: !full, kind, checks: v.checks, ...(kind === 'manual' ? { manual: true } : {}) };
    setJson(db, 'backup.last', rec);
    if (full) setJson(db, 'backup.lastFull', rec);
    // Hourly snapshots are not written to the audit log one by one (24 entries a day); a failure is.
    if (full || !v.ok) audit(db, { actorLabel: actor, action: v.ok ? 'backup.verified' : 'backup.verify_failed', detail: { stamp: b.stamp, docs: b.docs, quick: !full, checks: v.checks.filter((c) => !c.ok) } });
    if (!v.ok) problems.push(`Backup ${b.stamp} failed its ${full ? 'trial restore' : 'check'}: ${v.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('; ')}`);
  } catch (e) {
    // A full disk: say how full and what is using it, not just the system's error.
    if (/ENOSPC|disk is full/i.test((e as Error).message)) { try { (e as Error).message += `. ${diskReport(cfg)}`; } catch { /* keep the error as it is */ } }
    problems.push(`Backup failed: ${(e as Error).message}`);
    const rec = { at: new Date().toISOString(), ok: false, verified: false, kind, error: (e as Error).message };
    setJson(db, 'backup.last', rec);
    if (full) setJson(db, 'backup.lastFull', rec);
    audit(db, { actorLabel: actor, action: 'backup.failed', detail: { error: (e as Error).message } });
  }

  if (cfg.offsite.length) {
    const prev = getJson<any>(db, 'backup.offsite');
    const targets: any[] = [];
    for (const { target, keepDays, keepMonths } of makeTargets(cfg)) {
      const t: any = { name: target.name, where: target.where, ok: true };
      // An append-only place keeps everything it gets, so it gets the nightly snapshots only.
      if (keepDays === 0 && !full) { const before = prev?.targets?.find((p: any) => p.name === t.name); if (before) targets.push(before); continue; }
      try {
        const r = await syncOffsite(target, { backupDir: cfg.backupDir, key, keepDays, keepMonths, skipHourly: keepDays === 0 });
        Object.assign(t, { uploaded: r.uploaded.length, files: r.files, bytes: r.bytes, prunedSnapshots: r.prunedSnapshots, newest: r.newest });
        if (full) {
          const c = await checkOffsite(target, { backupDir: cfg.backupDir, key, scratchDir, nightlyOnly: keepDays === 0, upTo: stamp });
          t.checks = c.checks; t.ok = c.ok;
          if (o.offsiteFull && c.ok) {
            const fc = await fullOffsiteRestoreTest(target, key, scratchDir);
            t.fullCheck = { at: new Date().toISOString(), ok: fc.ok, stamp: fc.stamp, failed: fc.checks.filter((x) => !x.ok) };
            if (!fc.ok) t.ok = false;
          } else if (prev?.targets) t.fullCheck = prev.targets.find((p: any) => p.name === t.name)?.fullCheck;
        } else {
          // Hourly: carry the last nightly check forward; the copy itself just succeeded.
          const before = prev?.targets?.find((p: any) => p.name === t.name);
          if (before) { t.checks = before.checks; t.fullCheck = before.fullCheck; t.ok = before.error ? true : before.ok !== false; }
        }
      } catch (e) {
        t.ok = false; t.error = (e as Error).message;
      }
      if (!t.ok) problems.push(`Off-site copy to ${target.where} has a problem: ${t.error ?? [...(t.checks ?? []), ...(t.fullCheck?.failed ?? [])].filter((c: Check) => !c.ok).map((c: Check) => `${c.name}: ${c.detail}`).join('; ')}`);
      targets.push(t);
    }
    const okAll = targets.every((t) => t.ok);
    setJson(db, 'backup.offsite', { at: new Date().toISOString(), ok: okAll, kind, targets });
    if (!okAll && (full || prev?.ok !== false)) audit(db, { actorLabel: actor, action: 'backup.offsite_failed', detail: { targets: targets.filter((t) => !t.ok).map((t) => ({ name: t.name, error: t.error })) } });
  }
  return { stamp, problems };
}

/** Downloads the newest off-site snapshot whole into a scratch folder and runs the full trial restore on it. */
export async function fullOffsiteRestoreTest(target: ReturnType<typeof makeTargets>[number]['target'], key: Buffer, scratchDir: string) {
  const dir = path.join(scratchDir, `offsite-restore-test-${process.pid}`);
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    const p = await pullOffsite(target, { dest: dir, key });
    return await verifyBackupPaced({ backupDir: dir, key, scratchDir, stamp: p.stamp });
  } catch (e) {
    return { ok: false, stamp: '', checks: [{ name: 'off-site restore test', ok: false, detail: (e as Error).message }] };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** What went wrong with a backup run, in words: the error, or each failed check with its detail (not just its name:
 *  "failed: audit log" alone sent people looking for the reason). Ends with a full stop. */
function whyFailed(rec: { error?: string; checks?: Check[] }, fallback: string): string {
  if (rec.error) return `${rec.error.replace(/\.$/, '')}.`;
  const bad = (rec.checks ?? []).filter((c) => !c.ok);
  if (!bad.length) return `${fallback}.`;
  return bad.map((c) => `${c.name} (${c.detail.replace(/\.$/, '')})`).join('; ') + '.';
}

export interface BackupHealth {
  ok: boolean;
  problems: { code: string; message: string }[];
  lastBackup: string | null; lastFullCheck: string | null; offsite: 'ok' | 'failing' | 'off'; everyHours: number;
}

/** Is the backup chain healthy right now? Used by the dashboard (with messages) and /healthz/backup (codes only). */
export function backupHealth(db: DB, cfg: Pick<Config, 'offsite' | 'beta'>, now = Date.now()): BackupHealth {
  const s = getSettings(db);
  const last = getJson<any>(db, 'backup.last');
  const lastFull = getJson<any>(db, 'backup.lastFull') ?? (last && !last.quick ? last : undefined);
  const off = getJson<any>(db, 'backup.offsite');
  const problems: BackupHealth['problems'] = [];
  const hours = (iso?: string) => (iso ? (now - Date.parse(iso)) / 3_600_000 : Infinity);
  const ago = (h: number) => (h < 48 ? `${Math.round(h)} hours` : `${Math.round(h / 24)} days`);
  if (!lastFull) problems.push({ code: 'no-backup', message: 'No nightly backup has run yet.' });
  else {
    if (!lastFull.ok) problems.push({ code: 'nightly-failed', message: `The last nightly backup (${lastFull.at.slice(0, 16).replace('T', ' ')} UTC) failed: ${whyFailed(lastFull, 'see the server log')}` });
    if (hours(lastFull.at) > 30) problems.push({ code: 'nightly-stale', message: `The last nightly backup was ${ago(hours(lastFull.at))} ago. Is the server or its scheduler stopped?` });
  }
  if (s.backupEveryHours > 0 && last) {
    if (last !== lastFull && last.quick && !last.ok) problems.push({ code: 'hourly-failed', message: `The last hourly snapshot failed: ${whyFailed(last, 'see the audit log')}` });
    if (hours(last.at) > s.backupEveryHours * 2 + 1) problems.push({ code: 'hourly-stale', message: `The last snapshot was ${ago(hours(last.at))} ago; they should run every ${s.backupEveryHours} hour${s.backupEveryHours === 1 ? '' : 's'}.` });
  }
  let offsite: BackupHealth['offsite'] = 'off';
  if (cfg.offsite.length) {
    offsite = off?.ok ? 'ok' : 'failing';
    if (!off) problems.push({ code: 'offsite-none', message: 'Backups have not been copied off the server yet.' });
    else {
      if (!off.ok) problems.push({ code: 'offsite-failed', message: `Off-site copy: ${off.targets.filter((t: any) => !t.ok).map((t: any) => `${t.where}: ${t.error ?? [...(t.checks ?? []), ...(t.fullCheck?.failed ?? [])].filter((c: Check) => !c.ok).map((c: Check) => c.detail).join('; ')}`).join(' | ')}` });
      if (hours(off.at) > 30) problems.push({ code: 'offsite-stale', message: `Backups were last copied off the server ${ago(hours(off.at))} ago.` });
    }
  } else if (!cfg.beta) problems.push({ code: 'offsite-off', message: 'Backups stay on this server only. Set PB_OFFSITE_DIR or PB_OFFSITE_SHAREPOINT_FOLDER (docs/DISASTER-RECOVERY.md).' });
  return { ok: problems.length === 0, problems, lastBackup: last?.at ?? null, lastFullCheck: lastFull?.at ?? null, offsite, everyHours: s.backupEveryHours };
}
