import type { Config } from './config.js';
import { openDb, type DB } from './db/db.js';
import { makeStore } from './storage/index.js';
import { makeDocuments } from './lib/documents.js';
import { makePolicy } from './security/permissions.js';
import { getSettings } from './lib/settings.js';
import { makeMailer, type Mailer } from './lib/mailer.js';
import { makeEntra } from './security/entra.js';
import { seedDefaultReminders } from './lib/reminders.js';
import { seedFormTemplates } from './lib/forms.js';
import { POSITION_TAGS, EXTRA_TAGS } from './lib/sections.js';
import type { AppContext } from './context.js';
import type { DocumentStore } from './storage/types.js';

/** Tags every install needs, plus default reminder rules and check forms. Safe to run on every start. */
export function seedDefaults(db: DB) {
  const ins = db.prepare('INSERT OR IGNORE INTO tags (name, fleet, color) VALUES (?, ?, ?)');
  const colours: Record<string, string> = { BE20: '#2f6fd6', C550: '#7a4fd0', C208B: '#1f9a6b' };
  for (const t of POSITION_TAGS) ins.run(t.name, t.fleet, colours[t.fleet]);
  ins.run(EXTRA_TAGS[0], null, '#d1453b');
  ins.run(EXTRA_TAGS[1], null, '#c08a1e');
  seedDefaultReminders(db);
  seedFormTemplates(db);
}

export function makeContext(cfg: Config, over: { db?: DB; mailer?: Mailer; store?: DocumentStore } = {}): AppContext {
  const db = over.db ?? openDb(cfg.dataDir);
  seedDefaults(db);
  const store = over.store ?? makeStore(cfg);
  return {
    cfg, db, key: cfg.masterKey,
    docs: makeDocuments({ db, dataDir: cfg.dataDir, key: cfg.masterKey, store }),
    policy: makePolicy(db, { pilotsCanSeeDocs: () => getSettings(db).pilotsCanSeeDocs }),
    mailer: over.mailer ?? makeMailer(cfg),
    entra: cfg.entra && cfg.authModes.includes('entra') ? makeEntra(cfg.entra, cfg.masterKey) : undefined,
  };
}
