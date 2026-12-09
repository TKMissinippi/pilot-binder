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
//     /training/withdraw                       one person and one course: { userId, trainingId (the module id) }
// Callbacks (when the client has them on) POST { Action: { type, method }, Data } to the callback address.
//
// Assigning a course (a pilot pressing Start the course, or an admin enrolling them) is the only thing it changes in
// AeroStudies. It never creates people in AeroStudies or requests tokens.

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
  setup(): { apiIdSet: boolean; clientPreset: boolean; baseUrl: string; found: Record<string, string>; shapes: Record<string, string> };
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
  // Enrolling (Training): one person and one course. The handle names both, so the calls below need nothing else.
  /** Assigns a course to the person in AeroStudies with the first of these e-mails that AeroStudies knows. Returns a handle for it and the link to take it at. */
  assignTraining(t: AeroTokens, o: { emails: string[]; moduleId: string }): Promise<{ token: string; link: string | null }>;
  /** How far the person has got. */
  trainingProgress(t: AeroTokens, token: string): Promise<TrainingProgress>;
  /** The certificate PDF of a finished course (null if AeroStudies has none). */
  trainingCertificate(t: AeroTokens, token: string): Promise<Buffer | null>;
  /** The exam report PDF (null if the course has no exam). */
  trainingExamPdf(t: AeroTokens, token: string): Promise<Buffer | null>;
  /** The link to the course, for a person who comes back to it. */
  trainingLink(t: AeroTokens, token: string): Promise<string | null>;
  /** Takes the course away from the person. */
  withdrawTraining(t: AeroTokens, token: string): Promise<void>;
}

export interface TrainingProgress { complete: boolean; percent: number; completedAt: string | null }

export class AeroError extends Error {
  constructor(message: string, public status?: number, public expired = false) { super(message); }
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
}

