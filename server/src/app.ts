// The HTTP layer. Every /api route goes through the same chain:
//   rate limit -> security headers -> CSRF check (state-changing requests) -> session lookup
//   -> the route's own permission check (permissions.ts) -> zod validation -> audit entry.
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { INLINE_CSS_HASHES, SIGN_DOOR_CSS } from './lib/inlineCss.js';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import fstatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import type { AppContext } from './context.js';
import { getSession, actorFor } from './security/auth.js';
import { takeAuditFailure } from './security/audit.js';
import { personKey } from './security/limits.js';
import { MAX_BYTES } from './lib/documents.js';
import { authRoutes } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';
import { layoutRoutes } from './routes/layout.js';
import { trainingSetupRoutes } from './routes/trainingSetup.js';
import { pilotRoutes } from './routes/pilots.js';
import { recordRoutes } from './routes/records.js';
import { overviewRoutes } from './routes/overview.js';
import { reportRoutes } from './routes/reports.js';
import { formRoutes } from './routes/forms.js';
import { importRoutes } from './routes/import.js';
import { meRoutes } from './routes/me.js';
import { readingRoutes } from './routes/reading.js';
import { rotationRoutes } from './routes/rotations.js';
import { calendarRoutes } from './routes/calendar.js';
import { backscanRoutes } from './routes/backscan.js';
import { aerostudiesRoutes } from './integrations/aerostudies/routes.js';
import { CALLBACK_PATH as AERO_CALLBACK } from './integrations/aerostudies/sync.js';
import { makePush } from './lib/push.js';
import { VERSION } from './version.js';
import { backupHealth } from './lib/backupRun.js';
import { registerBeta } from './demo/beta.js';
import { healthRoutes, serveCustomLogo } from './setup/healthRoutes.js';
import { goLiveRoutes } from './routes/golive.js';
import { updateRoutes } from './routes/updates.js';
import { menuCountRoutes } from './routes/menuCounts.js';
import { describeCertificate } from './setup/x509.js';

export const SESSION_COOKIE = (secure: boolean) => (secure ? '__Host-pb_session' : 'pb_session');

/**
 * door 'sign': the signing door (config.ts signDoor), a second listener published without Microsoft sign-in in
 * front so an outside examiner can open their emailed link. It answers only the outside-signing page, its files
 * and the four /api/outside/ calls (each checks its own one-time link and emailed code); everything else is 404
 * before any other code runs, and no session cookie is ever read there.
 */
