import type { Config } from './config.js';
import { openDb, type DB } from './db/db.js';
import { useAuditKey } from './security/audit.js';
import { makeStore } from './storage/index.js';
import { makeDocuments } from './lib/documents.js';
import { makePolicy } from './security/permissions.js';
import { makeMailer, demoOutbox, betaMailer, type Mailer } from './lib/mailer.js';
import { makeEntra } from './security/entra.js';
import { seedDefaultReminders } from './lib/reminders.js';
import { seedFormTemplates } from './lib/forms.js';
import { seedTags } from './lib/tags.js';
import { applyCatalogUpdates } from './lib/catalogUpdates.js';
import { fillKinds } from './lib/itemKinds.js';
import { linkRules } from './lib/validityRules.js';
import { afterRestore } from './lib/afterRestore.js';
import type { AppContext } from './context.js';
import { makeScanner } from './lib/scan.js';
import { makeBatchFiles } from './lib/backscan.js';
import path from 'node:path';
import { setTimeZone } from './rules/dates.js';
import { brandForEmail } from './lib/branding.js';
import type { DocumentStore } from './storage/types.js';

/** Tags every install needs, plus default reminder rules and check forms. Safe to run on every start. */
export function seedDefaults(db: DB) {
  seedTags(db);
  seedDefaultReminders(db);
  seedFormTemplates(db);
  applyCatalogUpdates(db);
  fillKinds(db);
  linkRules(db);
}

export function makeContext(cfg: Config, over: { db?: DB; mailer?: Mailer; store?: DocumentStore } = {}): AppContext {
  setTimeZone(cfg.timezone);
  const db = useAuditKey(over.db ?? openDb(cfg.dataDir), cfg.masterKey);
  seedDefaults(db);
  afterRestore(db, cfg.dataDir); // the first start after a full restore (does nothing otherwise)
  const store = over.store ?? makeStore(cfg);
  const brand = () => brandForEmail(db, cfg.dataDir); // read per email, so a logo uploaded later is used
  return {
    cfg, db, key: cfg.masterKey,
    docs: makeDocuments({ db, dataDir: cfg.dataDir, key: cfg.masterKey, store }),
    batches: makeBatchFiles(cfg.dataDir, cfg.masterKey),
    policy: makePolicy(db),
    // The beta sends no real email, unless PB_BETA_ALLOW_EMAIL is on: then real people's invites go out for real.
    mailer: over.mailer ?? (cfg.beta ? (cfg.beta.email ? betaMailer(makeMailer(cfg, brand)) : demoOutbox()) : makeMailer(cfg, brand)),
    scanner: makeScanner({ ...cfg.avScan, workDir: path.join(cfg.dataDir, 'scan') }),
    entra: cfg.entra && cfg.authModes.includes('entra') ? makeEntra(cfg.entra, cfg.masterKey, { selectAccount: cfg.authModes.includes('local') }) : undefined,
  };
}
