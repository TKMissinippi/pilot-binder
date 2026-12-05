// Setup mode: while setup.json says setup is pending, the service serves only the setup wizard (the same web app,
// at /setup) and its API, over HTTPS with the certificate the installer made. Finish writes the configuration
// and this server hands over to the normal one in the same process (index.ts), so the Windows service does not
// need restarting.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fstatic from '@fastify/static';
import { readKey } from '../config.js';
import { httpsOptions } from '../app.js';
import { openDb } from '../db/db.js';
import { seedDefaults } from '../bootstrap.js';
import { readSecrets } from './configfiles.js';
import { setupRoutes, type SetupDeps } from './routes.js';
import { VERSION } from '../version.js';
import { serveCustomLogo } from './healthRoutes.js';

export interface SetupServer { app: FastifyInstance; finished: Promise<void> }

export async function buildSetupApp(o: { configDir: string; logger?: boolean; webDir?: string } & Partial<Pick<SetupDeps, 'endpoints' | 'propagationMs'>>): Promise<SetupServer> {
  const key = readKey();
  const secrets = readSecrets(key);
  const dataDir = path.resolve(process.env.PB_DATA_DIR ?? path.join(o.configDir, '..', 'data'));
  const port = Number(process.env.PB_PORT ?? 8443);
  const https = httpsOptions({ tlsCert: process.env.PB_TLS_CERT, tlsKey: process.env.PB_TLS_KEY, tlsPfx: process.env.PB_TLS_PFX, tlsPfxPassphrase: secrets.PB_TLS_PFX_PASSPHRASE });
  if (!https) throw new Error('Setup needs the HTTPS certificate the installer makes (PB_TLS_CERT and PB_TLS_KEY). Run the installer again.');
  const db = openDb(dataDir);
  seedDefaults(db);

  const app = Fastify({ https, logger: o.logger === false ? false : { level: process.env.PB_LOG_LEVEL ?? 'info', redact: ['req.headers.cookie'] }, bodyLimit: 6 * 1024 * 1024 }) as unknown as FastifyInstance;
  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'], connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"] } },
    hsts: false, // the certificate may still be a temporary one, so browsers must not pin HTTPS to it yet
    referrerPolicy: { policy: 'no-referrer' },
  });
  await app.register(rateLimit, { global: true, max: 300, timeWindow: '1 minute' });

  // Same cross-site check as the normal app: state-changing calls carry our header and come from this page.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    reply.header('cache-control', 'no-store');
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const origin = req.headers.origin;
    if (req.headers['x-pb-request'] !== '1' || (origin && new URL(origin).host !== req.headers.host)) return reply.code(403).send({ error: 'Request blocked (cross-site check).' });
  });

  let finish!: () => void;
  const finished = new Promise<void>((r) => { finish = r; });
  app.get('/healthz', async () => ({ ok: true, setup: true, version: VERSION }));
  await app.register(async (scope) => setupRoutes(scope, { configDir: o.configDir, dataDir, db, key, port, onFinish: () => finish(), endpoints: o.endpoints, propagationMs: o.propagationMs }));

  serveCustomLogo(app, dataDir);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDir = o.webDir ?? path.resolve(here, '../../../web/dist');
  const hasWeb = fs.existsSync(path.join(webDir, 'index.html'));
  if (hasWeb) await app.register(fstatic, { root: webDir, wildcard: false, index: false });
  app.get('/', async (_req, reply) => reply.redirect('/setup'));
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || req.method !== 'GET') return reply.code(req.url.startsWith('/api/') ? 503 : 404).send({ error: 'Pilot Binder is being set up. Open /setup to continue.', setup: true });
    if (hasWeb) return reply.sendFile('index.html', webDir);
    return reply.type('text/plain').send('Pilot Binder setup: the web app is missing from this install.');
  });
  app.addHook('onClose', async () => { db.close(); });
  return { app, finished };
}

/** Runs the wizard until Finish, then closes it so the normal server can take the port. */
export async function runSetupMode(configDir: string) {
  const { app, finished } = await buildSetupApp({ configDir });
  const port = Number(process.env.PB_PORT ?? 8443);
  const host = process.env.PB_HOST ?? '0.0.0.0';
  await app.listen({ port, host });
  app.log.info({ version: VERSION, port }, `Pilot Binder setup is waiting: open https://<this server>:${port}/setup and enter the setup code from the installer.`);
  await finished;
  app.log.info('Setup finished: starting Pilot Binder with the new settings.');
  await app.close();
}
