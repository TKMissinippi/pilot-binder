// The AeroStudies pull: every few minutes (and on "Sync now") the server
//   1. refreshes its access if it is about to run out (an expired approval marks the connection "needs approval"),
//   2. mirrors the course list,
//   3. asks for courses started or finished since the last one it saw,
//   4. matches each person to a pilot by e-mail (or the match an admin made by hand), and
//   5. files each finished course in that pilot's binder: the certificate PDF in the item's section and a record whose
//      expiry the binder works out from the item's own rule. By default it waits in the approval queue, entered in
//      the pilot's name like an upload of their own; an admin can switch to filing them straight away as approved
//      (the certificate is the evidence, as with Cirro's LMS certificates).
// When AeroStudies calls back (System Callbacks: a course was finished), the sync runs at once (syncSoon), so the
// certificate is in the queue within seconds rather than at the next check.
// Anything that cannot be filed yet waits, with the reason, and is tried again on the next sync once the course is
// matched to a training item or the person to a pilot.
import type { DB } from '../../db/db.js';
import { nowIso } from '../../db/db.js';
import { encryptJson, decryptJson, sha256, randomToken } from '../../security/crypto.js';
import { audit } from '../../security/audit.js';
import type { Documents } from '../../lib/documents.js';
import { createRecord, decideRecord, previewExpiry, RecordError } from '../../lib/records.js';
import { getProfile, type PilotRow } from '../../lib/pilots.js';
import { safeName } from '../../storage/types.js';
import { today, fmt } from '../../rules/dates.js';
import { checkEnrolments, autoAssign } from './enrolments.js';
import { courseReminders } from './assignments.js';
import { autoKeepInStep } from './keepInStep.js';
import { itemsToFile, planFor, firstCourse, baseName, needFor } from './links.js';
import { applyCarriedAero } from '../../lib/moveBundle.js';
import { AeroError, describeShape, type AeroAdapter, type AeroClient, type AeroCompletion, type AeroPerson, type AeroTokens } from './adapter.js';

export interface AeroDeps { db: DB; key: Buffer; docs: Documents; adapter: AeroAdapter; publicUrl: string }

export interface ConnectionRow {
  id: number; status: 'registered' | 'connected' | 'needs_reauth' | 'disconnected'; client_enc: string | null; tokens_enc: string | null;
  state_hash: string | null; state_user: number | null; state_expires_at: string | null; auto_approve: number; created_by: number;
  created_at: string; connected_at: string | null; last_sync_at: string | null; last_sync_ok: number | null; last_error: string | null; cursor: string | null;
  last_event_at: string | null; last_event_shape: string | null; events_count: number;
  auto_assign?: number; tokens_json?: string | null; tokens_at?: string | null;
  keep_in_step?: number; step_at?: string | null; step_note?: string | null;
}

export class AeroSetupError extends Error { statusCode = 400; }

export const SYSTEM = 'system:aerostudies';
export const MAX_CERT_TRIES = 5;

/** Where AeroStudies sends the Registrar back after the approval (GET), and where its System Callbacks call (POST). */
export const CALLBACK_PATH = '/api/integrations/aerostudies/callback';
export const redirectUriFor = (publicUrl: string) => `${publicUrl.replace(/\/$/, '')}${CALLBACK_PATH}`;

/** The one live connection (there is at most one AeroStudies account per binder). */
export function currentConnection(db: DB): ConnectionRow | undefined {
  return db.prepare("SELECT * FROM lms_connections WHERE status <> 'disconnected' ORDER BY id DESC LIMIT 1").get() as ConnectionRow | undefined;
}

// ---------- setting up ----------

/** Step 2: the server registers itself with AeroStudies using the API Access ID from its own settings. */
export async function registerConnection(d: AeroDeps, actor: { id: number }, companyName: string) {
  const { db, key, adapter } = d;
  const existing = currentConnection(db);
  if (existing?.status === 'connected') throw new AeroSetupError('AeroStudies is already connected.');
  const client = await adapter.register({ companyName, applicationName: 'PTR', redirectUri: redirectUriFor(d.publicUrl) });
  if (existing) {
    db.prepare('UPDATE lms_connections SET client_enc = ? WHERE id = ?').run(encryptJson(key, client), existing.id);
    return existing.id;
  }
  // auto_approve 0: finished courses wait in the approval queue unless an admin switches that on.
  return Number(db.prepare("INSERT INTO lms_connections (status, client_enc, auto_approve, created_by, created_at) VALUES ('registered', ?, 0, ?, ?)")
    .run(encryptJson(key, client), actor.id, nowIso()).lastInsertRowid);
}

