// How the binder talks to AeroStudies (Ascent). Everything goes through this one interface so that
//   - the browser never talks to AeroStudies and never sees a key or token (only this server does), and
//   - the calls can be replaced by the in-memory fake in tests and the demo.
//
// AeroStudies API v4 (api.aerostudies.com/documentation, "Aerostudies API - V4", read 8 Dec 2026):
//   OAuth, on https://api.aerostudies.com (JSON bodies):
//     GET  /oauth/authorize?client_id&redirect_uri         the Registrar approves the connection (it then shows on
//                                                         ascent.aerostudies.com/main/api/authorize/...)
//     POST /oauth/register  apiId, companyName, applicationName, redirect_uri, callbackEnabled, callbackUri
//     POST /oauth/token     grant_type=authorization_code|refresh_token, code|refresh_token, client_id, client_secret
//   Everything else on https://api.aerostudies.com/api, POST with a JSON body and "Authorization: Bearer <token>":
//     /modules/listModules                     the course list
//     /users/listAll, /users/getByEmail        Ascent's people (userID, email)
//     /training/progress/users                 progress for many people (completed rows carry certificatePdfLink)
//     /training/assign, /training/progress, /training/generateCertificate, /training/generateExamDetailPdf,
//     /training/withdraw                       one person and one course: { userId, moduleId, trainingId (the same number), withdraws: [...] }
//     /users/generateOtp                       a one-time link that signs one person in to Ascent: { userId }
//     /tokens/inventory                        AeroStudies' tokens (licences) left, by kind
//   Errors: { status: "error", error, message, errors: { field: [..] } }, and sometimes 200 with status "failed" and
//   the reasons under data. Either is a refusal, whatever the HTTP code.
//   600 requests a minute at most (429 beyond that).
// Callbacks (when the client has them on) POST { Action: { type, method }, Data } to the callback address.
//
// What it changes in AeroStudies: assigning a course (a pilot pressing Start the course, an admin enrolling them, or the
// automatic next course when that is switched on) and withdrawing one; and, from "Keep in step" (keepInStep.ts), only
// what an admin ticked in its preview (or the automatic changes, when that switch is on): creating a pilot's account,
// suspending or unsuspending it, changing its e-mail or name, and putting licence, medical and passport dates in its
// Documents. It never archives or deletes anyone, and never requests tokens.
import { settingOrSecret } from '../../config.js';

export interface AeroTokens { accessToken: string; refreshToken?: string | null; expiresAt?: string | null }
export interface AeroClient { clientId: string; clientSecret: string }
export interface AeroPerson { id: string; email: string | null; name: string | null }
export interface AeroCourse { id: string; name: string; status?: string | null; number?: string | null; createdOn?: string | null }
export interface AeroCompletion {
  key: string;                 // stable id for this person + course attempt
  lmsUserId: string;
  email?: string | null;
  name?: string | null;
  moduleId: string;
  moduleName?: string | null;
  percent: number;             // 0-100
  completedAt?: string | null; // ISO date-time, when percent is 100
  raw?: unknown;               // what AeroStudies sent, for the certificate call
}

export interface AeroAdapter {
  /** What the server has been given (never the values themselves). */
  setup(): { apiIdSet: boolean; clientPreset: boolean; baseUrl: string; found: Record<string, string>; shapes: Record<string, string>; said: Record<string, string> };
  /** Asks for AeroStudies' callbacks too (sent to redirectUri); callbacks says whether AeroStudies took that. */
  register(o: { companyName: string; applicationName: string; redirectUri: string }): Promise<AeroClient & { callbacks?: boolean }>;
  authorizeUrl(client: AeroClient, redirectUri: string, state: string): string;
  exchangeCode(client: AeroClient, code: string, redirectUri: string): Promise<AeroTokens>;
  refresh(client: AeroClient, refreshToken: string): Promise<AeroTokens>;
  listCourses(t: AeroTokens): Promise<AeroCourse[]>;
  /** Everyone in the company's AeroStudies (Ascent) account. */
  listPeople(t: AeroTokens): Promise<AeroPerson[]>;
  /** Courses these people started or finished, assigned in the last year. */
  listCompletions(t: AeroTokens, o: { since?: string | null; people: AeroPerson[] }): Promise<AeroCompletion[]>;
  /** The completion certificate as a PDF, or null if AeroStudies has none. */
  certificate(t: AeroTokens, c: AeroCompletion): Promise<Buffer | null>;
  /** The exam report PDF for a finished course from the list (null if the course has no exam). */
  examReport(t: AeroTokens, c: AeroCompletion): Promise<Buffer | null>;
  /** AeroStudies' tokens (licences) left, by kind, or null if AeroStudies will not say. */
  tokenInventory(t: AeroTokens): Promise<AeroTokenCount[] | null>;
  // Enrolling (Training): one person and one course. The handle names both, so the calls below need nothing else.
  /** Assigns a course to a person in AeroStudies: the one given (userId, a match the binder already has), or the
   *  first of these e-mails that AeroStudies knows. Returns a handle for it, who it was, and whether AeroStudies said
   *  the course was assigned already. It makes no sign-in link: that is signInLink, for the pilot alone. */
  assignTraining(t: AeroTokens, o: { userId?: string | null; emails: string[]; moduleId: string }): Promise<{ token: string; userId: string; already: boolean }>;
  /** How far the person has got. */
  trainingProgress(t: AeroTokens, token: string): Promise<TrainingProgress>;
  /** The certificate PDF of a finished course (null if AeroStudies has none). */
  trainingCertificate(t: AeroTokens, token: string): Promise<Buffer | null>;
  /** The exam report PDF (null if the course has no exam). */
  trainingExamPdf(t: AeroTokens, token: string): Promise<Buffer | null>;
  /** A one-time link that signs the person in to Ascent and opens the course's page. Made fresh each time, only when
   *  the pilot themself asks to open the course, and never stored: whoever holds it is signed in as that person.
   *  course: false leaves the course page out (the pilot lands on their training): for when AeroStudies does not show
   *  the course on the person's training, where the course page would only say "An error occurred". */
  signInLink(t: AeroTokens, token: string, o?: { course?: boolean }): Promise<string>;
  /** Takes the course away from the person. */
  withdrawTraining(t: AeroTokens, token: string): Promise<void>;
  /** Accounts and Documents (Keep in step). */
  directory: AeroDirectory;
}

export interface TrainingProgress { complete: boolean; percent: number; completedAt: string | null }

/** One person's account, as /users/get gives it (names apart, for /users/update, which needs the last name). */
export interface AeroAccount { id: string; email: string | null; firstName: string | null; lastName: string | null }
/** A document type in AeroStudies' Documents (Licences and Endorsements): "Medical Certificate - Class 1". */
export interface AeroDocType { id: string; name: string }
/** One document on one person (LicenseAndEndorsement). assignmentId is AeroStudies' own id for it (its "courseID"). */
export interface AeroDocument {
  assignmentId: string; documentId: string; name: string | null;
  issued: string | null;   // YYYY-MM-DD
  expires: string | null;  // YYYY-MM-DD
  active: boolean;
}
/** The dates the binder puts on a document. */
export interface AeroDocDates { issued: string | null; expires: string | null; note?: string | null }