export async function buildApp(ctx: AppContext, opts: { webDir?: string; pilotDir?: string; logger?: boolean; door?: 'sign' } = {}): Promise<FastifyInstance> {
  const { cfg } = ctx;
  const door = opts.door === 'sign';
  if (door && !cfg.signDoor) throw new Error('The signing door needs PB_SIGN_URL and PB_SIGN_PORT.');
  const https = httpsOptions(cfg);
  const app = Fastify({
    ...(https ? { https } : {}),
    logger: opts.logger === false ? false : {
      level: process.env.PB_LOG_LEVEL ?? 'info',
      redact: ['req.headers.cookie', 'req.headers.authorization'],
      // The Microsoft sign-in reply carries a one-time code and state in its address: keep them out of the logs.
      serializers: { req: (r: any) => ({ method: r.method, url: redactUrl(r.url), host: r.host, remoteAddress: r.ip, remotePort: r.socket?.remotePort }) },
    },
    // A hop count or the proxy's addresses, never "trust everyone" (see parseTrustProxy in config.ts).
    trustProxy: trustProxyOption(cfg.trustProxy),
    bodyLimit: 2 * 1024 * 1024,
  }) as unknown as FastifyInstance;

  const secureCookies = !cfg.devInsecureCookies;
  const cookieName = SESSION_COOKIE(secureCookies);
  const publicOrigin = new URL(door ? cfg.signDoor!.url : cfg.publicUrl).origin;
  const listenPort = door ? cfg.signDoor!.port : cfg.port;

  if (door) {
    app.addHook('onRequest', async (req, reply) => {
      if (signDoorAllows(req.method, req.url)) return;
      return reply.code(404).header('cache-control', 'no-store').type('text/html; charset=utf-8').send(SIGN_DOOR_PAGE);
    });
  }
  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'", "'wasm-unsafe-eval'"], styleSrc: ["'self'"],
        // Style sheets only from this site; inline style="" attributes (React's layout props) are still allowed,
        // but an injected <style> element is not (IT security review, Dec 2026).
        styleSrcElem: ["'self'", ...INLINE_CSS_HASHES], styleSrcAttr: ["'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'], connectSrc: ["'self'"], fontSrc: ["'self'"], objectSrc: ["'none'"],
        frameSrc: ["'self'", 'blob:'], frameAncestors: ["'none'"], baseUri: ["'self'"], formAction: ["'self'", 'https://login.microsoftonline.com'],
        workerSrc: ["'self'"], manifestSrc: ["'self'"],
      },
    },
    // Only once the server has a real certificate: a browser told to insist on HTTPS for a year will refuse the
    // page outright (no "continue anyway") the day a temporary self-signed certificate is replaced by a new one.
    hsts: servesTemporaryCertificate(cfg) ? false : { maxAge: 31536000, includeSubDomains: true },
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
  });
  // Features the pages may use: only the camera (the pilot app's document scanner), and only on this site.
  app.addHook('onSend', async (_req, reply) => {
    reply.header('permissions-policy', 'camera=(self), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()');
  });
  // Counted per signed-in session, or per address before sign-in (security/limits.ts explains why).
  await app.register(rateLimit, { global: true, max: door ? 120 : 600, timeWindow: '1 minute', keyGenerator: personKey(ctx.db, cookieName), errorResponseBuilder: tooMany });
  // The hosted beta's access code (demo/beta.ts). Its gate hook still runs before every route, but its own routes
  // must be added after the rate-limit plugin: routes added before it never get its limits (10 wrong codes a minute).
  if (cfg.beta) registerBeta(app, ctx, { secureCookies, sessionCookie: cookieName });
  await app.register(multipart, { limits: { fileSize: MAX_BYTES, files: 1, fields: 20, fieldSize: 1024 * 1024 } });

  // A change and its audit entry are saved together, or not at all. Each state-changing request runs in one database
  // transaction from the start of its handler until the handler first waits (for a file, an email, the network) or
  // finishes. Almost every handler changes the database and writes its audit entry without waiting in between, so
  // both land in the same commit: a crash or power cut can no longer leave a change on file with no entry for it.
  // A handler that does wait commits what it did so far at that point, as before; those few save their change and
  // its entry in their own transaction (see the routes). Errors keep their old meaning: what a handler wrote before
  // refusing (a wrong password counted, say) is still saved.
  const routeList: string[] = [];
  app.decorate('routeList', routeList);
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const m of methods) if (m !== 'HEAD') routeList.push(`${m} ${route.url}`); // every route, for test/routes.test.ts
    if (methods.every((m) => m === 'GET' || m === 'HEAD')) return;
    route.handler = atomicHandler(ctx.db, route.handler as any) as any;
  });

  app.decorate('ctx', ctx);
  app.decorate('cookieName', cookieName);
  app.decorate('setSessionCookie', (reply: FastifyReply, token: string | null) => {
    if (token) reply.setCookie(cookieName, token, { httpOnly: true, secure: secureCookies, sameSite: 'lax', path: '/' });
    else reply.clearCookie(cookieName, { path: '/' });
  });

  // CSRF: a state-changing request must carry our custom header (forces a CORS preflight, which we never
  // grant) and, when the browser sends one, an Origin matching our own address.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    reply.header('cache-control', 'no-store');
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    // AeroStudies' System Callbacks, from their server, not a browser. They carry no cookie, so they can't act as
    // anyone, and all they do is start a sync (integrations/aerostudies/routes.ts).
    if (req.method === 'POST' && req.url.split('?')[0] === AERO_CALLBACK) return;
    const origin = req.headers.origin;
    if (req.headers['x-pb-request'] !== '1' || (origin && origin !== publicOrigin && !cfg.devInsecureCookies && !ownLoopbackOrigin(origin, listenPort, req.socket.remoteAddress))) {
      return reply.code(403).send({ error: 'Request blocked (cross-site check).' });
    }
  });

  // Session lookup for every API call. Routes that need a signed-in user call requireActor().
  app.addHook('preHandler', async (req) => {
    if (!req.url.startsWith('/api/') || door) return; // the signing door has no sessions: its routes check their own link
    const token = req.cookies[cookieName];
    // What the page asks by itself (the menu's numbers every minute, a list that refreshes) carries x-pb-auto, and
    // does not count as the person being there: otherwise an open page nobody is at would never reach the idle limit
    // (web/src/activity.ts). The header can only end a session sooner, never keep one going.
    const sess = getSession(ctx.db, token, { touch: req.headers['x-pb-auto'] !== '1' });
    if (sess) { req.actor = actorFor(ctx.db, sess.user_id); req.sessionToken = token; }
    // Everything outside sign-in needs a session, before any lookup, so a stranger can't tell what exists. The
    // exceptions are an outside signer's form link (routes/forms.ts), which checks its own one-time token and emailed code,
    // and AeroStudies' System Callbacks, which can only start a sync.
    else if (!req.url.startsWith('/api/auth/') && !req.url.startsWith('/api/outside/') && !(req.method === 'POST' && req.url.split('?')[0] === AERO_CALLBACK)) throw new HttpError(401, 'Please sign in.');
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'Some fields are not valid.', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    reply.code(status).send({ error: status >= 500 ? 'Something went wrong on the server. It has been logged.' : err.message });
  });

  // On the signing door: no version number for strangers, and a marker so Server health can tell the doors apart.
  app.get('/healthz', async () => (door ? { ok: true, door: 'sign' } : { ok: true, version: VERSION }));
  // For monitoring outside this server (the company's monitoring, or an uptime service): 200 while backups are
  // recent, checked and copied off-site, 503 otherwise. Times and short codes only, nothing about the data.
  app.get('/healthz/backup', async (_req, reply) => {
    const h = backupHealth(ctx.db, cfg);
    reply.header('cache-control', 'no-store');
    return reply.code(h.ok ? 200 : 503).send({ ok: h.ok, problems: h.problems.map((p) => p.code), lastBackup: h.lastBackup, lastFullCheck: h.lastFullCheck, offsite: h.offsite });
  });

  await app.register(authRoutes, { prefix: '/api' });
  await app.register(adminRoutes, { prefix: '/api' });
  await app.register(layoutRoutes, { prefix: '/api' });
  await app.register(trainingSetupRoutes, { prefix: '/api' });
  await app.register(pilotRoutes, { prefix: '/api' });
  await app.register(recordRoutes, { prefix: '/api' });
  await app.register(overviewRoutes, { prefix: '/api' });
  await app.register(reportRoutes, { prefix: '/api' });
  await app.register(formRoutes, { prefix: '/api' });
  await app.register(importRoutes, { prefix: '/api' });
  await app.register(backscanRoutes, { prefix: '/api' });
  await app.register(aerostudiesRoutes, { prefix: '/api' });
  app.decorate('push', makePush(ctx.db, ctx.key, cfg.publicUrl));
  await app.register(meRoutes, { prefix: '/api' });
  await app.register(readingRoutes, { prefix: '/api' });
  await app.register(rotationRoutes, { prefix: '/api' });
  await app.register(calendarRoutes, { prefix: '/api' });
  await app.register(healthRoutes, { prefix: '/api' });
  await app.register(goLiveRoutes, { prefix: '/api' });
  await app.register(updateRoutes, { prefix: '/api' });
  await app.register(menuCountRoutes, { prefix: '/api' });
  serveCustomLogo(app, cfg.dataDir);

  // The web app (built React PWA) at /, and the pilot phone app (its own build) at /pilot/.
  // Any other non-API path serves the matching index.html so client routing works.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDir = opts.webDir ?? path.resolve(here, '../../web/dist');
  const pilotDir = opts.pilotDir ?? path.resolve(here, '../../pilot/dist');
  const hasWeb = fs.existsSync(path.join(webDir, 'index.html'));
  const hasPilot = fs.existsSync(path.join(pilotDir, 'index.html'));
  // The build leaves a compressed copy (.br) beside each text file (scripts/precompress.mjs). A browser that asks
  // for it gets the small copy and unpacks it to the same file; any other gets the file as before.
  // Built files carry a hash of what is in them in their name, so a browser never needs to ask for one twice.
  const setHeaders = (reply: FastifyReply, file: string) => {
    if (/[\\/]assets[\\/][^\\/]+$/.test(file)) reply.header('cache-control', 'private, max-age=31536000, immutable');
  };
  const compressed = { preCompressed: true, globIgnore: ['**/*.br'], setHeaders };
  if (hasWeb) await app.register(fstatic, { root: webDir, wildcard: false, index: ['index.html'], ...compressed });
  if (hasPilot) await app.register(fstatic, { root: pilotDir, prefix: '/pilot/', wildcard: false, index: ['index.html'], decorateReply: !hasWeb, ...compressed });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || req.method !== 'GET') return reply.code(404).send({ error: 'Not found' });
    // A screen's file from before an update is gone. Said plainly, not answered with the app's page, so the page still
    // open can tell and asks the person to reload (web/src/screen.tsx).
    if (/^\/(pilot\/)?assets\//.test(req.url)) return reply.code(404).header('cache-control', 'no-store').send({ error: 'Not found' });
    if (hasPilot && (req.url === '/pilot' || req.url.startsWith('/pilot/'))) return reply.sendFile('index.html', pilotDir);
    if (hasWeb) return reply.sendFile('index.html', webDir);
    return reply.code(404).send({ error: 'Not found' });
  });
  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
    cookieName: string;
    /** Every route added after the session check, as "METHOD /path" (test/routes.test.ts checks each one's access). */
    routeList: string[];
    setSessionCookie(reply: FastifyReply, token: string | null): void;
  }
}

