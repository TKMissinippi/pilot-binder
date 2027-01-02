// Removing a person: archive (offboard a pilot, turn off a staff account), or permanently delete.
//
// Transport Canada audits need training records, the documents behind them and the audit log kept, and the database
// itself refuses to delete them (db/schema.ts, migrations 1 and 22). So a permanent delete is one of two things:
//
//   delete  Nothing was ever filed, sent or decided by or for this person (a mistaken invite, a test account, someone
//           who left before anything was entered). Their account, binder and every working row are removed for good.
//           Allowed at once, archived or not. A memo or manual that is only waiting for them, never opened or signed,
//           does not count: it goes with the account. Once they open a page or sign, it is a record and is kept.
//   erase   Something is on file. Allowed only once they have been archived for the keeping period (three years, or
//           longer if backups are kept longer). Their sign-in, personal profile, stored files and the AeroStudies link
//           are removed. Their training records stay under a stand-in name ("Former pilot 12"), with the document rows
//           and checksums as the trail. A staff member whose name is on other people's records (as approver, signer or
//           the person who entered it) keeps their name, because those records still need it.
//
// Either way the audit log keeps one entry saying who permanently deleted whom, and when. An admin confirms with
// their own password (or, with Microsoft sign-in and no password, their authenticator code).
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { encryptText } from '../security/crypto.js';
import { getSettings } from './settings.js';
import { accessOf } from '../security/access.js';
import { safeName } from '../storage/types.js';
import type { Documents, DocRow } from './documents.js';

export const KEEP_MONTHS_MIN = 36; // Transport Canada training records: kept at least three years

export interface Person { userId: number | null; pilotId: number | null }

/** Rows removed with the person: sign-in sessions, access, notifications, their binder's working lists. */
const GOES_WITH: Record<string, string[]> = {
  users: ['sessions.user_id', 'user_roles.user_id', 'user_fleets.user_id', 'push_subscriptions.user_id', 'notifications.user_id', 'pilots.user_id'],
  pilots: ['pilot_tags.pilot_id', 'assignments.pilot_id', 'calendar_trainees.pilot_id'], // a booking on the training calendar is planning, not a record
};
/** Links that are cleared rather than counted: an AeroStudies person and a scanned page can lose their match. */
const UNLINK: Record<string, string[]> = { users: [], pilots: ['lms_people.pilot_id', 'backscan_pages.pilot_id', 'roster_people.pilot_id'] }; // the schedule keeps the name, without the link

interface Ref { table: string; column: string; target: 'users' | 'pilots' }
/** Every column that points at a user or a pilot, read from the database itself, so a table added later is counted
 *  as "on file" without anyone remembering to list it here. */
function refs(db: DB): Ref[] {
  const out: Ref[] = [{ table: 'backscan_pages', column: 'pilot_id', target: 'pilots' }]; // no foreign key on it
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
  for (const t of tables) {
    for (const fk of db.prepare(`PRAGMA foreign_key_list("${t.replace(/"/g, '""')}")`).all() as { table: string; from: string }[]) {
      if (fk.table === 'users' || fk.table === 'pilots') out.push({ table: t, column: fk.from, target: fk.table });
    }
  }
  return out.filter((r, i) => out.findIndex((o) => o.table === r.table && o.column === r.column) === i && tables.includes(r.table));
}
/** Counted by what was done with them, not by row (removalCheck). */
const READING = new Set(['reading_assignments', 'reading_views']);
const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

export interface RemovalCheck {
  name: string; userId: number | null; pilotId: number | null;
  archived: boolean; archivedAt: string | null;
  /** What is on file: rows that can never be deleted, or that name this person on someone else's records. */
  onFile: { records: number; documents: number; /** Memos and manuals they opened or signed. */ reading: number; other: number };
  keepMonths: number;
  /** 'delete': nothing on file, deleted for good now. 'erase': on file and past the keeping period. 'wait': on file,
   *  not yet. 'refused': not allowed at all (themselves, the last admin, already deleted). */
  mode: 'delete' | 'erase' | 'wait' | 'refused';
  /** For 'wait': the first day permanent delete opens, or null if they are not archived yet. */
  availableOn: string | null;
  why: string;
  keepsName: boolean;
}

function load(db: DB, p: Person) {
  const pilot = (p.pilotId != null ? db.prepare('SELECT * FROM pilots WHERE id = ?').get(p.pilotId)
    : p.userId != null ? db.prepare('SELECT * FROM pilots WHERE user_id = ?').get(p.userId) : undefined) as
    { id: number; user_id: number | null; name: string; folder: string; status: string; archived_at: string | null; offboarded_at: string | null; erased_at: string | null } | undefined;
  const userId = p.userId ?? pilot?.user_id ?? null;
  const user = (userId != null ? db.prepare('SELECT * FROM users WHERE id = ?').get(userId) : undefined) as
    { id: number; name: string; email: string; status: string; disabled_at: string | null; erased_at: string | null } | undefined;
  return { pilot, user };
}

