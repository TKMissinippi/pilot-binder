// The whole schema. Each migration runs once, in order, inside a transaction.
/** The jobs of migration 34 (less Flight Operations, removed by 40), for a beta reset (which wipes them). Not run on an upgrade: a job an admin deleted
 *  stays deleted. */
export const FIRST_JOBS = `
  INSERT OR IGNORE INTO tags (name, kind, category, color) VALUES
    ('Pilot','independent','Job','#0e7490'), ('Medic','independent','Job','#0e7490'),
    ('Ramp Attendant','independent','Job','#0e7490'), ('Flight Follower','independent','Job','#0e7490'), ('Mechanic','independent','Job','#0e7490');
`;
/** The starting departments and the jobs added with them (migration 39, and a beta reset, which wipes them). A department is made of
 *  jobs; a person's departments come from the jobs they hold. Never overwrites: a job or department already there,
 *  or a job already placed in a department, is left as it is. */
export const STAFF_SEED = `
  INSERT OR IGNORE INTO tags (name, kind, category, color) VALUES
    ('CSR','independent','Job','#0e7490'), ('Training Records','independent','Job','#0e7490'), ('Technical Records','independent','Job','#0e7490'),
    ('Stores','independent','Job','#0e7490'), ('HR','independent','Job','#0e7490'), ('Finance','independent','Job','#0e7490'),
    ('Safety','independent','Job','#0e7490'), ('Quality Assurance','independent','Job','#0e7490'), ('Management','independent','Job','#0e7490');
  INSERT OR IGNORE INTO departments (name, sort) VALUES ('Flight Operations', 1), ('Medical', 2), ('Maintenance', 3), ('Administration', 4);
  INSERT OR IGNORE INTO department_jobs (job_id, department_id)
    SELECT t.id, d.id FROM tags t JOIN departments d ON d.name = CASE
      WHEN t.name IN ('Pilot','Ramp Attendant','Flight Follower','CSR','Training Records','Flight Operations') THEN 'Flight Operations'
      WHEN t.name = 'Medic' THEN 'Medical'
      WHEN t.name IN ('Mechanic','Technical Records','Stores') THEN 'Maintenance'
      WHEN t.name IN ('HR','Finance','Safety','Quality Assurance','Management') THEN 'Administration' END
    WHERE t.kind = 'independent' AND t.category = 'Job';
`;

/** Combined jobs (Taiyo, 18 Dec 2026): a pilot who also works the ramp or flight follows holds both jobs, and also
 *  gets the combined tag, which can carry anything only such a person needs. Never overwrites. */
export const JOB_COMBOS = `
  INSERT OR IGNORE INTO tags (name, kind, category, color)
    SELECT 'Pilot + ' || j.name, 'combined', 'Job', '#0e7490' FROM tags j
    WHERE j.kind = 'independent' AND j.category = 'Job' AND j.name IN ('Ramp Attendant', 'Flight Follower')
      AND EXISTS (SELECT 1 FROM tags p WHERE p.kind = 'independent' AND p.category = 'Job' AND p.name = 'Pilot');
  INSERT OR IGNORE INTO tag_components (tag_id, component_id)
    SELECT c.id, j.id FROM tags c JOIN tags j ON j.kind = 'independent' AND j.category = 'Job' AND j.name IN ('Pilot', substr(c.name, 9))
    WHERE c.kind = 'combined' AND c.category = 'Job' AND c.name IN ('Pilot + Ramp Attendant', 'Pilot + Flight Follower');
`;

/** Flight Operations only, for now (Taiyo, 18 Dec 2026): the jobs tracked are Pilot, Ramp Attendant, Flight Follower
 *  and Flight Ops Staff (the office staff). The office jobs (CSR, Training Records, HR...) fold into Flight Ops Staff:
 *  whoever held one holds Flight Ops Staff, and anything aimed at one (items, combined tags, reminders, documents) is
 *  aimed at Flight Ops Staff. Medic and Mechanic go only where nothing uses them. Then the departments left with no
 *  job and no document go, so Flight Operations is the one department. A department or job can be added back in the
 *  app at any time. Run by migration 42 and on a beta reset. */