/** Step 3: the address where an AeroStudies Registrar approves the connection. The state is single-use, 15 minutes. */
export function startApproval(d: AeroDeps, actor: { id: number }) {
  const c = currentConnection(d.db);
  if (!c?.client_enc) throw new AeroSetupError('Register with AeroStudies first.');
  const state = randomToken(24);
  d.db.prepare('UPDATE lms_connections SET state_hash = ?, state_user = ?, state_expires_at = ? WHERE id = ?')
    .run(sha256(state), actor.id, new Date(Date.now() + 15 * 60_000).toISOString(), c.id);
  return d.adapter.authorizeUrl(decryptJson<AeroClient>(d.key, c.client_enc, null as any), redirectUriFor(d.publicUrl), state);
}

/** AeroStudies sends the Registrar back here with a one-time code, which the server swaps for its tokens. Approving
 *  again keeps the day it was first connected, so the 30-day line for old certificates does not move forward and
 *  leave out courses finished while the approval had run out. */
export async function finishApproval(d: AeroDeps, actor: { id: number }, code: string, state: string | null) {
  const { db, key } = d;
  const c = currentConnection(db);
  if (!c?.client_enc || !c.state_hash) throw new AeroSetupError('No approval was started. Start again from the Integrations page.');
  // AeroStudies may not send the state back (its documentation names only client_id and redirect_uri). Then the
  // approval must still be the one this same admin started in the last 15 minutes; the code itself is single-use.
  const ok = (state == null || c.state_hash === sha256(state)) && c.state_user === actor.id && !!c.state_expires_at && c.state_expires_at > nowIso();
  db.prepare('UPDATE lms_connections SET state_hash = NULL, state_user = NULL, state_expires_at = NULL WHERE id = ?').run(c.id);
  if (!ok) throw new AeroSetupError('This approval link has expired or was started by someone else. Start again from the Integrations page.');
  const tokens = await d.adapter.exchangeCode(decryptJson<AeroClient>(key, c.client_enc, null as any), code, redirectUriFor(d.publicUrl));
  db.prepare("UPDATE lms_connections SET status = 'connected', tokens_enc = ?, connected_at = COALESCE(connected_at, ?), last_error = NULL WHERE id = ?").run(encryptJson(key, tokens), nowIso(), c.id);
  return c.id;
}

/** Forgets the keys. Everything already filed in the binders stays, and so does the history of what came in. */
export function disconnect(db: DB) {
  const c = currentConnection(db);
  if (!c) return null;
  db.prepare("UPDATE lms_connections SET status = 'disconnected', client_enc = NULL, tokens_enc = NULL, state_hash = NULL, disconnected_at = ? WHERE id = ?").run(nowIso(), c.id);
  return c.id;
}

// ---------- matching ----------

/** Each e-mail address a pilot is known by (their sign-in and the one in their profile), for pilots still active. */
function pilotEmails(db: DB, key: Buffer): Map<string, number[]> {
  const rows = db.prepare("SELECT p.*, u.email AS login FROM pilots p LEFT JOIN users u ON u.id = p.user_id WHERE p.status = 'active'").all() as (PilotRow & { login: string | null })[];
  const out = new Map<string, number[]>();
  const add = (e: string | null | undefined, id: number) => {
    const k = e?.trim().toLowerCase();
    if (!k) return;
    const l = out.get(k) ?? [];
    if (!l.includes(id)) l.push(id);
    out.set(k, l);
  };
  for (const r of rows) { add(r.login, r.id); add(getProfile(key, r).email, r.id); }
  return out;
}

/** Matches people not yet matched by e-mail. A manual match is never changed; two pilots on one address match neither. */
export function matchPeople(db: DB, key: Buffer, connectionId: number) {
  const emails = pilotEmails(db, key);
  // A match made by e-mail holds only while that e-mail is still the pilot's (a sign-in or profile e-mail can change).
  const byEmail = db.prepare("SELECT lms_user_id, email, pilot_id FROM lms_people WHERE connection_id = ? AND matched_by = 'email'").all(connectionId) as { lms_user_id: string; email: string | null; pilot_id: number }[];
  const unset = db.prepare('UPDATE lms_people SET pilot_id = NULL, matched_by = NULL WHERE connection_id = ? AND lms_user_id = ?');
  for (const p of byEmail) { const ids = p.email ? emails.get(p.email.toLowerCase()) : undefined; if (ids?.length !== 1 || ids[0] !== p.pilot_id) unset.run(connectionId, p.lms_user_id); }
  const open = db.prepare('SELECT lms_user_id, email FROM lms_people WHERE connection_id = ? AND pilot_id IS NULL AND email IS NOT NULL').all(connectionId) as { lms_user_id: string; email: string }[];
  const set = db.prepare("UPDATE lms_people SET pilot_id = ?, matched_by = 'email' WHERE connection_id = ? AND lms_user_id = ?");
  let n = 0;
  for (const p of open) {
    const ids = emails.get(p.email.toLowerCase());
    if (ids?.length === 1) { set.run(ids[0], connectionId, p.lms_user_id); n++; }
  }
  return n;
}