/** What the signing door answers: the outside-signing page and what it loads, and the outside-signing calls. */
export function signDoorAllows(method: string, url: string): boolean {
  const p = url.split('?')[0];
  if (p.includes('..') || p.includes('%')) return false;
  if (method === 'GET' || method === 'HEAD') {
    return p === '/outside-sign' || p === '/healthz' || /^\/assets\/[\w.-]+$/.test(p)
      || ['/favicon.ico', '/missinippi-logo.png', '/apple-touch-icon.png', '/icon-192.png'].includes(p);
  }
  return method === 'POST' && /^\/api\/outside\/(form|code|verify|sign)$/.test(p);
}

const SIGN_DOOR_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PTR</title>'
  + `<style>${SIGN_DOOR_CSS}</style></head>`
  + '<body><h1 style="font-size:1.3em">This address is only for signing links</h1><p>Open the link from the email you were sent. If it does not work, ask the person who sent it for a new one.</p></body></html>';

/** Wraps a route handler so what it does before it first waits is one transaction (see buildApp). */
export function atomicHandler<T extends (this: any, ...a: any[]) => any>(db: AppContext['db'], h: T): T {
  return function (this: any, ...args: any[]) {
    if (db.inTransaction) return h.apply(this, args);
    takeAuditFailure(db);
    db.exec('BEGIN IMMEDIATE');
    let out: any;
    let thrown: { e: unknown } | null = null;
    try { out = h.apply(this, args); } catch (e) { thrown = { e }; } // only a plain (not async) handler throws here
    const auditFailed = takeAuditFailure(db);
    try {
      // An audit entry that could not be written: nothing is saved. Otherwise what the handler wrote is kept, even
      // when it then refused the request (a wrong password counted, say), as before.
      if (auditFailed !== undefined) { if (db.inTransaction) db.exec('ROLLBACK'); }
      else if (db.inTransaction) db.exec('COMMIT');
    } catch (e) {
      if (db.inTransaction) db.exec('ROLLBACK');
      thrown = { e };
    }
    const failure = auditFailed !== undefined ? { e: auditFailed } : thrown;
    if (!failure) return out;
    if (out && typeof out.then === 'function') out.then(() => {}, () => {});
    if (!out || typeof out.then !== 'function') throw failure.e;
    // Nothing (or not everything) was saved, so the request must not report success.
    return Promise.reject(failure.e);
  } as T;
}

