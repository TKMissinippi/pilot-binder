// Keeping the backups from filling the disk.
//
// Every snapshot holds a whole copy of the database, and every snapshot from the last 48 hours is kept: with hourly
// snapshots that is about 50 copies. On a small disk (the hosted beta has 1 GB) a database that has grown fills it,
// and then the backup fails ("ENOSPC: no space left on device") and so does the live database ("database or disk is
// full"). Before each backup run:
//   1. leftovers are cleared: scratch files and half-written snapshots from a run that was cut short (a restart or a
//      crash in the middle of a backup leaves them, and nothing else ever removes them);
//   2. if the run would leave less than a safe margin free, the extra snapshots of the last 48 hours are thinned out,
//      oldest first: ones the normal keeping rules let go after 48 hours anyway. The newest 3 and the last of each
//      day always stay, so the daily and monthly history is never touched;
//   3. if there is still not enough room, the run stops before writing anything, with a message that says how full
//      the disk is and what is using it, instead of filling the disk and taking the live database down with it.
import fs from 'node:fs';
import path from 'node:path';
import { listSnapshots, pruneBackups } from './backup.js';

const MB = 1024 * 1024;

export function freeSpace(dir: string): { freeBytes: number; totalBytes: number } | null {
  try { const s = fs.statfsSync(dir); return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize }; } catch { return null; }
}

/** Bytes a file or folder takes (0 when it is not there). */
export function sizeOf(p: string): number {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (!st.isDirectory()) return st.size;
  let n = 0;
  for (const f of fs.readdirSync(p)) n += sizeOf(path.join(p, f));
  return n;
}

/**
 * Removes what a backup run that was cut short leaves behind: scratch files in <dataDir>/tmp, half-written snapshot
 * folders (.tmp-<stamp>) and half-copied documents (*.part) in the backup folder. At start-up (all: true) nothing is
 * running yet, so all of them go; otherwise only those of a process that has ended or untouched for an hour, so a run
 * still going is left alone. Returns the bytes freed.
 */
