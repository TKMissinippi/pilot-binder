// Enrolling pilots in AeroStudies courses, the way Cirro does it (AeroStudies' Training API, v4):
//   1. an admin, or the pilot from their phone, starts a course for a binder item that an AeroStudies course counts for;
//      the binder finds the pilot in AeroStudies by e-mail, assigns the course there (training/assign) and keeps which
//      person and course it was, encrypted;
//   2. the pilot takes the course at that link, in AeroStudies;
//   3. each sync (every few minutes, at once when AeroStudies calls back, or when the pilot comes back to the app)
//      asks how far each open enrolment has got; when it is finished, the binder fetches the certificate and the exam
//      report, and files the record exactly as a finished course from the list is filed: in the approval queue,
//      entered in the pilot's name, unless an admin has switched AeroStudies to file straight away.
// A course already open for the pilot is reused, never assigned twice (an assignment can use an AeroStudies token).
import { PDFDocument } from 'pdf-lib';
import type { DB } from '../../db/db.js';
import { nowIso } from '../../db/db.js';
import { encryptJson, decryptJson } from '../../security/crypto.js';
import { audit } from '../../security/audit.js';
import { RecordError } from '../../lib/records.js';
import { getProfile, type PilotRow } from '../../lib/pilots.js';
import { AeroError, type AeroTokens } from './adapter.js';
import { courseItems, itemsToFile, courseForPilot, planFor, needFor, NO_INITIAL } from './links.js';
import { getSettings } from '../../lib/settings.js';
import { today, daysBetween } from '../../rules/dates.js';
import { accessFor, currentConnection, fileAll, AeroSetupError, SYSTEM, MAX_CERT_TRIES, type AeroDeps, type ConnectionRow } from './sync.js';

export interface EnrolmentRow {
  id: number; connection_id: number; pilot_id: number; item_id: number; module_id: string; token_enc: string; link_enc: string | null;
  state: 'enrolled' | 'filed' | 'withdrawn' | 'failed'; percent: number; completed_at: string | null; attempts: number; note: string | null;
  record_id: number | null; enrolled_by: number; created_at: string; updated_at: string; checked_at: string | null;
}

/** Runs f with the connection's access, once more with fresh access if AeroStudies says it has gone stale. */
async function withAccess<T>(d: AeroDeps, c: ConnectionRow, f: (t: AeroTokens) => Promise<T>): Promise<T> {
  const t = await accessFor(d, c);
  try { return await f(t); } catch (e) {
    if (!(e instanceof AeroError && e.expired)) throw e;
    return f(await accessFor(d, currentConnection(d.db) ?? c, true));
  }
}

function connected(db: DB): ConnectionRow {
  const c = currentConnection(db);
  if (!c || c.status !== 'connected') throw new AeroSetupError('AeroStudies is not connected, so courses cannot be started from the binder yet.');
  return c;
}

/** The course to enrol in, and the item it is for. For an item: the course the pilot needs, initial or recurrent
 *  (links.ts courseForPilot), or the one they already have open for it. For a course (an admin's choice): the item
 *  it counts for, or of several, the first one on the pilot's requirements. */
function courseFor(db: DB, connectionId: number, o: { itemId?: number; moduleId?: string; pilotId: number }): { module_id: string; name: string; item_id: number | null } | undefined {
  if (o.moduleId) {
    const k = db.prepare('SELECT module_id, name FROM lms_courses WHERE connection_id = ? AND module_id = ? AND active = 1').get(connectionId, o.moduleId) as { module_id: string; name: string } | undefined;
    if (!k) return undefined;
    const linked = courseItems(db, connectionId, k.module_id);
    const held = itemsToFile(db, connectionId, k.module_id, o.pilotId).items;
    return { ...k, item_id: held[0] ?? linked[0] ?? null };
  }
  const open = openFor(db, connectionId, o.pilotId, o.itemId!);
  if (open) {
    const k = db.prepare('SELECT name FROM lms_courses WHERE connection_id = ? AND module_id = ?').get(connectionId, open.module_id) as { name: string } | undefined;
    return { module_id: open.module_id, name: k?.name ?? open.module_id, item_id: o.itemId! };
  }
  const got = courseForPilot(db, connectionId, o.itemId!, o.pilotId);
  if (!got.course && got.linked) throw new AeroSetupError(NO_INITIAL);
  return got.course && { module_id: got.course.module_id, name: got.course.name, item_id: o.itemId! };
}

