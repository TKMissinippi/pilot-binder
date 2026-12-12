// Keep in step: what the binder and AeroStudies both hold, entered once.
//
//   Accounts   An active pilot with no AeroStudies account gets one (looked up by e-mail first, so an account that is
//              already there is linked, never made twice). An offboarded pilot's account is suspended, and the
//              suspension is taken off if they are reinstated (only one the binder put on). A changed sign-in e-mail
//              or name can be put on their account too, but only when an admin ticks it: the e-mail is how they sign
//              in to AeroStudies. Nobody is ever archived or deleted in AeroStudies.
//   Documents  Licences, medicals and passports (items of those kinds, each linked by an admin to one of AeroStudies'
//              document types): the issue and expiry dates of the pilot's approved record are put on their document
//              in AeroStudies. The file stays in the binder: AeroStudies' API takes none.
//
// What wins: the binder, which has the approval and the audit trail. A document in AeroStudies with a later issue date
// than the binder's (or one the binder does not have) is never copied over the binder: it goes into the approval queue,
// marked from AeroStudies, once. Approved, it becomes the binder's record and is what AeroStudies is kept to. Sent
// back, the binder's own dates are put on AeroStudies' document. Any other difference is the binder's dates put on it.
//
// Nothing is written to AeroStudies without a preview (preview()): an admin ticks the changes and presses Apply
// (apply()), and each change is worked out again at that moment from what AeroStudies shows then. With "Keep in step
// by itself" on, the changes the preview ticks by itself are made at most every 15 minutes, 25 at a time.
import type { DB } from '../../db/db.js';
import { nowIso } from '../../db/db.js';
import { audit } from '../../security/audit.js';
import { createRecord, previewExpiry, RecordError } from '../../lib/records.js';
import { getProfile, type PilotRow } from '../../lib/pilots.js';
import { fmt } from '../../rules/dates.js';
import { AeroError, type AeroDocType, type AeroDocument, type AeroTokens } from './adapter.js';
import { accessFor, currentConnection, SYSTEM, type AeroDeps, type ConnectionRow } from './sync.js';

/** The kinds of item whose dates are kept in step (item_kinds.key). */
export const DOC_KINDS = ['licence', 'medical', 'identity'];
export const AUTO_EVERY_MIN = 15;
export const AUTO_MAX = 25;

export type ChangeKind = 'create' | 'suspend' | 'unsuspend' | 'email' | 'name' | 'doc_add' | 'doc_update' | 'doc_in';
export interface Change {
  id: string;                 // kind:pilot[:item], the same from one preview to the next
  kind: ChangeKind;
  pilotId: number; pilot: string;
  itemId?: number; item?: string;
  what: string;               // in plain words
  from?: string | null;       // what AeroStudies (or the binder, for doc_in) has now
  to?: string | null;         // what it will be
  ticked: boolean;            // ticked in the preview, and made by itself when Keep in step by itself is on
  why?: string;
  /** For apply(): never shown. */
  p: { lmsUserId?: string; email?: string; firstName?: string; lastName?: string; documentId?: string; assignmentId?: string; issued?: string | null; expires?: string | null; recordId?: number };
}
export interface StepItem { id: number; name: string; kind: string; documentId: string | null; documentName: string | null; suggested: AeroDocType | null }
export interface Preview { changes: Change[]; notes: { pilotId?: number; pilot?: string; text: string }[]; docTypes: AeroDocType[]; items: StepItem[]; checkedAt: string }
export interface Applied { id: string; ok: boolean; text: string }

type Run = <T>(f: (t: AeroTokens) => Promise<T>) => Promise<T>;

/** Calls AeroStudies with the connection's access, once more with fresh access if it went stale. */
function runner(d: AeroDeps, c: ConnectionRow): Run {
  let t: AeroTokens | null = null;
  return async (f) => {
    t ??= await accessFor(d, c);
    try { return await f(t); } catch (e) {
      if (!(e instanceof AeroError && e.expired)) throw e;
      t = await accessFor(d, c, t);
      return f(t);
    }
  };
}