// ---------- the sync ----------

export interface SyncResult { ok: boolean; courses: number; seen: number; filed: number; waiting: number; error?: string; skipped?: string }

const refreshing = new Map<number, Promise<AeroTokens>>();

/** The connection's access. stale: the access AeroStudies has just refused, which makes this fetch fresh access.
 *  A refresh token works once, so only one refresh runs at a time: a sync and a pilot pressing Start the course at
 *  the same moment share it, and whoever comes second uses what the first one got. (Two refreshes with the same
 *  token would have the second refused, and the connection wrongly marked as needing approval again.) */
export async function accessFor(d: AeroDeps, c: ConnectionRow, stale?: AeroTokens): Promise<AeroTokens> {
  // The row as it is now: another call may have refreshed since c was read.
  const row = (d.db.prepare('SELECT client_enc, tokens_enc FROM lms_connections WHERE id = ?').get(c.id) as Pick<ConnectionRow, 'client_enc' | 'tokens_enc'> | undefined) ?? c;
  const t = decryptJson<AeroTokens | null>(d.key, row.tokens_enc, null);
  if (!t) throw new AeroError('Not approved yet.', undefined, true);
  const soon = t.expiresAt && Date.parse(t.expiresAt) - Date.now() < 2 * 60_000;
  const refused = !!stale && stale.accessToken === t.accessToken;
  if (!refused && !soon) return t;
  const going = refreshing.get(c.id);
  if (going) return going;
  if (!t.refreshToken) throw new AeroError('The AeroStudies approval has run out. Approve it again.', undefined, true);
  const p = (async () => {
    const next = await d.adapter.refresh(decryptJson<AeroClient>(d.key, row.client_enc, null as any), t.refreshToken!);
    const merged = { ...next, refreshToken: next.refreshToken ?? t.refreshToken };
    // Not written back to a connection that was disconnected while this ran.
    d.db.prepare("UPDATE lms_connections SET tokens_enc = ? WHERE id = ? AND status <> 'disconnected' AND tokens_enc IS NOT NULL").run(encryptJson(d.key, merged), c.id);
    return merged;
  })().finally(() => refreshing.delete(c.id));
  refreshing.set(c.id, p);
  return p;
}

let running: Promise<SyncResult> | null = null;
let again = false;

/** Runs one sync; a second call while one is running waits for that one. */
export function syncNow(d: AeroDeps): Promise<SyncResult> {
  running ??= runSync(d).finally(() => { running = null; });
  return running;
}

/** A sync as soon as possible: if one is running, one more right after it, so a course finished during a sync that
 *  had already read the list is not left for the next check. Several calls at once still make one extra sync. */
export function syncSoon(d: AeroDeps, log?: { error: (o: any, m?: string) => void }) {
  if (running) { again = true; return; }
  void syncNow(d).then(() => { if (again) { again = false; return syncNow(d); } }).catch((e) => log?.error(e, 'AeroStudies sync failed'));
}

/** AeroStudies called back. Notes the call: when, how many, and the field names it sent (never the values), so what
 *  AeroStudies sends can be seen on the page. Nothing in the call is trusted or used: it only starts a sync. */
export function noteEvent(db: DB, body: unknown): ConnectionRow | null {
  const c = currentConnection(db);
  if (!c) return null;
  let shape = typeof body;
  try { shape = describeShape(body).slice(0, 800) as any; } catch { /* keep the type */ }
  db.prepare('UPDATE lms_connections SET last_event_at = ?, last_event_shape = ?, events_count = events_count + 1 WHERE id = ?').run(nowIso(), shape, c.id);
  return c;
}

