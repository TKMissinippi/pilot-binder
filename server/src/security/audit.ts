import crypto from 'node:crypto';
import type { DB } from '../db/db.js';
import { sha256, encryptBuffer, decryptBuffer } from './crypto.js';

export interface AuditEntry {
  actorId?: number | null;
  actorLabel: string;
  action: string;
  entity?: string;
  entityId?: string | number;
  detail?: unknown;
  ip?: string;
}

const GENESIS = '0'.repeat(64);

// The hash chain shows any edited, inserted or removed entry, but anyone who can edit the database file could also
// work every hash out again. So each entry is also sealed: an HMAC of its hash with a secret audit key. The audit key
// is random, kept in settings encrypted with the master key (so `rekey` carries it over), and never leaves the
// server. Without the master key a rebuilt chain has no valid seals.
//
// Entries written before this existed have no seal. Once the first sealed entry exists, every later entry must have
// one. Stripping every seal to pass as "all old" is caught by the check against the last backup (lib/auditCheck.ts):
// each backup records its newest entry, seal included, in a manifest signed with the master key.
const MAC_KEY_SETTING = 'audit.mac_key';
const masterKeys = new WeakMap<DB, Buffer>();
const macKeys = new WeakMap<DB, Buffer>();

/** Gives this database's audit log its master key, so entries are sealed when written and checked when verified.
 *  Every code path that opens the real database calls this (bootstrap, the command-line scripts, a backup check). */
export function useAuditKey(db: DB, masterKey: Buffer): DB {
  masterKeys.set(db, masterKey);
  macKeys.delete(db);
  return db;
}

function storedMacKey(db: DB, master: Buffer): Buffer | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(MAC_KEY_SETTING) as { value: string } | undefined;
  if (!row) return null;
  const v = JSON.parse(row.value) as { enc: string };
  return decryptBuffer(master, Buffer.from(v.enc, 'base64'));
}

/** The audit key, created on first use. null when this database was opened without the master key. */
function macKeyFor(db: DB, create: boolean): Buffer | null {
  const cached = macKeys.get(db);
  if (cached) return cached;
  const master = masterKeys.get(db);
  if (!master) return null;
  let k = storedMacKey(db, master);
  if (!k && create) {
    k = crypto.randomBytes(32);
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(MAC_KEY_SETTING, JSON.stringify({ enc: encryptBuffer(master, k).toString('base64') }));
  }
  if (k) macKeys.set(db, k);
  return k;
}

const seal = (k: Buffer, hash: string) => crypto.createHmac('sha256', k).update(`pilot-binder audit v1\u001f${hash}`).digest('hex');

function rowHash(prev: string, at: string, e: AuditEntry, detail: string | null): string {
  return sha256([prev, at, e.actorId ?? '', e.actorLabel, e.action, e.entity ?? '', e.entityId ?? '', detail ?? '', e.ip ?? ''].join('\u001f'));
}

/** Writes one entry, chained to the previous one and sealed. Runs inside the caller's transaction when there is one;
 *  otherwise in its own write transaction, so two processes writing at once (the service and a command-line tool)
 *  wait for each other instead of both chaining to the same entry. */
export function audit(db: DB, e: AuditEntry): void {
  const write = () => {
    const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as { hash: string } | undefined;
    const prev = last?.hash ?? GENESIS;
    const at = new Date().toISOString();
    const detail = e.detail === undefined ? null : JSON.stringify(e.detail);
    const hash = rowHash(prev, at, e, detail);
    const k = macKeyFor(db, true);
    db.prepare(`INSERT INTO audit_log (at, actor_id, actor_label, action, entity, entity_id, detail, ip, prev_hash, hash, mac)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(at, e.actorId ?? null, e.actorLabel, e.action, e.entity ?? null, e.entityId == null ? null : String(e.entityId), detail, e.ip ?? null, prev, hash, k ? seal(k, hash) : null);
  };
  if (!db.inTransaction) return db.transaction(write).immediate();
  try { write(); } catch (e) {
    // Inside a caller's transaction: remember it, so the request's transaction is rolled back rather than saving a
    // change that has no audit entry (app.ts, atomicHandler).
    failedAudits.set(db, e);
    throw e;
  }
}

const failedAudits = new WeakMap<DB, unknown>();
/** The error from an audit entry that could not be written since the last call, if any (and forgets it). */
export function takeAuditFailure(db: DB): unknown {
  const e = failedAudits.get(db);
  failedAudits.delete(db);
  return e;
}

export interface ChainReport {
  ok: boolean; checked: number; brokenAt?: number;
  /** Whether the seals were checked (the database was opened with the master key). */
  sealsChecked: boolean;
  /** Entries from before seals existed (only ever at the start of the log). */
  unsealed: number;
  reason?: string;
}

/** Recomputes every hash and checks every seal. Any edited, inserted or removed row shows up as the first broken id. */
export function verifyAuditChain(db: DB): ChainReport {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id').all() as any[];
  let k: Buffer | null = null;
  let sealsChecked = false;
  try { k = macKeyFor(db, false); sealsChecked = masterKeys.has(db); } catch {
    return { ok: false, checked: rows.length, brokenAt: rows[0]?.id, sealsChecked: false, unsealed: 0, reason: 'The audit key cannot be opened with this master key.' };
  }
  let prev = GENESIS;
  let sealedSeen = false;
  let unsealed = 0;
  const broken = (r: any, reason: string): ChainReport => ({ ok: false, checked: rows.length, brokenAt: r.id, sealsChecked, unsealed, reason });
  for (const r of rows) {
    const e: AuditEntry = { actorId: r.actor_id, actorLabel: r.actor_label, action: r.action, entity: r.entity ?? undefined, entityId: r.entity_id ?? undefined, ip: r.ip ?? undefined };
    const expected = rowHash(prev, r.at, e, r.detail);
    if (r.prev_hash !== prev || r.hash !== expected) return broken(r, 'The entry does not match its hash.');
    if (r.mac) {
      sealedSeen = true;
      if (sealsChecked && (!k || r.mac !== seal(k, r.hash))) return broken(r, 'The entry\'s seal is not valid.');
    } else if (sealedSeen) return broken(r, 'The entry has no seal, after sealed entries.');
    else unsealed++;
    prev = r.hash;
  }
  return { ok: true, checked: rows.length, sealsChecked, unsealed };
}

/** The newest entry, as a backup records it. */
export function auditHead(db: DB): { id: number; hash: string; mac?: string } | null {
  // SELECT * so a backup from before seals existed (no mac column) still reads.
  const r = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 1').get() as { id: number; hash: string; mac?: string | null } | undefined;
  return r ? { id: r.id, hash: r.hash, ...(r.mac ? { mac: r.mac } : {}) } : null;
}
