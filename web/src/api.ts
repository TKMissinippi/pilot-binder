// Thin client for the binder API. Every state-changing call sends the X-PB-Request header the server's
// CSRF check requires; cookies carry the session (HttpOnly, never readable here).
export class ApiError extends Error {
  constructor(public status: number, message: string, public issues?: { path: string; message: string }[]) { super(message); }
}

let onSignedOut: (() => void) | null = null;
export const setSignedOutHandler = (f: () => void) => { onSignedOut = f; };

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') (init.headers as Record<string, string>)['x-pb-request'] = '1';
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { (init.headers as Record<string, string>)['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`/api${url}`, init);
  // The hosted beta's access cookie lapsed (or its code changed): reload, which leads to the access page.
  if (res.status === 401 && res.headers.get('x-pb-beta-gate') === '1') { window.location.reload(); throw new ApiError(401, 'Opening the beta access page…'); }
  if (res.status === 401 && !url.startsWith('/auth/')) onSignedOut?.();
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('json') ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, plain(res.status, data?.error) ?? `Request failed (${res.status})`, data?.issues);
  return data as T;
}

// The server names the permission it checked ("Not allowed: pilot.view"); people see a sentence instead.
function plain(status: number, msg: string | undefined) {
  if (status === 403 && msg && /^Not allowed: [a-z_]+\.[a-zA-Z_]+$/.test(msg)) return "You don't have access to this. Ask an admin if you need it.";
  return msg;
}

export const api = {
  get: <T = any>(u: string) => call<T>('GET', u),
  post: <T = any>(u: string, b?: unknown) => call<T>('POST', u, b ?? {}),
  put: <T = any>(u: string, b: unknown) => call<T>('PUT', u, b),
  patch: <T = any>(u: string, b: unknown) => call<T>('PATCH', u, b),
  del: <T = any>(u: string) => call<T>('DELETE', u),
  upload: <T = any>(u: string, form: FormData, method: 'POST' | 'PUT' = 'POST') => call<T>(method, u, form),
};

export type Role = 'admin' | 'chief_pilot' | 'training_captain' | 'pilot' | 'auditor';
export interface Me {
  /** `role` is the highest access they hold, `roles` all of it, `fleets` the aircraft they are a training captain on. */
  id: number; name: string; email: string; role: Role; roles: Role[]; fleets: string[]; pilotId: number | null; twoStep: boolean; unread: number;
  /** What the screens offer this person (set on Access levels); the server checks each again. */
  can: { onboard: boolean; approveProfile: boolean; approveOwnEntries: boolean };
  settings: { idleMinutes: number; pilotsCanSeeDocs: boolean; pilotsCanUpload: boolean; pilotsCanEditProfile: boolean };
  storage: 'local' | 'sharepoint';
}
export type Status = 'expired' | 'due30' | 'due60' | 'due90' | 'current' | 'on_file' | 'confirm' | 'missing' | 'pending' | 'na';
