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
const macKeys = new WeakMap<DB, { enc: string; k: Buffer }>();

/** Gives this database's audit log its master key, so entries are sealed when written and checked when verified.
 *  Every code path that opens the real database calls this (bootstrap, the command-line scripts, a backup check). */
export function useAuditKey(db: DB, masterKey: Buffer): DB {
  masterKeys.set(db, masterKey);
  macKeys.delete(db);
  return db;
}

interface StoredKey { enc: string; since?: number }

function storedKeyRow(db: DB): StoredKey | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(MAC_KEY_SETTING) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as StoredKey : null;
}

const lastId = (db: DB) => (db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM audit_log').get() as { n: number }).n;
const hasSealed = (db: DB) => !!db.prepare('SELECT 1 FROM audit_log WHERE mac IS NOT NULL LIMIT 1').get();

function storeKey(db: DB, master: Buffer, k: Buffer) {
  // since: the first entry sealed with this key, so a check that fails before it can say the key was replaced.
  const v: StoredKey = { enc: encryptBuffer(master, k).toString('base64'), since: lastId(db) + 1 };
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(MAC_KEY_SETTING, JSON.stringify(v));
}

/** What happened to the stored audit key while getting it, so audit() can record it in the log itself. */
type KeyEvent = { action: 'audit.key_restored' | 'audit.key_replaced'; detail: Record<string, unknown> };

/** The audit key, created on first use. null when this database was opened without the master key.
 *
 *  The key in memory is only a copy of the one in settings, and is never trusted on its own: the stored row is read
 *  every time. A key that lived only in memory sealed entries that nobody could check after the next restart (the
 *  beta reset of 2026-12 wiped settings, and the server kept sealing with the old key until it restarted and made a
 *  new one, so the check failed at entry 1). Now:
 *   - row missing, key in memory: the key that sealed the entries is written back, so they stay checkable.
 *   - row missing, no key in memory, log empty: a new log, a new key.
 *   - row missing, no key in memory, sealed entries already there: the old key is gone. A new key is made so the log
 *     keeps working, and that is recorded as its own entry; the tamper check still fails on the older entries and
 *     says why. Nothing earlier is rewritten. */
function macKeyFor(db: DB, create: boolean, events?: KeyEvent[]): Buffer | null {
  const master = masterKeys.get(db);
  if (!master) return null;
  const row = storedKeyRow(db);
  const cached = macKeys.get(db);
  if (row) {
    if (cached && cached.enc === row.enc) return cached.k;
    const k = decryptBuffer(master, Buffer.from(row.enc, 'base64'));
    macKeys.set(db, { enc: row.enc, k });
    return k;
  }
  if (!create) return null;
  const sealed = hasSealed(db);
  let k: Buffer;
  if (cached && sealed) {
    k = cached.k;
    events?.push({ action: 'audit.key_restored', detail: { why: 'The stored audit key was missing. It was written back from the running server, so earlier entries can still be checked.' } });
  } else {
    k = crypto.randomBytes(32);
    if (sealed) events?.push({ action: 'audit.key_replaced', detail: { why: 'The stored audit key was missing and the running server did not have it. A new key seals entries from here on; the seals of earlier entries can no longer be checked.', firstNewEntry: lastId(db) + 1 } });
  }
  storeKey(db, master, k);
  const enc = storedKeyRow(db)!.enc;
  macKeys.set(db, { enc, k });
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
    const events: KeyEvent[] = [];
    const k = macKeyFor(db, true, events);
    for (const ev of events) insertEntry(db, k, { actorLabel: 'system', action: ev.action, entity: 'audit_log', detail: ev.detail });
    insertEntry(db, k, e);
  };
  if (!db.inTransaction) return db.transaction(write).immediate();
  try { write(); } catch (e) {
    // Inside a caller's transaction: remember it, so the request's transaction is rolled back rather than saving a
    // change that has no audit entry (app.ts, atomicHandler).
    failedAudits.set(db, e);
    throw e;
  }
}

function insertEntry(db: DB, k: Buffer | null, e: AuditEntry) {
  const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as { hash: string } | undefined;
  const prev = last?.hash ?? GENESIS;
  const at = new Date().toISOString();
  const detail = e.detail === undefined ? null : JSON.stringify(e.detail);
  const hash = rowHash(prev, at, e, detail);
  db.prepare(`INSERT INTO audit_log (at, actor_id, actor_label, action, entity, entity_id, detail, ip, prev_hash, hash, mac)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(at, e.actorId ?? null, e.actorLabel, e.action, e.entity ?? null, e.entityId == null ? null : String(e.entityId), detail, e.ip ?? null, prev, hash, k ? seal(k, hash) : null);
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
      if (sealsChecked && (!k || r.mac !== seal(k, r.hash))) return broken(r, sealReason(db, r.id, k));
    } else if (sealedSeen) return broken(r, 'The entry has no seal, after sealed entries.');
    else unsealed++;
    prev = r.hash;
  }
  return { ok: true, checked: rows.length, sealsChecked, unsealed };
}

/** Why a seal does not match: a plain tampered entry, or a key that is missing or was replaced after the entry. */
function sealReason(db: DB, id: number, k: Buffer | null): string {
  if (!k) return 'The entry\'s seal is not valid: the audit key is missing from this database\'s settings, so no seal can be checked.';
  const since = storedKeyRow(db)?.since;
  if (since && since > id) return `The entry's seal is not valid: it was sealed with an earlier audit key that this database no longer has (the current key seals entries from ${since} on).`;
  return 'The entry\'s seal is not valid.';
}

/** The newest entry, as a backup records it. */
export function auditHead(db: DB): { id: number; hash: string; mac?: string } | null {
  // SELECT * so a backup from before seals existed (no mac column) still reads.
  const r = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 1').get() as { id: number; hash: string; mac?: string | null } | undefined;
  return r ? { id: r.id, hash: r.hash, ...(r.mac ? { mac: r.mac } : {}) } : null;
}
