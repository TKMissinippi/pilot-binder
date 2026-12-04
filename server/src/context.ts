import type { Config } from './config.js';
import type { DB } from './db/db.js';
import type { Documents } from './lib/documents.js';
import type { Policy, Actor } from './security/permissions.js';
import type { Mailer } from './lib/mailer.js';
import type { makeEntra } from './security/entra.js';
import type { Scanner } from './lib/scan.js';

// Everything a route needs, built once at start-up and passed in (no globals, easy to test).
export interface AppContext {
  cfg: Config;
  db: DB;
  key: Buffer;
  docs: Documents;
  policy: Policy;
  mailer: Mailer;
  scanner: Scanner;      // virus scan of uploads (off unless PB_AV_SCAN is set)
  entra?: ReturnType<typeof makeEntra>;
}

declare module 'fastify' {
  interface FastifyRequest {
    actor?: Actor;
    sessionToken?: string;
  }
}