async function runSync(d: AeroDeps): Promise<SyncResult> {
  const { db } = d;
  const c = currentConnection(db);
  const empty = { courses: 0, seen: 0, filed: 0, waiting: 0 };
  if (!c || c.status !== 'connected') return { ok: false, ...empty, skipped: !c ? 'not set up' : c.status === 'registered' ? 'not approved yet' : 'needs approval again' };
  try {
    let t = await accessFor(d, c);
    // One retry with fresh tokens if AeroStudies says the access token has gone stale before its time.
    const withRetry = async <T>(f: (t: AeroTokens) => Promise<T>): Promise<T> => {
      try { return await f(t); } catch (e) {
        if (!(e instanceof AeroError && e.expired)) throw e;
        t = await accessFor(d, c, t);
        return f(t);
      }
    };
    const courses = await withRetry((x) => d.adapter.listCourses(x));
    const now = nowIso();
    db.transaction(() => {
      const up = db.prepare(`INSERT INTO lms_courses (connection_id, module_id, name, status, number, created_on, active, seen_at) VALUES (?,?,?,?,?,?,1,?)
        ON CONFLICT(connection_id, module_id) DO UPDATE SET name = excluded.name, status = excluded.status, number = excluded.number, created_on = COALESCE(excluded.created_on, created_on), active = 1, seen_at = excluded.seen_at`);
      for (const k of courses) up.run(c.id, k.id, k.name, k.status ?? null, k.number ?? null, k.createdOn ?? null, now);
      if (courses.length) db.prepare('UPDATE lms_courses SET active = 0 WHERE connection_id = ? AND seen_at <> ?').run(c.id, now);
    })();

    // A day of overlap, so a completion written late on AeroStudies' side is not missed (repeats are ignored).
    const since = c.cursor ? new Date(Date.parse(c.cursor) - 86_400_000).toISOString() : null;
    // Everyone in AeroStudies, matched to pilots by e-mail (or by an admin); then training is read for those matched.
    const everyone = await withRetry((x) => d.adapter.listPeople(x)).catch((e) => {
      if (!(e instanceof AeroError) || e.expired || e.status !== 404) throw e;
      return null;
    });
    if (everyone) recordPeople(db, c.id, everyone);
    matchPeople(db, d.key, c.id);
    applyCarriedAero(db, c.id); // the choices brought over from the beta, once (lib/moveBundle.ts)
    const people = (db.prepare('SELECT lms_user_id AS id, email, name FROM lms_people WHERE connection_id = ? AND pilot_id IS NOT NULL').all(c.id) as { id: string; email: string | null; name: string | null }[]);
    // If AeroStudies has no list of finished courses at any address tried, the enrolments below still work (they are
    // checked one by one), so the sync carries on and the page says what was missing.
    let listNote: string | null = null;
    const list = await withRetry((x) => d.adapter.listCompletions(x, { since, people })).catch((e) => {
      if (!(e instanceof AeroError) || e.expired || e.status !== 404) throw e;
      listNote = e.message.slice(0, 500);
      return [] as AeroCompletion[];
    });
    const cursor = recordSeen(db, c.id, list, c.connected_at) ?? c.cursor;
    matchPeople(db, d.key, c.id);
    bringBackStillCurrent(d, c.id);
    let filed = await fileWaiting(d, c, (f) => withRetry(f), Object.fromEntries(list.map((x) => [x.key, x])));
    // Courses the binder enrolled people in, checked one by one.
    filed += await checkEnrolments(d, currentConnection(db)!, (f) => withRetry(f));
    const assigned = await autoAssign(d, currentConnection(db)!);
    // Keep in step by itself (off unless an admin switched it on): accounts and licence dates, every 15 minutes.
    await autoKeepInStep(d).catch((e) => {
      if (e instanceof AeroError && e.expired) throw e;
      db.prepare('UPDATE lms_connections SET step_note = ? WHERE id = ?').run(`Sync with AeroStudies did not run: ${(e as Error).message}`.slice(0, 1000), c.id);
    });
    // AeroStudies' tokens left, for the page: after anything was assigned, and otherwise every half hour.
    const seenTokens = (currentConnection(db) ?? c).tokens_at;
    if (assigned || !seenTokens || Date.parse(seenTokens) < Date.now() - 30 * 60_000) {
      const inv = await withRetry((x) => d.adapter.tokenInventory(x));
      db.prepare('UPDATE lms_connections SET tokens_json = ?, tokens_at = ? WHERE id = ?').run(inv ? JSON.stringify(inv) : null, nowIso(), c.id);
    }
    const unplaced = d.adapter.setup().shapes.progressUnplaced;
    if (unplaced && !listNote) listNote = `AeroStudies' training list: ${unplaced}, so ${/^1 /.test(unplaced) ? 'it was' : 'they were'} left out. Check People for two accounts on one e-mail.`;
    const waiting = (db.prepare("SELECT COUNT(*) n FROM lms_completions WHERE connection_id = ? AND state IN ('waiting_course','waiting_person','failed')").get(c.id) as { n: number }).n;
    db.prepare('UPDATE lms_connections SET last_sync_at = ?, last_sync_ok = 1, last_error = ?, cursor = ? WHERE id = ?').run(nowIso(), listNote, cursor, c.id);
    return { ok: true, courses: courses.length, seen: list.length, filed, waiting };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    const expired = e instanceof AeroError && e.expired;
    db.prepare(`UPDATE lms_connections SET last_sync_at = ?, last_sync_ok = 0, last_error = ?, status = CASE WHEN ? THEN 'needs_reauth' ELSE status END WHERE id = ?`).run(nowIso(), msg, expired ? 1 : 0, c.id);
    if (expired) {
      audit(db, { actorLabel: SYSTEM, action: 'aerostudies.needs_approval', entity: 'integration', entityId: c.id, detail: { error: msg } });
      tellAdmins(db, 'AeroStudies needs to be approved again', 'The binder can no longer read training from AeroStudies, so finished courses are not being filed. An admin can approve it again under Integrations.');
    }
    return { ok: false, courses: 0, seen: 0, filed: 0, waiting: 0, error: msg };
  }
}

