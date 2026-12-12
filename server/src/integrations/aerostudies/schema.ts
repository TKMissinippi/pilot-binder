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
  `
  -- The course plan of an item, the way AeroStudies' Auto Recurrent does it: one course comes first (for a pilot who
  -- has never held the item, or lapsed), and each course says what comes after it: the same course again
  -- (next_module_id NULL) or another one. CRM: CRM-Initial > CRM-1st year > CRM-2nd year > CRM-Initial. This replaces
  -- counts_as, which is carried over: an initial course comes first and is followed by the recurrent one.
  ALTER TABLE lms_course_items ADD COLUMN first INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE lms_course_items ADD COLUMN next_module_id TEXT;
  UPDATE lms_course_items SET first = 1 WHERE counts_as = 'initial' OR (counts_as = 'both' AND NOT EXISTS (SELECT 1 FROM lms_course_items o WHERE o.connection_id = lms_course_items.connection_id AND o.item_id = lms_course_items.item_id AND o.counts_as = 'initial'));
  UPDATE lms_course_items SET next_module_id = (SELECT o.module_id FROM lms_course_items o JOIN lms_courses k ON k.connection_id = o.connection_id AND k.module_id = o.module_id
    WHERE o.connection_id = lms_course_items.connection_id AND o.item_id = lms_course_items.item_id AND o.counts_as = 'recurrent' ORDER BY k.active DESC, k.created_on DESC, CAST(k.module_id AS INTEGER) DESC LIMIT 1) WHERE counts_as = 'initial';
  -- Which course a record filed from AeroStudies was, so the next one in the plan is known.
  CREATE TABLE IF NOT EXISTS lms_record_courses (record_id INTEGER PRIMARY KEY REFERENCES records(id), module_id TEXT NOT NULL);
  INSERT OR IGNORE INTO lms_record_courses (record_id, module_id) SELECT record_id, module_id FROM lms_enrolments WHERE record_id IS NOT NULL;
  INSERT OR IGNORE INTO lms_record_courses (record_id, module_id) SELECT record_id, module_id FROM lms_completions WHERE record_id IS NOT NULL;
  -- 1: the binder assigns the next course by itself when an item comes up for renewal (off until an admin turns it on:
  -- each assignment can use an AeroStudies token).
  ALTER TABLE lms_connections ADD COLUMN auto_assign INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- AeroStudies' tokens (licences) left, by kind, as it last said (/tokens/inventory), for the page.
  ALTER TABLE lms_connections ADD COLUMN tokens_json TEXT;
  ALTER TABLE lms_connections ADD COLUMN tokens_at TEXT;
  -- What AeroStudies showed for the course at the moment the binder assigned it. A pilot who took the same course
  -- before can still show as finished (the earlier time) until they finish it again: baseline_completed_at is that
  -- earlier finish, so it is not filed again as if it were the new one. lms_user_id: who it was assigned to.
  ALTER TABLE lms_enrolments ADD COLUMN baseline_completed_at TEXT;
  ALTER TABLE lms_enrolments ADD COLUMN lms_user_id TEXT;
  -- 0: AeroStudies (the office, or its Auto Recurrent) had assigned the course already, so withdrawing the enrolment in
  -- the binder leaves it alone in AeroStudies.
  ALTER TABLE lms_enrolments ADD COLUMN assigned_here INTEGER NOT NULL DEFAULT 1;
  `,
  `
  -- 1: the binder must assign this course in AeroStudies again. Until 9 December 2026 an assignment AeroStudies had
  -- not taken could be read as done, so the enrolments open at that time are assigned again (once by the next sync,
  -- 2 after that try failed, and again when the pilot next opens the course). AeroStudies answers "already assigned"
  -- to one that did land, and that is taken as it is.
  ALTER TABLE lms_enrolments ADD COLUMN assign_again INTEGER NOT NULL DEFAULT 0;
  UPDATE lms_enrolments SET assign_again = 1 WHERE state = 'enrolled' AND assigned_here = 1;
  `,
  `
  -- Courses the office assigns with a deadline (Online courses page). due_on: the day it must be finished by.
  -- remind_days: how many days before the deadline the pilot is reminded, as JSON ([14,7,1]). late_every: once late,
  -- the pilot is reminded every so many days and the chief pilot is told (NULL: no late reminders). by_office: 1 when
  -- the office assigned it (0: the pilot started it themselves). reminders_sent / reminded_at: for the page.
  ALTER TABLE lms_enrolments ADD COLUMN due_on TEXT;
  ALTER TABLE lms_enrolments ADD COLUMN remind_days TEXT;
  ALTER TABLE lms_enrolments ADD COLUMN late_every INTEGER;
  ALTER TABLE lms_enrolments ADD COLUMN by_office INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE lms_enrolments ADD COLUMN reminders_sent INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE lms_enrolments ADD COLUMN reminded_at TEXT;
  `,
  `
  -- Keep in step (keepInStep.ts): pilots' accounts and their licence, medical and passport dates, from the binder to
  -- AeroStudies, only as an admin ticks them in a preview (or by themselves once keep_in_step is switched on).
  -- lms_accounts: the AeroStudies account the binder created or linked for a pilot. It outlives lms_people's match,
  -- which ends when a pilot is offboarded, so the account can still be suspended (and unsuspended on reinstating).
  -- created_here / suspended_here: what the binder itself did, so it only ever undoes its own suspension.
  CREATE TABLE IF NOT EXISTS lms_accounts (
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    pilot_id INTEGER NOT NULL REFERENCES pilots(id),
    lms_user_id TEXT NOT NULL,
    created_here INTEGER NOT NULL DEFAULT 0,
    suspended_here INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (connection_id, pilot_id)
  );
  -- AeroStudies' document types (Documents: "Medical Certificate - Class 1"), and which one each binder item is.
  CREATE TABLE IF NOT EXISTS lms_doc_types (
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    document_id TEXT NOT NULL,
    name TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (connection_id, document_id)
  );
  CREATE TABLE IF NOT EXISTS lms_item_docs (
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    item_id INTEGER NOT NULL REFERENCES training_items(id),
    document_id TEXT NOT NULL,
    PRIMARY KEY (connection_id, item_id)
  );
  -- The dates last put on a pilot's document in AeroStudies, and from which binder record.
  CREATE TABLE IF NOT EXISTS lms_doc_sent (
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    pilot_id INTEGER NOT NULL REFERENCES pilots(id),
    item_id INTEGER NOT NULL REFERENCES training_items(id),
    lms_user_id TEXT NOT NULL,
    assignment_id TEXT NOT NULL,
    record_id INTEGER REFERENCES records(id),
    issued TEXT, expires TEXT,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (connection_id, pilot_id, item_id)
  );
  -- Newer dates found in AeroStudies and put in the binder's approval queue, so each is put there once. If an approver
  -- sends one back, the binder's own dates win and are put on AeroStudies' document instead.
  CREATE TABLE IF NOT EXISTS lms_doc_in (
    connection_id INTEGER NOT NULL REFERENCES lms_connections(id),
    assignment_id TEXT NOT NULL,
    issued TEXT, expires TEXT,
    pilot_id INTEGER NOT NULL REFERENCES pilots(id),
    item_id INTEGER NOT NULL REFERENCES training_items(id),
    record_id INTEGER NOT NULL REFERENCES records(id),
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS lms_doc_in_once ON lms_doc_in(connection_id, assignment_id, COALESCE(issued, ''), COALESCE(expires, ''));
  -- 1: the changes the preview ticks by itself are made at every check, without a person pressing Apply.
  ALTER TABLE lms_connections ADD COLUMN keep_in_step INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE lms_connections ADD COLUMN step_at TEXT;
  ALTER TABLE lms_connections ADD COLUMN step_note TEXT;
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
