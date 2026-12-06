// The audit log's full tamper check: the hash chain and seals (security/audit.ts), plus a comparison with the newest
// backup. Each backup's manifest, signed with the master key, records the newest audit entry at the time. That entry
// must still be in the live log, unchanged. Because every entry is chained to the one before, this pins everything up
// to the last backup, and catches what the chain alone cannot: the newest entries cut off the end, or every seal
// stripped and the chain rebuilt.
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/db.js';
import { verifyAuditChain, type ChainReport } from '../security/audit.js';
import { listSnapshots, readManifest, stampTime } from './backup.js';

export interface AuditIntegrity extends ChainReport {
  /** The backup compared with, when there is one. */
  backup?: { stamp: string; ok: boolean; entry: number; detail: string };
}

export interface BackupPlaces { backupDir: string; dataDir: string; key: Buffer }

/** Written by a restore: snapshots taken after the restored one, but before the restore, are from the data that was
 *  replaced, and are not compared with. */
export const RESTORE_MARKER = 'restored-from.json';

export function auditIntegrity(db: DB, places?: BackupPlaces): AuditIntegrity {
  const chain = verifyAuditChain(db);
  if (!places) return chain;
  const backup = compareWithBackup(db, places);
  if (!backup || backup.ok) return { ...chain, ...(backup ? { backup } : {}) };
  return { ...chain, ok: false, brokenAt: chain.ok ? backup.entry : chain.brokenAt, reason: chain.ok ? backup.detail : chain.reason, backup };
}

function restoredFrom(dataDir: string): { stamp: string; at: string } | null {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, RESTORE_MARKER), 'utf8')); } catch { return null; }
}

function compareWithBackup(db: DB, o: BackupPlaces): AuditIntegrity['backup'] | null {
  const restored = restoredFrom(o.dataDir);
  const snaps = listSnapshots(o.backupDir).filter((s) => !restored || s <= restored.stamp || stampTime(s) > Date.parse(restored.at));
  for (const stamp of snaps.reverse()) {
    let head: { id: number; hash: string; mac?: string } | null;
    try { head = readManifest(o.backupDir, stamp, o.key).auditHead; } catch { continue; } // the backup checks report a bad manifest
    if (!head) return null;
    const live = db.prepare('SELECT hash, mac FROM audit_log WHERE id = ?').get(head.id) as { hash: string; mac: string | null } | undefined;
    if (!live) return { stamp, ok: false, entry: head.id, detail: `Entries up to ${head.id} were in the backup of ${stamp}, but entry ${head.id} is no longer in the log: entries were removed.` };
    if (live.hash !== head.hash || (head.mac && live.mac !== head.mac)) return { stamp, ok: false, entry: head.id, detail: `Entry ${head.id} is different from the copy in the backup of ${stamp}: the log was rewritten.` };
    return { stamp, ok: true, entry: head.id, detail: `Matches the backup of ${stamp} up to entry ${head.id}.` };
  }
  return null;
}
