// Moving to the real server: one file, made on the beta, that the new install takes in. It holds the training setup
// (lib/setupBundle.ts), the people an admin ticks (their account and access, their binder: profile, tags and records,
// with the documents), and the AeroStudies choices (which course counts for which item, the people matched by hand,
// Approve and Assign). Never a password, a sign-in, an API key or AeroStudies' tokens: the new server signs people in
// again (Microsoft, or an invite) and is approved in AeroStudies again (docs/MOVE-TO-SERVER.md).
//
// Admin tools > Training setup > Move to the real server. Taking the same file in twice changes nothing the second
// time: a person is matched by email, and a binder that is already on this server keeps what it has.
//
// The AeroStudies part waits until this server is connected: the first sync that lists courses applies it
// (applyCarriedAero, called from integrations/aerostudies/sync.ts), then it is gone.
import { today } from '../rules/dates.js';
import { z } from 'zod';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import type { Documents } from './documents.js';
import { exportBundle, importBundle, BundleSchema, bundleSummary, type ImportResult } from './setupBundle.js';
import { accessOf, setAccess } from '../security/access.js';
import type { Role } from '../security/permissions.js';
import { folderName, getProfile, setProfile, setPilotTags, type PilotRow } from './pilots.js';
import { applySync } from './assignment.js';
import { audit } from '../security/audit.js';
import { ensureLmsSchema } from '../integrations/aerostudies/schema.js';

export const MOVE_FORMAT = 'pilot-binder-move';
/** The beta's made-up people all have an address here: never ticked by default. */
export const isDemoEmail = (email: string) => /@demo\.local$/i.test(email);

const nul = <T extends z.ZodTypeAny>(t: T) => t.nullable().optional().transform((v) => v ?? null);
const RecordSchema = z.object({
  item: z.string().min(1), status: z.enum(['approved', 'pending', 'superseded']),
  completedOn: nul(z.string()), expiresOn: nul(z.string()), explanation: nul(z.string()), note: nul(z.string()), overrideReason: nul(z.string()),
  enteredBy: nul(z.string()), decidedBy: nul(z.string()), decidedAt: nul(z.string()), decisionNote: nul(z.string()), createdAt: nul(z.string()),
  course: nul(z.string()),
  document: nul(z.object({ filename: z.string().min(1).max(300), section: nul(z.string()), base64: z.string() })),
});
const PersonSchema = z.object({
  email: z.string().email().max(200), name: z.string().min(1).max(120),
  roles: z.array(z.enum(['admin', 'chief_pilot', 'training_captain', 'pilot', 'auditor'])).default([]),
  fleets: z.array(z.string()).default([]),
  pilot: nul(z.object({
    name: z.string().min(1).max(120), licenceType: z.enum(['ATPL', 'CPL', 'MPL', 'PPL']).default('CPL'), singlePilotPax: z.boolean().default(false),
    onboardedAt: nul(z.string()), profile: z.record(z.string(), z.string()).default({}), tags: z.array(z.string()).default([]),
    records: z.array(RecordSchema).default([]),
  })),
});
const AeroSchema = z.object({
  autoApprove: z.boolean(), autoAssign: z.boolean(),
  links: z.array(z.object({ moduleId: z.string().min(1), course: nul(z.string()), item: z.string().min(1), first: z.boolean().default(false), next: nul(z.string()) })).default([]),
  matches: z.array(z.object({ lmsUserId: z.string().min(1), email: z.string() })).default([]),
  // Sync with AeroStudies (keepInStep.ts): which AeroStudies document each item is, the accounts linked to pilots,
  // and the "Sync by itself" switch.
  keepInStep: z.boolean().default(false),
  itemDocs: z.array(z.object({ item: z.string().min(1), documentId: z.string().min(1), name: nul(z.string()) })).default([]),
  accounts: z.array(z.object({ lmsUserId: z.string().min(1), email: z.string(), createdHere: z.boolean().default(false) })).default([]),
});
export const MoveSchema = z.object({
  format: z.literal(MOVE_FORMAT), version: z.literal(1), exportedAt: z.string(), source: z.string().optional(),
  training: z.unknown(),
  people: z.array(PersonSchema).default([]),
  aerostudies: nul(AeroSchema),
});
type Move = z.infer<typeof MoveSchema>;
type Person = z.infer<typeof PersonSchema>;
export type CarriedAero = z.infer<typeof AeroSchema> & { at: string };

// ---------- the people an admin can pick ----------