const norm = (s: string | null | undefined) => (s ?? '').normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
/** "Avery J. Matched" → first "Avery J.", last "Matched". */
export function splitName(name: string): { firstName: string; lastName: string } | null {
  const w = name.trim().split(/\s+/).filter(Boolean);
  if (w.length < 2) return null;
  return { firstName: w.slice(0, -1).join(' '), lastName: w[w.length - 1] };
}
const dates = (issued: string | null | undefined, expires: string | null | undefined) =>
  [issued ? `issued ${fmt(issued)}` : 'no issue date', expires ? `expires ${fmt(expires)}` : 'no expiry'].join(', ');

/** Words in common between an item's name and a document type's ("Medical Certificate Cat 1" and "Medical Certificate -
 *  Class 1"), for suggesting a link. Only a suggestion: nothing is linked until an admin chooses. */
export function suggestType(itemName: string, types: AeroDocType[]): AeroDocType | null {
  const words = (s: string) => new Set(norm(s).replace(/\b(cat|category)\b/g, 'class').split(' ').filter((w) => w && !['of', 'the', 'a', 'and', 'or'].includes(w)));
  const mine = words(itemName);
  let best: { t: AeroDocType; score: number } | null = null;
  for (const t of types) {
    const theirs = words(t.name);
    const both = [...mine].filter((w) => theirs.has(w)).length;
    const score = both / new Set([...mine, ...theirs]).size;
    if (score >= 0.5 && (!best || score > best.score)) best = { t, score };
  }
  return best?.t ?? null;
}

interface PilotInfo { id: number; name: string; status: string; archived: boolean; login: string | null; email: string | null }
function pilotsOf(db: DB, key: Buffer): PilotInfo[] {
  const rows = db.prepare('SELECT p.*, u.email AS login FROM pilots p LEFT JOIN users u ON u.id = p.user_id WHERE p.erased_at IS NULL ORDER BY p.name').all() as (PilotRow & { login: string | null; archived_at: string | null })[];
  return rows.map((r) => {
    const login = r.login?.trim() || null;
    return { id: r.id, name: r.name, status: r.status, archived: !!r.archived_at, login, email: login ?? (getProfile(key, r).email?.trim() || null) };
  });
}

interface Account { id: string; email: string | null; name: string | null; suspendedHere: boolean; createdHere: boolean }
/** The pilot's AeroStudies account: the one the binder made or linked, else the one matched on People (a match by hand
 *  first), else, for an offboarded pilot (whose match ended when they left), the only person with their e-mail. */
function accountOf(db: DB, cid: number, p: PilotInfo): Account | null {
  const own = db.prepare(`SELECT a.lms_user_id AS id, pp.email, pp.name, a.suspended_here, a.created_here FROM lms_accounts a
    LEFT JOIN lms_people pp ON pp.connection_id = a.connection_id AND pp.lms_user_id = a.lms_user_id WHERE a.connection_id = ? AND a.pilot_id = ?`).get(cid, p.id) as { id: string; email: string | null; name: string | null; suspended_here: number; created_here: number } | undefined;
  if (own) return { id: own.id, email: own.email, name: own.name, suspendedHere: !!own.suspended_here, createdHere: !!own.created_here };
  const matched = db.prepare("SELECT lms_user_id AS id, email, name FROM lms_people WHERE connection_id = ? AND pilot_id = ? ORDER BY matched_by = 'manual' DESC, lms_user_id").get(cid, p.id) as { id: string; email: string | null; name: string | null } | undefined;
  if (matched) return { ...matched, suspendedHere: false, createdHere: false };
  if (p.status === 'offboarded' && p.email) {
    const same = db.prepare('SELECT lms_user_id AS id, email, name FROM lms_people WHERE connection_id = ? AND email = ? AND pilot_id IS NULL').all(cid, p.email) as { id: string; email: string | null; name: string | null }[];
    if (same.length === 1) return { ...same[0], suspendedHere: false, createdHere: false };
  }
  return null;
}

