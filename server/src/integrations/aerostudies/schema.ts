// Tables for the AeroStudies (Ascent) training connection. They are kept apart from db/schema.ts on purpose:
// the integration has its own numbered migrations, counted in settings under 'aerostudies.schema', so it can be
// added, upgraded or left unused without touching the binder's own migration list.
// IF NOT EXISTS: the beta reset empties every table and setting but keeps the tables themselves.
import type { DB } from '../../db/db.js';

export const LMS_MIGRATIONS: string[] = [
  `
  -- One connection to one AeroStudies (Ascent) account. Secrets are encrypted with the master key and never sent
  -- to a browser: client_enc holds the OAuth client id and secret AeroStudies issued to this server, tokens_enc the
  -- access and refresh tokens.
  CREATE TABLE IF NOT EXISTS lms_connections (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'aerostudies',
    status TEXT NOT NULL CHECK (status IN ('registered','connected','needs_reauth','disconnected')),
    client_enc TEXT,
    tokens_enc TEXT,
    state_hash TEXT, state_user INTEGER, state_expires_at TEXT,   -- the approval in progress (OAuth state, hashed)
    auto_approve INTEGER NOT NULL DEFAULT 1,  -- 1: finished courses are filed as approved (the certificate is the evidence)
    created_by INTEGER NOT NULL REFERENCES users(id),             -- records filed from AeroStudies are entered in their name
    created_at TEXT NOT NULL, connected_at TEXT, disconnected_at TEXT,
    last_sync_at TEXT, last_sync_ok INTEGER, last_error TEXT,
    cursor TEXT                                                   -- latest completion time seen, to ask only for newer ones
  );

  -- The course (module) list mirrored from AeroStudies, and which binder training item each course counts for.
  -- The expiry comes from that item's own rule, never from AeroStudies.
  CREATE TABLE IF NOT EXISTS lms_courses (
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    module_id TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT,
    number TEXT,
    item_id INTEGER REFERENCES training_items(id),
    active INTEGER NOT NULL DEFAULT 1,                            -- 0 once AeroStudies no longer lists it
    seen_at TEXT NOT NULL,
    PRIMARY KEY (connection_id, module_id)
  );

  -- People seen in AeroStudies and the pilot each one is. Matched by e-mail automatically, or by hand.
  CREATE TABLE IF NOT EXISTS lms_people (
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    lms_user_id TEXT NOT NULL,
    email TEXT COLLATE NOCASE,
    name TEXT,
    pilot_id INTEGER REFERENCES pilots(id),
    matched_by TEXT CHECK (matched_by IN ('email','manual')),
    seen_at TEXT NOT NULL,
    PRIMARY KEY (connection_id, lms_user_id)
  );

  -- Each course a person has started or finished in AeroStudies, and what the binder did with it.
  CREATE TABLE IF NOT EXISTS lms_completions (
    id INTEGER PRIMARY KEY,
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    ext_key TEXT NOT NULL,                                        -- AeroStudies' own id for it, or person + course + date
    lms_user_id TEXT NOT NULL,
    module_id TEXT NOT NULL,
    percent INTEGER,
    completed_at TEXT,
    state TEXT NOT NULL CHECK (state IN ('in_progress','waiting_course','waiting_person','failed','filed','skipped')),
    note TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    record_id INTEGER REFERENCES records(id),
    document_id INTEGER REFERENCES documents(id),
    first_seen_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (connection_id, ext_key)
  );
  CREATE INDEX IF NOT EXISTS lms_completions_state ON lms_completions(connection_id, state);
  `,
  `
  -- AeroStudies' "System Callbacks": it calls the binder (at the redirect address) when something happens, such as a
  -- course finished, and the binder syncs at once instead of waiting for the next check. When the last call came,
  -- how many, and what it looked like (field names only, never the values).
  ALTER TABLE lms_connections ADD COLUMN last_event_at TEXT;
  ALTER TABLE lms_connections ADD COLUMN last_event_shape TEXT;
  ALTER TABLE lms_connections ADD COLUMN events_count INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- Enrolments, the way Cirro does it (AeroStudies' Training API): the binder assigns a course to a pilot, the pilot
  -- takes it at the link AeroStudies gives, and when it is finished the binder fetches the certificate (and the exam
  -- report) and puts the record in the approval queue. The token and the link are the pilot's own way into the
  -- course, so they are kept encrypted. Each assignment uses one AeroStudies token.
  CREATE TABLE IF NOT EXISTS lms_enrolments (
    id INTEGER PRIMARY KEY,
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    pilot_id INTEGER NOT NULL REFERENCES pilots(id),
    item_id INTEGER NOT NULL REFERENCES training_items(id),
    module_id TEXT NOT NULL,
    token_enc TEXT NOT NULL,
    link_enc TEXT,
    state TEXT NOT NULL CHECK (state IN ('enrolled','filed','withdrawn','failed')),
    percent INTEGER NOT NULL DEFAULT 0,
    completed_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    record_id INTEGER REFERENCES records(id),
    enrolled_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, checked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS lms_enrolments_open ON lms_enrolments(state, pilot_id);
  `,
  `
  -- A course can count for more than one training item ("MEL 2026" is the BE20, C550 and C208B MEL course), so the
  -- links move to their own table. lms_courses.item_id is no longer used. created_on is the day AeroStudies made the
  -- course: when several courses count for one item, a pilot who starts it is given the newest.
  CREATE TABLE IF NOT EXISTS lms_course_items (
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    module_id TEXT NOT NULL,
    item_id INTEGER NOT NULL REFERENCES training_items(id),
    PRIMARY KEY (connection_id, module_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS lms_course_items_item ON lms_course_items(item_id);
  INSERT OR IGNORE INTO lms_course_items (connection_id, module_id, item_id) SELECT connection_id, module_id, item_id FROM lms_courses WHERE item_id IS NOT NULL;
  ALTER TABLE lms_courses ADD COLUMN created_on TEXT;
  `,
  `
  -- What each linked course is used for. Some items have one course for the first time and a shorter one to renew
  -- (initial, recurrent); others use the same course for both. Start the course picks by what the pilot needs
  -- (links.ts needFor). Links made before this are guessed from the course's name, as new ones are.
  ALTER TABLE lms_course_items ADD COLUMN counts_as TEXT NOT NULL DEFAULT 'both' CHECK (counts_as IN ('both','initial','recurrent'));
  UPDATE lms_course_items SET counts_as = 'initial' WHERE counts_as = 'both' AND EXISTS (SELECT 1 FROM lms_courses k WHERE k.connection_id = lms_course_items.connection_id AND k.module_id = lms_course_items.module_id
    AND (' ' || lower(k.name) || ' ') LIKE '% initial %' AND lower(k.name) NOT LIKE '%recurrent%' AND lower(k.name) NOT LIKE '%refresher%');
  UPDATE lms_course_items SET counts_as = 'recurrent' WHERE counts_as = 'both' AND EXISTS (SELECT 1 FROM lms_courses k WHERE k.connection_id = lms_course_items.connection_id AND k.module_id = lms_course_items.module_id
    AND ((' ' || lower(k.name) || ' ') LIKE '% recurrent %' OR (' ' || lower(k.name) || ' ') LIKE '% refresher %') AND lower(k.name) NOT LIKE '%initial%');
  `,
];

export function ensureLmsSchema(db: DB) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'aerostudies.schema'").get() as { value: string } | undefined;
  let v = row ? Number(row.value) : 0;
  for (; v < LMS_MIGRATIONS.length; v++) {
    db.transaction(() => {
      runMigration(db, LMS_MIGRATIONS[v]);
      db.prepare("INSERT INTO settings (key, value) VALUES ('aerostudies.schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(v + 1));
    })();
  }
}

/** The beta reset empties settings but keeps the tables, so a migration can run again on tables it already changed.
 *  A column that is already there is then skipped instead of stopping the server. */
function runMigration(db: DB, sql: string) {
  try { db.exec(sql); return; } catch (e) { if (!/duplicate column name/i.test((e as Error).message)) throw e; }
  for (const part of sql.split(/;\s*\n/)) {
    try { db.exec(part); } catch (e) { if (!/duplicate column name/i.test((e as Error).message)) throw e; }
  }
}