export const FLIGHT_OPS_ONLY = `
  INSERT OR IGNORE INTO tags (name, kind, category, color) VALUES ('Flight Ops Staff', 'independent', 'Job', '#0e7490');
  INSERT OR IGNORE INTO department_jobs (job_id, department_id)
    SELECT t.id, d.id FROM tags t JOIN departments d ON d.name = 'Flight Operations' WHERE t.name = 'Flight Ops Staff' AND t.kind = 'independent' AND t.category = 'Job';
  CREATE TEMP TABLE job_fold AS
    SELECT o.id AS old_id, n.id AS new_id FROM tags o JOIN tags n ON n.name = 'Flight Ops Staff' AND n.kind = 'independent' AND n.category = 'Job'
    WHERE o.kind = 'independent' AND o.category = 'Job'
      AND o.name IN ('CSR', 'Training Records', 'Technical Records', 'Stores', 'HR', 'Finance', 'Safety', 'Quality Assurance', 'Management', 'Flight Operations');
  INSERT OR IGNORE INTO pilot_tags (pilot_id, tag_id) SELECT x.pilot_id, m.new_id FROM pilot_tags x JOIN job_fold m ON m.old_id = x.tag_id;
  INSERT OR IGNORE INTO item_any_tags (item_id, tag_id) SELECT x.item_id, m.new_id FROM item_any_tags x JOIN job_fold m ON m.old_id = x.tag_id;
  INSERT OR IGNORE INTO item_all_tags (item_id, tag_id) SELECT x.item_id, m.new_id FROM item_all_tags x JOIN job_fold m ON m.old_id = x.tag_id;
  INSERT OR IGNORE INTO tag_components (tag_id, component_id)
    SELECT x.tag_id, m.new_id FROM tag_components x JOIN job_fold m ON m.old_id = x.component_id WHERE x.tag_id NOT IN (SELECT old_id FROM job_fold);
  UPDATE reminder_rules SET scope_value = 'Flight Ops Staff'
    WHERE scope_type = 'tag' AND EXISTS (SELECT 1 FROM tags t JOIN job_fold m ON m.old_id = t.id WHERE reminder_rules.scope_value IN (t.name, CAST(t.id AS TEXT)));
  UPDATE reading_docs SET audience = json_set(audience, '$.tags', (SELECT json_group_array(v) FROM (SELECT DISTINCT COALESCE(m.new_id, j.value) AS v FROM json_each(reading_docs.audience, '$.tags') j LEFT JOIN job_fold m ON m.old_id = j.value)))
    WHERE json_valid(audience) AND json_type(audience, '$.tags') = 'array'
      AND EXISTS (SELECT 1 FROM json_each(reading_docs.audience, '$.tags') j JOIN job_fold m ON m.old_id = j.value);
  DELETE FROM tag_components WHERE tag_id IN (SELECT old_id FROM job_fold) OR component_id IN (SELECT old_id FROM job_fold);
  DELETE FROM pilot_tags WHERE tag_id IN (SELECT old_id FROM job_fold);
  DELETE FROM item_any_tags WHERE tag_id IN (SELECT old_id FROM job_fold);
  DELETE FROM item_all_tags WHERE tag_id IN (SELECT old_id FROM job_fold);
  DELETE FROM department_jobs WHERE job_id IN (SELECT old_id FROM job_fold);
  DELETE FROM tags WHERE id IN (SELECT old_id FROM job_fold);
  DROP TABLE job_fold;
  CREATE TEMP TABLE job_drop AS
    SELECT t.id FROM tags t WHERE t.kind = 'independent' AND t.category = 'Job' AND t.name IN ('Medic', 'Mechanic')
      AND NOT EXISTS (SELECT 1 FROM pilot_tags x WHERE x.tag_id = t.id) AND NOT EXISTS (SELECT 1 FROM item_any_tags x WHERE x.tag_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM item_all_tags x WHERE x.tag_id = t.id) AND NOT EXISTS (SELECT 1 FROM tag_components x WHERE x.tag_id = t.id OR x.component_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM reminder_rules r WHERE r.scope_type = 'tag' AND r.scope_value IN (t.name, CAST(t.id AS TEXT)))
      AND NOT EXISTS (SELECT 1 FROM reading_docs d, json_each(d.audience, '$.tags') j WHERE json_valid(d.audience) AND j.value = t.id);
  DELETE FROM department_jobs WHERE job_id IN (SELECT id FROM job_drop);
  DELETE FROM tags WHERE id IN (SELECT id FROM job_drop);
  DROP TABLE job_drop;
  DELETE FROM departments WHERE name <> 'Flight Operations'
    AND NOT EXISTS (SELECT 1 FROM department_jobs j WHERE j.department_id = departments.id)
    AND NOT EXISTS (SELECT 1 FROM reading_docs d, json_each(d.audience, '$.departments') x WHERE json_valid(d.audience) AND x.value = departments.id);
`;

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','chief_pilot','training_captain','pilot','auditor')),
    fleet TEXT,                          -- training captains: BE20 | C550 | C208B
    status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','locked','disabled')),
    password_hash TEXT,
    entra_oid TEXT UNIQUE,               -- Microsoft Entra object id, linked on first Microsoft sign-in
    totp_secret_enc TEXT,                -- encrypted with the master key
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    access_expires_at TEXT,              -- auditors: access ends automatically
    invite_token_hash TEXT, invite_expires_at TEXT,
    reset_token_hash TEXT, reset_expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    last_login_at TEXT
  );

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,                 -- SHA-256 of the cookie token; the token itself is never stored
    user_id INTEGER NOT NULL REFERENCES users(id),
    stage TEXT NOT NULL CHECK (stage IN ('password','full')),
    created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    ip TEXT, user_agent TEXT, revoked_at TEXT
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE pilots (
    id INTEGER PRIMARY KEY,
    user_id INTEGER UNIQUE REFERENCES users(id),
    name TEXT NOT NULL,
    folder TEXT NOT NULL UNIQUE,         -- folder name on disk
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','offboarded')),
    licence_type TEXT NOT NULL DEFAULT 'CPL' CHECK (licence_type IN ('ATPL','CPL','MPL','PPL')),
    single_pilot_pax INTEGER NOT NULL DEFAULT 0,
    profile_enc TEXT,                    -- encrypted JSON: dob, phone, email, address, emergency, licence no., passport no.
    onboarded_at TEXT NOT NULL DEFAULT (date('now')),
    offboarded_at TEXT
  );

  -- Tags work like Cirro's: independent tags (an aircraft type, a seat, a department, a qualification) are
  -- given to pilots, and combined tags (positions such as "BE20 Captain") apply automatically when a pilot holds
  -- every one of their component tags. A combined tag can also be given directly, for a pilot whose seat differs
  -- by aircraft (Captain on the C208B, F/O on the BE20): see lib/tags.ts for the exact rule.
  CREATE TABLE tags (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    kind TEXT NOT NULL DEFAULT 'independent' CHECK (kind IN ('independent','combined')),
    category TEXT,                       -- Aircraft | Seat | Position | Department | Qualification | other (for grouping on screen)
    color TEXT,
    fleet TEXT                           -- BE20 | C550 | C208B on aircraft tags; combined tags take it from their components
  );
  CREATE TABLE tag_components (
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,       -- the combined tag
    component_id INTEGER NOT NULL REFERENCES tags(id),                   -- a tag it is made of (deleting one in use is refused)
    PRIMARY KEY (tag_id, component_id)
  );
  CREATE TABLE pilot_tags (pilot_id INTEGER NOT NULL REFERENCES pilots(id), tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY (pilot_id, tag_id));

  CREATE TABLE sections (id INTEGER PRIMARY KEY, num TEXT NOT NULL UNIQUE, name TEXT NOT NULL);

  CREATE TABLE training_items (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    section_id INTEGER NOT NULL REFERENCES sections(id),
    rule TEXT NOT NULL CHECK (rule IN ('recurrent','medical','document','initial','evidence','confirm')),
    months INTEGER,
    strict INTEGER NOT NULL DEFAULT 0,
    essential INTEGER NOT NULL DEFAULT 1,  -- an expired essential item makes the pilot not current
    personal INTEGER NOT NULL DEFAULT 0,   -- medical / identity documents: hidden from training captains and auditors' personal view
    manual_ref TEXT,
    notes TEXT,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE item_any_tags (item_id INTEGER NOT NULL REFERENCES training_items(id), tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY (item_id, tag_id));
  CREATE TABLE item_all_tags (item_id INTEGER NOT NULL REFERENCES training_items(id), tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY (item_id, tag_id));
  -- "either of these satisfies": a record for an alternate item counts for this item
  CREATE TABLE item_alternates (item_id INTEGER NOT NULL REFERENCES training_items(id), alt_item_id INTEGER NOT NULL REFERENCES training_items(id), PRIMARY KEY (item_id, alt_item_id));

  CREATE TABLE assignments (
    id INTEGER PRIMARY KEY,
    pilot_id INTEGER NOT NULL REFERENCES pilots(id),
    item_id INTEGER NOT NULL REFERENCES training_items(id),
    status TEXT NOT NULL CHECK (status IN ('active','archived')),
    assigned_at TEXT NOT NULL, archived_at TEXT, reason TEXT,
    UNIQUE (pilot_id, item_id)
  );

  CREATE TABLE documents (
    id INTEGER PRIMARY KEY,
    pilot_id INTEGER NOT NULL REFERENCES pilots(id),
    section_id INTEGER REFERENCES sections(id),
    filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,                -- of the plain file, for integrity checks
    store TEXT NOT NULL CHECK (store IN ('local','sharepoint')),
    -- 'staged': held encrypted on the server until SharePoint accepts it; 'stored': in its final store
    state TEXT NOT NULL CHECK (state IN ('staged','stored')),
    storage_ref TEXT NOT NULL DEFAULT '',  -- local: path under dataDir/files; sharepoint: drive item id
    remote_path TEXT,                     -- sharepoint: folder path shown to administrators
    remote_url TEXT,                      -- sharepoint: webUrl (only shown to admins and chief pilots)
    encrypted INTEGER NOT NULL DEFAULT 1, -- 1 if the stored bytes are AES-256-GCM encrypted by this app
    stored_size INTEGER,                  -- bytes as held by the store (differs from size when encrypted)
    mirrored INTEGER NOT NULL DEFAULT 0,  -- 1 when an encrypted backup copy is kept on the server (SharePoint mode)
    verified_at TEXT,                     -- last time the nightly reconcile downloaded it and checked its SHA-256
    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    uploaded_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL, stored_at TEXT
  );
  CREATE INDEX documents_state ON documents(state);

  -- Problems found by the nightly reconcile between the database, SharePoint and the server copy.
  CREATE TABLE storage_issues (
    id INTEGER PRIMARY KEY,
    document_id INTEGER REFERENCES documents(id),
    kind TEXT NOT NULL CHECK (kind IN ('missing_remote','changed_remote','missing_mirror','lost','unknown_remote','stuck_upload','check_failed')),
    detail TEXT NOT NULL,
    action TEXT,                          -- what the reconcile did about it, if anything
    found_at TEXT NOT NULL, resolved_at TEXT, resolved_by INTEGER REFERENCES users(id)
  );
  CREATE INDEX storage_issues_open ON storage_issues(resolved_at);

  CREATE TABLE records (
    id INTEGER PRIMARY KEY,
    pilot_id INTEGER NOT NULL REFERENCES pilots(id),
    item_id INTEGER NOT NULL REFERENCES training_items(id),
    completed_on TEXT,                   -- YYYY-MM-DD
    expires_on TEXT,                     -- YYYY-MM-DD, computed by the rules engine (or from the document)
    explanation TEXT,                    -- the engine's steps, kept with the record
    status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','superseded')),
    version INTEGER NOT NULL DEFAULT 1,
    replaces_id INTEGER REFERENCES records(id),
    document_id INTEGER REFERENCES documents(id),
    form_submission_id INTEGER,
    note TEXT,
    override_reason TEXT,
    entered_by INTEGER NOT NULL REFERENCES users(id),
    decided_by INTEGER REFERENCES users(id), decided_at TEXT, decision_note TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX records_pilot_item ON records(pilot_id, item_id, status);

  CREATE TABLE profile_changes (
    id INTEGER PRIMARY KEY,
    pilot_id INTEGER NOT NULL REFERENCES pilots(id),
    field TEXT NOT NULL, new_value_enc TEXT NOT NULL,
    requested_by INTEGER NOT NULL REFERENCES users(id), requested_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined')),
    decided_by INTEGER REFERENCES users(id), decided_at TEXT
  );

  CREATE TABLE reminder_rules (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('all','tag','item','rule','assigned')),
    scope_value TEXT,
    days_before TEXT NOT NULL DEFAULT '[]',   -- JSON array of integers; 0 = expiry day
    overdue_every_days INTEGER,               -- null = no overdue repeats
    recipients TEXT NOT NULL,                 -- JSON array: pilot, chief_pilot, training_captain, admin, auditor
    channels TEXT NOT NULL,                   -- JSON array: email, app
    message TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY,
    rule_id INTEGER REFERENCES reminder_rules(id),
    user_id INTEGER REFERENCES users(id),
    recipient TEXT NOT NULL, channel TEXT NOT NULL,
    subject TEXT NOT NULL, body TEXT NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL, sent_at TEXT, status TEXT NOT NULL, error TEXT, read_at TEXT
  );

  CREATE TABLE form_templates (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
    item_id INTEGER REFERENCES training_items(id),
    fields TEXT NOT NULL                       -- JSON field definitions
  );
  CREATE TABLE form_submissions (
    id INTEGER PRIMARY KEY,
    template_id INTEGER NOT NULL REFERENCES form_templates(id),
    pilot_id INTEGER NOT NULL REFERENCES pilots(id),
    data TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft','signed','approved','rejected')),
    signed_by INTEGER REFERENCES users(id), signed_at TEXT, signature_name TEXT,
    record_id INTEGER REFERENCES records(id),
    created_by INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL
  );

  -- Append-only. Each row's hash covers the previous row's hash, so any edit or deletion breaks the chain.
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    actor_id INTEGER, actor_label TEXT NOT NULL,
    action TEXT NOT NULL, entity TEXT, entity_id TEXT,
    detail TEXT, ip TEXT,
    prev_hash TEXT NOT NULL, hash TEXT NOT NULL
  );
  CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  `,
  // 2: security review. The last authenticator time-step used, so each six-digit code works only once.
  `
  ALTER TABLE users ADD COLUMN totp_last_step INTEGER;
  `,
  // 3: phone app notifications. IF NOT EXISTS because the first phone app build created these at start-up.
  `
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL, auth TEXT NOT NULL,
    user_agent TEXT, created_at TEXT NOT NULL, last_ok_at TEXT, failures INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions(user_id);
  CREATE TABLE IF NOT EXISTS push_sent (notification_id INTEGER PRIMARY KEY, sent_at TEXT NOT NULL, delivered INTEGER NOT NULL);
  `,
  // 4: single-pilot passenger flying comes from tags (C208B Captain), so the 6-month medical from 40 can't be missed.
  `
  ALTER TABLE tags ADD COLUMN single_pilot_pax INTEGER NOT NULL DEFAULT 0;
  UPDATE tags SET single_pilot_pax = 1 WHERE name = 'C208B Captain';
  `,
  // 5: failed reminder emails are retried a few times before the admins are told.
  `
  ALTER TABLE notifications ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  UPDATE notifications SET attempts = 1 WHERE channel = 'email' AND status IN ('sent','failed');
  `,
  // 6: scanner OCR. The words found in each document (encrypted, with their positions for the searchable text
  // layer) and a keyed-hash word index for searching inside documents without keeping readable text.
  `
  CREATE TABLE document_text (
    document_id INTEGER PRIMARY KEY REFERENCES documents(id),
    state TEXT NOT NULL CHECK (state IN ('pending','done','no_text','failed')),
    source TEXT CHECK (source IN ('pdf','ocr','mixed')),  -- text already in the PDF, read by OCR, or both
    pages INTEGER, words INTEGER, confidence REAL,         -- confidence: OCR's average, 0-100
    layer_enc TEXT,                                        -- encrypted, gzipped JSON: pages with words and positions
    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, updated_at TEXT
  );
  CREATE INDEX document_text_state ON document_text(state);
  CREATE TABLE document_words (
    token BLOB NOT NULL,                                   -- HMAC of a normalised word, never the word itself
    document_id INTEGER NOT NULL REFERENCES documents(id),
    PRIMARY KEY (token, document_id)
  ) WITHOUT ROWID;
  CREATE INDEX document_words_doc ON document_words(document_id);
  -- Every document already on file is read too, oldest first, in the background.
  INSERT INTO document_text (document_id, state) SELECT id, 'pending' FROM documents;
  `,
  // 7: back-scanning the paper binders. A scanned binder (one large PDF, kept encrypted on disk until filed), what
  // was found on each page, and the documents it is split into.
  `
  CREATE TABLE backscan_batches (
    id INTEGER PRIMARY KEY,
    filename TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
    pages INTEGER, read_pages INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL CHECK (state IN ('reading','ready','failed','done')),
    pilot_id INTEGER REFERENCES pilots(id),                -- chosen at upload; pilot sheets in the scan take over
    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    uploaded_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL, read_at TEXT, done_at TEXT
  );
  CREATE TABLE backscan_pages (
    id INTEGER PRIMARY KEY,
    batch_id INTEGER NOT NULL REFERENCES backscan_batches(id),
    n INTEGER NOT NULL,                                    -- page number in the scan, from 1
    kind TEXT NOT NULL CHECK (kind IN ('pilot','section','break','blank','content')),
    pilot_id INTEGER, section_id INTEGER,                  -- as named on a separator sheet (checked when splitting)
    words INTEGER NOT NULL DEFAULT 0, confidence REAL,
    text_enc TEXT,                                         -- encrypted, gzipped JSON: the page's words and positions
    thumb_enc TEXT,                                        -- encrypted greyscale PNG, about 180 x 240
    UNIQUE (batch_id, n)
  );
  CREATE TABLE backscan_parts (
    id INTEGER PRIMARY KEY,
    batch_id INTEGER NOT NULL REFERENCES backscan_batches(id),
    seq INTEGER NOT NULL,
    pages TEXT NOT NULL,                                   -- JSON array of page numbers
    pilot_id INTEGER REFERENCES pilots(id), section_id INTEGER REFERENCES sections(id),
    state TEXT NOT NULL CHECK (state IN ('proposed','filed','skipped')),
    item_id INTEGER REFERENCES training_items(id), completed_on TEXT, expires_on TEXT,
    document_id INTEGER REFERENCES documents(id), record_id INTEGER REFERENCES records(id),
    decided_by INTEGER REFERENCES users(id), decided_at TEXT
  );
  CREATE INDEX backscan_parts_batch ON backscan_parts(batch_id, seq);
  `,
  // 8: where a record came from. NULL: entered in the app (or imported); 'paper': filed from a back-scanned paper binder.
  `
  ALTER TABLE records ADD COLUMN source TEXT;
  `,
  // 9: form wizard. Blank PDF forms are kept here (encrypted, by fingerprint, never changed), because published
  // versions point at them. A template has a working copy that admins edit, and published versions that are never
  // changed: filling always uses the current version, and each filled form records the version it used.
  `
  CREATE TABLE form_files (
    sha256 TEXT PRIMARY KEY, data_enc TEXT NOT NULL, size INTEGER NOT NULL,
    pages TEXT NOT NULL,                                -- JSON [{w,h}] in PDF points
    filename TEXT NOT NULL, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL
  );
  ALTER TABLE form_templates ADD COLUMN status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft','published','retired'));
  ALTER TABLE form_templates ADD COLUMN pdf_sha256 TEXT REFERENCES form_files(sha256);
  ALTER TABLE form_templates ADD COLUMN current_version INTEGER;
  ALTER TABLE form_templates ADD COLUMN changed INTEGER NOT NULL DEFAULT 0;   -- working copy differs from the current version
  ALTER TABLE form_templates ADD COLUMN updated_at TEXT;
  CREATE TABLE form_template_versions (
    id INTEGER PRIMARY KEY, template_id INTEGER NOT NULL REFERENCES form_templates(id), version INTEGER NOT NULL,
    name TEXT NOT NULL, item_id INTEGER REFERENCES training_items(id), fields TEXT NOT NULL,
    pdf_sha256 TEXT REFERENCES form_files(sha256),
    published_by INTEGER REFERENCES users(id), published_at TEXT NOT NULL,
    UNIQUE (template_id, version)
  );
  INSERT INTO form_template_versions (template_id, version, name, item_id, fields, published_at)
    SELECT id, 1, name, item_id, fields, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM form_templates;
  UPDATE form_templates SET current_version = 1;
  ALTER TABLE form_submissions ADD COLUMN template_version INTEGER;
  UPDATE form_submissions SET template_version = 1;
  `,
  // 10: sign-off steps. A form's workflow (JSON: steps and who signs each, who sees completed forms, safety rules);
  // NULL is the one-step examiner form from before. A submission waits at a step until it is signed; each signature is
  // kept (encrypted picture, who, when, a fingerprint of the answers at that moment) and withdrawn, never deleted,
  // when the form is sent back.
  `
  ALTER TABLE form_templates ADD COLUMN workflow TEXT;
  ALTER TABLE form_template_versions ADD COLUMN workflow TEXT;
  ALTER TABLE form_submissions ADD COLUMN step INTEGER;                 -- the step waiting to be signed; NULL once final
  ALTER TABLE form_submissions ADD COLUMN sent_back TEXT;               -- why it was sent back to this step
  ALTER TABLE form_submissions ADD COLUMN document_id INTEGER REFERENCES documents(id);
  UPDATE form_submissions SET document_id = json_extract(data, '$.documentId') WHERE json_valid(data);
  CREATE INDEX form_submissions_doc ON form_submissions(document_id);
  CREATE INDEX form_submissions_step ON form_submissions(step) WHERE step IS NOT NULL;
  CREATE TABLE form_signatures (
    id INTEGER PRIMARY KEY, submission_id INTEGER NOT NULL REFERENCES form_submissions(id), step INTEGER NOT NULL,
    candidate INTEGER NOT NULL DEFAULT 0,                               -- 1: the candidate, in person on that step
    user_id INTEGER REFERENCES users(id), name TEXT NOT NULL, role TEXT, signed_at TEXT NOT NULL,
    png_enc TEXT NOT NULL, data_sha256 TEXT NOT NULL,
    withdrawn_at TEXT, withdrawn_by INTEGER REFERENCES users(id), withdrawn_reason TEXT
  );
  CREATE INDEX form_signatures_sub ON form_signatures(submission_id);
  `,
  // 11: getting a binder to complete. Who files each item (NULL: worked out from the item, lib/binder.ts
  // defaultSuppliedBy), and an item marked not applicable for one pilot by an admin, with the reason.
  `
  ALTER TABLE training_items ADD COLUMN supplied_by TEXT CHECK (supplied_by IN ('pilot','office'));
  ALTER TABLE assignments ADD COLUMN na_reason TEXT;
  ALTER TABLE assignments ADD COLUMN na_by INTEGER REFERENCES users(id);
  ALTER TABLE assignments ADD COLUMN na_at TEXT;
  `,
  // 12: outside signers. A step signed by someone without an account (for example an inspector), invited for that one
  // form: a one-time link (only its hash is kept) and a code emailed when the link is opened. Or signed in person on a
  // staff member's tablet, who is recorded as the witness.
  `
  CREATE TABLE form_invites (
    id INTEGER PRIMARY KEY, submission_id INTEGER NOT NULL REFERENCES form_submissions(id), step INTEGER NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, email TEXT NOT NULL,
    code_hash TEXT, code_expires_at TEXT, codes_sent INTEGER NOT NULL DEFAULT 0, code_sent_at TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    verified_until TEXT, used_at TEXT, revoked_at TEXT, expires_at TEXT NOT NULL,
    created_by INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL
  );
  CREATE INDEX form_invites_sub ON form_invites(submission_id);
  ALTER TABLE form_signatures ADD COLUMN invite_id INTEGER REFERENCES form_invites(id);
  ALTER TABLE form_signatures ADD COLUMN email TEXT;
  ALTER TABLE form_signatures ADD COLUMN witness_id INTEGER REFERENCES users(id);
  `,
  // 13: Training Master corrections (Taiyo, December 2026). Background checks (criminal record, child abuse) are
  // personal documents, hidden from training captains like medicals and passports. The RNP-C, RNAV, UNS-1K & GTN650
  // course is required of every pilot, so it moves from 13 C550 to 20 Avionics.
  `
  UPDATE training_items SET personal = 1
    WHERE lower(name) LIKE '%criminal record%' OR lower(name) LIKE '%child abuse%' OR lower(name) LIKE '%vulnerable sector%';
  UPDATE training_items SET section_id = (SELECT id FROM sections WHERE num = '20')
    WHERE name = 'RNP-C, RNAV, UNS-1K & GTN650' AND section_id = (SELECT id FROM sections WHERE num = '13')
      AND EXISTS (SELECT 1 FROM sections WHERE num = '20');
  `,
  // 14: speed. Who may open a document is checked for every record on a binder, by the document's records; without
  // this index each check read the whole records table, and binders took seconds to open under load (stress test).
  `
  CREATE INDEX IF NOT EXISTS records_document ON records(document_id);
  `,
  // 15: validity rules checked against the Training Programs Manual, Edition 2 Amendment 3 (December 2026).
  // First Aid is a 36-month TPM program (10.1), so it runs to the 1st of the 37th month (2.8.1), not to the day.
  // Two import mistakes: "Aeromedical certificate and exam" was read as the pilot's CAR 404 medical (it is a
  // one-time medevac course, TPM 6.2 and 10.1), and the medevac modules in 03 were marked personal documents.
  // Records already approved keep the expiry they were given.
  `
  UPDATE training_items SET strict = 0 WHERE name = 'CPR / First Aid' AND rule = 'recurrent' AND months = 36;
  UPDATE training_items SET rule = 'initial', months = NULL WHERE name = 'Aeromedical certificate and exam' AND rule = 'medical';
  UPDATE training_items SET personal = 0 WHERE name IN ('Respirator', 'G1 Critical Incident Reporting', 'G2 Critical Occurrence Reporting',
    'G3 Internal Disclosure', 'G4 Occurrence Reporting', 'G5 Aviation Occurrence Reporting', 'Blaze 200 aircraft heater', 'Oxygen Booster OB-30');
  `,
  // 16: a person can hold several kinds of access. users.role stays their highest one (so every "who is an
  // admin" query still works) and users.fleet their first aircraft; these two tables hold what they hold besides:
  // further roles (a chief pilot who is also a training captain) and every aircraft a training captain trains on.
  // Anyone with a binder is also its pilot, without a row here. Read and written only through security/access.ts.
  `
  CREATE TABLE user_roles (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('admin','chief_pilot','training_captain')), PRIMARY KEY (user_id, role));
  CREATE TABLE user_fleets (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, fleet TEXT NOT NULL, PRIMARY KEY (user_id, fleet));
  INSERT INTO user_fleets (user_id, fleet) SELECT id, fleet FROM users WHERE role = 'training_captain' AND fleet IS NOT NULL;
  `,
  // 17: a record approved by the person who entered it, where their access is set to allow that (Access levels).
  // Kept on the record so the binder and the audit pack say so for as long as the record exists.
  `
  ALTER TABLE records ADD COLUMN self_approved INTEGER NOT NULL DEFAULT 0;
  `,
  // 18: licences, certificates and training (reviews/2026-12-05-tag-requirements-design.md, screen 2). Each item has a
  // kind (licence or permit, medical, identity document...) that admins can add to, and a description the pilot and
  // the approver see. The kinds an item gets first are guessed once from its rule, section and name (lib/itemKinds.ts).
  `
  CREATE TABLE item_kinds (
    id INTEGER PRIMARY KEY, key TEXT UNIQUE, name TEXT NOT NULL UNIQUE, sort INTEGER NOT NULL DEFAULT 100,
    personal INTEGER, supplied_by TEXT CHECK (supplied_by IN ('pilot','office')),
    rule TEXT CHECK (rule IN ('recurrent','medical','document','initial','evidence','confirm')), months INTEGER
  );
  INSERT INTO item_kinds (key, name, sort, personal, supplied_by, rule, months) VALUES
    ('licence', 'Licence or permit', 10, 0, 'pilot', 'document', NULL),
    ('medical', 'Medical', 20, 1, 'pilot', 'medical', NULL),
    ('identity', 'Identity or security document', 30, 1, 'pilot', 'document', NULL),
    ('course', 'Outside course certificate', 40, 0, 'pilot', 'recurrent', 24),
    ('company', 'Company training', 50, 0, 'office', 'recurrent', 12),
    ('check', 'Check or flight training', 60, 0, 'office', 'recurrent', 12),
    ('other', 'Other', 90, NULL, NULL, NULL, NULL);
  ALTER TABLE training_items ADD COLUMN kind_id INTEGER REFERENCES item_kinds(id);
  ALTER TABLE training_items ADD COLUMN description TEXT;
  `,
  // 19: validity rules (reviews/2026-12-05-tag-requirements-design.md, screen 3). Fixed rules (medical, date on the
  // document, initial only, kept on file, to be confirmed) and company rules an admin names and edits: a cycle in
  // months, years or days, valid to the end of the month or to the day, the early-renewal window and the lapse after
  // which the initial course is needed. Items point at a rule; their rule, months and strict columns are kept in step
  // with it (lib/validityRules.ts). Every existing item gets the rule that computes exactly what it does today.
  `
  CREATE TABLE validity_rules (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
    fixed TEXT UNIQUE CHECK (fixed IN ('medical','document','initial','evidence','confirm')),
    counts_from TEXT NOT NULL DEFAULT 'completion' CHECK (counts_from IN ('completion','issue')),
    n INTEGER, unit TEXT CHECK (unit IN ('months','years','days')), ends TEXT CHECK (ends IN ('end_of_month','same_day')),
    window_days INTEGER, lapse_months INTEGER NOT NULL DEFAULT 24, created_at TEXT, updated_at TEXT
  );
  INSERT INTO validity_rules (name, fixed) VALUES
    ('Medical (CAR 404.04)', 'medical'), ('Date printed on the document', 'document'), ('Does not expire (initial only)', 'initial'),
    ('Kept on file, no date', 'evidence'), ('To be confirmed', 'confirm');
  ALTER TABLE training_items ADD COLUMN validity_rule_id INTEGER REFERENCES validity_rules(id);
  `,
  // 20: "New from" (reviews/2026-12-05-tag-requirements-design.md): an item newly required can be given a date it is
  // required from. Until then a pilot who has not done it sees "New, due by …" and is not made Not ready by it.
  `
  ALTER TABLE training_items ADD COLUMN required_from TEXT;
  `,
  // 21: forms changed in the app by staff: each published version says what changed, in the publisher's words.
  `
  ALTER TABLE form_template_versions ADD COLUMN note TEXT;
  `,
  // 22: hardening (CHANGELOG, "Hardened foundations"). The audit log gets a keyed seal on each entry (security/audit.ts),
  // so the chain cannot be rebuilt by someone who can edit the database file but does not hold the master key.
  // Decided records and stored documents are guarded by the database itself, like the audit log: the program never
  // edits them, and now nothing else can either without first removing these triggers.
  `
  ALTER TABLE audit_log ADD COLUMN mac TEXT;

  CREATE TRIGGER records_no_delete BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT, 'records are never deleted'); END;
  CREATE TRIGGER records_decided_frozen BEFORE UPDATE ON records WHEN OLD.status <> 'pending' AND (
       NOT (NEW.status = OLD.status OR (OLD.status = 'approved' AND NEW.status = 'superseded'))
    OR NEW.pilot_id IS NOT OLD.pilot_id OR NEW.item_id IS NOT OLD.item_id
    OR NEW.completed_on IS NOT OLD.completed_on OR NEW.expires_on IS NOT OLD.expires_on OR NEW.explanation IS NOT OLD.explanation
    OR NEW.version IS NOT OLD.version OR NEW.replaces_id IS NOT OLD.replaces_id OR NEW.override_reason IS NOT OLD.override_reason
    OR NEW.note IS NOT OLD.note OR NEW.entered_by IS NOT OLD.entered_by OR NEW.created_at IS NOT OLD.created_at
    OR NEW.decided_by IS NOT OLD.decided_by OR NEW.decided_at IS NOT OLD.decided_at OR NEW.decision_note IS NOT OLD.decision_note
    OR NEW.form_submission_id IS NOT OLD.form_submission_id OR NEW.self_approved IS NOT OLD.self_approved
    OR (OLD.document_id IS NOT NULL AND NEW.document_id IS NOT OLD.document_id)
  ) BEGIN SELECT RAISE(ABORT, 'a decided record is never changed: enter a correction instead'); END;

  CREATE TRIGGER documents_no_delete BEFORE DELETE ON documents BEGIN SELECT RAISE(ABORT, 'documents are never deleted'); END;
  CREATE TRIGGER documents_content_frozen BEFORE UPDATE ON documents WHEN
       NEW.sha256 IS NOT OLD.sha256 OR NEW.size IS NOT OLD.size OR NEW.pilot_id IS NOT OLD.pilot_id
    OR NEW.uploaded_by IS NOT OLD.uploaded_by OR NEW.created_at IS NOT OLD.created_at
  BEGIN SELECT RAISE(ABORT, 'a stored document is never changed'); END;
  `,
  // 23: permanent delete (lib/removal.ts). When an account was turned off and a binder archived, as the database saw
  // it happen (the offboarding date can be typed in, so it cannot start the keeping period). A person deleted after
  // the keeping period keeps their records under a stand-in name: erased_at marks it, and erased_documents lists the
  // stored files that were removed (the document rows stay, with their checksums, as the records' evidence trail).
  `
  ALTER TABLE users ADD COLUMN disabled_at TEXT;
  ALTER TABLE users ADD COLUMN erased_at TEXT;
  ALTER TABLE pilots ADD COLUMN archived_at TEXT;
  ALTER TABLE pilots ADD COLUMN erased_at TEXT;
  CREATE TABLE erased_documents (
    document_id INTEGER PRIMARY KEY REFERENCES documents(id),
    erased_at TEXT NOT NULL,
    files_removed_at TEXT                 -- set once the store, the server copy and any staged copy are gone
  );
  UPDATE users SET disabled_at = COALESCE(
    (SELECT MAX(at) FROM audit_log WHERE entity = 'user' AND entity_id = CAST(users.id AS TEXT) AND detail LIKE '%"status":"disabled"%'),
    (SELECT MAX(at) FROM audit_log WHERE action = 'pilot.offboarded' AND entity = 'pilot' AND entity_id IN (SELECT CAST(id AS TEXT) FROM pilots WHERE user_id = users.id)),
    strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE status = 'disabled';
  UPDATE pilots SET archived_at = COALESCE(
    (SELECT MAX(at) FROM audit_log WHERE action = 'pilot.offboarded' AND entity = 'pilot' AND entity_id = CAST(pilots.id AS TEXT)),
    strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE status = 'offboarded';
  CREATE TRIGGER users_disabled_at AFTER UPDATE OF status ON users WHEN NEW.status = 'disabled' AND OLD.status <> 'disabled'
  BEGIN UPDATE users SET disabled_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = NEW.id; END;
  CREATE TRIGGER users_enabled_at AFTER UPDATE OF status ON users WHEN NEW.status <> 'disabled' AND OLD.status = 'disabled'
  BEGIN UPDATE users SET disabled_at = NULL WHERE id = NEW.id; END;
  CREATE TRIGGER pilots_archived_at AFTER UPDATE OF status ON pilots WHEN NEW.status = 'offboarded' AND OLD.status <> 'offboarded'
  BEGIN UPDATE pilots SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = NEW.id; END;
  CREATE TRIGGER pilots_reinstated_at AFTER UPDATE OF status ON pilots WHEN NEW.status <> 'offboarded' AND OLD.status = 'offboarded'
  BEGIN UPDATE pilots SET archived_at = NULL WHERE id = NEW.id; END;
  `,
  // 24: the binder layout (lib/sections.ts SECTION_ORDER, Admin tools > Binder layout). One company-wide order of the
  // sections and of the items within each, set by an admin. Empty means the Training Master order (PTR number, then name).
  `
  ALTER TABLE sections ADD COLUMN sort INTEGER;
  ALTER TABLE training_items ADD COLUMN sort INTEGER;
  `,
  // 25: the page-by-page check of forms made from a PDF (lib/formCoverage.ts). analysis: what the app saw on each
  // page of the blank form (its answer boxes), read once per file. review: what an admin decided page by page
  // (boxes that are not answer boxes, pages with nothing to fill in).
  `
  ALTER TABLE form_files ADD COLUMN analysis TEXT;
  ALTER TABLE form_templates ADD COLUMN review TEXT;
  `,
  // 26: a signed form voided by an admin because it was filed wrong (routes/forms.ts, "Void and re-sign"). The form
  // and its PDF stay on file, marked voided with who, when and why; it no longer counts for anything.
  `
  ALTER TABLE form_submissions ADD COLUMN voided_at TEXT;
  ALTER TABLE form_submissions ADD COLUMN voided_by INTEGER REFERENCES users(id);
  ALTER TABLE form_submissions ADD COLUMN void_reason TEXT;
  `,
  // 27: Sent for approval (lib/sent.ts). Declining a change to a personal detail needs a reason, kept with the request
  // so the person who asked can read it (a sent-back record already keeps its reason in records.decision_note).
  `
  ALTER TABLE profile_changes ADD COLUMN decision_note TEXT;
  `,
  // 28: where a notice opens when tapped (lib/approvalNotices.ts): /sent/r<record id> for a result, /approvals, /signing.
  // The queue is announced from here on: what was already waiting at the upgrade is not announced all at once.
  `
  ALTER TABLE notifications ADD COLUMN link TEXT;
  INSERT OR IGNORE INTO settings (key, value) SELECT 'notices.queue', json_object('record', (SELECT COALESCE(MAX(id), 0) FROM records), 'profile', (SELECT COALESCE(MAX(id), 0) FROM profile_changes));
  `,
  // 29: double-sided paper scanned in two passes (lib/backscan.ts duplexSheets): the fronts, then the stack turned over
  // and the backs. JSON: how many pages are fronts, which way round the backs are, and whether the pairing was checked.
  `
  ALTER TABLE backscan_batches ADD COLUMN duplex TEXT;
  `,
  // 30: check forms filled in with no signal (web/src/offline, routes/forms.ts). client_id: the form's own id, made on
  // the iPad when it was signed, so a form sent twice (signal lost before the answer came back) is filed once.
  // filled_offline_at: when it was signed on the iPad (created_at is when it reached the server).
  `
  ALTER TABLE form_submissions ADD COLUMN client_id TEXT;
  ALTER TABLE form_submissions ADD COLUMN filled_offline_at TEXT;
  CREATE UNIQUE INDEX form_submissions_client_id ON form_submissions(client_id) WHERE client_id IS NOT NULL;
  `,
  // 31: office boxes filled in at approval (lib/formOffice.ts). The form is printed again with them and filed in
  // place of the copy that was sent; sent_document_id keeps that copy (never deleted, left out of the binder's
  // lists, opened under the form's rules). office: JSON of what was filled in, by whom and when.
  `
  ALTER TABLE form_submissions ADD COLUMN sent_document_id INTEGER REFERENCES documents(id);
  ALTER TABLE form_submissions ADD COLUMN office TEXT;
  CREATE INDEX form_submissions_sent_document ON form_submissions(sent_document_id) WHERE sent_document_id IS NOT NULL;
  `,
  // 32: Required reading (lib/reading.ts). Documents and manuals people must open, read page by page and sign for,
  // or keep to read any time (reference). The PDF is kept encrypted in the database, never sent to a reader: pages
  // are drawn on the server and shown one at a time. Every page viewed is logged; a signature, once given, is frozen.
  `
  CREATE TABLE reading_files (
    sha256 TEXT PRIMARY KEY, data_enc TEXT NOT NULL, size INTEGER NOT NULL, pages INTEGER NOT NULL,
    filename TEXT NOT NULL, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL
  );
  CREATE TABLE reading_docs (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'sign' CHECK (kind IN ('sign','reference')),
    audience TEXT NOT NULL,                -- JSON {kind: everyone|roles|tags, roles: [], tags: [tag ids]}
    due_days INTEGER NOT NULL DEFAULT 14,  -- days after a person gets it
    remind_before TEXT NOT NULL DEFAULT '[7,2]',  -- JSON days before the due date
    remind_every INTEGER,                  -- days between reminders once overdue (null: none)
    tell_chief INTEGER NOT NULL DEFAULT 1, -- tell chief pilots and admins when someone goes overdue
    not_current INTEGER NOT NULL DEFAULT 0, -- overdue makes the person not current
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
    created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE reading_revisions (
    id INTEGER PRIMARY KEY,
    doc_id INTEGER NOT NULL REFERENCES reading_docs(id),
    rev TEXT NOT NULL,                     -- "Rev 12", as the office writes it
    note TEXT,                             -- what changed, shown to readers first
    file_sha256 TEXT NOT NULL REFERENCES reading_files(sha256),
    pages INTEGER NOT NULL,
    resign INTEGER NOT NULL DEFAULT 1,     -- everyone signs again (0: signatures on the last revision stay good)
    published_by INTEGER REFERENCES users(id), published_at TEXT,  -- null: the draft being prepared
    created_at TEXT NOT NULL
  );
  CREATE INDEX reading_revisions_doc ON reading_revisions(doc_id);
  CREATE TABLE reading_assignments (
    id INTEGER PRIMARY KEY,
    doc_id INTEGER NOT NULL REFERENCES reading_docs(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    revision_id INTEGER NOT NULL REFERENCES reading_revisions(id),
    assigned_at TEXT NOT NULL, due_on TEXT NOT NULL,
    signed_at TEXT, statement TEXT, signature_enc TEXT, signature_sha256 TEXT, signed_ip TEXT, signed_device TEXT,
    withdrawn_at TEXT,                     -- no longer asked of them (left the audience, document archived)
    reminded_at TEXT, overdue_told_at TEXT
  );
  CREATE INDEX reading_assignments_user ON reading_assignments(user_id);
  CREATE INDEX reading_assignments_doc ON reading_assignments(doc_id);
  CREATE TRIGGER reading_signed_frozen BEFORE UPDATE ON reading_assignments WHEN OLD.signed_at IS NOT NULL AND (
       NEW.signed_at IS NOT OLD.signed_at OR NEW.statement IS NOT OLD.statement
    OR NEW.signature_sha256 IS NOT OLD.signature_sha256 OR NEW.revision_id IS NOT OLD.revision_id OR NEW.user_id IS NOT OLD.user_id
    OR NEW.doc_id IS NOT OLD.doc_id OR NEW.assigned_at IS NOT OLD.assigned_at
  ) BEGIN SELECT RAISE(ABORT, 'a signature is never changed'); END;  -- signature_enc may be re-encrypted (scripts/rekey.ts); its checksum may not change
  CREATE TRIGGER reading_signed_no_delete BEFORE DELETE ON reading_assignments WHEN OLD.signed_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a signature is never deleted'); END;
  CREATE TABLE reading_views (
    id INTEGER PRIMARY KEY,
    revision_id INTEGER NOT NULL REFERENCES reading_revisions(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    page INTEGER NOT NULL, at TEXT NOT NULL, seconds INTEGER NOT NULL DEFAULT 0, device TEXT
  );
  CREATE INDEX reading_views_user ON reading_views(user_id, revision_id);
  CREATE TRIGGER reading_views_no_delete BEFORE DELETE ON reading_views BEGIN SELECT RAISE(ABORT, 'the reading log is never deleted'); END;
  `,
  // 33: the Document library (routes/reading.ts). category: Manual, SOP, Bulletin, Memo, Policy or Other, for the
  // library's tiles. memo: on a memo written in PTR (lib/memo.ts), what was typed (JSON: to, from, body), so the next
  // revision starts from it; the PDF made from it is stored like any upload.
  `
  ALTER TABLE reading_docs ADD COLUMN category TEXT;
  ALTER TABLE reading_revisions ADD COLUMN memo TEXT;
  `,
  // 34: jobs (Library, Onboard staff). PTR starts serving the whole company, not just pilots: each person is given
  // one or more jobs, tags in the Job category. Tags of the same name made by hand (a Ramp Attendant tag filed under
  // Department) become jobs, so their requirements and holders are kept. Seeded once here, not on every start, so a
  // job an admin deletes stays deleted. Nobody is given a tag: a person with a position (BE20 Captain) counts as a pilot.
  `
  UPDATE tags SET category = 'Job' WHERE kind = 'independent' AND name IN ('Pilot','Medic','Flight Operations','Ramp Attendant','Flight Follower','Mechanic')
    AND (category IS NULL OR category NOT IN ('Aircraft','Seat','Position'));
  INSERT OR IGNORE INTO tags (name, kind, category, color) VALUES
    ('Pilot','independent','Job','#0e7490'), ('Medic','independent','Job','#0e7490'), ('Flight Operations','independent','Job','#0e7490'),
    ('Ramp Attendant','independent','Job','#0e7490'), ('Flight Follower','independent','Job','#0e7490'), ('Mechanic','independent','Job','#0e7490');
  `,
  // 35: Training calendar (lib/calendar.ts): training dates booked by the office or a training captain, with a trainer,
  // the trainees (pilots from the binder) and the training items it covers. Reminders go out the chosen number of
  // days before; any change is told to the trainer and trainees. A cancelled booking is kept, for the audit trail.
  `
  CREATE TABLE calendar_events (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    starts_on TEXT NOT NULL,               -- YYYY-MM-DD
    ends_on TEXT,                          -- last day, for training over several days (null: one day)
    start_time TEXT, end_time TEXT,        -- HH:MM, local time (null: no set time)
    place TEXT, notes TEXT,
    trainer_id INTEGER REFERENCES users(id),
    remind_days TEXT NOT NULL DEFAULT '[7,1]',  -- JSON days before the start to remind the trainer and trainees
    status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','cancelled')),
    booked_on TEXT NOT NULL,               -- the day its current date was set: reminders already past then are not sent late
    created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL,
    updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL
  );
  CREATE INDEX calendar_events_day ON calendar_events(starts_on);
  CREATE TABLE calendar_trainees (
    event_id INTEGER NOT NULL REFERENCES calendar_events(id), pilot_id INTEGER NOT NULL REFERENCES pilots(id), PRIMARY KEY (event_id, pilot_id)
  );
  CREATE INDEX calendar_trainees_pilot ON calendar_trainees(pilot_id);
  CREATE TABLE calendar_items (
    event_id INTEGER NOT NULL REFERENCES calendar_events(id), item_id INTEGER NOT NULL REFERENCES training_items(id), PRIMARY KEY (event_id, item_id)
  );
  `,
  // 36: Rotations (lib/rotations.ts), for the office: the monthly pilots' schedule, imported from its spreadsheet, and
  // the flights booked for each rotation. roster_people: each name on the schedule, linked to a PTR person when there is
  // one; books_flights marks the people the office books flights for (medevac captains). roster_days: one duty code per
  // person per day. roster_months: which months are imported and the order of their groups. rotation_bookings: the
  // flight in (day = the rotation's first day) or home (day = its last day), matched again after every import.
  `
  CREATE TABLE roster_people (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pilot_id INTEGER REFERENCES pilots(id),
    home_airport TEXT,                     -- 3-letter code of the airport they fly from (YYZ)
    books_flights INTEGER NOT NULL DEFAULT 0,
    grp TEXT,                              -- the group they were last listed under (CAPTAINS (B-200 Medevac))
    created_at TEXT NOT NULL
  );
  CREATE TABLE roster_days (
    person_id INTEGER NOT NULL REFERENCES roster_people(id),
    day TEXT NOT NULL,                     -- YYYY-MM-DD
    code TEXT NOT NULL,
    PRIMARY KEY (person_id, day)
  );
  CREATE INDEX roster_days_day ON roster_days(day);
  CREATE TABLE roster_months (
    month TEXT PRIMARY KEY,                -- YYYY-MM
    title TEXT, groups TEXT NOT NULL,      -- JSON [{name, people: [roster_people ids]}], in the sheet's order
    file TEXT, imported_by INTEGER REFERENCES users(id), imported_at TEXT NOT NULL
  );
  CREATE TABLE rotation_bookings (
    id INTEGER PRIMARY KEY,
    person_id INTEGER NOT NULL REFERENCES roster_people(id),
    kind TEXT NOT NULL CHECK (kind IN ('in','home')),
    day TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('booked','not_needed')),
    legs TEXT NOT NULL DEFAULT '[]',       -- JSON [{flight, from, to, date, departs, arrives}]
    confirmation TEXT, note TEXT,
    created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL,
    updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL,
    UNIQUE (person_id, kind, day)
  );
  `,
  // 37: Rotations: the office's own notes on a person, as short tags (Air Canada only, window seat): JSON ["..."].
  `
  ALTER TABLE roster_people ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
  `,
  // 38: Rotations: a draft of a month (lib/rotationDraft.ts). roster_draft_days holds only the days that differ from the
  // published schedule (code NULL: the day is emptied), so the published month stays what everything else reads until
  // the draft is published. draft_at, draft_by: when it was last changed and by whom.
  `
  CREATE TABLE roster_draft_days (
    person_id INTEGER NOT NULL REFERENCES roster_people(id),
    day TEXT NOT NULL,                     -- YYYY-MM-DD
    code TEXT,                             -- null: nothing on the day
    PRIMARY KEY (person_id, day)
  );
  CREATE INDEX roster_draft_days_day ON roster_draft_days(day);
  ALTER TABLE roster_months ADD COLUMN draft_at TEXT;
  ALTER TABLE roster_months ADD COLUMN draft_by INTEGER REFERENCES users(id);
  `,
  // 39: departments (lib/departments.ts, Admin tools > Departments). A department (Flight Operations, Medical,
  // Maintenance, Administration) is made of jobs, and a job sits in one department at most. People are not put in a
  // department: it follows from their jobs. Documents and memos can be for one or more departments
  // (reading_docs.audience, kind 'departments'). Everything here is changed in the app, with no update.
  `
  CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, sort INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE department_jobs (
    job_id INTEGER PRIMARY KEY REFERENCES tags(id) ON DELETE CASCADE,
    department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE
  );
  CREATE INDEX department_jobs_department ON department_jobs(department_id);
  ` + STAFF_SEED,
  // 40: one Citation (Taiyo, 18 Dec 2026). The C550 Garmin and C550 Proline aircraft had the same requirements, so they
  // become one C550 aircraft (C550 Captain, C550 F/O), and the avionics become add-on tags, Garmin and Pro Line
  // (category Avionics), for anything only one of them needs. Done before seedTags runs, so the new names are not
  // seeded first. Everyone keeps what they had: a Garmin pilot gets C550 + Garmin, a Proline pilot C550 + Pro Line.
  // Proline's requirements are added to C550's (never taken away), and the Garmin tags are renamed, so their ids,
  // the reminders and documents aimed at them, and every pilot's history stay as they were. Then the combined jobs.
  `
  INSERT OR IGNORE INTO tags (name, kind, category, color)
    SELECT 'Garmin', 'independent', 'Avionics', '#7a4fd0' WHERE EXISTS (SELECT 1 FROM tags WHERE name LIKE 'C550 Garmin%' OR name LIKE 'C550 Proline%')
    UNION ALL SELECT 'Pro Line', 'independent', 'Avionics', '#7a4fd0' WHERE EXISTS (SELECT 1 FROM tags WHERE name LIKE 'C550 Garmin%' OR name LIKE 'C550 Proline%');
  INSERT OR IGNORE INTO pilot_tags (pilot_id, tag_id)
    SELECT pt.pilot_id, a.id FROM pilot_tags pt JOIN tags t ON t.id = pt.tag_id
      JOIN tags a ON a.name = CASE WHEN t.name IN ('C550 Garmin', 'C550 Garmin Captain', 'C550 Garmin F/O') THEN 'Garmin'
                                   WHEN t.name IN ('C550 Proline', 'C550 Proline Captain', 'C550 Proline F/O') THEN 'Pro Line' END;
  -- An install that had only the Proline tags: they take the Garmin names, then go on as below.
  UPDATE tags SET name = 'C550 Garmin' || substr(name, 13)
    WHERE name IN ('C550 Proline', 'C550 Proline Captain', 'C550 Proline F/O')
      AND NOT EXISTS (SELECT 1 FROM tags g WHERE g.name = 'C550 Garmin' || substr(tags.name, 13));
  CREATE TEMP TABLE c550_merge AS
    SELECT o.id AS old_id, n.id AS new_id FROM tags o JOIN tags n ON n.name = 'C550 Garmin' || substr(o.name, 13)
    WHERE o.name IN ('C550 Proline', 'C550 Proline Captain', 'C550 Proline F/O');
  INSERT OR IGNORE INTO pilot_tags (pilot_id, tag_id) SELECT x.pilot_id, m.new_id FROM pilot_tags x JOIN c550_merge m ON m.old_id = x.tag_id;
  INSERT OR IGNORE INTO item_any_tags (item_id, tag_id) SELECT x.item_id, m.new_id FROM item_any_tags x JOIN c550_merge m ON m.old_id = x.tag_id;
  INSERT OR IGNORE INTO item_all_tags (item_id, tag_id) SELECT x.item_id, m.new_id FROM item_all_tags x JOIN c550_merge m ON m.old_id = x.tag_id;
  -- Other combined tags made with a Proline tag (by an admin) are made with the C550 one instead.
  INSERT OR IGNORE INTO tag_components (tag_id, component_id)
    SELECT x.tag_id, m.new_id FROM tag_components x JOIN c550_merge m ON m.old_id = x.component_id WHERE x.tag_id NOT IN (SELECT old_id FROM c550_merge);
  UPDATE reminder_rules SET scope_value = (SELECT 'C550 Garmin' || substr(t.name, 13) FROM tags t JOIN c550_merge m ON m.old_id = t.id WHERE t.name = reminder_rules.scope_value OR CAST(t.id AS TEXT) = reminder_rules.scope_value)
    WHERE scope_type = 'tag' AND EXISTS (SELECT 1 FROM tags t JOIN c550_merge m ON m.old_id = t.id WHERE t.name = reminder_rules.scope_value OR CAST(t.id AS TEXT) = reminder_rules.scope_value);
  UPDATE reading_docs SET audience = json_set(audience, '$.tags', (SELECT json_group_array(v) FROM (SELECT DISTINCT COALESCE(m.new_id, j.value) AS v FROM json_each(reading_docs.audience, '$.tags') j LEFT JOIN c550_merge m ON m.old_id = j.value)))
    WHERE json_valid(audience) AND json_type(audience, '$.tags') = 'array'
      AND EXISTS (SELECT 1 FROM json_each(reading_docs.audience, '$.tags') j JOIN c550_merge m ON m.old_id = j.value);
  DELETE FROM tag_components WHERE tag_id IN (SELECT old_id FROM c550_merge) OR component_id IN (SELECT old_id FROM c550_merge);
  DELETE FROM pilot_tags WHERE tag_id IN (SELECT old_id FROM c550_merge);
  DELETE FROM item_any_tags WHERE tag_id IN (SELECT old_id FROM c550_merge);
  DELETE FROM item_all_tags WHERE tag_id IN (SELECT old_id FROM c550_merge);
  DELETE FROM department_jobs WHERE job_id IN (SELECT old_id FROM c550_merge);
  DELETE FROM tags WHERE id IN (SELECT old_id FROM c550_merge);
  DROP TABLE c550_merge;
  -- The Garmin tags become the C550 ones (unless an admin already made a tag of that name).
  UPDATE reminder_rules SET scope_value = 'C550' || substr(scope_value, 12)
    WHERE scope_type = 'tag' AND scope_value IN ('C550 Garmin', 'C550 Garmin Captain', 'C550 Garmin F/O')
      AND NOT EXISTS (SELECT 1 FROM tags g WHERE g.name = 'C550' || substr(reminder_rules.scope_value, 12));
  UPDATE tags SET name = 'C550' || substr(name, 12)
    WHERE name IN ('C550 Garmin', 'C550 Garmin Captain', 'C550 Garmin F/O')
      AND NOT EXISTS (SELECT 1 FROM tags g WHERE g.name = 'C550' || substr(tags.name, 12));
  -- The "Flight Operations" job (Taiyo, 18 Dec 2026): Flight Operations is the department, made of Pilot, Ramp
  -- Attendant, Flight Follower and the rest, so the job of the same name goes. Only when nothing uses it: nobody holds
  -- it, no item, combined tag, reminder or document is aimed at it. Otherwise it is kept, for an admin to sort out.
  DELETE FROM department_jobs WHERE job_id IN (SELECT id FROM tags t WHERE t.name = 'Flight Operations' AND t.kind = 'independent' AND t.category = 'Job'
    AND NOT EXISTS (SELECT 1 FROM pilot_tags x WHERE x.tag_id = t.id) AND NOT EXISTS (SELECT 1 FROM item_any_tags x WHERE x.tag_id = t.id)
    AND NOT EXISTS (SELECT 1 FROM item_all_tags x WHERE x.tag_id = t.id) AND NOT EXISTS (SELECT 1 FROM tag_components x WHERE x.tag_id = t.id OR x.component_id = t.id)
    AND NOT EXISTS (SELECT 1 FROM reminder_rules r WHERE r.scope_type = 'tag' AND r.scope_value IN (t.name, CAST(t.id AS TEXT)))
    AND NOT EXISTS (SELECT 1 FROM reading_docs d, json_each(d.audience, '$.tags') j WHERE json_valid(d.audience) AND j.value = t.id));
  DELETE FROM tags WHERE name = 'Flight Operations' AND kind = 'independent' AND category = 'Job'
    AND NOT EXISTS (SELECT 1 FROM pilot_tags x WHERE x.tag_id = tags.id) AND NOT EXISTS (SELECT 1 FROM item_any_tags x WHERE x.tag_id = tags.id)
    AND NOT EXISTS (SELECT 1 FROM item_all_tags x WHERE x.tag_id = tags.id) AND NOT EXISTS (SELECT 1 FROM tag_components x WHERE x.tag_id = tags.id OR x.component_id = tags.id)
    AND NOT EXISTS (SELECT 1 FROM reminder_rules r WHERE r.scope_type = 'tag' AND r.scope_value IN (tags.name, CAST(tags.id AS TEXT)))
    AND NOT EXISTS (SELECT 1 FROM reading_docs d, json_each(d.audience, '$.tags') j WHERE json_valid(d.audience) AND j.value = tags.id);
  ` + JOB_COMBOS,
  // "Show me around" plays by itself only for someone new to PTR (Taiyo, 18 Dec 2026), once per person whichever
  // device they first open it on. Everyone who has already signed in counts as having seen it.
  `
  ALTER TABLE users ADD COLUMN tour_seen_at TEXT;
  UPDATE users SET tour_seen_at = last_login_at WHERE last_login_at IS NOT NULL;
  `,
  // 42: Flight Operations only, for now (FLIGHT_OPS_ONLY above).
  FLIGHT_OPS_ONLY,
];
