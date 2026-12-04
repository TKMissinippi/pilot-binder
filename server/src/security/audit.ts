import type { DB } from '../db/db.js';
import { sha256 } from './crypto.js';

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

function rowHash(prev: string, at: string, e: AuditEntry, detail: string | null): string {
  return sha256([prev, at, e.actorId ?? '', e.actorLabel, e.action, e.entity ?? '', e.entityId ?? '', detail ?? '', e.ip ?? ''].join('\u001f'));
}

// Writes one entry, chained to the previous one. Runs inside the caller's transaction when there is one.
export function audit(db: DB, e: AuditEntry): void {
  const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as { hash: string } | undefined;
  const prev = last?.hash ?? GENESIS;
  const at = new Date().toISOString();
  const detail = e.detail === undefined ? null : JSON.stringify(e.detail);
  const hash = rowHash(prev, at, e, detail);
  db.prepare(`INSERT INTO audit_log (at, actor_id, actor_label, action, entity, entity_id, detail, ip, prev_hash, hash)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(at, e.actorId ?? null, e.actorLabel, e.action, e.entity ?? null, e.entityId == null ? null : String(e.entityId), detail, e.ip ?? null, prev, hash);
}

// Recomputes every hash. Any edited, inserted or removed row shows up as the first broken id.
export function verifyAuditChain(db: DB): { ok: boolean; checked: number; brokenAt?: number } {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id').all() as any[];
  let prev = GENESIS;
  for (const r of rows) {
    const e: AuditEntry = { actorId: r.actor_id, actorLabel: r.actor_label, action: r.action, entity: r.entity ?? undefined, entityId: r.entity_id ?? undefined, ip: r.ip ?? undefined };
    const expected = rowHash(prev, r.at, e, r.detail);
    if (r.prev_hash !== prev || r.hash !== expected) return { ok: false, checked: rows.length, brokenAt: r.id };
    prev = r.hash;
  }
  return { ok: true, checked: rows.length };
}