/** Stores AeroStudies' people (a manual match is kept). */
function recordPeople(db: DB, connectionId: number, list: AeroPerson[]) {
  const now = nowIso();
  const up = db.prepare(`INSERT INTO lms_people (connection_id, lms_user_id, email, name, seen_at) VALUES (?,?,?,?,?)
    ON CONFLICT(connection_id, lms_user_id) DO UPDATE SET email = COALESCE(excluded.email, email), name = COALESCE(excluded.name, name), seen_at = excluded.seen_at`);
  db.transaction(() => { for (const p of list) up.run(connectionId, p.id, p.email, p.name, now); })();
}

/** Stores what AeroStudies listed. Returns the latest completion time seen. A course finished more than 30 days before
 *  AeroStudies was connected starts out left out, so connecting does not fill the approval queue with a year of old
 *  certificates; bringBackStillCurrent then files the ones that still count (an admin can put any of them back). */
function recordSeen(db: DB, connectionId: number, list: AeroCompletion[], connectedAt: string | null = null): string | null {
  const oldBefore = connectedAt ? new Date(Date.parse(connectedAt) - 30 * 86_400_000).toISOString() : null;
  const now = nowIso();
  let latest: string | null = null;
  db.transaction(() => {
    const person = db.prepare(`INSERT INTO lms_people (connection_id, lms_user_id, email, name, seen_at) VALUES (?,?,?,?,?)
      ON CONFLICT(connection_id, lms_user_id) DO UPDATE SET email = COALESCE(excluded.email, email), name = COALESCE(excluded.name, name), seen_at = excluded.seen_at`);
    const find = db.prepare('SELECT id, state FROM lms_completions WHERE connection_id = ? AND ext_key = ?');
    // The same course still open for this person: a finished one takes that row over rather than adding another.
    const open = db.prepare("SELECT id FROM lms_completions WHERE connection_id = ? AND lms_user_id = ? AND module_id = ? AND state = 'in_progress' ORDER BY id DESC LIMIT 1");
    const insert = db.prepare(`INSERT INTO lms_completions (connection_id, ext_key, lms_user_id, module_id, percent, completed_at, state, first_seen_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`);
    const update = db.prepare("UPDATE lms_completions SET ext_key = ?, percent = ?, completed_at = ?, state = CASE WHEN ? = 'in_progress' THEN 'in_progress' ELSE CASE WHEN state = 'in_progress' THEN 'waiting_course' ELSE state END END, updated_at = ? WHERE id = ?");
    for (const x of list) {
      person.run(connectionId, x.lmsUserId, x.email?.trim() || null, x.name ?? null, now);
      if (x.completedAt && (!latest || x.completedAt > latest)) latest = x.completedAt;
      const state = x.percent >= 100 && x.completedAt ? 'waiting_course' : 'in_progress';
      const row = find.get(connectionId, x.key) as { id: number; state: string } | undefined;
      if (row) {
        if (row.state === 'in_progress') update.run(x.key, x.percent, x.completedAt ?? null, state, now, row.id);
        continue;
      }
      const prev = state !== 'in_progress' ? (open.get(connectionId, x.lmsUserId, x.moduleId) as { id: number } | undefined) : undefined;
      if (prev) update.run(x.key, x.percent, x.completedAt ?? null, state, now, prev.id);
      else if (state !== 'in_progress' && oldBefore && x.completedAt && x.completedAt < oldBefore) {
        const id = insert.run(connectionId, x.key, x.lmsUserId, x.moduleId, x.percent, x.completedAt, 'skipped', now, now).lastInsertRowid;
        db.prepare('UPDATE lms_completions SET note = ? WHERE id = ?').run(OLD_NOTE, id);
      } else insert.run(connectionId, x.key, x.lmsUserId, x.moduleId, x.percent, x.completedAt ?? null, state, now, now);
    }
  })();
  return latest;
}

/** The note on a course left out for its age. Rows still carrying it are looked at again on each sync. */
const OLD_NOTE = 'Finished more than 30 days before AeroStudies was connected, so left out. Put it back to file it.';

/** An older course that still counts is filed after all: AeroStudies is often the only place a pilot's current
 *  certificate is, before anyone has added it to the binder. One is brought back when the pilot is known, the course
 *  is matched to a training item, nothing newer for that item is on file or came from AeroStudies, and the expiry the
 *  binder's own rule gives it is today or later (or it has none). One that has expired, or has something newer, stays
 *  left out with a note saying so. One whose pilot or training item is not known yet is looked at again next sync. */
