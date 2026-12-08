// How the binder talks to AeroStudies (Ascent). Everything goes through this one interface so that
//   - the browser never talks to AeroStudies and never sees a key or token (only this server does), and
//   - the parts of the API that AeroStudies has not documented yet (training progress, certificates) can be
//     changed in one place, or replaced by the in-memory fake in tests and the demo.
//
// Documented (wp.aerostudies.com/api-documentation, read 4 Dec 2026):
//   GET  {url}/oauth/authorize?client_id&redirect_uri            the Registrar approves the connection
//   POST {url}/oauth/token  grant_type=authorization_code|refresh_token, code|refresh_token, client_id, client_secret
//   POST {url}/oauth/register  apiId, companyName, applicationName, redirect_uri, callbackEnabled
//   POST {apiUrl}/modules/listModules                             the course list
// Not documented ("listed by name only"): Training > List Training, Get Training Progress, Generate Module
// Certificate, and the API's base address ({{apiUrl}}). The documented endpoints are named after their titles
// ("List Modules" is /modules/listModules, "Generate Express Certificate" is /express/generateCertificate), so the
// likely addresses are tried in turn and the first one AeroStudies answers is remembered. Once AeroStudies confirms
// them they can be fixed with PB_AEROSTUDIES_API_URL and PB_AEROSTUDIES_PATHS (docs/AEROSTUDIES.md).
//
// This connection only ever reads. It never creates students, assigns or enrols training, or requests tokens, so it
// never spends AeroStudies student or module tokens.

export interface AeroTokens { accessToken: string; refreshToken?: string | null; expiresAt?: string | null }
export interface AeroClient { clientId: string; clientSecret: string }
export interface AeroCourse { id: string; name: string; status?: string | null; number?: string | null }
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
  /** Asks for AeroStudies' System Callbacks too (sent to redirectUri); callbacks says whether AeroStudies took that. */
  register(o: { companyName: string; applicationName: string; redirectUri: string }): Promise<AeroClient & { callbacks?: boolean }>;
  authorizeUrl(client: AeroClient, redirectUri: string, state: string): string;
  exchangeCode(client: AeroClient, code: string, redirectUri: string): Promise<AeroTokens>;
  refresh(client: AeroClient, refreshToken: string): Promise<AeroTokens>;
  listCourses(t: AeroTokens): Promise<AeroCourse[]>;
  /** Courses started or finished, newest included, at or after `since` when given. */
  listCompletions(t: AeroTokens, o: { since?: string | null }): Promise<AeroCompletion[]>;
  /** The completion certificate as a PDF, or null if AeroStudies has none. */
  certificate(t: AeroTokens, c: AeroCompletion): Promise<Buffer | null>;
  // Express (documented): how Cirro enrols people. Each assignment uses one AeroStudies token.
  /** Assigns a course to a person. Returns the assignment's token and the link the person takes it at. */
  expressAssign(t: AeroTokens, o: { firstName: string; lastName: string; email: string; moduleId: string; returnUrl?: string }): Promise<{ token: string; link: string | null }>;
  /** How far the person has got. */
  expressProgress(t: AeroTokens, token: string): Promise<ExpressProgress>;
  /** The certificate PDF of a finished assignment (null if AeroStudies has none). */
  expressCertificate(t: AeroTokens, token: string): Promise<Buffer | null>;
  /** The exam report PDF (null if the course has no exam). */
  expressExamPdf(t: AeroTokens, token: string): Promise<Buffer | null>;
  /** A fresh link to the course, for a person who comes back to it. */
  expressLink(t: AeroTokens, token: string): Promise<string | null>;
  /** Takes the assignment away (before it is started). */
  expressWithdraw(t: AeroTokens, token: string): Promise<void>;
}

export interface ExpressProgress { complete: boolean; percent: number; completedAt: string | null }

export class AeroError extends Error {
  constructor(message: string, public status?: number, public expired = false) { super(message); }
}

export interface AeroConfig {
  apiId?: string;              // PB_AEROSTUDIES_API_ID: Ascent > Utilities > API Management > API Access ID (secret)
  clientId?: string;           // PB_AEROSTUDIES_CLIENT_ID / _SECRET: only if AeroStudies issues the client by hand
  clientSecret?: string;
  baseUrl: string;             // PB_AEROSTUDIES_URL, default https://ascent.aerostudies.com
  apiUrls: string[];           // PB_AEROSTUDIES_API_URL, or tried in turn: {url}/api, {url}
  paths: Paths;
  syncMinutes: number;         // PB_AEROSTUDIES_SYNC_MINUTES, default 2 (1 at the least)
}