export function clearLeftovers(o: { dataDir: string; backupDir: string; all?: boolean; pid?: number; now?: number }): number {
  const pid = String(o.pid ?? process.pid);
  const old = (o.now ?? Date.now()) - 3_600_000;
  let freed = 0;
  // A command run by hand (verify-backup, offsite) may be using its scratch while the service backs up.
  const alive = (n: number) => { try { process.kill(n, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
  const stale = (p: string) => { try { return fs.lstatSync(p).mtimeMs < old; } catch { return false; } };
  // A file still open elsewhere (Windows refuses to delete it) is left for next time.
  const rm = (p: string) => { const n = sizeOf(p); try { fs.rmSync(p, { recursive: true, force: true }); freed += n; } catch { /* next time */ } };
  const sweep = (dir: string, match: (f: string) => boolean, scratch = false) => {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      const owner = scratch && !f.startsWith('backup-') ? /-(\d+)(\.db)?$/.exec(f)?.[1] : undefined;
      if (!match(f)) continue;
      if (o.all) { rm(p); continue; }
      if (owner) { if (owner !== pid && !alive(Number(owner))) rm(p); continue; } // a running process's scratch stays
      if (stale(p)) rm(p);
    }
  };
  // Scratch names end in -<pid> (verify-…-<pid>, recover-…-<pid>.db, offsite-check-…-<pid>.db, offsite-restore-test-<pid>);
  // one with the number of a process that has ended is a leftover. backup-<stamp>.db has none: it goes once it is an hour old.
  sweep(path.join(o.dataDir, 'tmp'), () => true, true);
  sweep(path.join(o.backupDir, 'snapshots'), (f) => f.startsWith('.tmp-'));
  sweep(path.join(o.backupDir, 'docs'), (f) => f.endsWith('.part'));
  return freed;
}

/** Room a backup run needs: the plain copy of the database, its encrypted copy and the trial restore's copy. */
export function roomNeeded(dataDir: string): number {
  const db = sizeOf(path.join(dataDir, 'binder.db')) + sizeOf(path.join(dataDir, 'binder.db-wal'));
  return 3 * db + 20 * MB;
}

/** What to keep free after a run: 5% of the disk, at least 50 MB, at most 1 GB. */
export const safetyMargin = (totalBytes: number) => Math.min(1024 * MB, Math.max(50 * MB, totalBytes * 0.05));

/**
 * The snapshots that may go early when space is short, oldest first: the ones kept only for being under 48 hours
 * old. The newest 3 and the last of each day (so every daily and monthly one) stay.
 */
export function thinnable(snaps: string[]): string[] {
  const sorted = [...snaps].sort();
  const lastOfDay = new Map<string, string>();
  for (const s of sorted) lastOfDay.set(s.slice(0, 8), s);
  const days = new Set(lastOfDay.values());
  return sorted.slice(0, Math.max(0, sorted.length - 3)).filter((s) => !days.has(s));
}

export interface Room { ok: boolean; freeBytes: number; totalBytes: number; needBytes: number; thinned: number; leftovers: number; message?: string }

/** Makes room for a backup run (see the top of this file). ok false: not enough room even so; nothing was written. */
export function makeRoom(o: { dataDir: string; backupDir: string; keepDays: number; keepMonths?: number; now?: number }): Room {
  const leftovers = clearLeftovers(o);
  const needBytes = roomNeeded(o.dataDir);
  fs.mkdirSync(o.backupDir, { recursive: true });
  let f = freeSpace(o.backupDir);
  if (!f) return { ok: true, freeBytes: 0, totalBytes: 0, needBytes, thinned: 0, leftovers };
  const margin = safetyMargin(f.totalBytes);
  let thinned = 0;
  if (f.freeBytes - needBytes < margin) {
    for (const s of thinnable(listSnapshots(o.backupDir))) {
      fs.rmSync(path.join(o.backupDir, 'snapshots', s), { recursive: true, force: true });
      thinned++;
      f = freeSpace(o.backupDir) ?? f;
      if (f.freeBytes - needBytes >= margin) break;
    }
    if (thinned) { pruneBackups(o.backupDir, o.keepDays, o.keepMonths); f = freeSpace(o.backupDir) ?? f; }
  }
  const ok = f.freeBytes - needBytes >= 20 * MB; // the live database must keep some room to write
  return { ok, freeBytes: f.freeBytes, totalBytes: f.totalBytes, needBytes, thinned, leftovers, message: ok ? undefined : diskReport(o, f, needBytes) };
}

const mb = (n: number) => (n >= 10 * 1024 * MB ? `${(n / (1024 * MB)).toFixed(0)} GB` : n >= 1024 * MB ? `${(n / (1024 * MB)).toFixed(1)} GB` : `${Math.round(n / MB)} MB`);

/** "The disk is full" in words: how full, and what is using it. */
export function diskReport(o: { dataDir: string; backupDir: string }, f = freeSpace(o.backupDir), needBytes = roomNeeded(o.dataDir)): string {
  const snaps = listSnapshots(o.backupDir);
  const parts = [
    `backups ${mb(sizeOf(o.backupDir))} (${snaps.length} snapshot${snaps.length === 1 ? '' : 's'})`,
    `database ${mb(sizeOf(path.join(o.dataDir, 'binder.db')) + sizeOf(path.join(o.dataDir, 'binder.db-wal')))}`,
    `documents ${mb(sizeOf(path.join(o.dataDir, 'files')) + sizeOf(path.join(o.dataDir, 'mirror')) + sizeOf(path.join(o.dataDir, 'staging')))}`,
    `back-scans ${mb(sizeOf(path.join(o.dataDir, 'scan')))}`,
  ];
  const where = f ? `${mb(f.freeBytes)} free of ${mb(f.totalBytes)}` : 'free space unknown';
  return `Not enough disk space for a backup: ${where}, a backup needs about ${mb(needBytes)}. Using the disk: ${parts.join(', ')}. Give the server a bigger disk, or keep backups fewer days (Admin settings).`;
}
