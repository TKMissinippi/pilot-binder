import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { decryptJson, encryptJson } from '../security/crypto.js';

export interface Profile {
  dob?: string; phone?: string; email?: string; address?: string;
  emergencyName?: string; emergencyPhone?: string; licenceNumber?: string; passportNumber?: string; base?: string;
}
// Changes to these fields move expiry dates, so a pilot's edit waits for approval.
export const APPROVAL_FIELDS = new Set(['dob', 'licenceType', 'singlePilotPax']);
export const MASKED_FIELDS = new Set(['licenceNumber', 'passportNumber']);

export interface PilotRow { id: number; user_id: number | null; name: string; folder: string; status: string; licence_type: 'ATPL' | 'CPL' | 'MPL' | 'PPL'; single_pilot_pax: number; profile_enc: string | null; onboarded_at: string; offboarded_at: string | null; }

export const getPilot = (db: DB, id: number) => db.prepare('SELECT * FROM pilots WHERE id = ?').get(id) as PilotRow | undefined;
export const getProfile = (key: Buffer, p: PilotRow) => decryptJson<Profile>(key, p.profile_enc, {});

export function setProfile(db: DB, key: Buffer, pilotId: number, patch: Partial<Profile>) {
  const p = getPilot(db, pilotId)!;
  const next = { ...getProfile(key, p), ...patch };
  db.prepare('UPDATE pilots SET profile_enc = ? WHERE id = ?').run(encryptJson(key, next), pilotId);
  return next;
}

export const mask = (v?: string) => (v ? `•••• ${v.slice(-4)}` : '');

export function folderName(db: DB, name: string): string {
  const base = name.normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '_').slice(0, 60) || 'pilot';
  let f = base, n = 2;
  while (db.prepare('SELECT 1 FROM pilots WHERE folder = ?').get(f)) f = `${base}_${n++}`;
  return f;
}

export function pilotTagIds(db: DB, pilotId: number): number[] {
  return (db.prepare('SELECT tag_id FROM pilot_tags WHERE pilot_id = ?').all(pilotId) as { tag_id: number }[]).map((r) => r.tag_id);
}

export function setPilotTags(db: DB, pilotId: number, tagIds: number[]) {
  db.prepare('DELETE FROM pilot_tags WHERE pilot_id = ?').run(pilotId);
  const ins = db.prepare('INSERT INTO pilot_tags (pilot_id, tag_id) VALUES (?, ?)');
  for (const t of new Set(tagIds)) ins.run(pilotId, t);
}

export const stamp = nowIso;