export interface Paths {
  listModules: string[]; listUsers: string[]; userByEmail: string[]; progressUsers: string[];
  assign: string[]; progress: string[]; certificate: string[]; exam: string[]; withdraw: string[]; otp: string[];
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
    apiId: env('PB_AEROSTUDIES_API_ID'),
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
  if (completedAt && (done === true || done === 1 || done === '1')) percent = 100;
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
/** The handle of one person's course: their AeroStudies user id and the module id. */
const handle = (userId: string, moduleId: string) => JSON.stringify({ u: userId, m: moduleId });
function readHandle(token: string): { userId: number; trainingId: number } {
  let h: any;
  try { h = JSON.parse(token); } catch { h = null; }
  const userId = Number(h?.u), trainingId = Number(h?.m);
  if (!Number.isFinite(userId) || !Number.isFinite(trainingId)) throw new AeroError('This enrolment was made the old way (Express) and cannot be checked. Withdraw it and enrol again.', 400);
  return { userId, trainingId };
}
/** Ascent's own sign-in page: where a pilot goes if AeroStudies gives no one-time sign-in link. */
export const signInPage = (baseUrl: string) => `${baseUrl}/main/auth/signin`;

export function httpAdapter(cfg: AeroConfig, fetchFn: typeof fetch = fetch): AeroAdapter {
  async function call(url: string, body: Record<string, unknown>, token?: AeroTokens): Promise<any> {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(token ? { authorization: `Bearer ${token.accessToken}` } : {}) },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
    return answer(url, res);
  }
  async function answer(url: string, res: Response): Promise<any> {
    const text = await res.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (res.status === 401 || body?.error === 'invalid_grant' || body?.error === 'invalid_token') throw new AeroError('AeroStudies no longer accepts this connection. Approve it again.', 401, true);
    if (!res.ok || body?.status === 'error') {
      // What AeroStudies said, so the page can show it: its own message, or the start of the page it sent.
      const said = body?.message || body?.error ? String(body.message ?? body.error) : plainStart(text);
      throw new AeroError(`AeroStudies answered ${res.status} at ${url.replace(/\?.*$/, '')}${said ? `: ${said.slice(0, 200)}` : ''}`, res.ok ? 400 : res.status);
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
  const join = (base: string, p: string) => `${base}${p.startsWith('/') ? p : `/${p}`}`;
  /** A one-time sign-in link for the person (AeroStudies' Generate OTP): it signs them in to Ascent and opens their
   *  training, where the course just assigned is listed. A made-up course address only showed "An error occurred",
   *  so the binder uses the address AeroStudies gives. It works once and expires, so it is made fresh each time and
   *  never stored. Without one, Ascent's sign-in page. */
  async function loginLink(t: AeroTokens, userId: number): Promise<string> {
    try {
      const d = unwrap(await api('otp', { userId }, t));
      const link = pick(d, 'link', 'url', 'otpLink');
      if (typeof link === 'string' && /^https:\/\//.test(link)) return link;
      if (typeof link === 'string' && /^http:\/\/[^/]*aerostudies\.com\//.test(link)) return link.replace(/^http:/, 'https:');
    } catch (e) { if (!(e instanceof AeroError) || e.expired) throw e; }
    return signInPage(cfg.baseUrl);
  }
  async function api(kind: keyof Paths, body: Record<string, unknown>, t: AeroTokens): Promise<any> {
    const tried: string[] = [];
    const urls = found[kind] ? [found[kind]] : cfg.apiUrls.flatMap((b) => cfg.paths[kind].map((p) => join(b, p)));
    for (const url of urls) {
      try {
        const b = await call(url, body, t);
        found[kind] = url;
        shapes[kind] = describeShape(b).slice(0, 800);
        return b;
      } catch (e) {
        if (!(e instanceof AeroError) || e.expired || ![404, 405].includes(e.status ?? 0) || found[kind]) throw e;
        tried.push(url);
      }
    }
    throw new AeroError(`AeroStudies has none of the addresses tried for ${kind}: ${tried.join(', ')}. Ask AeroStudies for the right one and set it in PB_AEROSTUDIES_PATHS (docs/AEROSTUDIES.md).`, 404);
  }
  const link = (d: any, ...names: string[]) => { const v = typeof d === 'string' ? d : pick(d, ...names); return v ? String(v) : null; };
  const pdfAt = async (d: any, ...names: string[]) => { const l = link(unwrap(d), ...names); return l ? fetchPdf(l, fetchFn) : null; };

  return {
    setup: () => ({ apiIdSet: !!cfg.apiId, clientPreset: !!(cfg.clientId && cfg.clientSecret), baseUrl: cfg.baseUrl, found: { ...found }, shapes: { ...shapes } }),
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
      // The progress rows name the person by e-mail only, so the ids come from the people asked about.
      const idOf = new Map(o.people.filter((p) => p.email).map((p) => [p.email!.toLowerCase(), p.id]));
      const out: AeroCompletion[] = [];
      const ids = [...new Set(o.people.map((p) => p.id))];
      for (let i = 0; i < ids.length; i += 50) {
        const userIds = ids.slice(i, i + 50).map(Number);
        for (let page = 1; page <= 50; page++) {
          const b = await api('progressUsers', { userIds, assignedFrom: '1 year', page, per_page: 100 }, t);
          for (const r of asList(b)) {
            const email = String(pick(r?.Student, 'email') ?? '').trim().toLowerCase();
            const userID = pick(r?.Student, 'userID', 'userId') ?? pick(r, 'userID', 'userId') ?? idOf.get(email);
            const c = readCompletion({ ...r, userID });
            if (c) out.push(c);
          }
          const pg = b?.pagination ?? b?.meta;
          if (!pg || !(Number(pg.current_page ?? page) < Number(pg.last_page ?? 0))) break;
        }
      }
      return out;
    },
    async certificate(t, c) {
      // Finished rows from the progress list carry the link already; otherwise AeroStudies makes one.
      const given = pick((c.raw as any)?.Progress, 'certificatePdfLink');
      if (given) return fetchPdf(String(given), fetchFn);
      return pdfAt(await api('certificate', { trainingId: Number(c.moduleId), userId: Number(c.lmsUserId) }, t), 'certificatePdfLink', 'pdfLink', 'link', 'url');
    },
    async assignTraining(t, o) {
      let id: unknown = null;
      for (const email of o.emails) {
        try {
          const u = unwrap(await api('userByEmail', { email }, t));
          id = pick(Array.isArray(u) ? u[0] : u?.User ?? u, 'userID', 'userId', 'id');
        } catch (e) { if (!(e instanceof AeroError) || e.expired || ![400, 404, 422].includes(e.status ?? 0)) throw e; }
        if (id != null) break;
      }
      if (id == null) throw new AeroError(`Nobody in AeroStudies uses ${o.emails.join(' or ')}. Add this pilot in Ascent (or correct their e-mail in the binder) first.`, 404);
      try { await api('assign', { userId: Number(id), trainingId: Number(o.moduleId) }, t); } catch (e) {
        // Already assigned in AeroStudies (by the office, or recurrent training): carry on with that assignment.
        if (!(e instanceof AeroError) || e.expired || !/already/i.test(e.message)) throw e;
      }
      return { token: handle(String(id), o.moduleId), link: await loginLink(t, Number(id)) };
    },
    async trainingProgress(t, token) {
      return readProgress(unwrap(await api('progress', readHandle(token), t)));
    },
    async trainingCertificate(t, token) {
      return pdfAt(await api('certificate', readHandle(token), t), 'certificatePdfLink', 'pdfLink', 'link', 'url');
    },
    async trainingExamPdf(t, token) {
      return pdfAt(await api('exam', readHandle(token), t), 'examPdfLink', 'pdfLink', 'link', 'url');
    },
    async trainingLink(t, token) {
      return loginLink(t, readHandle(token).userId);
    },
    async withdrawTraining(t, token) {
      await api('withdraw', readHandle(token), t);
    },
  };
}

/** "Get Training Progress": data.Progress { isComplete, percentComplete, dateCompleted } ("0000-00-00 00:00:00" when not done). */
export function readProgress(d: any): TrainingProgress {
  const p = d?.Progress ?? d?.progress ?? d;
  const done = pick(p, 'isComplete', 'completed', 'is_complete');
  const complete = done === true || done === 1 || done === '1' || done === 'true';
  let percent = Number(pick(p, 'percentComplete', 'percentageComplete', 'percent', 'progress') ?? (complete ? 100 : 0));
  if (!Number.isFinite(percent)) percent = 0;
  const raw = pick(p, 'dateCompleted', 'date_completed', 'completedAt');
  const completedAt = raw && !String(raw).startsWith('0000') ? toIso(String(raw)) : null;
  return { complete: complete || (percent >= 100 && !!completedAt), percent: Math.max(0, Math.min(100, Math.round(complete ? 100 : percent))), completedAt };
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