export function bringBackStillCurrent(d: Pick<AeroDeps, 'db' | 'key'>, connectionId: number): number {
  const { db, key } = d;
  const rows = db.prepare(`SELECT x.id, x.lms_user_id, x.module_id, x.completed_at, pp.pilot_id
    FROM lms_completions x
    JOIN lms_people pp ON pp.connection_id = x.connection_id AND pp.lms_user_id = x.lms_user_id
    JOIN pilots p ON p.id = pp.pilot_id AND p.status = 'active'
    WHERE x.connection_id = ? AND x.state = 'skipped' AND x.note = ? AND x.completed_at IS NOT NULL`).all(connectionId, OLD_NOTE) as { id: number; lms_user_id: string; module_id: string; completed_at: string; pilot_id: number }[];
  const on = today();
  const set = db.prepare('UPDATE lms_completions SET state = ?, note = ?, updated_at = ? WHERE id = ?');
  // Something newer for the item: a record in the binder, or another course from AeroStudies counted for the item.
  const newerRecord = db.prepare("SELECT 1 FROM records WHERE pilot_id = ? AND item_id = ? AND completed_on >= ? AND status IN ('pending','approved') LIMIT 1");
  const newerCourse = db.prepare(`SELECT 1 FROM lms_completions y JOIN lms_course_items l ON l.connection_id = y.connection_id AND l.module_id = y.module_id
    WHERE y.connection_id = ? AND y.lms_user_id = ? AND l.item_id = ? AND y.id <> ? AND y.completed_at > ? AND y.state <> 'in_progress' LIMIT 1`);
  let back = 0;
  for (const r of rows) {
    const target = itemsToFile(db, connectionId, r.module_id, r.pilot_id);
    if (!target.items.length) continue; // not matched to an item yet: next sync
    const completedOn = today(new Date(r.completed_at));
    let current = false, newer = false;
    let expired: string | null = null;
    for (const itemId of target.items) {
      if (newerRecord.get(r.pilot_id, itemId, completedOn) || newerCourse.get(connectionId, r.lms_user_id, itemId, r.id, r.completed_at)) { newer = true; continue; }
      let exp: string | null;
      try { exp = previewExpiry(db, key, { pilotId: r.pilot_id, itemId, completedOn }).expiresOn; } catch { continue; }
      if (!exp || exp >= on) current = true;
      else if (!expired || exp > expired) expired = exp;
    }
    if (current) { set.run('waiting_course', null, nowIso(), r.id); back++; }
    else if (expired) set.run('skipped', `Finished more than 30 days before AeroStudies was connected, and it expired ${fmt(expired)}, so left out. Put it back to file it as history.`, nowIso(), r.id);
    else if (newer) set.run('skipped', 'Finished more than 30 days before AeroStudies was connected, and something newer is on file, so left out. Put it back to file it as history.', nowIso(), r.id);
  }
  return back;
}

interface WaitingRow { id: number; ext_key: string; lms_user_id: string; module_id: string; completed_at: string; attempts: number; pilot_id: number | null; links: number; course: string | null; person: string | null; email: string | null; pilot_status: string | null }