export class HttpError extends Error { constructor(public statusCode: number, message: string) { super(message); } }

export function requireActor(req: FastifyRequest) {
  if (!req.actor) throw new HttpError(401, 'Please sign in.');
  return req.actor;
}
export const ip = (req: FastifyRequest) => req.ip;

/** n proxies in front: trust the socket peer and the n-1 addresses it appended, so the visitor's address is the
 *  one the outermost proxy saw. (Fastify's own number means something else, so this is spelled out.) */
export function trustProxyOption(v: boolean | number | string): boolean | string | ((addr: string, i: number) => boolean) {
  if (typeof v === 'number') return v > 0 ? (_addr: string, i: number) => i < v : false;
  return v;
}

/** HTTPS from PEM files (PB_TLS_CERT + PB_TLS_KEY) or a .pfx file (PB_TLS_PFX), or null for plain HTTP. */
export function httpsOptions(cfg: Pick<AppContext['cfg'], 'tlsCert' | 'tlsKey' | 'tlsPfx' | 'tlsPfxPassphrase'>) {
  if (cfg.tlsPfx) return { pfx: fs.readFileSync(cfg.tlsPfx), passphrase: cfg.tlsPfxPassphrase };
  if (cfg.tlsCert && cfg.tlsKey) return { cert: fs.readFileSync(cfg.tlsCert), key: fs.readFileSync(cfg.tlsKey) };
  return null;
}