/** The open enrolment of a pilot for an item, if there is one. */
function openFor(db: DB, connectionId: number, pilotId: number, itemId: number) {
  return db.prepare("SELECT * FROM lms_enrolments WHERE connection_id = ? AND pilot_id = ? AND item_id = ? AND state = 'enrolled' ORDER BY id DESC LIMIT 1").get(connectionId, pilotId, itemId) as EnrolmentRow | undefined;
}

/** Enrols a pilot in the course for an item (or a given course), or gives back the one already open. Returns the
 *  link the pilot takes it at. */
export async function enrol(d: AeroDeps, o: { pilotId: number; itemId?: number; moduleId?: string; by: number }): Promise<{ id: number; link: string | null; reused: boolean; course: string }> {
  const { db, key } = d;
  const c = connected(db);
  const course = courseFor(db, c.id, o);
  if (!course) throw new AeroSetupError(o.moduleId ? 'That AeroStudies course is not in the list (sync first).' : 'No AeroStudies course is matched to this training item yet.');
  if (course.item_id == null) throw new AeroSetupError('Choose which binder training item this course counts for first.');
  const itemId = course.item_id;
  const pilot = db.prepare("SELECT p.*, u.email AS login FROM pilots p LEFT JOIN users u ON u.id = p.user_id WHERE p.id = ?").get(o.pilotId) as (PilotRow & { login: string | null }) | undefined;
  if (!pilot || pilot.status !== 'active') throw new AeroSetupError('That pilot is not active.');

  const open = openFor(db, c.id, o.pilotId, itemId);
  if (open) {
    let link = decryptJson<string | null>(key, open.link_enc, null);
    if (!link) {
      link = await withAccess(d, c, (t) => d.adapter.trainingLink(t, decryptJson<string>(key, open.token_enc, '')));
      if (link) db.prepare('UPDATE lms_enrolments SET link_enc = ?, updated_at = ? WHERE id = ?').run(encryptJson(key, link), nowIso(), open.id);
    }
    return { id: open.id, link, reused: true, course: course.name };
  }

  // AeroStudies finds the person by e-mail: their sign-in first, then the one in their profile.
  const emails = [...new Set([pilot.login, getProfile(key, pilot).email].map((e) => e?.trim()).filter((e): e is string => !!e))];
  if (!emails.length) throw new AeroSetupError('This pilot has no e-mail address in the binder, and AeroStudies finds people by e-mail. Add it to their profile first.');
  const got = await withAccess(d, c, (t) => d.adapter.assignTraining(t, { emails, moduleId: course.module_id }));
  const now = nowIso();
  const id = Number(db.prepare(`INSERT INTO lms_enrolments (connection_id, pilot_id, item_id, module_id, token_enc, link_enc, state, enrolled_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?, 'enrolled', ?,?,?)`).run(c.id, o.pilotId, itemId, course.module_id, encryptJson(key, got.token), got.link ? encryptJson(key, got.link) : null, o.by, now, now).lastInsertRowid);
  return { id, link: got.link, reused: false, course: course.name };
}

/** Takes an open enrolment away in AeroStudies and in the binder. */
export async function withdraw(d: AeroDeps, id: number) {
  const { db, key } = d;
  const e = db.prepare('SELECT * FROM lms_enrolments WHERE id = ?').get(id) as EnrolmentRow | undefined;
  if (!e) throw new AeroSetupError('No such enrolment.');
  if (e.state !== 'enrolled') throw new AeroSetupError('This enrolment is not open.');
  const c = connected(db);
  await withAccess(d, c, (t) => d.adapter.withdrawTraining(t, decryptJson<string>(key, e.token_enc, '')));
  db.prepare("UPDATE lms_enrolments SET state = 'withdrawn', note = 'Withdrawn by an admin.', updated_at = ? WHERE id = ?").run(nowIso(), id);
}

/** The certificate and the exam report as one PDF (the certificate first). */
export async function joinPdfs(parts: Buffer[]): Promise<Buffer | null> {
  if (!parts.length) return null;
  if (parts.length === 1) return parts[0];
  try {
    const out = await PDFDocument.create();
    for (const p of parts) {
      const src = await PDFDocument.load(p, { ignoreEncryption: true });
      for (const page of await out.copyPages(src, src.getPageIndices())) out.addPage(page);
    }
    return Buffer.from(await out.save());
  } catch { return parts[0]; } // an exam report that will not open never holds up the certificate
}

