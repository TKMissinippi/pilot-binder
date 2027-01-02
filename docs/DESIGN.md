# Design

## Shape

```
Phone (pilot app, /pilot/)   Browser (admin app, /)
            \                    /
     Entra application proxy or VPN (HTTPS)
                    |
        Pilot Binder service (Node 22, Fastify)  ── Microsoft Graph (Sites.Selected) ──> SharePoint binder library
          |                 |
   SQLite database    data\mirror (encrypted server copy of documents)
          |
   PB_BACKUP_DIR (encrypted nightly snapshots)
```

One process serves the API (`/api/*`), the admin app and the pilot app, and runs the scheduled jobs. There is no dispatch system attached; Rotations holds the pilots' monthly schedule and the flights booked for it, and its only outside call is the optional flight search (serpapi.com).

## Code map (server/src)

| Folder | What |
|---|---|
| `rules/` | Expiry engine: recurrent (TPM 2.8.1, 1st of month N+1; TPM 2.8.2, 90-day renewal window keeps the anniversary; 2.8.4, 24 months expired flags the initial course; checked item by item against TPM Chapter 10 in test/tpm.test.ts), strict months, age-based medical (CAR 404.04), date on document, initial, evidence, to confirm. Each result carries plain-language steps. |
| `routes/admin.ts`, `routes/admin/` | The admin side, a file per topic: users, access levels, removal, tags, departments, training items, validity rules, settings, reminders, audit log, storage. |
| `routes/menuCounts.ts`, `web/src/admin/screens.tsx` | Opening the office app. Each screen's code loads when it is opened (`screens.tsx`, `web/src/screen.tsx`); style sheets stay in one file, in a fixed order (`web/src/allStyles.ts`). `GET /menu-counts` gives every number in the menu, each with its page's own permission check, read-only. Requests the page makes by itself carry `x-pb-auto` (`web/src/activity.ts`) and don't count towards the idle limit; the header can only shorten a session. A built file from an older version answers 404, and the screen then offers to reload. |
| `lib/tags.ts` | Tag model (below). |
| `lib/departments.ts`, `web/src/admin/Departments.tsx` | Departments (Flight Operations, Medical, Maintenance, Administration): each is made of jobs (`department_jobs`, a job in one department at most), and a person's departments are those of the jobs they hold, never set by hand. A document's audience can be `departments` (`lib/reading.ts`); the lists label and filter by department. All changed in the app (Admin tools > Departments, `tags.manage`), audited. |
| `lib/assignment.ts` | Works out which items each pilot needs from their tags; previews and applies the sync (assign, restore, archive). |
| `lib/binder.ts` | A pilot's binder: items, current record, status, why it's required; crew currency. |
| `lib/records.ts` | Records and versions; approval; corrections as new versions. |
| `lib/documents.ts`, `storage/`, `lib/reconcile.ts` | Document flow and SharePoint sync (below). |
| `lib/doctext.ts` | Text in documents: PDF text or OCR (tesseract.js, pdf.js for page images), the invisible text layer added when a scan is opened, the keyed-hash search index, the background reader. `lib/suggest.ts` reads item, issue and expiry dates from that text for the approval queue. |
| `lib/backscan.ts`, `lib/png.ts` | Back-scanning paper binders: separator sheets with QR codes (qrcode, pdf-lib), the encrypted batch file, the page reader (jsqr for separators, OCR through `doctext.eachPdfPage`, blank backs, thumbnails) and the split into proposed documents. |
| `lib/backscanFile.ts` | Back-scanning, part 2: correcting the split, where a document seems to start in a stack scanned with no sheets (`likelyStarts`), what each document looks like and its section (`suggestionsFor`), filing. The split screen is `web/src/admin/BackscanSplit.tsx`. |
| `routes/pilots.ts` (`/pilots/:id/book`), `web/src/admin/Book.tsx` | The flip-through view: the server lays the binder out (sections, items, current and older documents, other documents, known page counts) with the same permission rules as the list; the browser draws PDF pages with pdf.js, whose worker, WebAssembly decoders, fonts and character maps are served from `/pdfjs/` of the site (copied by `web/vite.config.ts`). |
| `lib/reminders.ts`, `lib/mailer.ts` | Reminder rules, planning, de-duplicated sending. |
| `lib/rotationReminders.ts` | Daily reminders for rotation flights not booked yet, to every admin or the people picked, in the app and by email. |
| `lib/auditpack.ts`, `lib/forms.ts`, `lib/formPdf.ts` | Audit pack PDF; check forms: templates and their locked versions, reading a filled form's own date and result (auto-filing); `formPdf.ts` strips active content from uploaded blank PDF forms, reads their fields and fills, flattens and fingerprints them on signing (pdf-lib). |
| `lib/formCoverage.ts` | The page-by-page check (shared with the web app): each page's fields against the boxes the page itself shows, an admin's decisions, and whether the form may be published. |
| `lib/formDetect.ts` | Finding the answer boxes on every page of a blank form (also the second reading for the page-by-page check): vector lines from pdf.js, or long runs of dark pixels on a scan (Otsu threshold, slant tolerated), into lines, cells and tick squares; labels from the page's words or OCR of the scan with its lines taken out; suggestions only, nothing saved. |
| `lib/importMaster.ts` | Training Master workbook import with preview. |
| `lib/rotations.ts`, `lib/flightSearch.ts`, `lib/itinerary.ts`, `routes/rotations.ts` | Rotations (admins, and the chief pilot unless Access levels says no; pilots see only the published schedule in the PTR app, `GET /my/schedule`): the monthly Pilots Schedule workbook read into days per person, rotations (runs of duty codes, extra days joined on), the flights booked for each (kept apart from the days and matched on the rotation's first or last day, so a new import never loses one), the 2 PM arrival check, and suggested flights from SerpApi's Google Flights engine (search only, key encrypted in settings, answers kept six hours); reading a travel agency itinerary (Melon's .ics, a PDF or an email) into proposed bookings, nothing saved until the office does. The schedule planner (`web/src/admin/RotationEditor.tsx`) is a spreadsheet-like grid over a draft of the month. A draft is an overlay (`lib/rotationDraft.ts`, table `roster_draft_days`: only the days that differ from the published month, a null code meaning cleared), saved as the planner changes (`PUT /rotations/draft`) and written into `roster_days` on `POST /rotations/draft/publish`; everything else (flights, reminders, rest check, dashboard) reads the published month only. `PUT /rotations/days/batch` with `preview` applies changes, reads the month back (rotations, stray bookings, rest check) and rolls back, so the planner can say what the draft does before it is published. `lib/rotationTraining.ts` lists practical training coming due for the people on the schedule (the Practical training report's items), which the planner marks and suggests days for. |
| `lib/crossLinks.ts` | Links between features, read-only: the training booked on the calendar for a pilot and item (dashboard, binder), what the schedule says about a trainee on a booking's days, and people on the schedule to fly on or after the day something essential runs out (dashboard). A booking's results are entered as ordinary pending records by `POST /calendar/:id/results`. |
| `lib/rotationRest.ts` | The rest check on the schedule: the longest run of work (training included) without the days off in a row, and the protected days around each rotation (shown, not flagged), by rule set (medevac CARs 700.119, sked/charter 700.29). Days only: nothing counted in hours can be checked from day codes. |
| `integrations/aerostudies/` | AeroStudies (Ascent) training: OAuth connection, pull sync, filing finished courses in binders (docs/AEROSTUDIES.md). |
| `lib/backup.ts` | Snapshots, pruning, trial restore, restore. |
| `security/` | Sessions and sign-in, Entra OpenID Connect, TOTP, encryption, permissions, audit chain. |
| `routes/` | HTTP endpoints; each one checks permissions through `guard(ctx).allow(...)`. |
| `jobs/scheduler.ts` | Upload retries, nightly check and backup, daily reminders. |
| `scripts/` | Command-line tools for IT (setup, create-admin, backup, restore, verify, rekey, import, storage). |

## Tags and assignment

Tags work like Cirro's: **independent** tags (an aircraft such as BE20, a seat such as Captain, a department such as Medevac, a qualification such as Right seat) and **combined** tags made of other tags (BE20 Captain = BE20 + Captain).

A pilot's effective tags are:

1. the tags given to them;
2. every combined tag whose parts they all hold, repeated until nothing new appears;
3. the parts of any combined tag they hold.

Parts added in step 3 never create new combinations. So a pilot given **BE20 + C208B + F/O** holds BE20 F/O and C208B F/O. A pilot who flies **C208B Captain and BE20 F/O** is given those two positions directly; they hold C208B, BE20, Captain and F/O, but never pick up BE20 Captain or C208B F/O.

A training item lists "any of" and "all of" tags. A pilot needs it when their effective tags include any of the first (or the list is empty) and all of the second. When tags or items change, the pilot's assignments are synced: new items are assigned (shown as not done), items no longer needed are archived with their records kept, and previously archived items are restored. With auto-sync off, admins preview and apply.

Combined tags take their fleet from their parts, which is how a training captain's fleet access is decided.

## Access

Access is kept apart from tags on purpose: tags are edited freely and decide training, while access decides who sees a medical, so it is a fixed set given only on Users and access, with every change in the audit log. A person can hold several kinds at once (`security/access.ts`): `users.role` is the highest one they hold, `user_roles` any others, and `user_fleets` every aircraft a training captain trains on. Anyone with a binder is also its pilot. `security/permissions.ts` allows what any one held role allows, and each role keeps its own limits inside it, so combining never loosens one: the training captain role never opens a personal item, no role approves a record about its holder, and a training captain's own binder is theirs as a pilot only (`hatFor`). An auditor is never combined with anything.

What each role may do is partly set by an admin on Access levels (`security/levels.ts`). `RULES` is the whole list: each rule gives, per role, its default and, only where it may change, the choices. Changes are stored in the `access.levels` setting and anything that is not a listed choice is dropped on reading, so a fixed rule (personal documents, which pilots a role sees, tags and training, Users and access) cannot be changed by editing the setting. `permissions.ts` reads a level through `levelReader`. Two rules sit above the levels: nobody approves a record about themselves, and a record approved by the person who entered it (allowed only where the role's `approveOwn` is yes: admins by default, chief pilots if switched on, never training captains or pilots) is stored with `records.self_approved` and marked in the audit log and audit pack.

## Records

A record is a completion of an item for a pilot, with a calculated expiry and the steps that explain it. New records start pending; someone approves them, never the pilot themselves, and never the person who entered them unless their access level allows it (see Access). An approved record is never edited: a correction is a new version that replaces it once approved. Items can have alternates ("either of these satisfies").

## Check forms

A check form template is a draft until an admin publishes it; each publish adds a row to `form_template_versions` (name, item, fields and blank PDF as they were), and a submission names the version it was filled on. A template made from a PDF keeps the blank form encrypted in `form_files` by its SHA-256; each field remembers its PDF field name and place. On signing, the server fills the original PDF, draws the signatures in their boxes, flattens it and adds a signing record page, then the file goes through the normal document flow. When the template has a date field that fills itself with today's date and a choice with pass and fail options, the server takes the completion date and result from those answers (anything sent beside them is ignored), works out the expiry with the item's rule and enters the record, pending a second person's approval, as any other record.

Office boxes (`lib/formOffice.ts`): a field with `step` = `OFFICE_STEP` (5, one past the last possible sign-off step) is the office's, so every screen that shows a step's boxes leaves it out or greys it out. Its `bind` can be `today` (date of approval), `approver.initials` or `approver.name`. `POST /records/:id/decide` with `approve` needs `office` answers for a record filed from such a form: they are checked with the form's rules, the form is printed again (`printForm`, the same code as signing) with them and an "Office use" line on the signing record, and filed as a new document in place of the old one in the same transaction as the approval. `form_submissions.sent_document_id` keeps the copy as sent (left out of the binder's lists and search, opened under the form's rules) and `form_submissions.office` what was filled in; the audit entry is `form.office_filled`. Such a form is never approved by a countersignature or a batch.

Sign-off steps (`lib/formFlow.ts`): a template's `workflow` JSON lists its steps (who signs each: roles, tags, user ids), who sees completed forms, and two safety rules; it is copied into each published version, so a form in progress keeps the steps it started with. A submission waits at `step` until that step is signed; `form_signatures` holds each signature (encrypted PNG, who, when, SHA-256 of the answers at that moment) and is withdrawn, never deleted, on a send-back. `whyNotSign` is the one check for signing a step (and for the inbox); `mayOpenDocument` is the one check for opening a document filed from a form, used by every route that hands out a document. When the last step of a form with two or more steps is signed, the record is entered by the first step's signer and approved by the last one through the normal `decideRecord`, so the "never your own record" rule still holds. A NULL workflow is the one-step form from before.

A step's `who` can instead be `candidate` (the pilot the form is about, from the phone app; `whyNotSign` lets a pilot account through only for that step of a form about their own pilot record) or `outside` (no account). Outside steps are brought in by `mayBringOutsider` (an admin, or someone with a live signature on an earlier step): either signed in person (`form_signatures.witness_id` is the staff member) or, only when the server has a signing address (`cfg.signDoor`; without one the invite route answers 409 and `/api/outside/*` 410), by `form_invites`: a random token, only its SHA-256 stored, sent as `/outside-sign#token` so it never reaches server logs. The public routes `/api/outside/form|code|verify|sign` are the only `/api` routes besides sign-in that work without a session; each one re-checks the invite (not used, not revoked, not expired, form still at that step). The emailed code is stored as SHA-256 of invite id and code, compared in constant time, and a confirmed code opens the form for 30 minutes. Audit entries for an outsider have no actor id and the label `outside signer: name <email>`. `finalize` approves the record only when the last signer is a staff account that may approve.

Drafts (`web/src/offline/drafts.ts`): the check form screen keeps what is being filled in (answers, signatures in boxes and on pads, the item, date and result) in the browser's IndexedDB (`pb-drafts`), one draft per person, mode and pilot, saved 300 ms after a change and at once on `visibilitychange`/`pagehide`/unmount, so an iPad app switch, sleep, Safari discarding the page or the idle sign-out loses nothing. Drafts are AES-GCM sealed: offline ones with the kit's PIN key (removed with the kit), online ones with a non-extractable key made on the device. They are removed on signing/saving to send, Start again, the Sign out button, and after 14 days; `DraftBanner` lists them (Continue) on every page and on the offline app. Nothing is sent to the server until the form is signed.

Grading (`web/src/admin/FormPage.tsx`, `gradeSpec` and `GradeSheet`): a box is a grade box when it is a `grade` field, a text box with format `grade4` or `su`, a short choice, or a text box whose own `pattern` accepts 1 to 4 (or S and U) and rejects other text; the pattern also tells whether it takes B (briefed, B3) and N/A, as the 11.x training forms do. The Grade button lists them with large buttons, by the column in the label ("…, session 2", "…, trip 3") when there are several, and writes each tap through `onPatch`, so it reaches the draft at once. On the filed PDF `formRules.tidyGrade` prints such answers one way (B3, N/A, S).

## Documents and SharePoint

Writes go one way, through the app:

1. **Stage:** the upload is encrypted to `data\staging\<id>.pbe` and recorded in the database with its SHA-256.
2. **Flush:** within 5 minutes (straight away when possible) it is copied to SharePoint under `Pilot Binders\<Pilot>\<NN Section>\`, with `conflictBehavior=fail`. Large files use an upload session. 429 and 5xx are retried with back-off. The staged file then becomes the server copy in `data\mirror`.
3. **Read:** from SharePoint, checked against the SHA-256; falls back to the server copy if SharePoint is unreachable.
4. **Nightly reconcile:** compares the database, SharePoint (delta listing) and the server copy, and repairs or flags drift as listed in OPERATIONS.md. A rotating sample is fully re-hashed each night. Nothing unknown is ever deleted.

5. **Read the text:** in the background, `lib/doctext.ts` reads each new document (its own text, or OCR on its page images), stores the words encrypted with their positions, and indexes each word as an HMAC. The stored file is never changed; the text layer is added on the fly when a scan is opened.

The database is the source of truth for which documents exist; SharePoint is where people and auditors can see them; the server copy and backups are the safety net.

**Records copy** (`lib/recordsCopy.ts`): each night, after the backup, readable Excel files of the expiry dates, training history, training bookings and the audit log (a file a month; a finished month is not written again) are written over the last ones in `PTR Records` (`PB_SHAREPOINT_RECORDS_FOLDER`), its own folder beside the binders, with `conflictBehavior=replace` so SharePoint keeps versions. Nothing is read back. `SharePointStore.sharing()` lists who the folder and the binder library are shared with; sharing with everyone or a company-wide or anyone link is flagged in Admin settings and in the nightly email. docs/SHAREPOINT.md.

## Data protection

See SECURITY.md. In short: field-level AES-256-GCM for personal data and secrets, file-level for the server copy and backups, argon2id for passwords, a SHA-256 hash chain over the audit log, and permissions checked on every request.

## Tests

`server/test` covers the rules engine, permissions, the API end to end against a temporary database, SharePoint storage against an in-memory fake Graph server, backups and restore, import, reminders, Entra sign-in against a fake identity provider, and the tag model. `e2e/` drives the real apps in a browser (see e2e/README.md).