/** Whether the server serves its own self-signed (temporary) certificate. A .pfx is the company's certificate. */
export function servesTemporaryCertificate(cfg: Pick<AppContext['cfg'], 'tlsCert' | 'tlsPfx'>): boolean {
  if (cfg.tlsPfx || !cfg.tlsCert) return false;
  try { return describeCertificate(fs.readFileSync(cfg.tlsCert)).selfSigned; } catch { return false; }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/**
 * The server's own machine, by its loopback name: a page from https://localhost:<our port> (or 127.0.0.1, [::1])
 * opened on the server itself, as the installer and the setup wizard do. Only this server can be at that address on
 * that port, and only a browser on the same machine reaches it, so it is our own page, not another site.
 */
export function ownLoopbackOrigin(origin: string, port: number, remoteAddress: string | undefined): boolean {
  if (!remoteAddress || !LOOPBACK_ADDRESSES.has(remoteAddress)) return false;
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  return u.protocol === 'https:' && LOOPBACK_HOSTS.has(u.hostname) && Number(u.port || 443) === port;
}

/** Hides sign-in codes, state and tokens in a logged URL. */
export function redactUrl(url: string | undefined): string | undefined {
  return url?.replace(/([?&](?:code|state|session_state|id_token|token)=)[^&#]*/gi, '$1[redacted]');
}

/** Plain words for "too many requests" (the plugin's own text, "Rate limit exceeded, retry in 9 minutes", reached people). */
export function tooMany(_req: unknown, c: { statusCode: number; after: string }) {
  return Object.assign(new Error(`That was tried too many times in a row. Please wait ${c.after} and try again.`), { statusCode: c.statusCode });
}
