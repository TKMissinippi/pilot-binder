// Admin tools > Updates: new versions installed from the app, without anyone signing in to the server.
//
// The app itself never downloads or installs anything: it runs as a service account that may not change the
// program (setup-service.ps1 locks the program folder). The updater does that: deploy/windows/update.ps1, a
// Windows scheduled task running as SYSTEM every few minutes. The two talk through files in <data>\update:
//
//   available.json   written by the updater: what is installed, the newest published version and what changed.
//   status.json      written by the updater: what it is doing or last did (downloading, installing, done...).
//   request.json     written here, when an admin presses Install: which version, now or tonight, and who asked.
//   check.json       written here, when an admin presses Check now.
//
// The updater trusts nothing in request.json beyond "this version, now or tonight": it asks GitHub (or the
// release folder IT chose) again, installs only that published version, only if it is newer, and only once its
// SHA-256 matches. The installer then takes a backup, swaps the program and puts the old one back by itself if
// the new one does not start (setup-service.ps1).
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export interface Available {
  checkedAt: string;
  installed: string;
  source: string;                  // "GitHub" or "the release folder"
  latest: { version: string; publishedAt?: string; notes?: string } | null;
  error?: string;
  /** Set by the updater when it will not install from this source: GitHub without a pinned code-signing publisher. */
  installBlocked?: string;
}
export interface UpdaterStatus {
  state: 'idle' | 'waiting' | 'downloading' | 'installing' | 'done' | 'rolledback' | 'failed';
  version?: string;
  from?: string;
  message?: string;
  at: string;
  finishedAt?: string;
  requestedBy?: string;
}
export interface UpdateRequest { version: string; when: 'now' | 'tonight'; requestedBy: string; requestedAt: string }

const STATES = ['idle', 'waiting', 'downloading', 'installing', 'done', 'rolledback', 'failed'] as const;
const availableSchema = z.object({
  checkedAt: z.string(), installed: z.string(), source: z.string(),
  latest: z.object({ version: z.string(), publishedAt: z.string().optional().nullable(), notes: z.string().optional().nullable() }).nullable(),
  error: z.string().optional().nullable(),
  installBlocked: z.string().optional().nullable(),
}).passthrough();
const statusSchema = z.object({
  state: z.enum(STATES), version: z.string().optional().nullable(), from: z.string().optional().nullable(), message: z.string().optional().nullable(),
  at: z.string(), finishedAt: z.string().optional().nullable(), requestedBy: z.string().optional().nullable(),
}).passthrough();

/** A version as releases name it: 1.4.0, or 1.4.0-test for a test version. */
export const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

export const updateDir = (dataDir: string) => path.join(dataDir, 'update');

// PowerShell 5.1 writes UTF-8 with a byte-order mark; JSON.parse does not accept one.
function readJson<T>(file: string, schema: z.ZodType<T>): T | null {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
    const p = schema.safeParse(JSON.parse(raw));
    return p.success ? p.data : null;
  } catch { return null; }
}
const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null)) as T;

export function readUpdates(dataDir: string) {
  const dir = updateDir(dataDir);
  const available = readJson(path.join(dir, 'available.json'), availableSchema) as Available | null;
  const status = readJson(path.join(dir, 'status.json'), statusSchema) as UpdaterStatus | null;
  const request = readJson(path.join(dir, 'request.json'), z.object({ version: z.string(), when: z.enum(['now', 'tonight']), requestedBy: z.string(), requestedAt: z.string() })) as UpdateRequest | null;
  const checkAsked = fs.existsSync(path.join(dir, 'check.json'));
  return {
    // The updater writes available.json at its first run (within minutes of install), so no file means no updater:
    // the hosted beta, Docker, or an install from before the updater existed.
    present: !!available || !!status,
    available: available ? clean({ ...available, latest: available.latest ? clean(available.latest) : null }) as Available : null,
    status: status ? clean(status) as UpdaterStatus : null,
    request, checkAsked,
  };
}

/** Numeric part of a version, for "is it newer". 1.4.0-test -> [1,4,0]. */
const core = (v: string) => v.split('-')[0].split('.').map((n) => Number(n) || 0);
export function isNewer(candidate: string, installed: string): boolean {
  if (candidate === installed) return false;
  const a = core(candidate), b = core(installed);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  // Same numbers: 1.4.0 is newer than 1.4.0-test; between two test builds, the later name.
  const pa = candidate.includes('-'), pb = installed.includes('-');
  if (pa !== pb) return pb;
  return candidate > installed;
}

function writeFileAtomic(file: string, body: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, file);
}
export function requestInstall(dataDir: string, r: UpdateRequest) { writeFileAtomic(path.join(updateDir(dataDir), 'request.json'), JSON.stringify(r, null, 2)); }
export function cancelRequest(dataDir: string) { fs.rmSync(path.join(updateDir(dataDir), 'request.json'), { force: true }); }
export function requestCheck(dataDir: string, by: string) { writeFileAtomic(path.join(updateDir(dataDir), 'check.json'), JSON.stringify({ requestedBy: by, at: new Date().toISOString() })); }