const addMonths = (iso: string, n: number) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.toISOString().slice(0, 10);
};
const fmt = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-CA', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

export function removalCheck(db: DB, p: Person, actorId: number): RemovalCheck | null {
  const { pilot, user } = load(db, p);
  if (!pilot && !user) return null;
  const name = pilot?.name ?? user!.name;
  const keepMonths = Math.max(KEEP_MONTHS_MIN, getSettings(db).backupKeepMonths);
  const base = { name, userId: user?.id ?? null, pilotId: pilot?.id ?? null, keepMonths };

  // Archived: a binder offboarded (its account is turned off with it), or a staff account turned off. The later of
  // the moment the database saw it and the offboarding date typed in, so a back-dated offboarding cannot shorten it.
  const archivedAt = pilot
    ? (pilot.status === 'offboarded' ? [pilot.archived_at, pilot.offboarded_at].filter(Boolean).sort().at(-1) ?? null : null)
    : (user!.status === 'disabled' ? user!.disabled_at : null);
  const archived = archivedAt != null;

  // What is on file.
  const own = { users: new Set(GOES_WITH.users.concat(UNLINK.users)), pilots: new Set(GOES_WITH.pilots.concat(UNLINK.pilots)) };
  const onFile = { records: 0, documents: 0, reading: 0, other: 0 };
  let onOthers = 0; // rows naming this user on someone else's binder, or on nobody's (a form, a connection)
  const all = refs(db);
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${q(t)})`).all() as { name: string }[]).map((c) => c.name);
  // One count a table, a row counted once however many of its columns point at this person.
  const byTable = new Map<string, { sql: string[]; args: number[]; userCols: string[] }>();
  for (const r of all) {
    const id = r.target === 'users' ? user?.id : pilot?.id;
    if (id == null || own[r.target].has(`${r.table}.${r.column}`)) continue;
    const e = byTable.get(r.table) ?? { sql: [], args: [], userCols: [] };
    e.sql.push(`${q(r.column)} = ?`); e.args.push(id);
    if (r.target === 'users') e.userCols.push(r.column);
    byTable.set(r.table, e);
  }
  // Required reading counts once they opened a page or signed. One still waiting, unopened, was only asked of them.
  let unread = 0;
  if (user) {
    onFile.reading = (db.prepare(`SELECT COUNT(*) n FROM (SELECT doc_id FROM reading_assignments WHERE user_id = ? AND signed_at IS NOT NULL
      UNION SELECT r.doc_id FROM reading_views v JOIN reading_revisions r ON r.id = v.revision_id WHERE v.user_id = ?)`).get(user.id, user.id) as { n: number }).n;
    unread = (db.prepare('SELECT COUNT(*) n FROM reading_assignments WHERE user_id = ? AND signed_at IS NULL AND withdrawn_at IS NULL').get(user.id) as { n: number }).n;
  }
  for (const [table, e] of byTable) {
    const n = (db.prepare(`SELECT COUNT(*) n FROM ${q(table)} WHERE ${e.sql.join(' OR ')}`).get(...e.args) as { n: number }).n;
    if (!n) continue;
    if (table === 'records') onFile.records += n; else if (table === 'documents') onFile.documents += n; else if (!READING.has(table)) onFile.other += n;
    if (e.userCols.length && user) {
      const named = e.userCols.map((c) => `${q(c)} = ?`).join(' OR ');
      onOthers += (db.prepare(`SELECT COUNT(*) n FROM ${q(table)} WHERE (${named})${cols(table).includes('pilot_id') ? ' AND pilot_id IS NOT ?' : ''}`)
        .get(...e.userCols.map(() => user.id), ...(cols(table).includes('pilot_id') ? [pilot?.id ?? null] : [])) as { n: number }).n;
    }
  }
  const nothing = onFile.records + onFile.documents + onFile.reading + onFile.other === 0;
  const keepsName = onOthers > 0;

  const refuse = (why: string): RemovalCheck => ({ ...base, archived, archivedAt, onFile, mode: 'refused', availableOn: null, why, keepsName });
  if ((user?.erased_at ?? pilot?.erased_at) != null) return refuse('Already permanently deleted.');
  if (user?.id === actorId) return refuse('You cannot delete your own account.');
  if (user && user.status !== 'disabled') {
    const isAdmin = accessOf(db, user.id).roles.includes('admin');
    const admins = (db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND status = 'active'").get() as { n: number }).n;
    if (isAdmin && admins <= 1) return refuse('There must always be at least one active admin.');
  }

  if (nothing) return { ...base, archived, archivedAt, onFile, mode: 'delete', availableOn: null, keepsName,
    why: 'Nothing has been filed, sent or approved by or for them, so their account can be deleted for good now.'
      + (unread ? ` ${unread === 1 ? 'The memo or manual' : `The ${unread} memos or manuals`} waiting for them, never opened, ${unread === 1 ? 'goes' : 'go'} with it.` : '') };
  const what = describe(onFile);
  if (!archived) return { ...base, archived, archivedAt, onFile, mode: 'wait', availableOn: null, keepsName,
    why: `They have ${what} on file, which Transport Canada audits need. Archive them first: permanent delete opens ${keepMonths / 12 === Math.floor(keepMonths / 12) ? `${keepMonths / 12} years` : `${keepMonths} months`} after that.` };
  const opens = addMonths(archivedAt!, keepMonths);
  // Both in UTC: the keeping period is counted from the archive timestamp's (UTC) day.
  if (opens > nowIso().slice(0, 10)) return { ...base, archived, archivedAt, onFile, mode: 'wait', availableOn: opens, keepsName,
    why: `They have ${what} on file, which Transport Canada audits need kept. Permanent delete opens on ${fmt(opens)}.` };
  return { ...base, archived, archivedAt, onFile, mode: 'erase', availableOn: null, keepsName,
    why: `The keeping period has passed. Their sign-in, personal details and stored files are deleted for good. ${pilot ? `Their ${what} stay as "Former pilot ${pilot.id}" for the records trail.` : 'Their access is removed.'}${keepsName ? ' Their name stays on the records they entered, signed or approved for others.' : ''}` };
}

function describe(o: RemovalCheck['onFile']) {
  const parts = [
    o.records ? `${o.records} training ${o.records === 1 ? 'record' : 'records'}` : '',
    o.documents ? `${o.documents} ${o.documents === 1 ? 'document' : 'documents'}` : '',
    o.reading ? `${o.reading} ${o.reading === 1 ? 'memo or manual' : 'memos or manuals'} they opened or signed` : '',
  ].filter(Boolean);
  if (o.other && !parts.length) parts.push('entries');
  else if (o.other) parts.push('other entries');
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
}

/** Deletes for good a person with nothing on file. In the caller's transaction. */
export function deleteNow(db: DB, c: RemovalCheck) {
  const del = (target: 'users' | 'pilots', id: number | null) => {
    if (id == null) return;
    for (const tc of GOES_WITH[target]) {
      const [t, col] = tc.split('.');
      if (t === 'pilots') continue; // the binder itself goes below
      if (t === 'notifications') db.prepare(`DELETE FROM push_sent WHERE notification_id IN (SELECT id FROM notifications WHERE user_id = ?)`).run(id);
      if (exists(db, t)) db.prepare(`DELETE FROM ${q(t)} WHERE ${q(col)} = ?`).run(id);
    }
    for (const tc of UNLINK[target]) { const [t, col] = tc.split('.'); if (exists(db, t)) db.prepare(`UPDATE ${q(t)} SET ${q(col)} = NULL${t === 'lms_people' ? ', matched_by = NULL' : ''} WHERE ${q(col)} = ?`).run(id); }
  };
  del('pilots', c.pilotId);
  // Reading asked of them and never opened. The database refuses if any was signed.
  if (c.userId != null) db.prepare('DELETE FROM reading_assignments WHERE user_id = ?').run(c.userId);
  del('users', c.userId);
  if (c.pilotId != null) db.prepare('DELETE FROM pilots WHERE id = ?').run(c.pilotId);
  if (c.userId != null) db.prepare('DELETE FROM users WHERE id = ?').run(c.userId);
}
const exists = (db: DB, t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);

/** After the keeping period: removes the sign-in, personal details and stored files, keeps the records under a stand-in
 *  name. The database part runs in the caller's transaction; the files go afterwards (removeErasedFiles). */
export function eraseNow(db: DB, key: Buffer, c: RemovalCheck) {
  const at = nowIso();
  const stand = c.pilotId != null ? `Former pilot ${c.pilotId}` : `Former staff ${c.userId}`;
  if (c.userId != null) {
    for (const tc of GOES_WITH.users) {
      const [t, col] = tc.split('.');
      if (t === 'pilots') continue;
      if (t === 'notifications') db.prepare('DELETE FROM push_sent WHERE notification_id IN (SELECT id FROM notifications WHERE user_id = ?)').run(c.userId);
      if (exists(db, t)) db.prepare(`DELETE FROM ${q(t)} WHERE ${q(col)} = ?`).run(c.userId);
    }
    db.prepare(`UPDATE users SET email = ?, name = CASE WHEN ? THEN name ELSE ? END, status = 'disabled', password_hash = NULL, entra_oid = NULL,
        totp_secret_enc = NULL, totp_enabled = 0, totp_last_step = NULL, failed_attempts = 0, access_expires_at = NULL,
        invite_token_hash = NULL, invite_expires_at = NULL, reset_token_hash = NULL, reset_expires_at = NULL, erased_at = ? WHERE id = ?`)
      .run(`deleted-${c.userId}@deleted.invalid`, c.keepsName ? 1 : 0, stand, at, c.userId);
  }
  if (c.pilotId != null) {
    const blank = encryptText(key, '');
    db.prepare('UPDATE profile_changes SET new_value_enc = ? WHERE pilot_id = ?').run(blank, c.pilotId);
    db.prepare('DELETE FROM pilot_tags WHERE pilot_id = ?').run(c.pilotId);
    for (const tc of UNLINK.pilots) { const [t, col] = tc.split('.'); if (exists(db, t)) db.prepare(`UPDATE ${q(t)} SET ${q(col)} = NULL${t === 'lms_people' ? ', matched_by = NULL' : ''} WHERE ${q(col)} = ?`).run(c.pilotId); }
    const docs = (db.prepare('SELECT id FROM documents WHERE pilot_id = ?').all(c.pilotId) as { id: number }[]).map((d) => d.id);
    for (const id of docs) {
      db.prepare('INSERT OR IGNORE INTO erased_documents (document_id, erased_at) VALUES (?, ?)').run(id, at);
      if (exists(db, 'document_words')) db.prepare('DELETE FROM document_words WHERE document_id = ?').run(id);
      if (exists(db, 'document_text')) db.prepare('DELETE FROM document_text WHERE document_id = ?').run(id);
    }
    // The file name often carries the person's name; the folder is renamed when the files are gone.
    db.prepare("UPDATE documents SET filename = 'deleted', remote_url = NULL WHERE pilot_id = ?").run(c.pilotId);
    db.prepare('UPDATE pilots SET name = ?, profile_enc = NULL, erased_at = ? WHERE id = ?').run(stand, at, c.pilotId);
  }
}

/** Removes the files of erased documents from the store, the server copy and staging. Safe to run again: the nightly
 *  storage check retries any that failed (lib/reconcile.ts). When a pilot's files are all gone their folder goes too,
 *  unless something was dropped into it by hand. */
export async function removeErasedFiles(db: DB, docs: Documents, pilotId?: number): Promise<{ removed: number; failed: number }> {
  const rows = db.prepare(`SELECT d.id, d.state, d.store, d.storage_ref, d.pilot_id FROM erased_documents e JOIN documents d ON d.id = e.document_id
    WHERE e.files_removed_at IS NULL ${pilotId != null ? 'AND d.pilot_id = ?' : ''}`).all(...(pilotId != null ? [pilotId] : [])) as (Pick<DocRow, 'id' | 'state' | 'store' | 'storage_ref'> & { pilot_id: number })[];
  let removed = 0, failed = 0;
  for (const d of rows) {
    try {
      await docs.removeFiles(d);
      db.prepare("UPDATE documents SET storage_ref = '', remote_path = NULL WHERE id = ?").run(d.id);
      db.prepare('UPDATE erased_documents SET files_removed_at = ? WHERE document_id = ?').run(nowIso(), d.id);
      removed++;
    } catch { failed++; }
  }
  const pilots = db.prepare(`SELECT id, folder FROM pilots WHERE erased_at IS NOT NULL AND folder <> 'Deleted_' || id ${pilotId != null ? 'AND id = ?' : ''}`)
    .all(...(pilotId != null ? [pilotId] : [])) as { id: number; folder: string }[];
  for (const p of pilots) {
    const pid = p.id;
    if (db.prepare('SELECT 1 FROM erased_documents e JOIN documents d ON d.id = e.document_id WHERE d.pilot_id = ? AND e.files_removed_at IS NULL').get(pid)) continue;
    try {
      const folder = safeName(p.folder);
      const left = [...(await docs.store.list()).values()].some((i) => i.path.startsWith(`${folder}/`) || i.path.startsWith(`_Offboarded/${folder}/`));
      if (!left) { await docs.store.removePath(['_Offboarded', folder]); await docs.store.removePath([folder]); }
      if (!left) db.prepare('UPDATE pilots SET folder = ? WHERE id = ?').run(`Deleted_${pid}`, pid);
    } catch { /* tried again with the next storage check */ }
  }
  return { removed, failed };
}
