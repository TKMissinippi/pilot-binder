// Client for the binder API (same origin, cookie session). Every state-changing call sends the X-PB-Request
// header the server's cross-site check requires. A 401 means the session ended (signed out, idle timeout or
// access removed): the pilot is sent to the shared sign-in page, which brings them back here afterwards.
import { busy } from '../../web/src/touch';
export class ApiError extends Error {
  constructor(public status: number, message: string, public issues?: { path: string; message: string }[]) { super(message); }
}

export const SIGNIN_URL = '/signin'; // the shared sign-in page sends a pilot back to /pilot/ afterwards
export function goToSignIn() {
  location.assign(SIGNIN_URL);
}

// While the server restarts (each update of the hosted beta, or a Windows service restart) the proxy in front
// answers 502/503/504. Reads are tried again on their own for about half a minute; changes are never repeated
// automatically (they might have gone through), the person is told to try again. A failed connection (no signal)
// is not retried: the pilot app shows its saved dates at once.
export const RESTARTING = 'The binder is restarting. Try again in a minute.';
const RETRY_DELAYS = [2_000, 4_000, 8_000, 16_000];
export const isRestarting = (status: number) => status === 502 || status === 503 || status === 504;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** fetch, with GETs retried while the server is restarting. A failed connection throws at once. */
export async function fetchRetrying(input: string, init: RequestInit, delays = RETRY_DELAYS): Promise<Response> {
  const retry = (init.method ?? 'GET') === 'GET';
  for (let i = 0; ; i++) {
    const res = await fetch(input, init);
    if (!retry || !isRestarting(res.status) || i >= delays.length) return res;
    await wait(delays[i]);
  }
}

async function call<T>(method: string, url: string, body?: unknown, opts: { noRedirect?: boolean } = {}): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') (init.headers as Record<string, string>)['x-pb-request'] = '1';
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { (init.headers as Record<string, string>)['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  let res: Response;
  try {
    res = await busy(() => fetchRetrying(`/api${url}`, init));
  } catch {
    throw new ApiError(0, navigator.onLine === false ? 'You are offline. Check your connection and try again.' : 'Could not reach the server. Try again in a moment.');
  }
  if (res.status === 401 && !opts.noRedirect) { goToSignIn(); throw new ApiError(401, 'Please sign in again.'); }
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('json') ? await res.json().catch(() => null) : null;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? (isRestarting(res.status) ? RESTARTING : `Request failed (${res.status})`), data?.issues);
  return data as T;
}

export const api = {
  get: <T = unknown>(u: string, o?: { noRedirect?: boolean }) => call<T>('GET', u, undefined, o),
  post: <T = unknown>(u: string, b?: unknown) => call<T>('POST', u, b ?? {}),
  patch: <T = unknown>(u: string, b: unknown) => call<T>('PATCH', u, b),
  del: <T = unknown>(u: string, b?: unknown) => call<T>('DELETE', u, b ?? {}),
  upload: <T = unknown>(u: string, form: FormData) => call<T>('POST', u, form),
};

export type Status = 'expired' | 'due30' | 'due60' | 'due90' | 'current' | 'on_file' | 'confirm' | 'missing' | 'pending' | 'na';

export interface Me {
  id: number; name: string; email: string; role: string; pilotId: number | null; unread: number; tourSeen?: boolean;
  /** currencyOnly: of their binder, this person sees only how current they are (Admin settings): no documents. */
  settings: { idleMinutes: number; pilotsCanSeeDocs: boolean; pilotsCanUpload: boolean; pilotsCanEditProfile: boolean; currencyOnly?: boolean; staffPortalUrl?: string };
}
export interface BinderItem {
  itemId: number; name: string; section: string; rule: string; status: Status;
  /** How many months a fixed-cycle item lasts (rule 'recurrent'). */
  months?: number | null;
  /** Place in the company's binder layout (sections and items in the order the office set). */
  pos?: number;
  expiresOn: string | null; completedOn: string | null; daysLeft: number | null; pending: number; why: string | string[] | null; documentId?: number | null;
  /** Who files it: the pilot sends it, or the office / a training captain does. */
  by?: 'pilot' | 'office'; naReason?: string | null;
  /** What it is and what to send, written by the office. */
  description?: string | null;
  /** New, not done yet: required from this date. */
  newDueBy?: string | null;
  /** An AeroStudies course the pilot can take for this item from the app (enrolled: already started; blocked: they
   *  need the initial course and the office has not set one up, so there is nothing to start). */
  /** dueOn: the office's deadline for it, if it set one. byOffice: the office assigned it. assignedOn: the day it was. */
  course?: { name: string; enrolled: boolean; percent: number; blocked?: string; dueOn?: string | null; byOffice?: boolean; assignedOn?: string } | null;
}
export interface Progress { total: number; done: number; waiting: number; todo: number; expired: number; na: number }
/** A record for an item the pilot no longer needs (an aircraft or seat they left): kept on file, read-only. */
export interface KeptItem { itemId: number; name: string; section: string; expiresOn: string | null; completedOn: string | null; daysLeft: number | null; pending: number; since: string | null }
export interface MyBinder { overall: Status; items: BinderItem[]; kept?: KeptItem[]; canUpload: boolean; progress?: Progress; currencyOnly?: boolean; /** Required reading overdue that makes them not current. */ readingOverdue?: string[] }
export interface Profile {
  name: string; dob?: string; phone?: string; email?: string; address?: string; emergencyName?: string; emergencyPhone?: string;
  licenceNumber?: string; passportNumber?: string; base?: string; licenceType: string; singlePilotPax: boolean; pendingFields: string[];
}
export interface Notice { id: number; subject: string; body: string; created_at: string; read_at: string | null; link?: string | null; /** An expiry reminder: the item it is about. */ about?: { pilotId: number; itemId: number } | null }
export interface Preview { expiresOn: string | null; steps?: string[]; explanation?: string; [k: string]: unknown }
export interface Submission {
  id: number; itemId: number; item: string; status: 'pending' | 'approved' | 'rejected' | 'superseded';
  completedOn: string | null; expiresOn: string | null; sentAt: string; decidedAt: string | null; decisionNote: string | null;
}
/** Something the pilot sent for approval and what came of it (server/src/lib/sent.ts). Never the document. */
export interface Sent {
  key: string; kind: 'record' | 'detail'; how: 'upload' | 'form' | 'paper' | 'entry' | 'detail';
  item: string; itemId: number | null; result: 'waiting' | 'approved' | 'sent_back';
  sentAt: string; decidedAt: string | null; decidedBy: string | null; reason: string | null; note: string | null;
  completedOn: string | null; expiresOn: string | null; replaced: boolean; sentAgain: boolean;
}

/** A check form waiting at the pilot's own sign-off step. */
export interface FormToSign { id: number; template: string; version: number; step: number; stepName: string; steps: number; sentBack: string | null; startedAt: string }