/** Accounts and Documents, for Keep in step. Separate from AeroAdapter so the training calls stay as they were. */
export interface AeroDirectory {
  /** The person AeroStudies has for this e-mail, or null. */
  findPerson(t: AeroTokens, email: string): Promise<AeroPerson | null>;
  getPerson(t: AeroTokens, id: string): Promise<AeroAccount>;
  /** Creates the account and returns its AeroStudies id. */
  createPerson(t: AeroTokens, p: { email: string; firstName: string; lastName: string }): Promise<string>;
  /** Changes the e-mail, the name, or takes a suspension off (suspended: false). Everything else is sent as it is. */
  updatePerson(t: AeroTokens, id: string, change: { email?: string; firstName?: string; lastName?: string; suspended?: boolean }): Promise<void>;
  suspendPerson(t: AeroTokens, id: string, reason: string): Promise<void>;
  listDocTypes(t: AeroTokens): Promise<AeroDocType[]>;
  createDocType(t: AeroTokens, name: string): Promise<AeroDocType>;
  /** The documents on one person. */
  listDocuments(t: AeroTokens, userId: string): Promise<AeroDocument[]>;
  /** Puts a document on a person; returns AeroStudies' id for it. */
  assignDocument(t: AeroTokens, userId: string, documentId: string, d: AeroDocDates): Promise<string>;
  updateDocument(t: AeroTokens, userId: string, documentId: string, assignmentId: string, d: AeroDocDates): Promise<void>;
}

export interface AeroTokenCount { kind: string; total: number; used: number; available: number }

export class AeroError extends Error {
  /** answered: AeroStudies itself said no (its JSON error), as opposed to a wrong address or a server that is down. */
  constructor(message: string, public status?: number, public expired = false, public answered = false) { super(message); }
  /** The fields AeroStudies said were missing or wrong, as it names them ("assignments.0.courseID"). */
  fields: string[] = [];
}

export interface AeroConfig {
  apiId?: string;              // PB_AEROSTUDIES_API_ID: Ascent > Utilities > API Management > API Access ID (secret)
  clientId?: string;           // PB_AEROSTUDIES_CLIENT_ID / _SECRET: only if AeroStudies issues the client by hand
  clientSecret?: string;
  baseUrl: string;             // PB_AEROSTUDIES_URL, default https://ascent.aerostudies.com (where people take courses)
  oauthUrl: string;            // PB_AEROSTUDIES_OAUTH_URL, default https://api.aerostudies.com (authorize, register, token)
  apiUrls: string[];           // PB_AEROSTUDIES_API_URL, default https://api.aerostudies.com/api
  paths: Paths;
  syncMinutes: number;         // PB_AEROSTUDIES_SYNC_MINUTES, default 2 (1 at the least)
  retryWaitMs?: number;        // how long to wait before the one retry (1 second; the tests shorten it)
}

export interface Paths {
  listModules: string[]; listUsers: string[]; userByEmail: string[]; progressUsers: string[];
  assign: string[]; progress: string[]; certificate: string[]; exam: string[]; withdraw: string[]; otp: string[]; tokens: string[];
  getUser: string[]; createUser: string[]; updateUser: string[]; suspendUser: string[];
  listDocTypes: string[]; createDocType: string[]; listDocuments: string[]; assignDocument: string[]; updateDocument: string[];
}
export const DEFAULT_PATHS: Paths = {
  listModules: ['/modules/listModules'],
  listUsers: ['/users/listAll'],
  userByEmail: ['/users/getByEmail'],
  progressUsers: ['/training/progress/users'],
  assign: ['/training/assign'],
  progress: ['/training/progress'],
  certificate: ['/training/generateCertificate'],
  exam: ['/training/generateExamDetailPdf'],
  withdraw: ['/training/withdraw'],
  otp: ['/users/generateOtp'],
  tokens: ['/tokens/inventory'],
  getUser: ['/users/get'],
  createUser: ['/users/create'],
  updateUser: ['/users/update'],
  suspendUser: ['/users/suspend'],
  listDocTypes: ['/document/listDocuments'],
  createDocType: ['/document/create'],
  listDocuments: ['/document/listAssigned'],
  assignDocument: ['/document/assign'],
  updateDocument: ['/document/updateAssignment'],
};

const env = (n: string) => { const v = process.env[n]; return v === undefined || v.trim() === '' ? undefined : v.trim(); };