/** Items whose dates are kept in step, with the AeroStudies document type each is linked to. */
function stepItems(db: DB, cid: number, types: AeroDocType[]): StepItem[] {
  const rows = db.prepare(`SELECT i.id, i.name, k.key AS kind, l.document_id, t.name AS document_name FROM training_items i JOIN item_kinds k ON k.id = i.kind_id
    LEFT JOIN lms_item_docs l ON l.connection_id = ? AND l.item_id = i.id LEFT JOIN lms_doc_types t ON t.connection_id = l.connection_id AND t.document_id = l.document_id
    WHERE i.active = 1 AND k.key IN (${DOC_KINDS.map(() => '?').join(',')}) ORDER BY k.sort, i.name`).all(cid, ...DOC_KINDS) as { id: number; name: string; kind: string; document_id: string | null; document_name: string | null }[];
  return rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, documentId: r.document_id, documentName: r.document_name, suggested: r.document_id ? null : suggestType(r.name, types) }));
}

export function rememberTypes(db: DB, cid: number, types: AeroDocType[]) {
  const now = nowIso();
  const up = db.prepare('INSERT INTO lms_doc_types (connection_id, document_id, name, seen_at) VALUES (?,?,?,?) ON CONFLICT(connection_id, document_id) DO UPDATE SET name = excluded.name, seen_at = excluded.seen_at');
  db.transaction(() => { for (const t of types) up.run(cid, t.id, t.name, now); })();
}