/** Files every finished course that can be filed now. Returns how many were filed. */
async function fileWaiting(d: AeroDeps, c: ConnectionRow, run: <T>(f: (t: AeroTokens) => Promise<T>) => Promise<T>, fresh: Record<string, AeroCompletion>): Promise<number> {
  const { db, key, docs } = d;
  const rows = db.prepare(`SELECT x.id, x.ext_key, x.lms_user_id, x.module_id, x.completed_at, x.attempts, pp.pilot_id, k.name AS course, pp.name AS person, pp.email, p.status AS pilot_status,
      (SELECT COUNT(*) FROM lms_course_items l WHERE l.connection_id = x.connection_id AND l.module_id = x.module_id) AS links
    FROM lms_completions x
    LEFT JOIN lms_people pp ON pp.connection_id = x.connection_id AND pp.lms_user_id = x.lms_user_id
    LEFT JOIN lms_courses k ON k.connection_id = x.connection_id AND k.module_id = x.module_id
    LEFT JOIN pilots p ON p.id = pp.pilot_id
    WHERE x.connection_id = ? AND x.state IN ('waiting_course','waiting_person','failed') ORDER BY x.completed_at, x.id`).all(c.id) as WaitingRow[];
  const setState = db.prepare('UPDATE lms_completions SET state = ?, note = ?, updated_at = ? WHERE id = ?');
  let filed = 0;
  for (const r of rows) {
    if (!r.links) { setState.run('waiting_course', 'Choose which binder training item this course counts for.', nowIso(), r.id); continue; }
    if (r.pilot_id == null) { setState.run('waiting_person', r.email ? `No active pilot uses ${r.email}. Choose the pilot.` : 'AeroStudies sent no e-mail for this person. Choose the pilot.', nowIso(), r.id); continue; }
    if (r.pilot_status !== 'active') { setState.run('waiting_person', 'This pilot is offboarded. Reinstate them, or choose another pilot.', nowIso(), r.id); continue; }
    const target = itemsToFile(db, c.id, r.module_id, r.pilot_id);
    if (!target.items.length) { setState.run('waiting_course', target.note ?? 'Choose which binder training item this course counts for.', nowIso(), r.id); continue; }

    // The certificate. If AeroStudies keeps failing to give one, the record is filed without it after a few tries,
    // so the binder's dates are not held up, and the note says so.
    let pdf: Buffer | null = null;
    let certNote = '';
    const completion: AeroCompletion = fresh[r.ext_key] ?? { key: r.ext_key, lmsUserId: r.lms_user_id, moduleId: r.module_id, percent: 100, completedAt: r.completed_at, name: r.person, moduleName: r.course };
    try {
      // The certificate only, never the exam report (Taiyo wants only the certificate in the binder): the same for a
      // course AeroStudies or the office assigned as for one started from the binder.
      const cert = await run((t) => d.adapter.certificate(t, completion));
      pdf = cert;
      if (!cert) certNote = ' AeroStudies has no certificate for it.';
    } catch (e) {
      if (e instanceof AeroError && e.expired) throw e;
      const tries = r.attempts + 1;
      db.prepare('UPDATE lms_completions SET attempts = ? WHERE id = ?').run(tries, r.id);
      if (tries < MAX_CERT_TRIES) { setState.run('failed', `The certificate could not be fetched yet (${(e as Error).message.slice(0, 200)}). Trying again.`, nowIso(), r.id); continue; }
      certNote = ` The certificate could not be fetched after ${tries} tries; download it from AeroStudies and add it to the record.`;
    }

    try {
      const res = db.transaction(() => fileAll(d, c, { ...r, items: target.items }, pdf, certNote, (res, itemId) => { // the records and their audit entries are saved together
        audit(db, { actorLabel: SYSTEM, action: 'aerostudies.filed', entity: 'record', entityId: res.recordId, detail: { pilotId: r.pilot_id, itemId, module: r.module_id, completedOn: res.completedOn, status: res.status, documentId: res.documentId } });
      }, (first, note) => {
        db.prepare("UPDATE lms_completions SET state = 'filed', note = ?, record_id = ?, document_id = ?, updated_at = ? WHERE id = ?").run(note, first.recordId, first.documentId, nowIso(), r.id);
      }))();
      for (const id of res.documentIds) void docs.flush(id).catch(() => {});
      filed++;
    } catch (e) {
      if (!(e instanceof RecordError)) throw e;
      setState.run('failed', e.message, nowIso(), r.id);
    }
  }
  return filed;
}

/** What filing needs to know about one finished course (from the completions list, or an enrolment). */
export type ToFile = Pick<WaitingRow, 'pilot_id' | 'completed_at' | 'course' | 'module_id'> & { item_id: number };

type Filed = ReturnType<typeof fileOne>;

/** Files one finished course against each item it counts for (one record each, with the same certificate). Call it
 *  inside a transaction. each() runs for every record, done() once with the first record and a note for them all. */
export function fileAll(d: AeroDeps, c: ConnectionRow, r: Omit<ToFile, 'item_id'> & { items: number[] }, pdf: Buffer | null, certNote: string,
  each: (res: Filed, itemId: number) => void, done: (first: Filed, note: string) => void) {
  const all = r.items.map((itemId) => { const res = fileOne(d, c, { ...r, item_id: itemId }, pdf, certNote); each(res, itemId); return { res, itemId }; });
  const note = all.length === 1 ? all[0].res.note : all.map(({ res, itemId }) => `${(d.db.prepare('SELECT name FROM training_items WHERE id = ?').get(itemId) as { name: string }).name}: ${res.note}`).join(' ');
  done(all[0].res, note);
  return { first: all[0].res, documentIds: all.map((x) => x.res.documentId).filter((x): x is number => x != null) };
}