export interface Paths {
  listModules: string[]; listTraining: string[]; certificate: string[];
  expressAssign: string[]; expressProgress: string[]; expressCertificate: string[]; expressExam: string[]; expressLink: string[]; expressWithdraw: string[];
}
export const DEFAULT_PATHS: Paths = {
  listModules: ['/modules/listModules'],
  // Documented (Express): {apiUrl}/express/<call>, access_token in the body.
  expressAssign: ['/express/assignTraining'],
  expressProgress: ['/express/progress'],
  expressCertificate: ['/express/generateCertificate'],
  expressExam: ['/express/generateExamPDF'],
  expressLink: ['/express/trainingLink'],
  expressWithdraw: ['/express/withdraw'],
  listTraining: ['/training/listTraining', '/training/list', '/training/getTrainingProgress', '/training/progress'],
  certificate: ['/training/generateModuleCertificate', '/training/generateCertificate', '/training/moduleCertificate'],
};

const env = (n: string) => { const v = process.env[n]; return v === undefined || v.trim() === '' ? undefined : v.trim(); };

export function loadAeroConfig(): AeroConfig {
  const baseUrl = (env('PB_AEROSTUDIES_URL') ?? 'https://ascent.aerostudies.com').replace(/\/+$/, '');
  let paths = { ...DEFAULT_PATHS };
  const p = env('PB_AEROSTUDIES_PATHS');
  if (p) {
    let given: Record<string, string | string[]>;
    try { given = JSON.parse(p); } catch { throw new Error('PB_AEROSTUDIES_PATHS must be JSON, for example {"listTraining":"/training/listTraining"}.'); }
    for (const k of Object.keys(DEFAULT_PATHS) as (keyof Paths)[]) if (given[k]) paths[k] = ([] as string[]).concat(given[k]);
  }
  // https only (plain http is accepted for this computer itself, for trying it against a local stand-in).
  for (const u of [baseUrl, env('PB_AEROSTUDIES_API_URL')]) if (u && !/^https:\/\//.test(u) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(u)) throw new Error('AeroStudies addresses must start with https://');
  const minutes = Number(env('PB_AEROSTUDIES_SYNC_MINUTES') ?? 2);
  const apiUrl = env('PB_AEROSTUDIES_API_URL')?.replace(/\/+$/, '');
  return {
    apiId: env('PB_AEROSTUDIES_API_ID'),
    clientId: env('PB_AEROSTUDIES_CLIENT_ID'),
    clientSecret: env('PB_AEROSTUDIES_CLIENT_SECRET'),
    baseUrl,
    apiUrls: apiUrl ? [apiUrl] : [`${baseUrl}/api`, baseUrl],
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
  return { id: String(id), name: String(name), status: pick(src, 'status') != null ? String(pick(src, 'status')) : null, number: pick(src, 'number', 'course_number') != null ? String(pick(src, 'number', 'course_number')) : null };
}

export function readCompletion(r: any): AeroCompletion | null {
  const student = r?.Student ?? r?.student ?? r?.User ?? r?.user ?? r;
  const module = r?.Module ?? r?.module ?? r?.Course ?? r?.course ?? r;
  const progress = r?.Progress ?? r?.progress ?? r;
  const lmsUserId = pick(student, 'userID', 'userId', 'systemUserId', 'studentID', 'studentId', 'id') ?? pick(r, 'userID', 'userId', 'studentID');
  const moduleId = pick(module, 'courseID', 'courseId', 'moduleID', 'moduleId', 'id') ?? pick(r, 'courseID', 'moduleId');
  if (lmsUserId == null || moduleId == null) return null;
  const done = pick(progress, 'isComplete', 'completed', 'is_complete');
  let percent = Number(pick(progress, 'percentComplete', 'percent', 'progress') ?? (done === true || done === 1 || done === '1' ? 100 : 0));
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
export function httpAdapter(cfg: AeroConfig, fetchFn: typeof fetch = fetch): AeroAdapter {
  /** multipart: sent as multipart/form-data ("formdata" in AeroStudies' documentation) instead of a urlencoded form. */
  async function call(url: string, params: Record<string, string>, token?: AeroTokens, o: { multipart?: boolean } = {}): Promise<any> {
    const all = { ...params, ...(token ? { access_token: token.accessToken } : {}) };
    let body: URLSearchParams | FormData = new URLSearchParams(all);
    if (o.multipart) { body = new FormData(); for (const [k, v] of Object.entries(all)) body.append(k, v); }
    const res = await fetchFn(url, {
      method: 'POST',
      // A FormData body sets its own content type, with the boundary.
      headers: { ...(o.multipart ? {} : { 'content-type': 'application/x-www-form-urlencoded' }), accept: 'application/json', ...(token ? { authorization: `Bearer ${token.accessToken}` } : {}) },
      body,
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
    if (!res.ok) {
      // What AeroStudies said, so the page can show it: its own message, or the start of the page it sent (an error
      // page from their web server says whether it was them or the address).
      const said = body?.message || body?.error ? String(body.message ?? body.error) : plainStart(text);
      throw new AeroError(`AeroStudies answered ${res.status} at ${url.replace(/\?.*$/, '')}${said ? `: ${said.slice(0, 200)}` : ''}`, res.status);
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

  // The address that answered for each kind of call, so later calls go straight there.
  const found: Record<string, string> = {};
  const shapes: Record<string, string> = {};
  const join = (base: string, p: string) => `${base}${p.startsWith('/') ? p : `/${p}`}`;
  async function api(kind: keyof Paths, params: Record<string, string>, t: AeroTokens): Promise<any> {
    const tried: string[] = [];
    const urls = found[kind] ? [found[kind]] : cfg.apiUrls.flatMap((b) => cfg.paths[kind].map((p) => join(b, p)));
    for (const url of urls) {
      try {
        const body = await call(url, params, t);
        found[kind] = url;
        shapes[kind] = describeShape(body).slice(0, 800);
        return body;
      } catch (e) {
        // Not there (404, 405, or a web page instead of JSON): try the next likely address. Anything else is real.
        if (!(e instanceof AeroError) || e.expired || ![404, 405].includes(e.status ?? 0) || found[kind]) throw e;
        tried.push(url);
      }
    }
    throw new AeroError(`AeroStudies has none of the addresses tried for ${kind}: ${tried.join(', ')}. Ask AeroStudies for the right one and set it in PB_AEROSTUDIES_PATHS (docs/AEROSTUDIES.md).`, 404);
  }

  return {
    setup: () => ({ apiIdSet: !!cfg.apiId, clientPreset: !!(cfg.clientId && cfg.clientSecret), baseUrl: cfg.baseUrl, found: { ...found }, shapes: { ...shapes } }),
    async register(o) {
      if (cfg.clientId && cfg.clientSecret) return { clientId: cfg.clientId, clientSecret: cfg.clientSecret };
      if (!cfg.apiId) throw new AeroError('The AeroStudies API Access ID has not been added to the server settings yet.');
      // callbackEnabled=true: AeroStudies' System Callbacks then call the redirect_uri ("URI for receiving OAuth and
      // other API calls") when something happens, such as a course finished, and the binder syncs at once. If
      // AeroStudies refuses callbacks, it is registered without them and the binder still checks every 2 minutes.
      const params = { apiId: cfg.apiId, companyName: o.companyName, applicationName: o.applicationName, redirect_uri: o.redirectUri };
      // AeroStudies documents this call's body as "formdata". A urlencoded form is tried first (like every other call);
      // if their server fails on it (5xx) or refuses its type, it is sent again as multipart/form-data.
      const send = async (p: Record<string, string>) => {
        try { return unwrap(await call(`${cfg.baseUrl}/oauth/register`, p)); } catch (e) {
          if (!(e instanceof AeroError) || e.expired || !((e.status ?? 0) >= 500 || e.status === 415 || e.status === 400)) throw e;
          try { return unwrap(await call(`${cfg.baseUrl}/oauth/register`, p, undefined, { multipart: true })); } catch (e2) {
            if (e2 instanceof AeroError && !e2.expired) throw new AeroError(`${e2.message} (sent both as a form and as form-data)`, e2.status);
            throw e2;
          }
        }
      };
      let callbacks = true;
      let b: any;
      try { b = await send({ ...params, callbackEnabled: 'true' }); } catch (e) {
        if (!(e instanceof AeroError) || e.expired || ![400, 422].includes(e.status ?? 0)) throw e;
        callbacks = false;
        b = await send({ ...params, callbackEnabled: 'false' });
      }
      const clientId = pick(b, 'client_id', 'clientId', 'clientID');
      const clientSecret = pick(b, 'client_secret', 'clientSecret');
      if (!clientId || !clientSecret) throw new AeroError(`AeroStudies accepted the request but sent no client id and secret (it sent: ${describeShape(b)}). Ask AeroStudies how the binder should get them (docs/AEROSTUDIES.md).`);
      return { clientId: String(clientId), clientSecret: String(clientSecret), callbacks };
    },
    authorizeUrl(client, redirectUri, state) {
      const u = new URL(`${cfg.baseUrl}/oauth/authorize`);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', client.clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('state', state);
      return u.toString();
    },
    async exchangeCode(client, code, redirectUri) {
      return tokens(await call(`${cfg.baseUrl}/oauth/token`, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: client.clientId, client_secret: client.clientSecret }));
    },
    async refresh(client, refreshToken) {
      return tokens(await call(`${cfg.baseUrl}/oauth/token`, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: client.clientId, client_secret: client.clientSecret }));
    },
    async listCourses(t) {
      return asList(await api('listModules', {}, t)).map(readCourse).filter((c): c is AeroCourse => !!c);
    },
    async listCompletions(t, o) {
      const params: Record<string, string> = {};
      if (o.since) params.completedSince = o.since.slice(0, 10);
      return asList(await api('listTraining', params, t)).map(readCompletion).filter((c): c is AeroCompletion => !!c);
    },
    async certificate(t, c) {
      const r = c.raw as any;
      const params: Record<string, string> = { userID: c.lmsUserId, userId: c.lmsUserId, courseID: c.moduleId };
      const own = pick(r, 'trainingID', 'trainingId', 'token');
      if (own != null) { params.trainingID = String(own); params.token = String(own); }
      const b = unwrap(await api('certificate', params, t));
      const link = typeof b === 'string' ? b : pick(b, 'certificatePdfLink', 'pdfLink', 'link', 'url');
      if (!link) return null;
      return fetchPdf(String(link), fetchFn);
    },
    async expressAssign(t, o) {
      const params: Record<string, string> = {
        'Student[firstName]': o.firstName, 'Student[lastName]': o.lastName, 'Student[email]': o.email,
        'Module[id]': o.moduleId, 'Module[sendCertificate]': 'true',
      };
      if (o.returnUrl) params['Module[onCompleteRedirectUri]'] = o.returnUrl;
      const d = unwrap(await api('expressAssign', params, t));
      const token = pick(d, 'token', 'Token');
      if (!token) throw new AeroError(`AeroStudies did not send a token for the assignment (it sent: ${describeShape(d)}).`);
      const link = pick(d, 'trainingLink', 'link', 'url');
      return { token: String(token), link: link ? String(link) : null };
    },
    async expressProgress(t, token) {
      return readExpressProgress(unwrap(await api('expressProgress', { token }, t)));
    },
    async expressCertificate(t, token) {
      const d = unwrap(await api('expressCertificate', { token }, t));
      const link = typeof d === 'string' ? d : pick(d, 'certificatePdfLink', 'pdfLink', 'link', 'url');
      return link ? fetchPdf(String(link), fetchFn) : null;
    },
    async expressExamPdf(t, token) {
      const d = unwrap(await api('expressExam', { token }, t));
      const link = typeof d === 'string' ? d : pick(d, 'examPdfLink', 'pdfLink', 'link', 'url');
      return link ? fetchPdf(String(link), fetchFn) : null;
    },
    async expressLink(t, token) {
      const d = unwrap(await api('expressLink', { token }, t));
      const link = typeof d === 'string' ? d : pick(d, 'trainingLink', 'link', 'url');
      return link ? String(link) : null;
    },
    async expressWithdraw(t, token) {
      await api('expressWithdraw', { token }, t);
    },
  };
}

/** Express "Get Progress": data.Progress { isComplete, percentComplete, dateCompleted } ("0000-00-00 00:00:00" when not done). */
export function readExpressProgress(d: any): ExpressProgress {
  const p = d?.Progress ?? d?.progress ?? d;
  const done = pick(p, 'isComplete', 'completed', 'is_complete');
  const complete = done === true || done === 1 || done === '1' || done === 'true';
  let percent = Number(pick(p, 'percentComplete', 'percent', 'progress') ?? (complete ? 100 : 0));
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