/** What would change, worked out from the binder and from what AeroStudies shows now. Nothing is written. */
export async function preview(d: AeroDeps, c: ConnectionRow, run: Run = runner(d, c)): Promise<Preview> {
  const { db, key } = d;
  const dir = d.adapter.directory;
  const changes: Change[] = [];
  const notes: Preview['notes'] = [];
  const pilots = pilotsOf(db, key);

  // ---- accounts ----
  const loginCount = new Map<string, number>();
  for (const p of pilots) if (p.status === 'active' && p.email) loginCount.set(p.email.toLowerCase(), (loginCount.get(p.email.toLowerCase()) ?? 0) + 1);
  const accounts = new Map<number, Account>();
  for (const p of pilots) {
    const a = accountOf(db, c.id, p);
    if (a) accounts.set(p.id, a);
    const base = { pilotId: p.id, pilot: p.name };
    if (p.status === 'active') {
      if (!a) {
        const names = splitName(p.name);
        if (!p.email) { notes.push({ ...base, text: 'No e-mail in PTR, so no AeroStudies account can be made. Add one on their profile.' }); continue; }
        if ((loginCount.get(p.email.toLowerCase()) ?? 0) > 1) { notes.push({ ...base, text: `Shares ${p.email} with another pilot, so no account is made. Give each pilot their own e-mail.` }); continue; }
        if (!names) { notes.push({ ...base, text: 'PTR has one name for them. AeroStudies needs a first and a last name.' }); continue; }
        changes.push({ id: `create:${p.id}`, kind: 'create', ...base, what: 'Create their AeroStudies account', to: `${p.name}, ${p.email}`, ticked: true,
          why: 'If AeroStudies already has someone with this e-mail, that account is linked instead.', p: { email: p.email, ...names } });
        continue;
      }
      if (a.suspendedHere) changes.push({ id: `unsuspend:${p.id}`, kind: 'unsuspend', ...base, what: 'Take the suspension off their AeroStudies account', why: 'Reinstated in PTR. PTR suspended it when they were offboarded.', ticked: true, p: { lmsUserId: a.id } });
      if (p.login && a.email && a.email.toLowerCase() !== p.login.toLowerCase()) {
        const taken = db.prepare('SELECT 1 FROM lms_people WHERE connection_id = ? AND email = ? AND lms_user_id <> ?').get(c.id, p.login, a.id);
        if (taken) notes.push({ ...base, text: `Signs in to PTR with ${p.login}, but someone else in AeroStudies already uses it.` });
        else changes.push({ id: `email:${p.id}`, kind: 'email', ...base, what: 'Change the e-mail on their AeroStudies account', from: a.email, to: p.login, ticked: false,
          why: 'They sign in to AeroStudies with it, so it changes how they sign in there.', p: { lmsUserId: a.id, email: p.login } });
      }
      const names = splitName(p.name);
      if (a.name && names && norm(a.name) !== norm(p.name)) changes.push({ id: `name:${p.id}`, kind: 'name', ...base, what: 'Change the name on their AeroStudies account', from: a.name, to: p.name, ticked: false, p: { lmsUserId: a.id, ...names } });
    } else if (a && !a.suspendedHere) {
      changes.push({ id: `suspend:${p.id}`, kind: 'suspend', ...base, what: 'Suspend their AeroStudies account', from: a.email ?? a.name, why: 'Offboarded in PTR. Suspended, not archived or deleted: it can be undone, and their training history stays.', ticked: true, p: { lmsUserId: a.id } });
    }
  }

  // ---- documents ----
  let types: AeroDocType[] = [];
  try { types = await run((t) => dir.listDocTypes(t)); rememberTypes(db, c.id, types); } catch (e) {
    if (e instanceof AeroError && e.expired) throw e;
    notes.push({ text: `AeroStudies' document types could not be read: ${(e as Error).message}` });
  }
  const items = stepItems(db, c.id, types);
  const linked = items.filter((i) => i.documentId && types.some((t) => t.id === i.documentId));
  for (const i of items.filter((i) => i.documentId && types.length && !types.some((t) => t.id === i.documentId))) notes.push({ text: `${i.name} is linked to a document type AeroStudies no longer lists. Choose it again.` });
  if (linked.length) {
    const record = db.prepare("SELECT id, completed_on, expires_on FROM records WHERE pilot_id = ? AND item_id = ? AND status = 'approved' ORDER BY COALESCE(completed_on, '') DESC, id DESC LIMIT 1");
    const brought = db.prepare(`SELECT x.record_id, r.status FROM lms_doc_in x JOIN records r ON r.id = x.record_id WHERE x.connection_id = ? AND x.assignment_id = ? AND COALESCE(x.issued, '') = COALESCE(?, '') AND COALESCE(x.expires, '') = COALESCE(?, '')`);
    const holds = db.prepare("SELECT 1 FROM records WHERE pilot_id = ? AND item_id = ? AND status IN ('approved','pending') LIMIT 1");
    for (const p of pilots.filter((p) => p.status === 'active')) {
      const a = accounts.get(p.id);
      const mine = linked.filter((i) => holds.get(p.id, i.id));
      if (!a) { if (mine.length) notes.push({ pilotId: p.id, pilot: p.name, text: `No AeroStudies account yet. Their ${mine.map((i) => i.name).join(', ')} will be sent once it is made.` }); continue; }
      let docs: AeroDocument[];
      try { docs = await run((t) => dir.listDocuments(t, a.id)); } catch (e) {
        if (e instanceof AeroError && e.expired) throw e;
        notes.push({ pilotId: p.id, pilot: p.name, text: `Their documents in AeroStudies could not be read: ${(e as Error).message}` });
        continue;
      }
      for (const i of linked) {
        const base = { pilotId: p.id, pilot: p.name, itemId: i.id, item: i.name };
        const ours = record.get(p.id, i.id) as { id: number; completed_on: string | null; expires_on: string | null } | undefined;
        const theirs = docs.filter((x) => x.documentId === i.documentId && x.active).sort((x, y) => (y.issued ?? '').localeCompare(x.issued ?? '') || (y.expires ?? '').localeCompare(x.expires ?? ''))[0];
        const p0 = { lmsUserId: a.id, documentId: i.documentId! };
        if (!ours && !theirs) continue;
        if (ours && !theirs) {
          changes.push({ id: `doc_add:${p.id}:${i.id}`, kind: 'doc_add', ...base, what: `Put their ${i.name} on AeroStudies`, to: dates(ours.completed_on, ours.expires_on), ticked: true, p: { ...p0, issued: ours.completed_on, expires: ours.expires_on, recordId: ours.id } });
          continue;
        }
        if (ours && theirs && (ours.completed_on ?? null) === theirs.issued && (ours.expires_on ?? null) === theirs.expires) continue;
        if (!theirs!.issued && !theirs!.expires) {
          if (ours) changes.push({ id: `doc_update:${p.id}:${i.id}`, kind: 'doc_update', ...base, what: `Put the dates of their ${i.name} on AeroStudies`, from: 'no dates', to: dates(ours.completed_on, ours.expires_on), ticked: true, p: { ...p0, assignmentId: theirs!.assignmentId, issued: ours.completed_on, expires: ours.expires_on, recordId: ours.id } });
          continue;
        }
        // Newer in AeroStudies: a later issue date than the binder's, or the binder has none.
        const newer = !ours || (!!theirs!.issued && (!ours.completed_on || theirs!.issued > ours.completed_on))
          || (!theirs!.issued && !ours.completed_on && !!theirs!.expires && (!ours.expires_on || theirs!.expires > ours.expires_on));
        const before = newer ? brought.get(c.id, theirs!.assignmentId, theirs!.issued, theirs!.expires) as { record_id: number; status: string } | undefined : undefined;
        if (newer && before?.status === 'pending') continue; // waiting in the approval queue already
        if (newer && !before) {
          let expiry: string | null = null, why = '';
          try { expiry = previewExpiry(db, key, { pilotId: p.id, itemId: i.id, completedOn: theirs!.issued, documentExpiry: theirs!.expires }).expiresOn; } catch (e) {
            if (!(e instanceof RecordError)) throw e;
            notes.push({ ...base, text: `AeroStudies shows ${i.name} ${dates(theirs!.issued, theirs!.expires)}, which PTR cannot take: ${e.message}` });
            continue;
          }
          if (expiry !== theirs!.expires) why = ` PTR works the expiry out by its own rule: ${expiry ? fmt(expiry) : 'none'}.`;
          changes.push({ id: `doc_in:${p.id}:${i.id}`, kind: 'doc_in', ...base, what: `Newer ${i.name} in AeroStudies: put it in PTR's approval queue`, from: ours ? `PTR: ${dates(ours.completed_on, ours.expires_on)}` : 'Not in PTR', to: `AeroStudies: ${dates(theirs!.issued, theirs!.expires)}`, ticked: true,
            why: `Nothing in the binder changes until someone approves it. It has no file: AeroStudies' API does not send one.${why}`, p: { ...p0, assignmentId: theirs!.assignmentId, issued: theirs!.issued, expires: theirs!.expires } });
          continue;
        }
        // The binder wins: its dates are put on AeroStudies' document (also when an approver sent AeroStudies' back).
        if (!ours) continue;
        changes.push({ id: `doc_update:${p.id}:${i.id}`, kind: 'doc_update', ...base, what: `Correct their ${i.name} in AeroStudies to match PTR`, from: dates(theirs!.issued, theirs!.expires), to: dates(ours.completed_on, ours.expires_on), ticked: true,
          why: before ? 'AeroStudies\' dates were sent back in the approval queue, so PTR\'s stand.' : 'PTR\'s approved record wins.', p: { ...p0, assignmentId: theirs!.assignmentId, issued: ours.completed_on, expires: ours.expires_on, recordId: ours.id } });
      }
    }
  }
  return { changes, notes, docTypes: types, items, checkedAt: nowIso() };
}

