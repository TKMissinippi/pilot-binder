// Required reading: documents and manuals people must open, read page by page and sign for (kind 'sign'), or keep in
// their Library to read any time (kind 'reference'). Design: /mnt/project-files/reviews/2026-12-12-required-reading.
//
// - Who must read a document is worked out from its audience (everyone, some roles, or some tags), so a new hire or a
//   pilot given a tag later gets it too, with their own due date (due_days after they get it). sync() keeps the
//   assignments in step; it runs before anything is listed and from the scheduler.
// - The PDF never leaves the server. Pages are drawn here as pictures (pageImage) and shown one at a time, with the
//   page covered whenever the app is not in front.
// - Every page someone looks at is logged with how long it stayed on screen (reading_views). Signing is refused until
//   every page of the revision has been seen. A signature, once given, is frozen by the database (migration 32).
// - A new revision asks everyone to sign again (resign), or, for a typo fix, keeps the signatures already given.
// - Overdue, on a document set to count as not current, makes the person not current like an expired item
//   (overdueBlockers, used by the binder status and crew currency).
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { today, parse, iso, daysBetween } from '../rules/dates.js';
import { encryptBuffer, decryptBuffer, sha256 } from '../security/crypto.js';
import { effectiveTags, loadTagGraph, pilotJobId } from './tags.js';
import { audienceDepartments, departmentRows, departmentsOf, jobDepartments } from './departments.js';
import type { Role } from '../security/permissions.js';

export type AudienceKind = 'everyone' | 'roles' | 'tags' | 'departments';
/** departments: for kind 'departments' (lib/departments.ts): everyone holding a job of one of them. */
export interface Audience { kind: AudienceKind; roles: Role[]; tags: number[]; departments?: number[] }
export interface DocRow {
  id: number; title: string; kind: 'sign' | 'reference'; audience: string; due_days: number; remind_before: string; remind_every: number | null;
  tell_chief: number; not_current: number; status: 'draft' | 'published' | 'archived'; created_by: number | null; created_at: string; updated_at: string;
  category: string | null;
}
export interface RevRow { id: number; doc_id: number; rev: string; note: string | null; file_sha256: string; pages: number; resign: number; published_by: number | null; published_at: string | null; created_at: string; memo: string | null }
export interface AssignmentRow {
  id: number; doc_id: number; user_id: number; revision_id: number; assigned_at: string; due_on: string; signed_at: string | null;
  statement: string | null; signature_sha256: string | null; withdrawn_at: string | null; reminded_at: string | null; overdue_told_at: string | null;
}

/** The library's kinds of document, for its tiles and filters. */
export const CATEGORIES = ['Manual', 'SOP', 'Bulletin', 'Memo', 'Policy', 'Other'] as const;

/** Uploads never put in a document (the PDF was chosen, then the form left), cleared after a day so they take no space. */
export function clearUnusedFiles(db: DB, olderThan = new Date(Date.now() - 86_400_000).toISOString()): number {
  return db.prepare('DELETE FROM reading_files WHERE created_at < ? AND sha256 NOT IN (SELECT file_sha256 FROM reading_revisions)').run(olderThan).changes;
}

/** Roles an audience can name. 'pilot' means the pilots: anyone holding the Pilot job (every position holds it), or
 *  anyone with an active binder on an install without that job. Medics, mechanics and other staff are reached by job. */
export const AUDIENCE_ROLES: Role[] = ['pilot', 'training_captain', 'chief_pilot', 'admin'];
export const MAX_READING_BYTES = 40 * 1024 * 1024;
/** A page seen for less than this many seconds on average is flagged "Quick read" to the office. */
export const QUICK_SECONDS_PER_PAGE = 5;

export const parseAudience = (s: string): Audience => {
  const a = JSON.parse(s) as Partial<Audience>;
  return { kind: a.kind ?? 'everyone', roles: a.roles ?? [], tags: a.tags ?? [], departments: a.departments ?? [] };
};
export const addDays = (d: string, n: number) => { const t = parse(d); t.setUTCDate(t.getUTCDate() + n); return iso(t); };

/** The statement a person signs. Kept word for word with the signature. */
export const statementFor = (name: string, title: string, rev: string) =>
  `I, ${name}, have read and understood ${title} (${rev}) and will follow it.`;

