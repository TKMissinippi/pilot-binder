// Backups on a disk that is filling up (lib/diskRoom.ts): leftovers cleared, the last 48 hours thinned, and a clear
// refusal instead of filling the disk. Found on the hosted beta's 1 GB disk, December 2026.
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb } from '../src/db/db.js';
import { seedDefaults } from '../src/bootstrap.js';
import { listSnapshots } from '../src/lib/backup.js';
import { runBackup, getJson } from '../src/lib/backupRun.js';
import { clearLeftovers, makeRoom, thinnable, sizeOf } from '../src/lib/diskRoom.js';

const key = crypto.randomBytes(32);
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-disk-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
afterEach(() => { vi.restoreAllMocks(); });

const MB = 1024 * 1024;
/** A pretend disk of totalMb, with `used` MB taken by other things plus whatever is in dir. */
function fakeDisk(dir: string, totalMb: number, used: () => number) {
  const real = fs.statfsSync;
  vi.spyOn(fs, 'statfsSync').mockImplementation(((p: fs.PathLike, ...rest: any[]) => {
    const s = (real as any)(p, ...rest);
    const free = Math.max(0, totalMb * MB - used() * MB - sizeOf(dir));
    return { ...s, bsize: 1, blocks: totalMb * MB, bfree: free, bavail: free };
  }) as any);
}
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
function fakeSnapshots(backups: string, stamps: string[], mb: number) {
  for (const s of stamps) {
    const d = path.join(backups, 'snapshots', s);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'binder.db.pbe'), Buffer.alloc(mb * MB));
    fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ docs: [] }));
  }
}

describe('backups on a filling disk', () => {
  it('only the extra snapshots of the last two days may go early: never the newest 3 or the last of a day', () => {
    const now = Date.parse('2026-12-13T12:00:00Z');
    const snaps = Array.from({ length: 40 }, (_, i) => stamp(new Date(now - (39 - i) * 3_600_000)));
    const t = thinnable(snaps);
    expect(t).not.toContain(snaps.at(-1)); expect(t).not.toContain(snaps.at(-3));
    const lastOfDay = [...new Map(snaps.map((s) => [s.slice(0, 8), s])).values()];
    for (const s of lastOfDay) expect(t).not.toContain(s);
    expect(t.length).toBe(40 - 3 - (lastOfDay.length - 1));
    expect(t).toEqual([...t].sort()); // oldest first
  });

  it('clears what a cut-short backup left: scratch of another process, half-written snapshots, half-copied documents', () => {
    const dir = tmp(); const data = path.join(dir, 'data'); const backups = path.join(dir, 'backups');
    fs.mkdirSync(path.join(data, 'tmp', 'verify-20261212-070000-999999'), { recursive: true });
    fs.writeFileSync(path.join(data, 'tmp', 'verify-20261212-070000-999999', 'binder.db'), Buffer.alloc(MB));
    fs.writeFileSync(path.join(data, 'tmp', 'backup-20261212-070000.db'), Buffer.alloc(MB));
    fs.writeFileSync(path.join(data, 'tmp', `recover-20261212-070000-${process.pid}.db`), 'mine, in use');
    fs.mkdirSync(path.join(backups, 'snapshots', '.tmp-20261212-070000'), { recursive: true });
    fs.mkdirSync(path.join(backups, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(backups, 'docs', '7.pbe.part'), Buffer.alloc(MB));
    // While running: another process's scratch goes; this process's own and anything recent stay.
    expect(clearLeftovers({ dataDir: data, backupDir: backups })).toBe(MB);
    expect(fs.readdirSync(path.join(data, 'tmp')).sort()).toEqual(['backup-20261212-070000.db', `recover-20261212-070000-${process.pid}.db`]);
    // An hour on, the rest is stale too, except this process's own scratch, which is still in use.
    clearLeftovers({ dataDir: data, backupDir: backups, now: Date.now() + 2 * 3_600_000 });
    expect(fs.readdirSync(path.join(data, 'tmp'))).toEqual([`recover-20261212-070000-${process.pid}.db`]);
    expect(fs.readdirSync(path.join(backups, 'snapshots'))).toEqual([]);
    expect(fs.readdirSync(path.join(backups, 'docs'))).toEqual([]);
    // At start-up, everything.
    fs.writeFileSync(path.join(data, 'tmp', 'backup-20261213-070000.db'), Buffer.alloc(MB));
    expect(clearLeftovers({ dataDir: data, backupDir: backups, all: true })).toBeGreaterThan(0);
    expect(fs.readdirSync(path.join(data, 'tmp'))).toEqual([]);
  });

  it('thins the last two days to make room, and keeps the daily history', () => {
    const dir = tmp(); const data = path.join(dir, 'data'); const backups = path.join(dir, 'backups');
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'binder.db'), Buffer.alloc(2 * MB));
    const now = Date.now();
    const daily = Array.from({ length: 5 }, (_, i) => stamp(new Date(now - (7 - i) * 86_400_000)));
    const hourly = Array.from({ length: 30 }, (_, i) => stamp(new Date(now - (30 - i) * 3_600_000)));
    fakeSnapshots(backups, [...daily, ...hourly], 2);
    fakeDisk(dir, 140, () => 0); // 70 MB of snapshots on a 140 MB disk: a run needs 26 MB and 50 MB kept free
    const r = makeRoom({ dataDir: data, backupDir: backups, keepDays: 35 });
    expect(r.ok).toBe(true);
    expect(r.thinned).toBeGreaterThan(0);
    const left = listSnapshots(backups);
    for (const s of daily) expect(left).toContain(s);
    for (const s of hourly.slice(-3)) expect(left).toContain(s);
    expect(r.freeBytes - r.needBytes).toBeGreaterThanOrEqual(50 * MB);
  });

  it('refuses before writing, and says what fills the disk, when thinning is not enough', async () => {
    const dir = tmp(); const data = path.join(dir, 'data'); const backups = path.join(dir, 'backups');
    const db = openDb(data, key); seedDefaults(db);
    db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (1, 'a@x', 'A', 'admin', 'active')").run();
    fakeDisk(dir, 60, () => 55);
    const cfg = { dataDir: data, backupDir: backups, offsite: [], storage: { kind: 'local' } } as any;
    const r = await runBackup(db, cfg, key, 'nightly');
    expect(r.stamp).toBeNull();
    expect(listSnapshots(backups)).toEqual([]);
    expect(r.problems[0]).toMatch(/^Backup failed: Not enough disk space for a backup: \d+ MB free of 60 MB.*Using the disk: backups .*database .*documents/);
    expect(getJson(db, 'backup.lastFull').ok).toBe(false);
    vi.restoreAllMocks();
    // With room again, the next run works.
    const ok = await runBackup(db, cfg, key, 'nightly');
    expect(ok.problems).toEqual([]);
    expect(listSnapshots(backups)).toHaveLength(1);
    db.close();
  });
});