let applying: Promise<unknown> = Promise.resolve();

/** Makes the changes asked for (ids from the preview; 'ticked' for those the preview ticks by itself), each worked out
 *  again from what AeroStudies shows now. One apply at a time. Each change is in the audit log. */
export function apply(d: AeroDeps, c: ConnectionRow, ids: string[] | 'ticked', actor: { id: number; name?: string } | null, o: { max?: number } = {}): Promise<{ results: Applied[]; left: number }> {
  const go = applying.then(() => applyNow(d, c, ids, actor, o));
  applying = go.catch(() => null);
  return go;
}

async function applyNow(d: AeroDeps, c: ConnectionRow, ids: string[] | 'ticked', actor: { id: number; name?: string } | null, o: { max?: number }): Promise<{ results: Applied[]; left: number }> {
  const { db, key } = d;
  const dir = d.adapter.directory;
  const run = runner(d, c);
  const now = await preview(d, c, run);
  const wanted = ids === 'ticked' ? now.changes.filter((x) => x.ticked) : now.changes.filter((x) => ids.includes(x.id));
  const todo = wanted.slice(0, o.max ?? wanted.length);
  const results: Applied[] = [];
  if (ids !== 'ticked') for (const id of ids) if (!now.changes.some((x) => x.id === id)) results.push({ id, ok: true, text: 'Nothing to do any more: it is already the same in both.' });
  const log = (action: string, x: Change, detail: Record<string, unknown>) => audit(db, { actorId: actor?.id ?? null, actorLabel: actor ? actor.name ?? `user:${actor.id}` : SYSTEM, action, entity: 'pilot', entityId: x.pilotId, detail: { change: x.id, ...detail } });
  const remember = (pilotId: number, lmsUserId: string, set: { created?: boolean; suspended?: boolean }) => {
    db.prepare(`INSERT INTO lms_accounts (connection_id, pilot_id, lms_user_id, created_here, suspended_here, updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(connection_id, pilot_id) DO UPDATE SET lms_user_id = excluded.lms_user_id, created_here = MAX(created_here, excluded.created_here),
      suspended_here = ${set.suspended === undefined ? 'suspended_here' : 'excluded.suspended_here'}, updated_at = excluded.updated_at`)
      .run(c.id, pilotId, lmsUserId, set.created ? 1 : 0, set.suspended ? 1 : 0, nowIso());
  };
  /** AeroStudies took it only if it now shows those dates on the person's document. */
  const shows = async (x: Change): Promise<string> => {
    const docs = await run((t) => dir.listDocuments(t, x.p.lmsUserId!));
    const doc = docs.find((k) => k.active && k.documentId === x.p.documentId && k.issued === (x.p.issued ?? null) && k.expires === (x.p.expires ?? null)) ?? null;
    if (!doc) {
      const there = docs.filter((k) => k.documentId === x.p.documentId).map((k) => dates(k.issued, k.expires));
      throw new AeroError(`AeroStudies said yes, but does not show those dates (it shows: ${there.join('; ') || 'no such document'}). Look at Technical details on the Connection section.`, 400, false, true);
    }
    return doc.assignmentId;
  };
  for (const x of todo) {
    try {
      let text = '';
      if (x.kind === 'create') {
        const found = await run((t) => dir.findPerson(t, x.p.email!));
        const owner = found ? db.prepare('SELECT p.name FROM lms_people pp JOIN pilots p ON p.id = pp.pilot_id WHERE pp.connection_id = ? AND pp.lms_user_id = ? AND pp.pilot_id <> ?').get(c.id, found.id, x.pilotId) as { name: string } | undefined : undefined;
        if (owner) throw new AeroError(`AeroStudies already has ${x.p.email}, and it is matched to ${owner.name} on People. Nothing was made.`, 400, false, true);
        const id = found ? found.id : await run((t) => dir.createPerson(t, { email: x.p.email!, firstName: x.p.firstName!, lastName: x.p.lastName! }));
        db.transaction(() => {
          db.prepare(`INSERT INTO lms_people (connection_id, lms_user_id, email, name, seen_at, pilot_id, matched_by) VALUES (?,?,?,?,?,?, 'manual')
            ON CONFLICT(connection_id, lms_user_id) DO UPDATE SET pilot_id = excluded.pilot_id, matched_by = 'manual', email = COALESCE(email, excluded.email), name = COALESCE(name, excluded.name)`)
            .run(c.id, id, found?.email ?? x.p.email, found?.name ?? `${x.p.firstName} ${x.p.lastName}`, nowIso(), x.pilotId);
          remember(x.pilotId, id, { created: !found });
        })();
        log(found ? 'aerostudies.account_linked' : 'aerostudies.account_created', x, { lmsUserId: id });
        text = found ? `AeroStudies already had ${x.p.email}: linked to it, nothing new made.` : `Account made for ${x.p.email}.`;
      } else if (x.kind === 'suspend') {
        await run((t) => dir.suspendPerson(t, x.p.lmsUserId!, 'Offboarded in PTR'));
        remember(x.pilotId, x.p.lmsUserId!, { suspended: true });
        log('aerostudies.account_suspended', x, { lmsUserId: x.p.lmsUserId });
        text = 'Suspended in AeroStudies.';
      } else if (x.kind === 'unsuspend') {
        await run((t) => dir.updatePerson(t, x.p.lmsUserId!, { suspended: false }));
        remember(x.pilotId, x.p.lmsUserId!, { suspended: false });
        log('aerostudies.account_unsuspended', x, { lmsUserId: x.p.lmsUserId });
        text = 'Suspension taken off in AeroStudies.';
      } else if (x.kind === 'email' || x.kind === 'name') {
        await run((t) => dir.updatePerson(t, x.p.lmsUserId!, x.kind === 'email' ? { email: x.p.email } : { firstName: x.p.firstName, lastName: x.p.lastName }));
        if (x.kind === 'email') db.prepare("UPDATE lms_people SET email = ?, matched_by = CASE WHEN pilot_id IS NULL THEN matched_by ELSE 'manual' END WHERE connection_id = ? AND lms_user_id = ?").run(x.p.email, c.id, x.p.lmsUserId);
        else db.prepare('UPDATE lms_people SET name = ? WHERE connection_id = ? AND lms_user_id = ?').run(`${x.p.firstName} ${x.p.lastName}`, c.id, x.p.lmsUserId);
        log('aerostudies.account_changed', x, { lmsUserId: x.p.lmsUserId, field: x.kind });
        text = x.kind === 'email' ? `E-mail changed to ${x.p.email}.` : `Name changed to ${x.to}.`;
      } else if (x.kind === 'doc_add' || x.kind === 'doc_update') {
        const note = 'Kept in step from PTR. The document itself is in the pilot\'s binder.';
        if (x.kind === 'doc_add') await run((t) => dir.assignDocument(t, x.p.lmsUserId!, x.p.documentId!, { issued: x.p.issued ?? null, expires: x.p.expires ?? null, note }));
        else await run((t) => dir.updateDocument(t, x.p.lmsUserId!, x.p.documentId!, x.p.assignmentId!, { issued: x.p.issued ?? null, expires: x.p.expires ?? null, note }));
        const assignmentId = await shows(x);
        db.prepare(`INSERT INTO lms_doc_sent (connection_id, pilot_id, item_id, lms_user_id, assignment_id, record_id, issued, expires, sent_at) VALUES (?,?,?,?,?,?,?,?,?)
          ON CONFLICT(connection_id, pilot_id, item_id) DO UPDATE SET lms_user_id = excluded.lms_user_id, assignment_id = excluded.assignment_id, record_id = excluded.record_id, issued = excluded.issued, expires = excluded.expires, sent_at = excluded.sent_at`)
          .run(c.id, x.pilotId, x.itemId, x.p.lmsUserId, assignmentId, x.p.recordId ?? null, x.p.issued ?? null, x.p.expires ?? null, nowIso());
        log('aerostudies.document_sent', x, { itemId: x.itemId, recordId: x.p.recordId, issued: x.p.issued, expires: x.p.expires });
        text = `AeroStudies now shows ${x.item} ${dates(x.p.issued, x.p.expires)}.`;
      } else if (x.kind === 'doc_in') {
        // In the pilot's name, like an upload of their own, so any approver can approve it (as AeroStudies courses are).
        const own = db.prepare("SELECT u.id FROM pilots p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND u.status = 'active'").get(x.pilotId) as { id: number } | undefined;
        const rec = db.transaction(() => {
          const r = createRecord(db, key, { pilotId: x.pilotId, itemId: x.itemId!, completedOn: x.p.issued ?? null, documentExpiry: x.p.expires ?? null,
            note: `From AeroStudies Documents: ${dates(x.p.issued, x.p.expires)}. No file came with it (AeroStudies' API does not send one): check the original before approving.` }, own?.id ?? c.created_by);
          db.prepare("UPDATE records SET source = 'aerostudies' WHERE id = ?").run(r.id);
          db.prepare('INSERT INTO lms_doc_in (connection_id, assignment_id, issued, expires, pilot_id, item_id, record_id, created_at) VALUES (?,?,?,?,?,?,?,?)')
            .run(c.id, x.p.assignmentId, x.p.issued ?? null, x.p.expires ?? null, x.pilotId, x.itemId, r.id, nowIso());
          return r;
        })();
        log('aerostudies.document_in', x, { itemId: x.itemId, recordId: rec.id, issued: x.p.issued, expires: x.p.expires });
        text = `In the approval queue${rec.expiresOn ? `, would expire ${fmt(rec.expiresOn)}` : ''}.`;
      }
      results.push({ id: x.id, ok: true, text });
    } catch (e) {
      if (e instanceof AeroError && e.expired) throw e;
      if (!(e instanceof AeroError) && !(e instanceof RecordError)) throw e;
      results.push({ id: x.id, ok: false, text: e.message });
    }
  }
  return { results, left: wanted.length - todo.length };
}