// ---------- files ----------

export function saveFile(db: DB, key: Buffer, o: { pdf: Buffer; pages: number; filename: string; by: number }): string {
  const sha = sha256(o.pdf);
  db.prepare('INSERT OR IGNORE INTO reading_files (sha256, data_enc, size, pages, filename, created_by, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(sha, encryptBuffer(key, o.pdf).toString('base64'), o.pdf.length, o.pages, o.filename.slice(0, 200), o.by, nowIso());
  return sha;
}
export function loadFile(db: DB, key: Buffer, sha: string): Buffer {
  const r = db.prepare('SELECT data_enc FROM reading_files WHERE sha256 = ?').get(sha) as { data_enc: string } | undefined;
  if (!r) throw Object.assign(new Error('The document file is missing.'), { statusCode: 404 });
  const pdf = decryptBuffer(key, Buffer.from(r.data_enc, 'base64'));
  if (sha256(pdf) !== sha) throw new Error('The document file failed its integrity check.');
  return pdf;
}

// ---------- who must read what ----------

interface Person { id: number; name: string; email: string; status: string; pilotId: number | null; roles: Set<Role>; tags: Set<number>; departments: Set<number> }

/** Everyone who could be asked to read something: active, invited or locked accounts (not turned off), auditors left
 *  out. A binder that is archived does not count as a pilot. Worked out fresh each time it is called, from a handful
 *  of lookups however many people there are. `only`: just this person. */
export function people(db: DB, only?: number): Person[] {
  const one = only === undefined ? [] : [only];
  const rows = db.prepare(`SELECT u.id, u.name, u.email, u.status, u.role, p.id AS pilot_id, p.status AS pilot_status
    FROM users u LEFT JOIN pilots p ON p.user_id = u.id WHERE u.status <> 'disabled' AND u.erased_at IS NULL${one.length ? ' AND u.id = ?' : ''} ORDER BY u.name`).all(...one) as { id: number; name: string; email: string; status: string; role: Role; pilot_id: number | null; pilot_status: string | null }[];
  if (!rows.length) return [];
  // The roles of security/access.ts accessOf: users.role and user_roles together (test/readingLookups.test.ts compares).
  const extra = gather(db.prepare(`SELECT user_id AS k, role AS v FROM user_roles${one.length ? ' WHERE user_id = ?' : ''}`).all(...one) as { k: number; v: Role }[]);
  const direct = gather(db.prepare(`SELECT pilot_id AS k, tag_id AS v FROM pilot_tags${one.length ? ' WHERE pilot_id IN (SELECT id FROM pilots WHERE user_id = ?)' : ''}`).all(...one) as { k: number; v: number }[]);
  const g = loadTagGraph(db);
  const pilotJob = pilotJobId(g);
  const byJob = jobDepartments(db);
  const out: Person[] = [];
  for (const r of rows) {
    const roles = new Set<Role>([r.role, ...(extra.get(r.id) ?? [])]);
    const pilotId = r.pilot_id != null && r.pilot_status === 'active' ? r.pilot_id : null;
    const tags = pilotId != null ? effectiveTags(g, direct.get(pilotId) ?? []) : new Set<number>();
    // A binder alone no longer makes someone a pilot here: a mechanic has one too.
    const flies = pilotId != null && (pilotJob == null || tags.has(pilotJob));
    if (flies) roles.add('pilot'); else roles.delete('pilot');
    if (roles.has('auditor') || (roles.size === 0 && pilotId == null)) continue;
    out.push({ id: r.id, name: r.name, email: r.email, status: r.status, pilotId, roles, tags, departments: departmentsOf(byJob, tags) });
  }
  return out;
}
const personOf = (db: DB, userId: number): Person | undefined => people(db, userId)[0];

/** Rows of (key, value) as key -> its values, in the order read. */
function gather<V>(rows: { k: number; v: V }[]): Map<number, V[]> {
  const out = new Map<number, V[]>();
  for (const r of rows) (out.get(r.k) ?? out.set(r.k, []).get(r.k)!).push(r.v);
  return out;
}

export function inAudience(p: Person, a: Audience): boolean {
  if (a.kind === 'everyone') return true;
  if (a.kind === 'roles') return a.roles.some((r) => p.roles.has(r));
  if (a.kind === 'departments') return (a.departments ?? []).some((d) => p.departments.has(d));
  return a.tags.some((t) => p.tags.has(t));
}

export const currentRevision = (db: DB, docId: number) =>
  db.prepare('SELECT * FROM reading_revisions WHERE doc_id = ? AND published_at IS NOT NULL ORDER BY id DESC LIMIT 1').get(docId) as RevRow | undefined;
/** currentRevision for every document at once, by document. */
export const currentRevisions = (db: DB) => new Map((db.prepare('SELECT * FROM reading_revisions WHERE id IN (SELECT MAX(id) FROM reading_revisions WHERE published_at IS NOT NULL GROUP BY doc_id)').all() as RevRow[]).map((r) => [r.doc_id, r]));
/** The oldest revision a signature still counts for: the newest one published with "sign again", or the first. */
function requiredRevisionId(revs: { id: number; resign: number }[]): number | null {
  if (!revs.length) return null;
  let req = revs[0].id;
  for (const r of revs) if (r.resign) req = r.id;
  return req;
}

/** Brings assignments in step with each published document's audience. New people get the current revision, due
 *  due_days from today; people who left the audience have their open assignment withdrawn (and given back if they
 *  return). Returns who was newly asked, per document, so the caller can tell them. All of it is saved, or none. */
export const sync = (db: DB, onDate = today()): { docId: number; userIds: number[] }[] => db.transaction(() => syncAll(db, onDate)).immediate();

function syncAll(db: DB, onDate: string): { docId: number; userIds: number[] }[] {
  const docs = db.prepare("SELECT * FROM reading_docs WHERE status = 'published' AND kind = 'sign'").all() as DocRow[];
  const at = nowIso();
  const out: { docId: number; userIds: number[] }[] = [];
  const everyone = docs.length ? people(db) : [];
  // Archived documents: nothing is asked any more.
  db.prepare(`UPDATE reading_assignments SET withdrawn_at = ? WHERE signed_at IS NULL AND withdrawn_at IS NULL
    AND doc_id IN (SELECT id FROM reading_docs WHERE status <> 'published' OR kind <> 'sign')`).run(at);
  if (!docs.length) return out;
  const revsOf = gather((db.prepare('SELECT id, doc_id, resign FROM reading_revisions WHERE published_at IS NOT NULL ORDER BY id').all() as { id: number; doc_id: number; resign: number }[]).map((r) => ({ k: r.doc_id, v: r })));
  type Asked = Pick<AssignmentRow, 'id' | 'doc_id' | 'user_id' | 'revision_id' | 'due_on' | 'signed_at' | 'withdrawn_at'>;
  const askedOf = gather((db.prepare(`SELECT id, doc_id, user_id, revision_id, due_on, signed_at, withdrawn_at FROM reading_assignments
    WHERE doc_id IN (SELECT id FROM reading_docs WHERE status = 'published' AND kind = 'sign') ORDER BY id`).all() as Asked[]).map((a) => ({ k: a.doc_id, v: a })));
  for (const d of docs) {
    const revs = revsOf.get(d.id) ?? [];
    const cur = revs.at(-1);
    const req = requiredRevisionId(revs);
    if (!cur || req == null) continue;
    const aud = parseAudience(d.audience);
    const mine = askedOf.get(d.id) ?? [];
    const byUser = gather(mine.map((a) => ({ k: a.user_id, v: a })));
    const newly: number[] = [];
    const wanted = new Set(everyone.filter((p) => inAudience(p, aud)).map((p) => p.id));
    for (const uid of wanted) {
      const list = byUser.get(uid) ?? [];
      if (list.some((a) => a.signed_at && a.revision_id >= req)) continue;              // signed a revision that still counts
      const open = list.find((a) => !a.signed_at);
      if (open) {
        // Still asked: brought up to the current revision (pages seen of the old one do not count), given back if withdrawn.
        if (open.revision_id !== cur.id || open.withdrawn_at) {
          const due = open.withdrawn_at || open.revision_id < req ? addDays(onDate, d.due_days) : open.due_on;
          db.prepare('UPDATE reading_assignments SET revision_id = ?, withdrawn_at = NULL, due_on = ?, assigned_at = CASE WHEN ? THEN ? ELSE assigned_at END, reminded_at = NULL, overdue_told_at = NULL WHERE id = ?')
            .run(cur.id, due, open.withdrawn_at || open.revision_id < req ? 1 : 0, at, open.id);
          if (open.withdrawn_at || open.revision_id < req) newly.push(uid);
        }
        continue;
      }
      db.prepare('INSERT INTO reading_assignments (doc_id, user_id, revision_id, assigned_at, due_on) VALUES (?,?,?,?,?)').run(d.id, uid, cur.id, at, addDays(onDate, d.due_days));
      newly.push(uid);
    }
    for (const a of mine) if (!a.signed_at && !a.withdrawn_at && !wanted.has(a.user_id)) db.prepare('UPDATE reading_assignments SET withdrawn_at = ? WHERE id = ?').run(at, a.id);
    if (newly.length) out.push({ docId: d.id, userIds: newly });
  }
  return out;
}

// ---------- reading progress ----------

/** Pages of a revision this person has seen (a view of at least one second), and the time spent on them. */
export function progressOf(db: DB, userId: number, revisionId: number) {
  const rows = db.prepare('SELECT page, SUM(seconds) AS s, MIN(at) AS first, MAX(at) AS last FROM reading_views WHERE user_id = ? AND revision_id = ? GROUP BY page').all(userId, revisionId) as { page: number; s: number; first: string; last: string }[];
  const seen = rows.filter((r) => r.s >= 1).map((r) => r.page).sort((a, b) => a - b);
  return { seen, seconds: rows.reduce((t, r) => t + (r.s ?? 0), 0), firstOpened: rows.length ? rows.map((r) => r.first).sort()[0] : null, lastAt: rows.length ? rows.map((r) => r.last).sort().at(-1)! : null };
}

export interface Read { pages: number; seconds: number; firstOpened: string | null }
const UNREAD: Read = { pages: 0, seconds: 0, firstOpened: null };
/** progressOf for many people and revisions in one lookup: how many pages were seen, the time, and when it was first
 *  opened. For the assignments picked by `where` (a condition on reading_assignments). */
export function progressWhere(db: DB, where: string, ...params: unknown[]): (userId: number, revisionId: number) => Read {
  const rows = db.prepare(`SELECT user_id, revision_id, SUM(s >= 1) AS pages, SUM(s) AS seconds, MIN(first) AS first FROM (
      SELECT v.user_id, v.revision_id, v.page, SUM(v.seconds) AS s, MIN(v.at) AS first
      FROM (SELECT DISTINCT user_id, revision_id FROM reading_assignments WHERE ${where}) a
      CROSS JOIN reading_views v ON v.user_id = a.user_id AND v.revision_id = a.revision_id GROUP BY v.user_id, v.revision_id, v.page
    ) GROUP BY user_id, revision_id`).all(...params) as { user_id: number; revision_id: number; pages: number; seconds: number; first: string }[];
  const m = new Map(rows.map((r) => [`${r.user_id}:${r.revision_id}`, { pages: r.pages, seconds: r.seconds, firstOpened: r.first }]));
  return (u, r) => m.get(`${u}:${r}`) ?? UNREAD;
}

/** The pages really sent to each person, and when. The reader says how long a page was on screen, and that is what a
 *  signature rests on, so it is checked here: a page this person was never sent can't be counted, and nobody gets more
 *  reading time than has passed since the page was sent or since the last time counted for them (one page is read at a
 *  time). Kept in memory only: after a restart the reader is asked to fetch the page again, and does by itself. */
export class PagesSent {
  private sent_ = new Map<string, number>();
  private counted = new Map<number, number>();
  constructor(private max = 20_000) {}
  sent(userId: number, revisionId: number, page: number) {
    const k = `${userId}:${revisionId}:${page}`;
    const at = this.sent_.get(k) ?? Date.now(); // fetched ahead, then shown: the first time counts
    this.sent_.delete(k); this.sent_.set(k, at);
    if (this.sent_.size > this.max) this.sent_.delete(this.sent_.keys().next().value!);
  }
  /** The seconds to record for a page said to have been on screen this long, or null if it was never sent. */
  seconds(userId: number, revisionId: number, page: number, said: number): number | null {
    const at = this.sent_.get(`${userId}:${revisionId}:${page}`);
    if (at === undefined) return null;
    const now = Date.now();
    const since = Math.max(at, this.counted.get(userId) ?? 0);
    this.counted.set(userId, now);
    return Math.max(0, Math.min(said, Math.round((now - since) / 1000)));
  }
}

export type PersonState = 'signed' | 'reading' | 'not_opened' | 'overdue' | 'withdrawn';
export function stateOf(a: Pick<AssignmentRow, 'signed_at' | 'withdrawn_at' | 'due_on'>, opened: boolean, onDate = today()): PersonState {
  if (a.signed_at) return 'signed';
  if (a.withdrawn_at) return 'withdrawn';
  if (a.due_on < onDate) return 'overdue';
  return opened ? 'reading' : 'not_opened';
}

/** For each pilot, the documents they are overdue on that count against being current. */
export function overdueBlockers(db: DB, pilotIds?: number[], onDate = today()): Map<number, { docId: number; title: string; dueOn: string }[]> {
  const rows = db.prepare(`SELECT p.id AS pilot_id, d.id AS doc_id, d.title, a.due_on FROM reading_assignments a
    JOIN reading_docs d ON d.id = a.doc_id JOIN pilots p ON p.user_id = a.user_id
    WHERE a.signed_at IS NULL AND a.withdrawn_at IS NULL AND a.due_on < ? AND d.status = 'published' AND d.kind = 'sign' AND d.not_current = 1`).all(onDate) as { pilot_id: number; doc_id: number; title: string; due_on: string }[];
  const want = pilotIds ? new Set(pilotIds) : null;
  const out = new Map<number, { docId: number; title: string; dueOn: string }[]>();
  for (const r of rows) {
    if (want && !want.has(r.pilot_id)) continue;
    (out.get(r.pilot_id) ?? out.set(r.pilot_id, []).get(r.pilot_id)!).push({ docId: r.doc_id, title: r.title, dueOn: r.due_on });
  }
  return out;
}

/** A binder's overall status, made Expired by overdue required reading that counts against being current. */
export const withReading = <S extends string>(overall: S, late: unknown[] | undefined): S | 'expired' => (late?.length ? 'expired' : overall);

// ---------- what one person sees ----------

/** The documents this person must read and sign, their Library of reference manuals, and what they signed. */
export function myReading(db: DB, userId: number, onDate = today()) {
  const me = personOf(db, userId);
  const current = currentRevisions(db);
  // The departments each document is for, by name, to label and filter the lists. None: it is for everyone, or for
  // roles or tags outside any department.
  const byJob = jobDepartments(db);
  const deptName = new Map(departmentRows(db).map((d) => [d.id, d.name]));
  const deptsFor = (audience: string) => audienceDepartments(byJob, parseAudience(audience)).map((id) => deptName.get(id)).filter((n): n is string => !!n).sort();
  const open = db.prepare(`SELECT a.*, d.title, d.category, r.rev, r.note, r.pages, r.published_at FROM reading_assignments a
    JOIN reading_docs d ON d.id = a.doc_id JOIN reading_revisions r ON r.id = a.revision_id
    WHERE a.user_id = ? AND a.signed_at IS NULL AND a.withdrawn_at IS NULL AND d.status = 'published' ORDER BY a.due_on, d.title`).all(userId) as (AssignmentRow & { title: string; category: string | null; rev: string; note: string | null; pages: number; published_at: string })[];
  const read = progressWhere(db, 'user_id = ? AND signed_at IS NULL AND withdrawn_at IS NULL', userId);
  const toSign = open.map((a) => {
    const p = read(userId, a.revision_id);
    return { docId: a.doc_id, revisionId: a.revision_id, title: a.title, category: a.category, rev: a.rev, note: a.note, pages: a.pages, dueOn: a.due_on, daysLeft: daysBetween(onDate, a.due_on), overdue: a.due_on < onDate, seen: p.pages };
  });
  const library = me ? (db.prepare("SELECT * FROM reading_docs WHERE status = 'published' AND kind = 'reference' ORDER BY title").all() as DocRow[])
    .filter((d) => inAudience(me, parseAudience(d.audience)))
    .map((d) => { const r = current.get(d.id); return r ? { docId: d.id, revisionId: r.id, title: d.title, rev: r.rev, pages: r.pages, publishedAt: r.published_at, category: d.category, departments: deptsFor(d.audience) } : null; })
    .filter((x): x is NonNullable<typeof x> => !!x) : [];
  const signed = (db.prepare(`SELECT a.doc_id, a.revision_id, a.signed_at, d.title, d.category, d.status, r.rev, r.pages FROM reading_assignments a
    JOIN reading_docs d ON d.id = a.doc_id JOIN reading_revisions r ON r.id = a.revision_id
    WHERE a.user_id = ? AND a.signed_at IS NOT NULL ORDER BY a.signed_at DESC`).all(userId) as { doc_id: number; revision_id: number; signed_at: string; title: string; category: string | null; status: string; rev: string; pages: number }[])
    .map((s) => ({ docId: s.doc_id, revisionId: s.revision_id, title: s.title, category: s.category, rev: s.rev, pages: s.pages, signedAt: s.signed_at, canOpen: s.status === 'published' }));
  // The memo board: every memo meant for this person (or once asked of them), current while published and past once
  // archived, newest first. Past memos stay readable here, unlike archived manuals, which are replaced, not history.
  const asked = new Set((db.prepare('SELECT DISTINCT doc_id FROM reading_assignments WHERE user_id = ?').all(userId) as { doc_id: number }[]).map((r) => r.doc_id));
  const signedDocs = new Set(signed.map((x) => x.docId));
  const memos = (db.prepare("SELECT * FROM reading_docs WHERE category = 'Memo' AND status IN ('published','archived')").all() as DocRow[])
    .filter((d) => asked.has(d.id) || (me && inAudience(me, parseAudience(d.audience))))
    .map((d) => {
      const r = current.get(d.id);
      if (!r) return null;
      const state: 'sign' | 'signed' | 'read' = toSign.some((x) => x.docId === d.id) && d.status === 'published' ? 'sign'
        : signedDocs.has(d.id) ? 'signed' : 'read';
      // A memo for signing that this person was never asked to sign (they joined after it was archived) is read only.
      return { docId: d.id, revisionId: r.id, title: d.title, rev: r.rev, pages: r.pages, publishedAt: r.published_at, current: d.status === 'published', state, departments: deptsFor(d.audience) };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? '') || b.docId - a.docId);
  return { toSign, library, signed, memos };
}

/** Whether a memo (published or archived) is on this person's memo board: meant for them, or once asked of them. */
export function onMemoBoard(db: DB, userId: number, doc: { id: number; category: string | null; status: string; audience: string }): boolean {
  if (doc.category !== 'Memo' || (doc.status !== 'published' && doc.status !== 'archived')) return false;
  if (db.prepare('SELECT 1 FROM reading_assignments WHERE user_id = ? AND doc_id = ? LIMIT 1').get(userId, doc.id)) return true;
  const me = personOf(db, userId);
  return !!me && inAudience(me, parseAudience(doc.audience));
}

/** Whether this person may open this revision's pages, and how: to read and sign it, to read it (reference, or a
 *  document they signed and that is still published), or not at all. Staff who manage reading preview anything. */
export function accessTo(db: DB, userId: number, revisionId: number, staff: boolean): 'sign' | 'read' | null {
  const r = db.prepare('SELECT r.*, d.status, d.kind, d.audience, d.category FROM reading_revisions r JOIN reading_docs d ON d.id = r.doc_id WHERE r.id = ?').get(revisionId) as (RevRow & { status: string; kind: string; audience: string; category: string | null }) | undefined;
  if (!r) return null;
  const open = db.prepare('SELECT id FROM reading_assignments WHERE user_id = ? AND revision_id = ? AND signed_at IS NULL AND withdrawn_at IS NULL').get(userId, revisionId);
  // Asked of them, and still for them: someone just taken off its tag, role or department can't open it, even before
  // sync() has withdrawn it.
  if (open && r.status === 'published' && r.kind === 'sign') { const me = personOf(db, userId); if (me && inAudience(me, parseAudience(r.audience))) return 'sign'; }
  if (staff) return 'read';
  // The memo board: a past (archived) memo's last revision stays readable by the people it was for.
  if (r.status === 'archived' && r.published_at && currentRevision(db, r.doc_id)?.id === revisionId
    && onMemoBoard(db, userId, { id: r.doc_id, category: r.category, status: r.status, audience: r.audience })) return 'read';
  if (r.status !== 'published' || !r.published_at) return null;
  const cur = currentRevision(db, r.doc_id);
  if (cur?.id !== revisionId) return null; // only the current revision is shown
  if (r.kind === 'reference') { const me = personOf(db, userId); return me && inAudience(me, parseAudience(r.audience)) ? 'read' : null; }
  // A signed document stays readable while it is published.
  return db.prepare('SELECT 1 FROM reading_assignments WHERE user_id = ? AND doc_id = ? AND signed_at IS NOT NULL').get(userId, r.doc_id) ? 'read' : null;
}

// ---------- pages ----------

/** One page of a PDF drawn as a greyscale PNG, at most `maxW` pixels wide. Runs in the PDF worker (offthread.ts). */
export async function readingPage(pdf: Buffer, n: number, maxW = 1400): Promise<{ png: Buffer; w: number; h: number; total: number }> {
  const { eachPdfPage } = await import('./doctext.js');
  const { shrink, grayPng } = await import('./png.js');
  let out: { png: Buffer; w: number; h: number } | null = null;
  const total = await eachPdfPage(pdf, async (p) => {
    const [im] = await p.images();
    if (im) { const s = shrink(im.gray, im.w, im.h, maxW); out = { png: grayPng(s.gray, s.w, s.h, 6), w: s.w, h: s.h }; }
    return false;
  }, { from: n, maxPages: n });
  if (!out) throw Object.assign(new Error('That page could not be drawn.'), { statusCode: 422 });
  return { ...(out as { png: Buffer; w: number; h: number }), total };
}

/** How many pages a PDF has, without reading them. */
export async function pageCount(pdf: Buffer): Promise<number> {
  const { PDFDocument } = await import('pdf-lib');
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false });
  return doc.getPageCount();
}