export function loadAeroConfig(): AeroConfig {
  const baseUrl = (env('PB_AEROSTUDIES_URL') ?? 'https://ascent.aerostudies.com').replace(/\/+$/, '');
  let paths = { ...DEFAULT_PATHS };
  const p = env('PB_AEROSTUDIES_PATHS');
  if (p) {
    let given: Record<string, string | string[]>;
    try { given = JSON.parse(p); } catch { throw new Error('PB_AEROSTUDIES_PATHS must be JSON, for example {"progressUsers":"/training/progress/users"}.'); }
    for (const k of Object.keys(DEFAULT_PATHS) as (keyof Paths)[]) if (given[k]) paths[k] = ([] as string[]).concat(given[k]);
  }
  // https only (plain http is accepted for this computer itself, for trying it against a local stand-in).
  const oauthUrl = (env('PB_AEROSTUDIES_OAUTH_URL') ?? 'https://api.aerostudies.com').replace(/\/+$/, '');
  for (const u of [baseUrl, oauthUrl, env('PB_AEROSTUDIES_API_URL')]) if (u && !/^https:\/\//.test(u) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(u)) throw new Error('AeroStudies addresses must start with https://');
  const minutes = Number(env('PB_AEROSTUDIES_SYNC_MINUTES') ?? 2);
  const apiUrl = env('PB_AEROSTUDIES_API_URL')?.replace(/\/+$/, '');
  return {
    apiId: env('PB_AEROSTUDIES_API_ID') ?? settingOrSecret('PB_AEROSTUDIES_API_ID')?.trim(), // secrets.pbe on the Windows server (pb.cmd aerostudies-key)
    clientId: env('PB_AEROSTUDIES_CLIENT_ID'),
    clientSecret: env('PB_AEROSTUDIES_CLIENT_SECRET'),
    baseUrl,
    oauthUrl,
    apiUrls: [apiUrl ?? 'https://api.aerostudies.com/api'],
    paths,
    syncMinutes: Number.isFinite(minutes) && minutes >= 1 ? Math.min(Math.round(minutes), 24 * 60) : 2,
  };
}

// ---------- reading AeroStudies' answers ----------
// The documented answers are not consistent (userId / userID, results sometimes under "data"), so fields are looked
// up by any of their known spellings.
const pick = (o: any, ...names: string[]) => { for (const n of names) if (o?.[n] != null && o[n] !== '') return o[n]; return undefined; };
const isYes = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';
const isNo = (v: unknown) => v === false || v === 0 || v === '0' || v === 'false';
const unwrap = (b: any) => (b && typeof b === 'object' && !Array.isArray(b) && 'data' in b ? b.data : b);
const asList = (b: any): any[] => {
  const d = unwrap(b);
  if (Array.isArray(d)) return d;
  if (d && typeof d === 'object') {
    for (const k of ['items', 'results', 'list', 'Course', 'courses', 'Training', 'training']) if (Array.isArray(d[k])) return d[k];
    return Object.values(d).filter((v) => v && typeof v === 'object');
  }
  return [];
};

export function readCourse(c: any): AeroCourse | null {
  const src = c?.Course ?? c;
  const id = pick(src, 'courseID', 'courseId', 'id', 'moduleId', 'module_id');
  const name = pick(src, 'course_name', 'name', 'title');
  if (id == null || !name) return null;
  const made = pick(src, 'date_created', 'created_at', 'dateCreated');
  const createdOn = made != null && /^\d{4}-\d{2}-\d{2}/.test(String(made)) ? String(made).slice(0, 10) : null;
  return { id: String(id), name: String(name), status: pick(src, 'status') != null ? String(pick(src, 'status')) : null, number: pick(src, 'number', 'course_number') != null ? String(pick(src, 'number', 'course_number')) : null, createdOn };
}

export function readCompletion(r: any): AeroCompletion | null {
  const student = r?.Student ?? r?.student ?? r?.User ?? r?.user ?? r;
  const module = r?.Module ?? r?.module ?? r?.Course ?? r?.course ?? r;
  const progress = r?.Progress ?? r?.progress ?? r;
  const lmsUserId = pick(student, 'userID', 'userId', 'systemUserId', 'studentID', 'studentId', 'id') ?? pick(r, 'userID', 'userId', 'studentID');
  const moduleId = pick(module, 'courseID', 'courseId', 'moduleID', 'moduleId', 'id') ?? pick(r, 'courseID', 'moduleId');
  if (lmsUserId == null || moduleId == null) return null;
  const done = pick(progress, 'isComplete', 'completed', 'is_complete');
  let percent = Number(pick(progress, 'percentComplete', 'percentageComplete', 'percent', 'progress') ?? (done === true || done === 1 || done === '1' ? 100 : 0));
  if (!Number.isFinite(percent)) percent = 0;
  const completedRaw = pick(progress, 'dateCompleted', 'date_completed', 'completedAt', 'completed_at') ?? pick(r, 'dateCompleted', 'date_completed');
  const completedAt = completedRaw ? toIso(String(completedRaw)) : null;
  if (completedAt && isYes(done)) percent = 100;
  // AeroStudies says it is not complete (a hybrid course whose practical is still to be confirmed shows 100% of the
  // online part): never finished, whatever the percentage.
  if (isNo(done)) percent = Math.min(percent, 99);
  const first = pick(student, 'firstName', 'first_name'), last = pick(student, 'lastName', 'last_name');
  const own = pick(r, 'trainingID', 'trainingId', 'token', 'enrollmentId');
  return {
    key: own != null ? `t:${own}` : `u:${lmsUserId}|m:${moduleId}|d:${completedAt ?? 'open'}`,
    lmsUserId: String(lmsUserId),
    email: pick(student, 'email', 'Email') ?? null,
    name: [first, last].filter(Boolean).join(' ') || pick(student, 'name') || null,
    moduleId: String(moduleId),
    moduleName: pick(module, 'course_name', 'name') ?? null,
    percent: Math.max(0, Math.min(100, Math.round(percent))),
    completedAt: percent >= 100 ? completedAt : null,
    raw: r,
  };
}

/** AeroStudies dates come as "2026-11-27 21:00:23" (UTC assumed), ISO, or Unix seconds. */
export function toIso(s: string): string | null {
  if (/^\d{9,11}$/.test(s)) return new Date(Number(s) * 1000).toISOString();
  const t = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// ---------- over HTTPS ----------
/** One person and one course, as the Training calls take them. AeroStudies' guide names the course "trainingId", but
 *  /training/progress answers "The module id field is required" to that (seen on the beta, 9 December), so the course
 *  is sent under both names: each call reads the one it knows. */
type Course = { userId: number; trainingId: number; moduleId: number; courseID: number };
const course = (userId: number | string, moduleId: number | string): Course => ({ userId: Number(userId), trainingId: Number(moduleId), moduleId: Number(moduleId), courseID: Number(moduleId) });

/** The same request with the fields AeroStudies said were missing filled in, when they are ones the binder knows:
 *  the person (any spelling of "user id") or the course ("course", "module" or "training" id), at the top or inside
 *  a list ("assignments.0.courseID"). Null if there is nothing it can add. AeroStudies' guide and its real field
 *  names differ from call to call, so its own answer is the best guide to what it wants. */
export function fillMissing(body: Record<string, unknown>, fields: string[]): Record<string, unknown> | null {
  const out = JSON.parse(JSON.stringify(body)) as Record<string, any>;
  const norm = (k: string) => k.replace(/[^a-z]/gi, '').toLowerCase();
  let changed = false;
  for (const f of fields) {
    const path = f.split('.');
    const name = norm(path[path.length - 1]);
    const value = /^(user|student)id$/.test(name) ? body.userId : /^(course|module|training)id$/.test(name) ? body.moduleId : undefined;
    if (value == null) continue;
    let at: any = out;
    for (const seg of path.slice(0, -1)) at = at == null ? undefined : at[seg];
    // a list of bare ids where AeroStudies wants objects: [501] becomes [{ courseID: 501 }]
    if ((at == null || typeof at !== 'object') && path.length === 3 && Array.isArray(out[path[0]]) && /^\d+$/.test(path[1])) { at = out[path[0]][Number(path[1])] = {}; }
    if (!at || typeof at !== 'object' || at[path[path.length - 1]] != null) continue;
    at[path[path.length - 1]] = value;
    changed = true;
  }
  return changed ? out : null;
}
/** The handle of one person's course: their AeroStudies user id and the module id, and the course's own page in
 *  Ascent when AeroStudies named it on assigning. */
const handle = (userId: string, moduleId: string, learn?: string | null) => JSON.stringify({ u: userId, m: moduleId, ...(learn ? { l: learn } : {}) });
function readHandle(token: string): Course {
  let h: any;
  try { h = JSON.parse(token); } catch { h = null; }
  const userId = Number(h?.u), trainingId = Number(h?.m);
  if (!Number.isFinite(userId) || !Number.isFinite(trainingId)) throw new AeroError('This enrolment was made the old way (Express) and cannot be checked. Withdraw it and enrol again.', 400);
  return course(userId, trainingId);
}
const learnOf = (token: string): string | null => { try { const l = JSON.parse(token)?.l; return typeof l === 'string' && LEARN.test(l) ? l : null; } catch { return null; } };

// Ascent's page for one person's course is /student/learn/<module id> (https://ascent.aerostudies.com/student/learn/31033).
// It shows "An error occurred" when the course is not on that person's training, which is what happened on 9 December
// while assignments were not landing. If AeroStudies names another page in an answer (plain, or inside a base64
// "redirect"), that one is used instead.
const LEARN = /^\/student\/learn\/\d+$/;
const LEARN_IN = /\/student\/learn\/(\d+)(?![\w-])/;
function learnInText(s: string): string | null {
  const m = LEARN_IN.exec(s);
  if (m) return `/student/learn/${m[1]}`;
  // base64 pieces: a "redirect=" value, or the whole of a short string
  const pieces = [...s.matchAll(/[?&]redirect=([^&#\s]+)/g)].map((x) => { try { return decodeURIComponent(x[1]); } catch { return x[1]; } });
  if (s.length <= 400 && /^[A-Za-z0-9+/_=-]{16,}$/.test(s)) pieces.push(s);
  for (const b of pieces) {
    const d = LEARN_IN.exec(Buffer.from(b, 'base64').toString('latin1'));
    if (d) return `/student/learn/${d[1]}`;
  }
  return null;
}
/** The course page AeroStudies names anywhere in an answer ("/student/learn/31033"), or null. `skip` leaves out one
 *  number: the module id, which is known not to be the page's number. */
export function learnPathIn(answer: unknown, skip?: number | string, depth = 0): string | null {
  if (typeof answer === 'string') { const p = learnInText(answer); return p && (skip == null || p !== `/student/learn/${skip}`) ? p : null; }
  if (!answer || typeof answer !== 'object' || depth > 6) return null;
  for (const v of Object.values(answer as object).slice(0, 500)) { const p = learnPathIn(v, skip, depth + 1); if (p) return p; }
  return null;
}

export function httpAdapter(cfg: AeroConfig, fetchFn: typeof fetch = fetch): AeroAdapter {
  // retry: 'read' for calls that change nothing in AeroStudies. Those are tried once more when AeroStudies is briefly
  // unreachable (502, 503, 504). "Too many requests" (429) is tried once more for every call, since AeroStudies did
  // not act on it. A call that changes something is never repeated after a failure that may have gone through.
  async function call(url: string, body: Record<string, unknown>, token?: AeroTokens, retry: 'read' | 'write' = 'write'): Promise<any> {
    const send = () => fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(token ? { authorization: `Bearer ${token.accessToken}` } : {}) },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
    let res = await send();
    if (res.status === 429 || (retry === 'read' && [502, 503, 504].includes(res.status))) {
      const after = Number(res.headers.get('retry-after'));
      await res.arrayBuffer().catch(() => {});
      await new Promise((r) => setTimeout(r, Math.min(Number.isFinite(after) && after > 0 ? after * 1000 : cfg.retryWaitMs ?? 1000, 5000)));
      res = await send();
    }
    return answer(url, res);
  }
  /** What AeroStudies said was wrong: its message, and what it said about each field ("errors", or "data" on a
   *  failed answer: { "User.email": ["The user.email has already been taken."] }). */
  const saidIn = (body: any): string => {
    const parts: string[] = [];
    for (const v of [body?.message, typeof body?.error === 'string' ? body.error : body?.error?.message, body?.error_description]) if (typeof v === 'string' && v && !parts.includes(v)) parts.push(v);
    for (const bag of [body?.errors, body?.status && body.status !== 'success' ? body?.data : null]) {
      if (typeof bag === 'string' && bag) parts.push(bag);
      else if (bag && typeof bag === 'object') for (const v of Object.values(bag).flat()) if (typeof v === 'string' && v && !parts.includes(v)) parts.push(v);
    }
    return parts.join(' ').slice(0, 300);
  };
  async function answer(url: string, res: Response): Promise<any> {
    const text = await res.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (res.status === 401 || body?.error === 'invalid_grant' || body?.error === 'invalid_token') throw new AeroError('AeroStudies no longer accepts this connection. Approve it again.', 401, true);
    // AeroStudies does not always use an error code: a refused call can come back as 200 with status "error" or
    // "failed" (its guide shows both). Those are refusals, never taken as done.
    // A third kind of refusal: 200 with nothing but what is wrong with each field ({ moduleId: ["The module id field
    // is required."] }), no status at all. /training/progress did this on the beta and it was read as "0%".
    const bag = !!body && typeof body === 'object' && !Array.isArray(body) && !('status' in body) && !('data' in body) && Object.keys(body).length > 0
      && Object.values(body).every((v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string'));
    const fields = bag ? Object.keys(body) : [];
    if (bag) body = { status: 'failed', data: body };
    const refused = typeof body?.status === 'string' && /^(error|errors|fail|failed|failure)$/i.test(body.status);
    if (!res.ok || refused) {
      // What AeroStudies said, so the page can show it: its own message, or the start of the page it sent.
      const said = saidIn(body) || (body === null ? plainStart(text) : '');
      const err = new AeroError(`AeroStudies answered ${res.status} at ${url.replace(/\?.*$/, '')}${said ? `: ${said}` : refused ? `: ${String(body.status)}` : ''}`, bag ? 422 : res.ok ? 400 : res.status, false, body !== null && typeof body === 'object');
      for (const b of [body?.errors, body?.data]) if (refused && b && typeof b === 'object' && !Array.isArray(b)) for (const k of Object.keys(b)) if (!fields.includes(k)) fields.push(k);
      err.fields = fields;
      throw err;
    }
    if (body === null) throw new AeroError(`AeroStudies sent an answer that is not JSON (${url.replace(/\?.*$/, '')}).`, 404);
    return body;
  }
  const tokens = (b: any): AeroTokens => {
    const d = unwrap(b);
    const accessToken = pick(d, 'access_token', 'accessToken');
    if (!accessToken) throw new AeroError('AeroStudies did not send an access token.');
    const exp = Number(pick(d, 'expires_in', 'expiresIn'));
    return { accessToken: String(accessToken), refreshToken: pick(d, 'refresh_token', 'refreshToken') ?? null, expiresAt: Number.isFinite(exp) && exp > 0 ? new Date(Date.now() + exp * 1000).toISOString() : null };
  };

  // The address that answered for each kind of call, and the field names it sent (never the values).
  const found: Record<string, string> = {};
  const shapes: Record<string, string> = {};
  // AeroStudies' own words in its last answer to each kind of call (its status and message, or its refusal), with
  // any e-mail address taken out: what to read when a call is accepted but nothing happens in Ascent.
  const said: Record<string, string> = {};
  const words = (v: string) => v.replace(/[^\s@<>"']+@[^\s@<>"']+/g, '(e-mail)').slice(0, 300);
  const join = (base: string, p: string) => `${base}${p.startsWith('/') ? p : `/${p}`}`;
  /** The course's own page in Ascent for this person: the one AeroStudies named on assigning, if it named one,
   *  else /student/learn/<module id>. */
  const coursePath = (token: string): string => learnOf(token) ?? `/student/learn/${readHandle(token).moduleId}`;
  /** A one-time sign-in link for the person (AeroStudies' Generate OTP) that opens the course itself: the link's
   *  redirect (a whole address, base64, as in AeroStudies' example) is set to the course's page. It works once and
   *  expires, so it is made fresh each time and never stored. Without one, the course page itself (Ascent asks them to
   *  sign in first). */
  async function loginLink(t: AeroTokens, token: string, deep: boolean): Promise<string> {
    const { userId } = readHandle(token);
    const page = deep ? `${cfg.baseUrl}${coursePath(token)}` : null;
    try {
      const d = unwrap(await api('otp', page ? { userId, redirect: page } : { userId }, t));
      let link = pick(d, 'link', 'url', 'otpLink');
      if (typeof link === 'string' && /^http:\/\/[^/]*aerostudies\.com\//.test(link)) link = link.replace(/^http:/, 'https:');
      if (typeof link === 'string' && /^https:\/\//.test(link)) {
        if (!page) return link;
        const u = new URL(link);
        u.searchParams.set('redirect', Buffer.from(page).toString('base64'));
        return u.toString();
      }
    } catch (e) { if (!(e instanceof AeroError) || e.expired) throw e; }
    return page ?? `${cfg.baseUrl}/main/auth/signin`;
  }
  /** What an accepted answer says it did not do: anything under "failed", "errors", "rejected", "skipped" or "not
   *  assigned" (its own words, shortened), or null. */
  const notDone = (d: any): string | null => {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
    for (const [k, v] of Object.entries(d)) {
      if (!/^(failed|failures|errors?|rejected|skipped|not_?assigned|unassigned)$/i.test(k)) continue;
      if (v == null || v === false || v === 0 || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Object.keys(v as object).length)) continue;
      return (typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 300);
    }
    return null;
  };
  /** Assigns one course to one person. The guide shows { userId, trainingId }, but AeroStudies answered "The
   *  assignments field is required." to that, and then "The assignments.0.courseID field is required." (beta, 9
   *  December 2026). So what is sent is { userId, assignments: [{ courseID }] }, with the course under its other
   *  names as well; and if AeroStudies names another missing field the binder knows, ask() fills it in. The
   *  documented body is tried last. Only a 422 (a field missing or wrong: nothing was assigned) moves on; if nothing
   *  is taken, the answer that says most about the list is the one passed on. */
  async function assign(c: Course, t: AeroTokens): Promise<any> {
    const refusals: AeroError[] = [];
    for (const body of [{ ...c, assignments: [{ ...c, courseId: c.moduleId }] }, c]) {
      try {
        const b = await ask('assign', body, t);
        // "success" that lists what it did not assign is a refusal too (never repeated: part of it may have landed).
        const not = notDone(unwrap(b));
        if (not) { said.assign = words(`accepted, but: ${not}`); throw new AeroError(`AeroStudies accepted the request but did not assign the course: ${not}`, 400, false, true); }
        return b;
      } catch (e) {
        if (!(e instanceof AeroError) || e.expired || e.status !== 422) throw e;
        refusals.push(e);
      }
    }
    throw refusals.find((e) => /assignments\.\d/.test(e.message)) ?? refusals[refusals.length - 1];
  }
  const WRITES: (keyof Paths)[] = ['assign', 'withdraw', 'createUser', 'updateUser', 'suspendUser', 'createDocType', 'assignDocument', 'updateDocument'];
  async function api(kind: keyof Paths, body: Record<string, unknown>, t: AeroTokens): Promise<any> {
    const tried: string[] = [];
    const urls = found[kind] ? [found[kind]] : cfg.apiUrls.flatMap((b) => cfg.paths[kind].map((p) => join(b, p)));
    for (const url of urls) {
      try {
        const b = await call(url, body, t, WRITES.includes(kind) ? 'write' : 'read');
        found[kind] = url;
        shapes[kind] = describeShape(b).slice(0, 800);
        said[kind] = words([b?.status, b?.message].filter((v) => typeof v === 'string' && v).join(': ') || 'no status or message');
        return b;
      } catch (e) {
        // Only a missing address moves on to the next one. "Not found" said by AeroStudies itself (no such person,
        // course not assigned) is its answer, and is passed on as it is.
        if (e instanceof AeroError && e.answered) said[kind] = words(e.message);
        if (!(e instanceof AeroError) || e.expired || e.answered || ![404, 405].includes(e.status ?? 0) || found[kind]) throw e;
        tried.push(url);
      }
    }
    throw new AeroError(`AeroStudies has none of the addresses tried for ${kind}: ${tried.join(', ')}. Ask AeroStudies for the right one and set it in PB_AEROSTUDIES_PATHS (docs/AEROSTUDIES.md).`, 404);
  }
  /** api(), and when AeroStudies answers that a field it names is missing (422: nothing was done), once more with
   *  that field filled in, three times at most. */
  async function ask(kind: keyof Paths, body: Record<string, unknown>, t: AeroTokens): Promise<any> {
    let b = body;
    for (let round = 0; ; round++) {
      try { return await api(kind, b, t); } catch (e) {
        const next = e instanceof AeroError && !e.expired && e.status === 422 && round < 3 ? fillMissing(b, e.fields) : null;
        if (!next) throw e;
        b = next;
      }
    }
  }
  /** ask() for the Accounts and Documents calls, whose request bodies the guide does not show: when AeroStudies names a
   *  missing field that is one of the values given (under any spelling), it is filled in and asked again. */
  async function askFor(kind: keyof Paths, body: Record<string, unknown>, t: AeroTokens, values: Record<string, unknown>): Promise<any> {
    let b = body;
    for (let round = 0; ; round++) {
      try {
        const out = await api(kind, b, t);
        const not = notDone(unwrap(out));
        if (not && WRITES.includes(kind)) { said[kind] = words(`accepted, but: ${not}`); throw new AeroError(`AeroStudies accepted the request but did not do it: ${not}`, 400, false, true); }
        return out;
      } catch (e) {
        const next = e instanceof AeroError && !e.expired && e.status === 422 && round < 3 ? fillKnown(b, e.fields, values) : null;
        if (!next) throw e;
        b = next;
      }
    }
  }
  const directory = directoryCalls(askFor);
  const link = (d: any, ...names: string[]) => { const v = typeof d === 'string' ? d : pick(d, ...names); return v ? String(v) : null; };
  const pdfAt = async (d: any, ...names: string[]) => { const l = link(unwrap(d), ...names); return l ? fetchPdf(l, fetchFn) : null; };

  return {
    directory,
    setup: () => ({ apiIdSet: !!cfg.apiId, clientPreset: !!(cfg.clientId && cfg.clientSecret), baseUrl: cfg.baseUrl, found: { ...found }, shapes: { ...shapes }, said: { ...said } }),
    async register(o) {
      if (cfg.clientId && cfg.clientSecret) return { clientId: cfg.clientId, clientSecret: cfg.clientSecret };
      if (!cfg.apiId) throw new AeroError('The AeroStudies API Access ID has not been added to the server settings yet.');
      const base = { apiId: cfg.apiId, companyName: o.companyName, applicationName: o.applicationName, redirect_uri: o.redirectUri, description: 'PTR: pilot training records' };
      // Callbacks go to the same address as the approval (the binder tells them apart by GET and POST). If AeroStudies
      // refuses callbacks, it is registered without them and the binder still checks every 2 minutes.
      let callbacks = true;
      let b: any;
      try { b = unwrap(await call(`${cfg.oauthUrl}/oauth/register`, { ...base, callbackEnabled: true, callbackUri: o.redirectUri })); } catch (e) {
        if (!(e instanceof AeroError) || e.expired || ![400, 422].includes(e.status ?? 0)) throw e;
        callbacks = false;
        b = unwrap(await call(`${cfg.oauthUrl}/oauth/register`, { ...base, callbackEnabled: false }));
      }
      const clientId = pick(b, 'client_id', 'clientId', 'clientID');
      const clientSecret = pick(b, 'client_secret', 'clientSecret');
      if (!clientId || !clientSecret) throw new AeroError(`AeroStudies accepted the request but sent no client id and secret (it sent: ${describeShape(b)}). Create the client in Ascent under Utilities > API Management instead (docs/AEROSTUDIES.md).`);
      return { clientId: String(clientId), clientSecret: String(clientSecret), callbacks };
    },
    authorizeUrl(client, redirectUri, state) {
      const u = new URL(`${cfg.oauthUrl}/oauth/authorize`);
      u.searchParams.set('client_id', client.clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('state', state);
      return u.toString();
    },
    async exchangeCode(client, code, redirectUri) {
      return tokens(await call(`${cfg.oauthUrl}/oauth/token`, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: client.clientId, client_secret: client.clientSecret }));
    },
    async refresh(client, refreshToken) {
      return tokens(await call(`${cfg.oauthUrl}/oauth/token`, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: client.clientId, client_secret: client.clientSecret }));
    },
    async listCourses(t) {
      // Published courses only: AeroStudies marks an active (published) module status 1 (v5's "List active modules"
      // is status=1). Drafts and archived modules are left out.
      return asList(await api('listModules', {}, t)).map(readCourse).filter((c): c is AeroCourse => !!c && (c.status == null || c.status === '1'));
    },
    async listPeople(t) {
      return asList(await api('listUsers', {}, t)).map((u) => {
        const id = pick(u, 'userID', 'userId', 'id');
        const name = [pick(u, 'first_name', 'firstName'), pick(u, 'last_name', 'lastName')].filter(Boolean).join(' ');
        return id == null ? null : { id: String(id), email: pick(u, 'email') ? String(pick(u, 'email')).trim() : null, name: name || null };
      }).filter((p): p is AeroPerson => !!p);
    },
    async listCompletions(t, o) {
      // The progress rows name the person by e-mail only (no id), so whose row it is comes from the people asked
      // about. People whose e-mail is theirs alone are asked for 50 at a time and told apart by it. Anyone with no
      // e-mail, or sharing one, is asked for alone, so their rows can only be theirs. A row that still fits nobody
      // asked about is never guessed at: it is left out and counted (setup().shapes.progressUnplaced).
      const people = [...new Map(o.people.map((p) => [p.id, p])).values()];
      const count = new Map<string, number>();
      for (const p of people) { const e = p.email?.trim().toLowerCase(); if (e) count.set(e, (count.get(e) ?? 0) + 1); }
      const own = people.filter((p) => { const e = p.email?.trim().toLowerCase(); return !!e && count.get(e) === 1; });
      const alone = people.filter((p) => !own.includes(p));
      const groups = [...Array.from({ length: Math.ceil(own.length / 50) }, (_, i) => own.slice(i * 50, i * 50 + 50)), ...alone.map((p) => [p])];
      const out: AeroCompletion[] = [];
      let unplaced = 0;
      for (const group of groups) {
        const idOf = new Map(group.filter((p) => p.email).map((p) => [p.email!.trim().toLowerCase(), p.id]));
        for (let page = 1; page <= 50; page++) {
          const b = await api('progressUsers', { userIds: group.map((p) => Number(p.id)), assignedFrom: '1 year', page, per_page: 100 }, t);
          for (const r of asList(b)) {
            const email = String(pick(r?.Student, 'email') ?? '').trim().toLowerCase();
            const userID = pick(r?.Student, 'userID', 'userId') ?? pick(r, 'userID', 'userId') ?? idOf.get(email) ?? (group.length === 1 ? group[0].id : undefined);
            const c = userID == null ? null : readCompletion({ ...r, userID });
            if (c) out.push(c); else unplaced++;
          }
          const pg = b?.pagination ?? b?.meta;
          if (!pg || !(Number(pg.current_page ?? page) < Number(pg.last_page ?? 0))) break;
        }
      }
      if (unplaced) shapes.progressUnplaced = `${unplaced} row${unplaced === 1 ? '' : 's'} named nobody the binder asked about`; else delete shapes.progressUnplaced;
      return out;
    },
    async certificate(t, c) {
      // Finished rows from the progress list carry the link already; otherwise AeroStudies makes one.
      const given = pick((c.raw as any)?.Progress, 'certificatePdfLink');
      if (given) return fetchPdf(String(given), fetchFn);
      return pdfAt(await ask('certificate', course(c.lmsUserId, c.moduleId), t), 'certificatePdfLink', 'pdfLink', 'link', 'url');
    },
    async examReport(t, c) {
      return pdfAt(await ask('exam', course(c.lmsUserId, c.moduleId), t), 'examPdfLink', 'pdfLink', 'link', 'url');
    },
    async tokenInventory(t) {
      try {
        const out = asList(await api('tokens', {}, t)).map((r) => ({ kind: String(pick(r, 'tokenType', 'type') ?? ''), total: Number(pick(r, 'Total', 'total') ?? 0), used: Number(pick(r, 'Used', 'used') ?? 0), available: Number(pick(r, 'Available', 'available') ?? 0) }))
          .filter((r) => r.kind && [r.total, r.used, r.available].every(Number.isFinite));
        return out.length ? out : null;
      } catch (e) { if (e instanceof AeroError && e.expired) throw e; return null; }
    },
    async assignTraining(t, o) {
      let id: unknown = o.userId != null && /^\d+$/.test(String(o.userId)) ? o.userId : null;
      for (const email of id == null ? o.emails : []) {
        try {
          const u = unwrap(await api('userByEmail', { email }, t));
          id = pick(Array.isArray(u) ? u[0] : u?.User ?? u, 'userID', 'userId', 'id');
        } catch (e) { if (!(e instanceof AeroError) || e.expired || ![400, 404, 422].includes(e.status ?? 0)) throw e; }
        if (id != null) break;
      }
      if (id == null) throw new AeroError(`Nobody in AeroStudies uses ${o.emails.join(' or ')}. Add this pilot in Ascent (or correct their e-mail in the binder) first.`, 404);
      let already = false;
      let learn: string | null = null;
      try { learn = learnPathIn(await assign(course(String(id), o.moduleId), t)); } catch (e) {
        // Already assigned in AeroStudies (by the office, or its Auto Recurrent): carry on with that assignment. Only
        // when AeroStudies itself says so about the assignment, never for any other refusal.
        if (!(e instanceof AeroError) || e.expired || !e.answered || !/already\s+(been\s+)?(assigned|enrolled|enroled)|already\s+(has|have|in)\b|is\s+already\b/i.test(e.message)) throw e;
        already = true;
      }
      return { token: handle(String(id), o.moduleId, learn), userId: String(id), already };
    },
    async trainingProgress(t, token) {
      return readProgress(unwrap(await ask('progress', readHandle(token), t)));
    },
    async trainingCertificate(t, token) {
      return pdfAt(await ask('certificate', readHandle(token), t), 'certificatePdfLink', 'pdfLink', 'link', 'url');
    },
    async trainingExamPdf(t, token) {
      return pdfAt(await ask('exam', readHandle(token), t), 'examPdfLink', 'pdfLink', 'link', 'url');
    },
    async signInLink(t, token, o) {
      return loginLink(t, token, o?.course !== false);
    },
    async withdrawTraining(t, token) {
      // The documentation shows { userId, trainingId }, but AeroStudies answers 422 "The withdraws field is required."
      // to it. So the list is sent too, first as person-and-course pairs, then as course ids, and the documented
      // body last; only a 422 (a field missing or the wrong shape) moves on to the next.
      const h = readHandle(token);
      let last: unknown = null;
      for (const body of [{ ...h, withdraws: [h] }, { ...h, withdraws: [h.moduleId] }, h]) {
        try { await ask('withdraw', body, t); return; } catch (e) {
          if (!(e instanceof AeroError) || e.expired || e.status !== 422) throw e;
          last = e;
        }
      }
      throw last;
    },
  };
}

/** "Get Training Progress": data.Progress { isComplete, percentComplete, dateCompleted } ("0000-00-00 00:00:00" when not done). */
export function readProgress(d: any): TrainingProgress {
  const p = d?.Progress ?? d?.progress ?? d;
  const done = pick(p, 'isComplete', 'is_complete', 'completed');
  const pct = pick(p, 'percentComplete', 'percentageComplete', 'percentage_complete', 'percent', 'progress');
  const raw = pick(p, 'dateCompleted', 'date_completed', 'completedAt');
  // An answer with none of the fields progress is told by is not "0%": it is an answer the binder cannot read, and
  // it says so (a course that is not on the person's training was once read as "Taking it, 0%").
  if (done === undefined && (pct === undefined || typeof pct === 'object') && raw === undefined && pick(p, 'dateAssigned', 'date_assigned', 'furthestPage', 'furthest_page', 'secondsSpentInModule', 'seconds_spent_in_module') === undefined) {
    throw new AeroError(`AeroStudies' answer about this course's progress has none of the fields expected (it sent: ${describeShape(d).slice(0, 200)}).`, 422, false, true);
  }
  const complete = isYes(done);
  let percent = Number(pct ?? (complete ? 100 : 0));
  if (!Number.isFinite(percent)) percent = 0;
  const completedAt = raw && !String(raw).startsWith('0000') ? toIso(String(raw)) : null;
  // isComplete decides when AeroStudies sends it; only without it do 100% and a date count as finished.
  const finished = complete || (!isNo(done) && percent >= 100 && !!completedAt);
  return { complete: finished, percent: Math.max(0, Math.min(finished ? 100 : 99, Math.round(complete ? 100 : percent))), completedAt: finished ? completedAt : null };
}

/** The first words of a page AeroStudies sent instead of JSON (an error page): its text, without the markup. */
export function plainStart(text: string): string {
  const t = text.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  return t.slice(0, 160);
}

/** The field names of an answer, never its values: enough to fix the mapping without copying anyone's details. */
export function describeShape(b: any, depth = 0): string {
  if (Array.isArray(b)) return b.length ? `[${describeShape(b[0], depth + 1)}, ... ${b.length} items]` : '[]';
  if (b && typeof b === 'object') return depth > 2 ? '{...}' : `{${Object.keys(b).slice(0, 25).map((k) => (b[k] && typeof b[k] === 'object' ? `${k}: ${describeShape(b[k], depth + 1)}` : k)).join(', ')}}`;
  return typeof b;
}

/** Downloads a certificate PDF from the link AeroStudies gives (https only, 25 MB at most, must really be a PDF). */
export async function fetchPdf(link: string, fetchFn: typeof fetch = fetch): Promise<Buffer> {
  const u = new URL(link);
  if (u.protocol === 'http:' && /(^|\.)aerostudies\.com$/.test(u.hostname)) u.protocol = 'https:'; // their links are sometimes written http
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) throw new AeroError('The certificate link is not https.');
  const res = await fetchFn(u, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new AeroError(`The certificate could not be downloaded (${res.status}).`, res.status);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > 25 * 1024 * 1024) throw new AeroError('The certificate is larger than 25 MB.');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 25 * 1024 * 1024) throw new AeroError('The certificate is larger than 25 MB.');
  if (buf.subarray(0, 4).toString('latin1') !== '%PDF') throw new AeroError('The certificate link did not return a PDF.');
  return buf;
}

// ---------- Accounts and Documents (Keep in step) ----------
// The guide shows the request for the Users calls (with two shapes: flat, and nested under User / UserProfile as its
// examples and errors are) and none at all for the Document calls; their answers show the field names
// (LicenseAndEndorsement { courseID, userID, documentID, date_issued, date_expiry, expiration_date, ... }). So each
// request is sent in both shapes, with the field names the answers use, and any missing field AeroStudies names that
// the binder knows is filled in (fillKnown). Nothing is read as done unless AeroStudies' answer says so: a document
// put on a person is checked by reading the person's documents again (keepInStep.ts).

/** The same request with the fields AeroStudies said were missing filled in from values (keyed by the field's name in
 *  lower case, letters only: "userid", "dateexpiry"), at the top or inside an object or a list
 *  ("LicenseAndEndorsement.userID", "assignments.0.documentID"). Null if there is nothing it can add. */
export function fillKnown(body: Record<string, unknown>, fields: string[], values: Record<string, unknown>): Record<string, unknown> | null {
  const out = JSON.parse(JSON.stringify(body)) as Record<string, any>;
  const norm = (k: string) => k.replace(/[^a-z]/gi, '').toLowerCase();
  let changed = false;
  for (const f of fields) {
    const path = f.split('.');
    const last = path[path.length - 1];
    const value = values[norm(last)];
    if (value == null) continue;
    let at: any = out;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i];
      if (at[seg] == null || typeof at[seg] !== 'object') at[seg] = /^\d+$/.test(path[i + 1] ?? '') ? [] : {};
      at = at[seg];
    }
    if (at[last] != null && at[last] !== '') continue;
    at[last] = value;
    changed = true;
  }
  return changed ? out : null;
}

type AskFor = (kind: keyof Paths, body: Record<string, unknown>, t: AeroTokens, values: Record<string, unknown>) => Promise<any>;
const dayOf = (v: unknown): string | null => { const s = v == null ? '' : String(v); return /^\d{4}-\d{2}-\d{2}/.test(s) && !s.startsWith('0000') ? s.slice(0, 10) : null; };
const noNulls = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null)) as T;

export function readAccount(b: any): AeroAccount {
  const d = unwrap(b);
  const u = d?.User ?? d?.user ?? d;
  const prof = d?.UserProfile ?? d?.userProfile ?? d;
  const id = pick(u, 'userID', 'userId', 'id') ?? pick(d, 'userID', 'userId', 'id');
  if (id == null) throw new AeroError(`AeroStudies' answer about this person has no user id (it sent: ${describeShape(d).slice(0, 200)}).`, 422, false, true);
  const s = (v: unknown) => (v == null || v === '' ? null : String(v).trim());
  return { id: String(id), email: s(pick(u, 'email')), firstName: s(pick(prof, 'first_name', 'firstName')), lastName: s(pick(prof, 'last_name', 'lastName')) };
}

export function readDocument(r: any): AeroDocument | null {
  const l = r?.LicenseAndEndorsement ?? r?.licenseAndEndorsement ?? r;
  const n = r?.DocumentName ?? r?.documentName ?? {};
  const assignmentId = pick(l, 'courseID', 'courseId', 'assignmentId', 'id');
  const documentId = pick(l, 'documentID', 'documentId') ?? pick(n, 'documentID', 'documentId', 'id');
  if (assignmentId == null || documentId == null) return null;
  const active = pick(l, 'active');
  return {
    assignmentId: String(assignmentId), documentId: String(documentId), name: pick(n, 'document_name', 'name') ?? null,
    issued: dayOf(pick(l, 'date_issued', 'dateIssued', 'issued')), expires: dayOf(pick(l, 'date_expiry', 'expiration_date', 'dateExpiry', 'expiryDate', 'expires_on')),
    active: active === undefined ? true : !isNo(active),
  };
}

export function readDocTypes(b: any): AeroDocType[] {
  const d = unwrap(b);
  const one = (x: any): AeroDocType | null => {
    const s = x?.DocumentName ?? x;
    const id = pick(s, 'documentID', 'documentId', 'id'), name = pick(s, 'document_name', 'name');
    return id == null || !name ? null : { id: String(id), name: String(name) };
  };
  // The guide's answer: { "4": "Medical Certificate - Class 1", "468": "Passport" }.
  if (d && typeof d === 'object' && !Array.isArray(d)) {
    const plain = Object.entries(d).filter(([k, v]) => /^\d+$/.test(k) && typeof v === 'string');
    if (plain.length) return plain.map(([id, name]) => ({ id, name: String(name) }));
  }
  return asList(b).map(one).filter((x): x is AeroDocType => !!x);
}

function directoryCalls(askFor: AskFor): AeroDirectory {
  const person = (u: number, a: AeroAccount, change: { email?: string; firstName?: string; lastName?: string; suspended?: boolean }) => {
    const email = change.email ?? a.email, first = change.firstName ?? a.firstName, last = change.lastName ?? a.lastName;
    const susp = change.suspended === undefined ? {} : { suspend: change.suspended };
    return noNulls({ userId: u, email, firstName: first, lastName: last, ...susp, User: noNulls({ userID: u, email, ...susp }), UserProfile: noNulls({ first_name: first, last_name: last }) });
  };
  const docBody = (userId: string, documentId: string, d: AeroDocDates, assignmentId?: string) => {
    const u = Number(userId), doc = Number(documentId), a = assignmentId != null ? Number(assignmentId) : null;
    const l = noNulls({ courseID: a, userID: u, documentID: doc, date_issued: d.issued, date_expiry: d.expires, expiration_date: d.expires, expires: d.expires ? 1 : 0, notes: d.note ?? null });
    return {
      body: noNulls({ userId: u, documentId: doc, documentID: doc, id: a, assignmentId: a, courseID: a, dateIssued: d.issued, expiryDate: d.expires, date_issued: d.issued, date_expiry: d.expires, expiration_date: d.expires, expires: l.expires, notes: d.note ?? null, LicenseAndEndorsement: l }),
      values: noNulls({ userid: u, studentid: u, documentid: doc, courseid: a, assignmentid: a, id: a, dateissued: d.issued, issuedate: d.issued, issued: d.issued, dateexpiry: d.expires, expirydate: d.expires, expirationdate: d.expires, expiry: d.expires, notes: d.note ?? null }),
    };
  };
  const dir: AeroDirectory = {
    async findPerson(t, email) {
      let b: any;
      try { b = await askFor('userByEmail', { email }, t, { email }); } catch (e) {
        if (e instanceof AeroError && !e.expired && [400, 404, 422].includes(e.status ?? 0)) return null;
        throw e;
      }
      const d = unwrap(b);
      const row = Array.isArray(d) ? d[0] : d;
      if (!row) return null;
      let a: AeroAccount;
      try { a = readAccount(row); } catch { return null; }
      // Only the person with that very e-mail: never someone else AeroStudies sends back.
      if (a.email && a.email.toLowerCase() !== email.trim().toLowerCase()) return null;
      return { id: a.id, email: a.email ?? email, name: [a.firstName, a.lastName].filter(Boolean).join(' ') || null };
    },
    async getPerson(t, id) {
      return readAccount(await askFor('getUser', { userId: Number(id) }, t, { userid: Number(id) }));
    },
    async createPerson(t, p) {
      const body = { email: p.email, firstName: p.firstName, lastName: p.lastName, User: { email: p.email, username: p.email }, UserProfile: { first_name: p.firstName, last_name: p.lastName } };
      const b = await askFor('createUser', body, t, { email: p.email, username: p.email, firstname: p.firstName, lastname: p.lastName });
      try { return readAccount(b).id; } catch {
        throw new AeroError(`AeroStudies accepted the new account for ${p.email} but sent no user id back. Check People in Ascent before trying again.`, 400, false, true);
      }
    },
    async updatePerson(t, id, change) {
      // /users/update wants the whole person (it refuses without the last name), so it starts from AeroStudies' own.
      const now = await dir.getPerson(t, id);
      const body = person(Number(id), now, change);
      await askFor('updateUser', body, t, noNulls({ userid: Number(id), email: body.email, firstname: body.firstName, lastname: body.lastName, suspend: change.suspended }));
    },
    async suspendPerson(t, id, reason) {
      await askFor('suspendUser', { userId: Number(id), suspendReason: reason }, t, { userid: Number(id), suspendreason: reason });
    },
    async listDocTypes(t) {
      return readDocTypes(await askFor('listDocTypes', {}, t, {}));
    },
    async createDocType(t, name) {
      const b = await askFor('createDocType', { name, document_name: name, DocumentName: { document_name: name } }, t, { name, documentname: name });
      const made = readDocTypes({ data: [unwrap(b)] })[0];
      if (!made) throw new AeroError(`AeroStudies accepted the new document type "${name}" but sent no id back. Check Documents in Ascent before trying again.`, 400, false, true);
      return made;
    },
    async listDocuments(t, userId) {
      const b = await askFor('listDocuments', { userId: Number(userId) }, t, { userid: Number(userId), studentid: Number(userId) });
      return asList(b).map(readDocument).filter((x): x is AeroDocument => !!x);
    },
    async assignDocument(t, userId, documentId, d) {
      const { body, values } = docBody(userId, documentId, d);
      const doc = readDocument(unwrap(await askFor('assignDocument', body, t, values)));
      if (!doc) throw new AeroError('AeroStudies accepted the document but sent no id for it back.', 400, false, true);
      return doc.assignmentId;
    },
    async updateDocument(t, userId, documentId, assignmentId, d) {
      const { body, values } = docBody(userId, documentId, d, assignmentId);
      await askFor('updateDocument', body, t, values);
    },
  };
  return dir;
}