/** With Keep in step by itself on: the changes the preview ticks by itself, at most every 15 minutes, 25 at a time.
 *  Called from the sync. What happened is kept on the connection for the page. */
export async function autoKeepInStep(d: AeroDeps): Promise<number> {
  const c = currentConnection(d.db);
  if (!c || c.status !== 'connected' || !c.keep_in_step) return 0;
  if (c.step_at && Date.parse(c.step_at) > Date.now() - AUTO_EVERY_MIN * 60_000) return 0;
  d.db.prepare('UPDATE lms_connections SET step_at = ? WHERE id = ?').run(nowIso(), c.id);
  const { results, left } = await apply(d, c, 'ticked', null, { max: AUTO_MAX });
  const bad = results.filter((r) => !r.ok);
  const note = !results.length ? null : `${results.length - bad.length} of ${results.length} change${results.length === 1 ? '' : 's'} made${left ? `, ${left} more at the next check` : ''}.${bad.length ? ` Not made: ${bad.slice(0, 3).map((r) => r.text).join(' ')}` : ''}`;
  d.db.prepare('UPDATE lms_connections SET step_note = COALESCE(?, step_note) WHERE id = ?').run(note?.slice(0, 1000) ?? null, c.id);
  if (results.length) audit(d.db, { actorLabel: SYSTEM, action: 'aerostudies.keep_in_step', entity: 'integration', entityId: c.id, detail: { made: results.length - bad.length, failed: bad.length, left } });
  return results.length - bad.length;
}