/** Checks every open enrolment and files the finished ones. Returns how many were filed. */
export async function checkEnrolments(d: AeroDeps, c: ConnectionRow, run: <T>(f: (t: AeroTokens) => Promise<T>) => Promise<T>): Promise<number> {
  const { db, key, docs } = d;
  const rows = db.prepare(`SELECT e.*, k.name AS course, p.status AS pilot_status FROM lms_enrolments e
    LEFT JOIN lms_courses k ON k.connection_id = e.connection_id AND k.module_id = e.module_id JOIN pilots p ON p.id = e.pilot_id
    WHERE e.connection_id = ? AND e.state = 'enrolled' ORDER BY e.id`).all(c.id) as (EnrolmentRow & { course: string | null; pilot_status: string })[];
  const note = db.prepare('UPDATE lms_enrolments SET note = ?, checked_at = ?, updated_at = ? WHERE id = ?');
  let filed = 0;
  for (const e of rows) {
    const token = decryptJson<string>(key, e.token_enc, '');
    let progress;
    try { progress = await run((t) => d.adapter.trainingProgress(t, token)); } catch (err) {
      if (err instanceof AeroError && err.expired) throw err;
      note.run(`AeroStudies could not say how far it has got (${(err as Error).message.slice(0, 200)}). Trying again.`, nowIso(), nowIso(), e.id);
      continue;
    }
    db.prepare('UPDATE lms_enrolments SET percent = ?, completed_at = ?, checked_at = ? WHERE id = ?').run(progress.percent, progress.completedAt, nowIso(), e.id);
    if (!progress.complete) continue;
    if (e.pilot_status !== 'active') { note.run('Finished, but this pilot is offboarded, so it was not filed.', nowIso(), nowIso(), e.id); continue; }

    // The certificate (and the exam report, if the course has one). After a few failed tries it is filed without.
    let pdf: Buffer | null = null;
    let certNote = '';
    try {
      const cert = await run((t) => d.adapter.trainingCertificate(t, token));
      const exam = await run((t) => d.adapter.trainingExamPdf(t, token)).catch((err) => { if (err instanceof AeroError && err.expired) throw err; return null; });
      pdf = await joinPdfs([cert, exam].filter((x): x is Buffer => !!x));
      if (!cert) certNote = ' AeroStudies has no certificate for it.';
    } catch (err) {
      if (err instanceof AeroError && err.expired) throw err;
      const tries = e.attempts + 1;
      db.prepare('UPDATE lms_enrolments SET attempts = ? WHERE id = ?').run(tries, e.id);
      if (tries < MAX_CERT_TRIES) { note.run(`Finished. The certificate could not be fetched yet (${(err as Error).message.slice(0, 200)}). Trying again.`, nowIso(), nowIso(), e.id); continue; }
      certNote = ` The certificate could not be fetched after ${tries} tries; download it from AeroStudies and add it to the record.`;
    }

    try {
      // The item the pilot started it from, and any other item the course counts for that they hold.
      const items = [...new Set([e.item_id, ...itemsToFile(db, c.id, e.module_id, e.pilot_id).items])];
      const res = db.transaction(() => fileAll(d, c, { pilot_id: e.pilot_id, items, completed_at: progress.completedAt ?? nowIso(), course: e.course, module_id: e.module_id }, pdf, certNote, (res, itemId) => {
        audit(db, { actorLabel: SYSTEM, action: 'aerostudies.filed', entity: 'record', entityId: res.recordId, detail: { pilotId: e.pilot_id, itemId, module: e.module_id, completedOn: res.completedOn, status: res.status, documentId: res.documentId, enrolment: e.id } });
      }, (first, note) => {
        db.prepare("UPDATE lms_enrolments SET state = 'filed', note = ?, record_id = ?, updated_at = ? WHERE id = ?").run(note, first.recordId, nowIso(), e.id);
      }))();
      for (const id of res.documentIds) void docs.flush(id).catch(() => {});
      filed++;
    } catch (err) {
      if (!(err instanceof RecordError)) throw err;
      db.prepare("UPDATE lms_enrolments SET state = 'failed', note = ?, updated_at = ? WHERE id = ?").run(err.message, nowIso(), e.id);
    }
  }
  return filed;
}

export interface PilotCourse { name: string; enrolled: boolean; percent: number; blocked?: string }

/** For the pilot's own binder: which items have an AeroStudies course they can start (the initial or the recurrent
 *  one, by what they need), and how far they have got. blocked: they need the initial and none is linked. */