export function movablePeople(db: DB) {
  const rows = db.prepare(`SELECT u.id, u.name, u.email, u.status, p.id AS pilot_id,
      (SELECT COUNT(*) FROM records r WHERE r.pilot_id = p.id AND r.status IN ('approved','pending','superseded')) AS records,
      (SELECT COUNT(*) FROM documents d WHERE d.pilot_id = p.id AND d.id NOT IN (SELECT document_id FROM erased_documents)) AS documents
    FROM users u LEFT JOIN pilots p ON p.user_id = u.id WHERE u.erased_at IS NULL ORDER BY u.name COLLATE NOCASE`).all() as { id: number; name: string; email: string; status: string; pilot_id: number | null; records: number; documents: number }[];
  return rows.map((r) => ({ id: r.id, name: r.name, email: r.email, status: r.status, binder: r.pilot_id != null, records: r.records, documents: r.documents, roles: accessOf(db, r.id).roles, demo: isDemoEmail(r.email) }));
}

// ---------- export ----------

export async function exportMove(db: DB, key: Buffer, docs: Pick<Documents, 'read'>, userIds: number[], source?: string): Promise<z.input<typeof MoveSchema>> {
  const userName = (id: number | null) => (id == null ? null : (db.prepare('SELECT name FROM users WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? null);
  const people: z.input<typeof PersonSchema>[] = [];
  for (const id of [...new Set(userIds)]) {
    const u = db.prepare('SELECT id, name, email FROM users WHERE id = ? AND erased_at IS NULL').get(id) as { id: number; name: string; email: string } | undefined;
    if (!u) continue;
    const acc = accessOf(db, u.id);
    const p = db.prepare('SELECT * FROM pilots WHERE user_id = ?').get(u.id) as PilotRow | undefined;
    let pilot: z.input<typeof PersonSchema>['pilot'] = null;
    if (p) {
      const recs = db.prepare(`SELECT r.*, i.name AS item, c.module_id AS course FROM records r JOIN training_items i ON i.id = r.item_id
        LEFT JOIN lms_record_courses c ON c.record_id = r.id WHERE r.pilot_id = ? AND r.status IN ('approved','pending','superseded') ORDER BY r.id`).all(p.id) as any[];
      const records: z.input<typeof RecordSchema>[] = [];
      for (const r of recs) {
        let document: z.input<typeof RecordSchema>['document'] = null;
        if (r.document_id) {
          const d = await docs.read(r.document_id).catch(() => null);
          if (d) {
            const sec = d.section_id ? (db.prepare('SELECT num FROM sections WHERE id = ?').get(d.section_id) as { num: string } | undefined)?.num ?? null : null;
            document = { filename: d.filename, section: sec, base64: d.data.toString('base64') };
          }
        }
        records.push({
          item: r.item, status: r.status, completedOn: r.completed_on, expiresOn: r.expires_on, explanation: r.explanation, note: r.note, overrideReason: r.override_reason,
          enteredBy: userName(r.entered_by), decidedBy: userName(r.decided_by), decidedAt: r.decided_at, decisionNote: r.decision_note, createdAt: r.created_at,
          course: r.course ?? null, document,
        });
      }
      const profile = Object.fromEntries(Object.entries(getProfile(key, p)).filter(([, v]) => typeof v === 'string' && v !== '')) as Record<string, string>;
      const tags = (db.prepare('SELECT t.name FROM pilot_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.pilot_id = ? ORDER BY t.name').all(p.id) as { name: string }[]).map((t) => t.name);
      pilot = { name: p.name, licenceType: p.licence_type, singlePilotPax: !!p.single_pilot_pax, onboardedAt: p.onboarded_at, profile, tags, records };
    }
    people.push({ email: u.email, name: u.name, roles: acc.roles, fleets: acc.fleets, pilot });
  }
  return { format: MOVE_FORMAT, version: 1, exportedAt: nowIso(), source, training: exportBundle(db, key, source), people, aerostudies: exportAero(db) };
}

function exportAero(db: DB): z.input<typeof AeroSchema> | null {
  const has = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lms_connections'").get();
  if (!has) return null;
  const c = db.prepare("SELECT * FROM lms_connections WHERE status <> 'disconnected' ORDER BY id DESC LIMIT 1").get() as { id: number; auto_approve: number; auto_assign: number } | undefined;
  if (!c) return null;
  const links = (db.prepare(`SELECT l.module_id, k.name AS course, i.name AS item, l.first, l.next_module_id FROM lms_course_items l
      JOIN training_items i ON i.id = l.item_id LEFT JOIN lms_courses k ON k.connection_id = l.connection_id AND k.module_id = l.module_id
      WHERE l.connection_id = ? ORDER BY i.name, l.module_id`).all(c.id) as { module_id: string; course: string | null; item: string; first: number; next_module_id: string | null }[])
    .map((l) => ({ moduleId: l.module_id, course: l.course, item: l.item, first: !!l.first, next: l.next_module_id }));
  const matches = (db.prepare(`SELECT pp.lms_user_id, u.email FROM lms_people pp JOIN pilots p ON p.id = pp.pilot_id JOIN users u ON u.id = p.user_id
      WHERE pp.connection_id = ? AND pp.matched_by = 'manual'`).all(c.id) as { lms_user_id: string; email: string }[]).map((m) => ({ lmsUserId: m.lms_user_id, email: m.email }));
  const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  const itemDocs = hasTable('lms_item_docs') ? (db.prepare(`SELECT i.name AS item, d.document_id, t.name FROM lms_item_docs d JOIN training_items i ON i.id = d.item_id
      LEFT JOIN lms_doc_types t ON t.connection_id = d.connection_id AND t.document_id = d.document_id WHERE d.connection_id = ? ORDER BY i.name`).all(c.id) as { item: string; document_id: string; name: string | null }[])
    .map((d) => ({ item: d.item, documentId: d.document_id, name: d.name })) : [];
  const accounts = hasTable('lms_accounts') ? (db.prepare(`SELECT a.lms_user_id, u.email, a.created_here FROM lms_accounts a JOIN pilots p ON p.id = a.pilot_id JOIN users u ON u.id = p.user_id
      WHERE a.connection_id = ?`).all(c.id) as { lms_user_id: string; email: string; created_here: number }[]).map((a) => ({ lmsUserId: a.lms_user_id, email: a.email, createdHere: !!a.created_here })) : [];
  return { autoApprove: !!c.auto_approve, autoAssign: !!c.auto_assign, keepInStep: !!(c as { keep_in_step?: number }).keep_in_step, links, matches, itemDocs, accounts };
}

// ---------- import ----------

export interface PersonResult { name: string; email: string; account: 'added' | 'kept'; binder: 'added' | 'kept' | 'none'; records: number; documents: number }
export interface MoveResult { training: ImportResult; people: PersonResult[]; aerostudies: { links: number; matches: number; documents: number; waits: boolean; syncByItselfWasOn: boolean } | null; skipped: string[] }

/** Counts, for the preview screen and the audit log. */
export function moveSummary(raw: unknown) {
  const m = MoveSchema.parse(raw);
  return {
    exportedAt: m.exportedAt, source: m.source ?? null, training: bundleSummary(m.training),
    people: m.people.map((p) => ({ name: p.name, email: p.email, records: p.pilot?.records.length ?? 0, documents: p.pilot?.records.filter((r) => r.document).length ?? 0 })),
    aerostudies: m.aerostudies ? { links: m.aerostudies.links.length, matches: m.aerostudies.matches.length } : null,
  };
}

/** Takes a move file in. With dryRun, works out what would change and changes nothing (no file is written). */
export function importMove(db: DB, key: Buffer, docs: Pick<Documents, 'stage'>, raw: unknown, o: { by: number; dryRun?: boolean }): MoveResult {
  const m = MoveSchema.parse(raw);
  const training = BundleSchema.parse(m.training);
  ensureLmsSchema(db);
  const skipped: string[] = [];
  let out: MoveResult | null = null;
  const run = () => {
    const t = importBundle(db, key, training, { by: o.by, keepAll: true });
    const people = m.people.map((p) => importPerson(db, key, docs, p, o.by, !!o.dryRun, skipped));
    let aero: MoveResult['aerostudies'] = null;
    if (m.aerostudies) {
      const carried: CarriedAero = { ...m.aerostudies, at: nowIso() };
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('aerostudies.carried', ?)").run(JSON.stringify(carried));
      const now = applyCarriedAero(db, null);
      aero = { links: m.aerostudies.links.length, matches: m.aerostudies.matches.length, documents: m.aerostudies.itemDocs.length, waits: !now, syncByItselfWasOn: m.aerostudies.keepInStep };
      if (now) skipped.push(...now.skipped);
    }
    out = { training: t, people, aerostudies: aero, skipped: [...t.skipped, ...skipped] };
  };
  if (o.dryRun) {
    const ROLLBACK = new Error('dry run');
    try { db.transaction(() => { run(); throw ROLLBACK; })(); } catch (e) { if (e !== ROLLBACK) throw e; }
  } else db.transaction(run)(); // the route puts it in the audit log
  return out!;
}

function importPerson(db: DB, key: Buffer, docs: Pick<Documents, 'stage'>, p: Person, by: number, dryRun: boolean, skipped: string[]): PersonResult {
  const res: PersonResult = { name: p.name, email: p.email, account: 'kept', binder: 'none', records: 0, documents: 0 };
  let u = db.prepare('SELECT id, status, erased_at FROM users WHERE email = ?').get(p.email) as { id: number; status: string; erased_at: string | null } | undefined;
  if (u?.erased_at) { skipped.push(`${p.name}: an account with ${p.email} was erased here, so they were not brought in.`); return res; }
  // Access: what the file gives, added to whatever this server already gives them (never taken away).
  const given = p.roles.filter((r): r is Role => r !== 'pilot');
  if (!u) {
    const id = Number(db.prepare("INSERT INTO users (email, name, role) VALUES (?, ?, 'pilot')").run(p.email, p.name).lastInsertRowid);
    u = { id, status: 'invited', erased_at: null };
    res.account = 'added';
  }
  const had = accessOf(db, u.id);
  const roles = [...new Set([...had.roles, ...given])].filter((r) => r !== 'pilot') as Role[];
  if (roles.length !== had.roles.filter((r) => r !== 'pilot').length || p.fleets.some((f) => !had.fleets.includes(f))) setAccess(db, u.id, roles.length ? roles : ['pilot'], [...had.fleets, ...p.fleets]);
  if (!p.pilot) return res;

  const existing = db.prepare('SELECT id FROM pilots WHERE user_id = ?').get(u.id) as { id: number } | undefined;
  if (existing) { res.binder = 'kept'; if (p.pilot.records.length) skipped.push(`${p.name} already has a binder here: their ${p.pilot.records.length} records from the file were not added.`); return res; }
  const pp = p.pilot;
  const pilotId = Number(db.prepare('INSERT INTO pilots (user_id, name, folder, licence_type, single_pilot_pax, onboarded_at) VALUES (?,?,?,?,?,?)')
    .run(u.id, pp.name, folderName(db, pp.name), pp.licenceType, +pp.singlePilotPax, pp.onboardedAt ?? today()).lastInsertRowid);
  res.binder = 'added';
  if (Object.keys(pp.profile).length) setProfile(db, key, pilotId, pp.profile);
  const tagIds: number[] = [];
  for (const t of pp.tags) {
    const row = db.prepare('SELECT id FROM tags WHERE name = ?').get(t) as { id: number } | undefined;
    if (row) tagIds.push(row.id); else skipped.push(`${p.name}: tag "${t}" is not on this server.`);
  }
  setPilotTags(db, pilotId, tagIds);
  applySync(db, pilotId, 'Brought over from the beta');

  const sectionId = (num: string | null) => (num ? (db.prepare('SELECT id FROM sections WHERE num = ?').get(num) as { id: number } | undefined)?.id ?? null : null);
  const version = new Map<number, number>();
  for (const r of pp.records) {
    const item = db.prepare('SELECT id FROM training_items WHERE name = ?').get(r.item) as { id: number } | undefined;
    if (!item) { skipped.push(`${p.name}: "${r.item}" is not a training item here, so its record was not added.`); continue; }
    let documentId: number | null = null;
    if (r.document) {
      if (dryRun) documentId = null;
      else {
        try { documentId = docs.stage({ pilotId, sectionId: sectionId(r.document.section), filename: r.document.filename, data: Buffer.from(r.document.base64, 'base64'), uploadedBy: by }).id; }
        catch (e) { skipped.push(`${p.name}, ${r.item}: the document was not taken (${(e as Error).message}).`); }
      }
      res.documents++;
    }
    const v = (version.get(item.id) ?? 0) + 1; version.set(item.id, v);
    const was = [r.decidedBy && r.decidedAt ? `${r.status === 'pending' ? 'Sent' : 'Approved'} on the beta${r.decidedBy ? ` by ${r.decidedBy}` : ''} on ${r.decidedAt.slice(0, 10)}.` : null, r.enteredBy ? `Entered there by ${r.enteredBy}.` : null].filter(Boolean).join(' ');
    const decided = r.status === 'pending' ? null : nowIso();
    const id = Number(db.prepare(`INSERT INTO records (pilot_id, item_id, completed_on, expires_on, explanation, status, version, document_id, note, override_reason, entered_by, decided_by, decided_at, decision_note, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(pilotId, item.id, r.completedOn, r.expiresOn, r.explanation, r.status, v, documentId, r.note, r.overrideReason, by,
        decided ? by : null, decided, [`Brought over from the beta.`, was, r.decisionNote].filter(Boolean).join(' '), r.createdAt ?? nowIso()).lastInsertRowid);
    if (r.course) db.prepare('INSERT OR REPLACE INTO lms_record_courses (record_id, module_id) VALUES (?,?)').run(id, r.course);
    res.records++;
  }
  return res;
}

// ---------- the AeroStudies part, once this server is connected ----------

const CARRIED_KEY = 'aerostudies.carried';
export const carriedAero = (db: DB): CarriedAero | null => {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(CARRIED_KEY) as { value: string } | undefined;
  try { return r ? JSON.parse(r.value) : null; } catch { return null; }
};

/** Applies the AeroStudies choices brought over from the beta, once this server's connection lists its courses.
 *  connectionId null: the current connection, if it is connected. Returns null while it still waits. A course this
 *  AeroStudies account no longer lists, or an item this server does not have, is left out and said. */
export function applyCarriedAero(db: DB, connectionId: number | null): { links: number; matches: number; skipped: string[] } | null {
  const c = carriedAero(db);
  ensureLmsSchema(db);
  if (!c) return null;
  const conn = (connectionId != null
    ? db.prepare('SELECT id, status FROM lms_connections WHERE id = ?').get(connectionId)
    : db.prepare("SELECT id, status FROM lms_connections WHERE status <> 'disconnected' ORDER BY id DESC LIMIT 1").get()) as { id: number; status: string } | undefined;
  if (!conn || conn.status !== 'connected') return null;
  if (!db.prepare('SELECT 1 FROM lms_courses WHERE connection_id = ? AND active = 1 LIMIT 1').get(conn.id)) return null;
  const skipped: string[] = [];
  let links = 0, matches = 0;
  const put = db.prepare(`INSERT INTO lms_course_items (connection_id, module_id, item_id, first, next_module_id) VALUES (?,?,?,?,?)
    ON CONFLICT (connection_id, module_id, item_id) DO NOTHING`);
  for (const l of c.links) {
    const item = db.prepare('SELECT id FROM training_items WHERE name = ?').get(l.item) as { id: number } | undefined;
    const course = db.prepare('SELECT 1 FROM lms_courses WHERE connection_id = ? AND module_id = ?').get(conn.id, l.moduleId);
    if (!item) { skipped.push(`AeroStudies course ${l.course ?? l.moduleId}: "${l.item}" is not a training item here.`); continue; }
    if (!course) { skipped.push(`AeroStudies course ${l.course ?? l.moduleId} is not in this AeroStudies account.`); continue; }
    if (put.run(conn.id, l.moduleId, item.id, +l.first, l.next).changes) links++;
  }
  for (const x of c.matches) {
    const pilot = db.prepare('SELECT p.id FROM pilots p JOIN users u ON u.id = p.user_id WHERE u.email = ?').get(x.email) as { id: number } | undefined;
    if (!pilot) continue;
    if (db.prepare("UPDATE lms_people SET pilot_id = ?, matched_by = 'manual' WHERE connection_id = ? AND lms_user_id = ? AND pilot_id IS NULL").run(pilot.id, conn.id, x.lmsUserId).changes) matches++;
  }
  for (const x of c.itemDocs ?? []) {
    const item = db.prepare('SELECT id FROM training_items WHERE name = ?').get(x.item) as { id: number } | undefined;
    if (!item) { skipped.push(`AeroStudies document ${x.name ?? x.documentId}: "${x.item}" is not a training item here.`); continue; }
    db.prepare('INSERT INTO lms_item_docs (connection_id, item_id, document_id) VALUES (?,?,?) ON CONFLICT (connection_id, item_id) DO NOTHING').run(conn.id, item.id, x.documentId);
  }
  for (const x of c.accounts ?? []) {
    const pilot = db.prepare('SELECT p.id FROM pilots p JOIN users u ON u.id = p.user_id WHERE u.email = ?').get(x.email) as { id: number } | undefined;
    if (pilot) db.prepare('INSERT INTO lms_accounts (connection_id, pilot_id, lms_user_id, created_here, updated_at) VALUES (?,?,?,?,?) ON CONFLICT (connection_id, pilot_id) DO NOTHING').run(conn.id, pilot.id, x.lmsUserId, +x.createdHere, nowIso());
  }
  // "Sync by itself" stays off until an admin has seen the first preview on this server: it is carried, not switched on.
  db.prepare('UPDATE lms_connections SET auto_approve = ?, auto_assign = ? WHERE id = ?').run(+c.autoApprove, +c.autoAssign, conn.id);
  db.prepare('DELETE FROM settings WHERE key = ?').run(CARRIED_KEY);
  audit(db, { actorLabel: 'system', action: 'aerostudies.carried_applied', entity: 'integration', entityId: String(conn.id), detail: { links, matches, skipped } });
  return { links, matches, skipped };
}

export type { Move };