export function fileOne(d: AeroDeps, c: ConnectionRow, r: ToFile, pdf: Buffer | null, certNote: string) {
  const { db, key, docs } = d;
  const item = db.prepare('SELECT name, section_id FROM training_items WHERE id = ?').get(r.item_id) as { name: string; section_id: number };
  const completedOn = today(new Date(r.completed_at));
  const when = `${completedOn} ${r.completed_at.slice(11, 16)} UTC`;
  // Waiting for approval, it is entered in the pilot's name, like an upload of their own, so any approver (the admin
  // who connected AeroStudies included) can approve it. Filed as approved, or for a pilot with no sign-in: in the name
  // of the admin who connected it, as before.
  const own = db.prepare("SELECT u.id FROM pilots p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND u.status = 'active'").get(r.pilot_id) as { id: number } | undefined;
  // A pilot who needed the first course of the item's plan (never held the item, or lapsed past its rule) and finished
  // a later one instead is never filed as approved: it waits in the queue with a warning for an approver.
  const plan = planFor(db, c.id, r.item_id);
  const first = firstCourse(plan);
  const mine = plan.find((l) => l.module_id === r.module_id);
  const isFirst = !!mine && (!!mine.first || (!!first && baseName(mine.name) === baseName(first.name)));
  const several = new Set(plan.map((l) => baseName(l.name))).size > 1;
  const wrong = !!mine && !isFirst && needFor(db, r.pilot_id!, r.item_id, completedOn).need === 'initial';
  const approve = !!c.auto_approve && !wrong;
  const kindNote = wrong ? ' CHECK: this pilot needed the first course for this item (never held it, or lapsed past its rule), and this is a later one.' : several && isFirst ? ' First course.' : '';
  const enteredBy = !approve && own ? own.id : c.created_by;
  return db.transaction(() => {
    // Already in the binder or the queue for that day (entered by hand, or sent twice by AeroStudies): not again.
    const same = db.prepare("SELECT id, status FROM records WHERE pilot_id = ? AND item_id = ? AND completed_on = ? AND source = 'aerostudies' AND status IN ('pending','approved','superseded') ORDER BY id DESC LIMIT 1").get(r.pilot_id, r.item_id, completedOn) as { id: number; status: string } | undefined;
    if (same) return { recordId: same.id, documentId: null, status: same.status, completedOn, note: 'Already in the binder from AeroStudies for that day.' };
    const doc = pdf ? docs.stage({ pilotId: r.pilot_id!, sectionId: item.section_id, filename: safeName(`${item.name} - AeroStudies certificate.pdf`), data: pdf, uploadedBy: enteredBy }) : null;
    const rec = createRecord(db, key, { pilotId: r.pilot_id!, itemId: r.item_id!, completedOn, documentId: doc?.id ?? null, note: `From AeroStudies: ${r.course ?? r.module_id}, finished ${when}.${kindNote}${certNote}` }, enteredBy);
    db.prepare("UPDATE records SET source = 'aerostudies' WHERE id = ?").run(rec.id);
    db.prepare('INSERT OR REPLACE INTO lms_record_courses (record_id, module_id) VALUES (?,?)').run(rec.id, r.module_id);
    let status = 'pending';
    if (approve) status = decideRecord(db, rec.id, enteredBy, true, 'Filed from AeroStudies: the course was finished there and the certificate is attached', { imported: true }).status;
    const note = `${status === 'pending' ? 'In the approval queue' : status === 'superseded' ? 'Filed as history (a newer record is on file)' : 'Filed'}${rec.expiresOn ? `, expires ${fmt(rec.expiresOn)}` : ', no expiry'}.${wrong ? ' Check: the pilot needed the first course, and this is a later one.' : ''}${certNote}`;
    return { recordId: rec.id, documentId: doc?.id ?? null, status, completedOn, note };
  })();
}

/** An in-app notice for every active admin, once a day per subject. */
function tellAdmins(db: DB, subject: string, body: string) {
  const day = today();
  const admins = db.prepare("SELECT id, email FROM users WHERE role = 'admin' AND status = 'active'").all() as { id: number; email: string }[];
  const ins = db.prepare("INSERT OR IGNORE INTO notifications (user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?,?, 'app', ?,?,?,?, 'delivered')");
  for (const a of admins) ins.run(a.id, a.email, subject, body, `aerostudies|${subject}|${day}|${a.id}`, nowIso());
}

/** The background job: one sync every few minutes while a connection is live. */
export function startAeroSync(getDeps: () => AeroDeps | null, minutes: number, log: { info: (o: any, m?: string) => void; error: (o: any, m?: string) => void }) {
  const tick = async () => {
    const d = getDeps();
    // Course reminders go out whether or not AeroStudies answers today.
    if (d) try { const n = courseReminders(d.db, d.publicUrl); if (n) log.info({ sent: n }, 'course reminders'); } catch (e) { log.error(e, 'course reminders failed'); }
    if (!d || currentConnection(d.db)?.status !== 'connected') return;
    try {
      const r = await syncNow(d);
      if (!r.ok) log.error({ error: r.error }, 'AeroStudies sync failed');
      else if (r.filed || r.seen) log.info(r, 'AeroStudies sync');
    } catch (e) { log.error(e, 'AeroStudies sync failed'); }
  };
  const timer = setInterval(() => void tick(), minutes * 60_000);
  timer.unref();
  setTimeout(() => void tick(), 30_000).unref();
  return { stop: () => clearInterval(timer), tick };
}