export function coursesFor(db: DB, pilotId: number): Map<number, PilotCourse> {
  const out = new Map<number, PilotCourse>();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lms_enrolments'").get()) return out;
  const c = currentConnection(db);
  if (!c || c.status !== 'connected') return out;
  const items = db.prepare(`SELECT DISTINCT l.item_id FROM lms_course_items l JOIN assignments a ON a.item_id = l.item_id AND a.pilot_id = ? AND a.status = 'active' WHERE l.connection_id = ?`).all(pilotId, c.id) as { item_id: number }[];
  for (const { item_id } of items) {
    const got = courseForPilot(db, c.id, item_id, pilotId);
    if (got.course) out.set(item_id, { name: got.course.name, enrolled: false, percent: 0 });
    else if (got.linked) out.set(item_id, { name: '', enrolled: false, percent: 0, blocked: NO_INITIAL });
  }
  const open = db.prepare(`SELECT e.item_id, e.percent, k.name FROM lms_enrolments e LEFT JOIN lms_courses k ON k.connection_id = e.connection_id AND k.module_id = e.module_id
    WHERE e.connection_id = ? AND e.pilot_id = ? AND e.state = 'enrolled' ORDER BY e.id`).all(c.id, pilotId) as { item_id: number; percent: number; name: string | null }[];
  for (const e of open) { const k = out.get(e.item_id); if (k) out.set(e.item_id, { name: e.name ?? k.name, enrolled: true, percent: e.percent }); }
  return out;
}

const triedToday = new Map<string, string>(); // pilot|item: the day an automatic assignment failed, so it is tried once a day

/** Auto Recurrent, the binder's way: when an item a pilot holds comes into its renewal window (Settings, 90 days) or
 *  has expired, the next course in the item's plan is assigned by itself, once. Only for pilots who are renewing: a
 *  first course is always started by a person. A course AeroStudies has already assigned is used as it is. Off until
 *  an admin turns it on. Returns how many were assigned. */
export async function autoAssign(d: AeroDeps, c: ConnectionRow, max = 25): Promise<number> {
  const { db } = d;
  if (!(c as ConnectionRow & { auto_assign?: number }).auto_assign) return 0;
  const window = getSettings(db).renewalWindowDays || 90;
  const day = today();
  // The record each active pilot holds for each item that has a course plan, where none is waiting for approval.
  const rows = db.prepare(`SELECT a.pilot_id, a.item_id, MAX(r.expires_on) AS expires_on, MAX(r.completed_on) AS completed_on FROM assignments a
    JOIN pilots p ON p.id = a.pilot_id AND p.status = 'active'
    JOIN records r ON r.pilot_id = a.pilot_id AND r.item_id = a.item_id AND r.status = 'approved'
    WHERE a.status = 'active' AND a.item_id IN (SELECT item_id FROM lms_course_items WHERE connection_id = ?)
      AND NOT EXISTS (SELECT 1 FROM records q WHERE q.pilot_id = a.pilot_id AND q.item_id = a.item_id AND q.status = 'pending')
    GROUP BY a.pilot_id, a.item_id HAVING MAX(r.expires_on) IS NOT NULL ORDER BY expires_on`).all(c.id) as { pilot_id: number; item_id: number; expires_on: string; completed_on: string | null }[];
  let n = 0;
  for (const r of rows) {
    if (n >= max) break;
    if (daysBetween(day, r.expires_on) > window) continue;
    const key = `${r.pilot_id}|${r.item_id}`;
    if (triedToday.get(key) === day) continue;
    // Once per record: not again after it was assigned (and perhaps withdrawn) since the record they hold was made.
    if (db.prepare('SELECT 1 FROM lms_enrolments WHERE connection_id = ? AND pilot_id = ? AND item_id = ? AND created_at > ?').get(c.id, r.pilot_id, r.item_id, r.completed_on ?? '')) continue;
    if (needFor(db, r.pilot_id, r.item_id).need !== 'recurrent' || !courseForPilot(db, c.id, r.item_id, r.pilot_id).course) continue;
    try {
      const got = await enrol(d, { pilotId: r.pilot_id, itemId: r.item_id, by: c.created_by });
      audit(db, { actorLabel: SYSTEM, action: 'aerostudies.auto_assigned', entity: 'integration', entityId: got.id, detail: { pilotId: r.pilot_id, itemId: r.item_id, course: got.course, expiresOn: r.expires_on } });
      n++;
    } catch (e) {
      if (e instanceof AeroError && e.expired) throw e;
      triedToday.set(key, day); // not in AeroStudies, no e-mail, AeroStudies down: again tomorrow
    }
  }
  return n;
}