/** Pages drawn lately, kept so paging back and forth and several people reading at once do not draw them again. */
export class PageCache {
  private m = new Map<string, Buffer>();
  private bytes = 0;
  constructor(private max = 48 * 1024 * 1024) {}
  get(k: string) { const v = this.m.get(k); if (v) { this.m.delete(k); this.m.set(k, v); } return v; }
  set(k: string, v: Buffer) {
    if (this.m.has(k)) return;
    this.m.set(k, v); this.bytes += v.length;
    for (const [key, val] of this.m) { if (this.bytes <= this.max) break; this.m.delete(key); this.bytes -= val.length; }
  }
}

// ---------- reminders ----------

const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-CA', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** In-app notices (and emails, sent by the approval notices' flush) for people newly asked to read something,
 *  reminders before the due date and after it is missed, and the chief pilot told when someone goes overdue. Runs
 *  once a day from the scheduler and straight after publishing (newly asked only). */
interface NoticeOptions { onDate?: string; publicUrl?: string; newly?: { docId: number; userIds: number[] }[]; remind?: boolean }
export const readingNotices = (db: DB, o: NoticeOptions = {}): { sent: number } => db.transaction(() => sendNotices(db, o)).immediate();

function sendNotices(db: DB, o: NoticeOptions) {
  const onDate = o.onDate ?? today();
  const base = o.publicUrl?.replace(/\/$/, '');
  const ins = db.prepare(`INSERT OR IGNORE INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status, link) VALUES (?,?,?,?,?,?,?,?,?)`);
  const at = nowIso();
  let sent = 0;
  // The same link opens in either app: the phone app's Library tab, or the office app's My reading page.
  const tell = (u: { id: number; email: string; status: string }, key: string, subject: string, body: string, link = '/my-reading') => {
    if (u.status === 'disabled') return;
    sent += ins.run(u.id, u.email, 'app', subject, body, `notice|app|${key}|${u.id}`, at, 'delivered', link).changes;
    ins.run(u.id, u.email, 'email', subject, base ? `${body}\n\nOpen it: ${base}${link}` : body, `notice|email|${key}|${u.id}`, at, 'queued', link);
  };
  const userQ = db.prepare('SELECT id, email, status FROM users WHERE id = ?');
  for (const n of o.newly ?? []) {
    const a = db.prepare(`SELECT a.id, a.user_id, a.due_on, d.title, r.rev FROM reading_assignments a JOIN reading_docs d ON d.id = a.doc_id JOIN reading_revisions r ON r.id = a.revision_id
      WHERE a.doc_id = ? AND a.signed_at IS NULL AND a.withdrawn_at IS NULL`).all(n.docId) as { id: number; user_id: number; due_on: string; title: string; rev: string }[];
    const asked = new Set(n.userIds);
    for (const x of a.filter((y) => asked.has(y.user_id))) {
      const u = userQ.get(x.user_id) as any;
      if (u) tell(u, `reading:new:${x.id}:${x.due_on}`, `To read and sign: ${x.title}`, `Please read ${x.title} (${x.rev}) and sign that you have read it by ${fmtDay(x.due_on)}.\nOpen it from Required reading in the app.`);
    }
  }
  if (!o.remind) return { sent };
  const open = db.prepare(`SELECT a.id, a.doc_id, a.user_id, a.due_on, a.reminded_at, a.overdue_told_at, d.title, d.remind_before, d.remind_every, d.tell_chief, r.rev, u.name
    FROM reading_assignments a JOIN reading_docs d ON d.id = a.doc_id JOIN reading_revisions r ON r.id = a.revision_id JOIN users u ON u.id = a.user_id
    WHERE a.signed_at IS NULL AND a.withdrawn_at IS NULL AND d.status = 'published' AND d.kind = 'sign'`).all() as any[];
  const chiefs = db.prepare(`SELECT DISTINCT u.id, u.email, u.status FROM users u LEFT JOIN user_roles ur ON ur.user_id = u.id
    WHERE u.status = 'active' AND (u.role IN ('chief_pilot','admin') OR ur.role IN ('chief_pilot','admin'))`).all() as any[];
  for (const x of open) {
    const left = daysBetween(onDate, x.due_on);
    const u = userQ.get(x.user_id) as any;
    if (!u) continue;
    const before = JSON.parse(x.remind_before) as number[];
    let remind = false;
    if (left >= 0 && before.includes(left)) remind = true;
    if (left < 0 && x.remind_every && (-left) % x.remind_every === 0) remind = true;
    if (left === -1) remind = true; // the day after it was missed, always
    if (remind && (!x.reminded_at || today(new Date(x.reminded_at)) !== onDate)) {
      const when = left > 0 ? `by ${fmtDay(x.due_on)} (${left} day${left === 1 ? '' : 's'} left)` : left === 0 ? 'today' : `It was due ${fmtDay(x.due_on)}: ${-left} day${left === -1 ? '' : 's'} late`;
      tell(u, `reading:remind:${x.id}:${onDate}`, left < 0 ? `Overdue: ${x.title}` : `Reminder: ${x.title}`,
        `${left < 0 ? when + '.' : `Please read and sign ${x.title} (${x.rev}) ${when}.`}${left < 0 ? `\nPlease read and sign ${x.title} (${x.rev}) as soon as you can.` : ''}\nOpen it from Required reading in the app.`);
      db.prepare('UPDATE reading_assignments SET reminded_at = ? WHERE id = ?').run(at, x.id);
    }
    if (left < 0 && !x.overdue_told_at) {
      if (x.tell_chief) for (const c of chiefs) if (c.id !== x.user_id) {
        tell(c, `reading:overdue:${x.id}:${x.due_on}`, `Overdue: ${x.name}, ${x.title}`, `${x.name} has not signed ${x.title} (${x.rev}), due ${fmtDay(x.due_on)}.\nSee who is outstanding in Required reading.`, `/reading/${x.doc_id}`);
      }
      db.prepare('UPDATE reading_assignments SET overdue_told_at = ? WHERE id = ?').run(at, x.id);
    }
  }
  return { sent };
}
