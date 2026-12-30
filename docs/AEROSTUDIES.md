# AeroStudies (Ascent) training

When a pilot finishes a course in AeroStudies, the certificate comes into the binder's approval queue by itself: the
certificate PDF is attached, filed in the section of the matching training item, and the record's expiry is worked
out from that item's own rule (recurrent, months, strict), exactly as for any other record. AeroStudies' own expiry and
"Auto Recurrent" settings are not used. Pilots can also start a course from the binder, the way Cirro's "Enroll in
courses" works.

Built on **AeroStudies API v4** (https://api.aerostudies.com/documentation, choose v4; read 8 Dec 2026). AeroStudies
(Justin) confirmed v4 is the version integrators use and that the Training calls, not Express, are the ones for a
company's ordinary courses.

Admin page: **AeroStudies training** (`/integrations`), admins only. Its sections are Overview, Courses, People,
Accounts and documents, Certificates (what came in and what became of it) and Settings (automation, connection and
Technical details; `/integrations/automatic` and `/integrations/connection` still open it).

## Addresses

| What | Where |
|---|---|
| Approval (a Registrar allows the binder) | `GET https://api.aerostudies.com/oauth/authorize?client_id&redirect_uri` (it then shows on `ascent.aerostudies.com/main/api/authorize/...`) |
| Register, token, refresh | `POST https://api.aerostudies.com/oauth/register`, `/oauth/token` (JSON) |
| Everything else | `POST https://api.aerostudies.com/api/<call>`, JSON body, `Authorization: Bearer <access token>` |
| Where pilots take courses | `https://ascent.aerostudies.com` |

Note: `ascent.aerostudies.com/oauth/authorize` answers 502 (Cloudflare bad gateway); the approval has to start on
`api.aerostudies.com`.

## How it works

- **Only the server talks to AeroStudies.** The browser never sees the API Access ID, the client secret or a token.
  They are kept in the server's secret settings or encrypted in the database with the master key.
- **The client:** either created by hand in Ascent (Utilities > API Management > New Client, then its id and secret
  go in `PB_AEROSTUDIES_CLIENT_ID` / `_SECRET`), or registered by the server with the API Access ID. Redirect URL and
  callback URL are both `<PB_PUBLIC_URL>/api/integrations/aerostudies/callback`.
- **Approval:** OAuth 2.0 authorization code, the only kind AeroStudies supports. **Approve in AeroStudies** sends the
  admin to AeroStudies, where a Registrar allows it, and AeroStudies sends them back with a one-time code that the
  server swaps for its tokens. The binder adds a `state` to the link; if AeroStudies doesn't send it back, the
  approval must still be the one the same admin started in the last 15 minutes.
- **People:** the binder lists everyone in the AeroStudies account (`/users/listAll`) and matches them to pilots by
  e-mail (their sign-in, or the e-mail in their profile). Two pilots on one address match neither. An admin can
  choose the pilot for anyone the e-mail didn't match. Training is read only for people matched to a pilot.
- **Courses** (`/modules/listModules`, published ones only: status 1) are linked by an admin to one or more binder
  training items (`lms_course_items`). Courses with no item are ignored. A course linked to several items ("MEL 2026"
  for each aircraft's MEL) is filed against the ones on the pilot's requirements; if the pilot holds none of them it
  waits, and says so. When several courses count for one item, Start the course gives the newest (AeroStudies'
  `date_created`, then the higher course number).
- **Opening a course:** Start the course assigns it (`/training/assign`) and sends the pilot to the one-time sign-in
  link AeroStudies makes for them (`/users/generateOtp`, fresh each time, never stored), with its redirect set to the
  course's page in Ascent, `/student/learn/<module id>` (or the page AeroStudies names when it assigns, if it names
  one). That page shows "An error occurred. Please contact support" when the course is **not on the person's
  training**: if a pilot sees it, the assignment did not land, so look at the enrolment's note and at Technical
  details. Without a link, the course page itself (Ascent asks them to sign in). The link signs its holder in as that
  pilot, so it is made only for the pilot's own Start/Continue: never for an admin's enrolment or an automatic
  assignment, and it is never shown on the admin page.
- **Checked before it opens:** each time a pilot presses Start/Continue, the binder first asks AeroStudies for the
  course's progress (`/training/progress`). If AeroStudies does not show the course on their training (it never
  landed, or it was taken away in Ascent), the binder assigns it again to the same person and checks once more. A
  refused assignment is shown to the pilot in AeroStudies' words. If the assignment is taken but the course still
  cannot be shown, the pilot is sent to their training list in Ascent (the sign-in link with no course page) and the
  enrolment's note says why: a pilot is never sent to a course page that would only say "An error occurred".
- **Nothing unclear counts as done:** an accepted assignment that lists anything under `failed`, `errors`,
  `rejected` or `skipped` is a refusal (unless it says the course is assigned already). A progress answer with none
  of the progress fields is an error ("none of the fields expected", with the field names it did send), not 0%.
- **Naming the course:** the guide names the course `trainingId` in the Training calls, but `/training/progress`
  answers `{ "moduleId": ["The module id field is required."] }` to that, with HTTP 200 and no status (seen on the
  beta, 9 December 2026). So every Training call sends the course as `moduleId`, `trainingId` and `courseID`.
- **Assigning:** `/training/assign` answered "The assignments field is required." to the guide's
  `{ userId, trainingId }`, and then "The assignments.0.courseID field is required." (beta, 9 December 2026). So the
  body is `{ userId, assignments: [{ courseID }] }`, and the binder sends the course under its other names too
  (`moduleId`, `trainingId`, `courseId`). The documented body is tried last.
- **A missing field is filled in:** AeroStudies reports every missing field at once, by name. When a Training call
  is refused for a missing field that is the person or the course under yet another name (`user_id`,
  `assignments.0.module_id`, `withdraws.0.courseID`...), the binder adds it and asks again, three times at most
  (`fillMissing` in `adapter.ts`). Anything else is shown in AeroStudies' words.
- **Refusals:** AeroStudies' errors are `{ status: "error", error, message, errors }`, and some come back as HTTP 200
  with `status: "failed"` and the reasons under `data`, or with nothing but the reasons by field and no status at all. Either is treated as a refusal whatever the HTTP code, and the
  page shows AeroStudies' own words. "Too many requests" (429; the limit is 600 a minute) is tried once more; a
  gateway error (502/503/504) is tried once more for reads only, never for an assignment or a withdrawal.
- **Access:** the access token is renewed with the refresh token shortly before it runs out. Only one renewal runs
  at a time (a refresh token works once), and a second caller uses what the first one got.
- **Suggested links:** uploading the Training Master on the AeroStudies page reads its "Online vs off-line" sheet
  (Required item, and the AeroStudies module columns) and suggests each course-to-item link it names; a module name
  matches the published course of the same name, or if there is none, its other versions (year, length and
  "(Eff. ...)" ignored). Newly published versions of linked courses are suggested for the same items. Nothing is
  linked until an admin accepts, and the workbook isn't stored.
- **Finished training:** every 2 minutes (`PB_AEROSTUDIES_SYNC_MINUTES`), on **Check now**, and at once when
  AeroStudies calls back, the server reads the matched people's training assigned in the last year
  (`/training/progress/users`, 50 people and 100 rows at a time). A finished row carries its certificate link;
  otherwise `/training/generateCertificate` makes one. Only the certificate is filed: the exam report
  (`/training/generateExamDetailPdf`) is not fetched (Taiyo, 11 December 2026). Finished means AeroStudies' `isComplete`: a hybrid course at 100% online with its
  practical still to confirm is not finished. The rows name people by e-mail only, so two AeroStudies accounts on
  one e-mail (or with none) are asked for one at a time; a row that fits nobody asked about is left out and the page
  says how many. The list reaches back one year by assignment date (AeroStudies' limit), so a course assigned more
  than a year before it was finished is not seen: enter that one by hand.
- **Filing:** a finished course is filed once its course and person are matched. By default it waits in the approval
  queue, entered in the pilot's name like an upload of their own (so any approver, the admin who connected
  AeroStudies included, can approve it) and marked "from AeroStudies". The switch "File finished courses as approved"
  files them straight in as approved instead. A course already in the binder from AeroStudies for the same pilot,
  item and day is not filed again. If the certificate can't be fetched, it is tried again on each sync and, after 5
  tries, the record is filed without it and its note says so. Every filing is in the audit log (`aerostudies.filed`).
- **Older certificates (Transport Canada wants both dates):** a course finished more than 30 days before AeroStudies
  was first connected is filed like any other if it still counts. If it has expired by the binder's own rule, or
  something newer for the item is on file or came from AeroStudies, it goes straight into the item's history
  (never the approval queue, never the current record), with the day it was done and the day it ran out. Its expiry
  counts from the record before it in time. A course AeroStudies no longer lists still shows on the course list
  ("no longer published") so it can be matched and its certificates filed. Approving again later does not move the
  30-day line.
- **Tokens left:** the page shows AeroStudies' token inventory (`/tokens/inventory`), read after an assignment and
  otherwise every half hour. The binder never requests tokens.
- **Callbacks (instant):** AeroStudies POSTs `{ Action: { type, method }, Data }` to the callback address when
  something happens (a course finished, a module changed). That POST needs no sign-in (nor the beta's access code),
  because AeroStudies has none of ours and documents no signature. So nothing in the call is used: it only makes the
  binder sync now over its own approved connection, and a forged call can't put anything in a binder (60 a minute at
  most, and syncs are merged into one at a time). The page shows when AeroStudies last called and the field names it
  sent (never the values).
- **Approval expired:** the page says "needs approval again" and the admins get a notice. Approving again carries on
  where it left off.
- **Disconnect** forgets the keys. Everything already filed stays in the binders.

## Enrolling pilots in courses (as Cirro does it)

1. Once a course is matched to a training item (AeroStudies training > **Courses**), the item shows **Start the
   course** in the pilot's phone app. An admin assigns a course on **Online courses** (Assign a course).
2. The binder finds the pilot in AeroStudies: the person matched to them under **People** (an admin's own match
   first), else by e-mail (`/users/getByEmail`, their sign-in first, then their profile e-mail). It assigns the
   course (`/training/assign` with `userId` and the module id as `moduleId` and `trainingId`), and for the pilot's own press opens
   the one-time sign-in link. It never creates people in AeroStudies: a pilot who isn't there is told so. A course
   already assigned in AeroStudies is used as it is. A course the pilot already started from the binder is reopened,
   never assigned again, and two presses at once make one assignment. Which person and course it was is kept
   encrypted.
3. Right after assigning, the binder asks what AeroStudies shows for the course (`/training/progress`). A pilot who
   took the same course before can still show as finished: that earlier finish is remembered and never filed as the
   new one. If AeroStudies said "already assigned" and still shows it finished, nothing is started and the pilot is
   told to ask the office.
4. Every sync checks each open enrolment (`/training/progress`), and at once when the pilot comes back to the app.
   When the course is finished, the certificate (`/training/generateCertificate`), and only the certificate, is
   filed like any other AeroStudies record. The exam report is not fetched.
   **Assigned again:** enrolments that were open on 9 December 2026 (when an assignment AeroStudies had not taken
   could be read as done) are assigned again by the next sync, to the same person. "Already assigned" is taken as
   done. If AeroStudies refuses, the enrolment's note says what it answered, and it is tried again when the pilot
   next opens the course.
5. An admin can withdraw an open enrolment (`/training/withdraw`). A course AeroStudies had assigned itself (the
   office, or its Auto Recurrent) is only closed in the binder and left assigned there. If AeroStudies answers that
   there is nothing to withdraw, the binder's entry is closed anyway.

## Assigning courses with deadlines and reminders (Online courses)

Admin page: **Online courses** (`/courses`, main menu, admins only).

- **Assigned** lists every open enrolment under Late, Due within 14 days, Due later and No deadline, with progress and
  a **Remind** button. Pressing a row opens the course: deadline, reminders and Withdraw. The menu shows how many are late.
- **Finished** lists the last 30 days and where each certificate is (waiting for approval, or in the binder), then
  what could not be filed and what was withdrawn.
- **Assign a course**: pick an item that has a course plan, tick pilots, set the deadline and reminders. Each pilot
  is enrolled exactly as Start the course would enrol them (`enrol`, so the first or the next course by the plan, one
  assignment per pilot, a course already open is reused). The deadline is each pilot's own expiry date (30 days from
  today when there is none ahead), a number of days, or a date. A pilot AeroStudies refuses does not stop the rest:
  the answer lists what happened for each. An open course that had no deadline (the pilot started it) is given one;
  one that has a deadline is left as it is.
- **Who can be ticked**: not a pilot who has the course open, whose certificate is waiting in the approval queue,
  who needs the first course when none is set, or who is matched to nobody on the People list (not in AeroStudies).
- **Reminders** (`courseReminders`, run with every sync tick, whether or not AeroStudies answers): the pilot is told
  at once, then 14, 7 and 1 days before the deadline, and once late every 3 days; the chief pilots are told once
  when it goes late. Each is a notice in the app (pushed to the phone) and an e-mail, with its own key so it goes
  once. A reminder whose day was missed (server off) goes on the next day. All of it is per enrolment and can be
  changed by opening the row, which also moves the deadline or withdraws the course. **Remind** sends one more.
- **Courses**: every active item that has a course plan, in order, how many pilots need it and how many have it now.
  **Edit course setup** opens AeroStudies training > Courses.
- The pilot app shows open courses first on Status ("Courses to do"), the deadline on the item, and an "Online
  course" tag on items that have a course.
- **Assign the next course automatically** uses the same path: the deadline is the item's expiry date, with the
  default reminders.
- Curriculum assignment is not used.

Code: `assignments.ts` (`overview`, `candidates`, `assignMany`, `assignmentList`, `courseReminders`, `remindNow`,
`updateAssignment`), columns `lms_enrolments.due_on` / `remind_days` / `late_every` / `by_office` /
`reminders_sent` / `reminded_at`, `web/src/admin/Courses.tsx`. Tests: `server/test/courseassign.test.ts`.

## Accounts and documents: AeroStudies accounts and licence dates (12 December 2026)

Admin page: AeroStudies training > **Accounts and documents** (`/integrations/step`). Code: `keepInStep.ts` (`preview`, `apply`,
`autoKeepInStep`), the `directory` calls in `adapter.ts`, tables `lms_accounts`, `lms_doc_types`, `lms_item_docs`,
`lms_doc_sent`, `lms_doc_in`, column `lms_connections.keep_in_step`. Tests: `server/test/keepinstep.test.ts`,
`e2e/tests/40-keep-in-step.spec.ts`.

- **Preview first.** `GET /step` works out every change from the binder and from what AeroStudies shows now
  (`/document/listDocuments`, and `/document/listAssigned` for each pilot with an account). Nothing is written.
  `POST /step/apply { ids }` works the preview out again and makes only the ticked changes still needed. One apply at
  a time. Each change is in the audit log.
- **Accounts.** Active pilot with no account (none made or linked here, none matched on People): `/users/getByEmail`
  first, and if that finds the person they are linked; otherwise `/users/create`. Needs an e-mail (sign-in, else
  profile), one not shared with another pilot, and a first and last name. Offboarded pilot: `/users/suspend` (never
  `/users/archive` or `/users/delete`). Reinstated pilot whose suspension PTR made: `/users/update` with `suspend:
  false`. Sign-in e-mail or name different from AeroStudies: `/users/update`, offered unticked, never made by itself.
  `/users/update` refuses without the last name, so PTR reads the person (`/users/get`) and sends them whole.
- **Documents.** Items of kind licence, medical or identity, each linked by an admin to an AeroStudies document type
  (`/document/create` makes one; one of the same name is reused). For each active pilot with an account: the approved
  record (issue = completed date, expiry = the binder's expiry) against AeroStudies' active document of that type.
  - none there: `/document/assign`; different, and AeroStudies' issue date is not later: `/document/updateAssignment`
    (PTR wins);
  - AeroStudies' issue date later, or PTR has none: a pending record (source `aerostudies`, in the pilot's name, no
    file), once per AeroStudies document and dates (`lms_doc_in`). Sent back by an approver: PTR's dates go on
    AeroStudies' document.
  - After a write, PTR reads the person's documents again; if those dates are not there, it is reported as not made.
- **Request bodies (not in the guide).** Users calls go flat and nested (`User`, `UserProfile`), as the guide's
  examples and errors show. Document calls go with the names the answers use: `{ userId, documentId, date_issued,
  date_expiry, expiration_date, expires, notes, LicenseAndEndorsement: { userID, documentID, ... } }`, with the
  assignment as `courseID` / `id` for an update. A field AeroStudies says is missing is filled in if PTR knows it
  (`fillKnown`), three times at most. Not yet proven on the live system: check Technical details after the first Apply.
- **By itself** (`keep_in_step`, off by default): the ticked-by-default changes, from the sync, every 15 minutes, 25 at
  a time.
- Not done yet: licence and passport numbers (personal, so not sent without Taiyo's say), offline training
  (`/offlineTraining`), competencies, and groups for tags.

## The guide and the live API (checked 9 December 2026)

Every call the binder makes was checked against the v4 spec (`https://api.aerostudies.com/documentation/json/v4`,
88 calls; a copy is in the project files, `aerostudies/api-v4-spec-2026-12-09.json`, not in the repository because
its examples carry people's names). The spec is the source of truth for the answers. For three requests the live
system does not match it:

| Call | The guide says to send | The live system wants (its own answers, beta) | The binder sends |
|---|---|---|---|
| `/training/assign` | `{ userId, trainingId }` | `assignments` (a list), each entry with `courseID` | `{ userId, moduleId, trainingId, courseID, assignments: [{ the same, courseId }] }` |
| `/training/progress` | `{ trainingId, userId }` | `moduleId` | `{ userId, moduleId, trainingId, courseID }` |
| `/training/withdraw` | `{ userId, trainingId }` | `withdraws` (a list) | the same, with `withdraws: [{ ... }]`, then `withdraws: [<id>]` |
| `/training/generateCertificate`, `/training/generateExamDetailPdf` | `{ trainingId, userId }` | not yet seen | `{ userId, moduleId, trainingId, courseID }` |

Matching the guide, and working on the beta: `/oauth/register`, `/oauth/token`, `/users/listAll` (no body),
`/users/getByEmail { email }`, `/users/generateOtp { userId }` (answer: `data.link`, `data.expires`),
`/modules/listModules` (no body; rows under `Course`, id `courseID`), `/training/progress/users { userIds,
assignedFrom, page, per_page }`, `/tokens/inventory` (no body).

Answers the binder reads: progress is `data.Progress { isComplete, percentComplete, dateCompleted ("0000-00-00
00:00:00" when not done), dateAssigned, ... }` with `data.Module { id, name }` (`/training/completed` spells it
`percentageComplete`); certificate `data.certificatePdfLink`; exam `data.examPdfLink`. `/training/listTraining` rows
are `{ userID, courseID, trainingLink }`, and the link is `…/main/auth/signin?redirect=base64("/student/learn/<courseID>")`:
that confirms the course page is `/student/learn/<module id>`. `/training/trainingLink` takes an Express `token`,
which the Training calls never give, so it is not used.

Not used, but there if needed: `/training/progress/user { userId }` (one person's courses), `/training/completed
{ userId }`, `/training/update`, `/training/archive`, `/modules/practical/confirm`, groups, curriculum.

## Open questions for AeroStudies (Justin)

The guide does not say, and the binder is written so that either answer is safe:

1. **Field names.** Which of `moduleId` / `trainingId` does each Training call read (the binder sends both)?
2. **Tokens.** Does `/training/assign` use a token, and of which kind (Student, Module)? The page shows the
   inventory so it can be seen.
3. **Time zone** of `dateCompleted` ("2026-11-27 21:00:23"). The binder reads it as UTC.
4. **Assigning a course the person finished before:** does `/training/assign` start a fresh attempt, and what does
   `/training/progress` show until they finish again?

## Course plans (initial, recurrent and loops)

One licence or qualification stays one training item, and each item has a **course plan**, the way AeroStudies'
Module Schedule > Auto Recurrent works: one course to **start with**, and after each course either **the same course
again** or another one. Examples: Airborne Icing Initial, then Airborne Icing Recurrent, which repeats. CRM-Initial,
then CRM-1st year, then CRM-2nd year, then CRM-Initial again. The **Courses** section of AeroStudies training shows
one card per item: "Every time X", "First time X → Renewals Y", or the longer chain. Items with no first-time course
come first, with a one-press fix.

- A new link is placed by the course's name: an "Initial" course comes first and is followed by the item's
  "Recurrent"/"Refresher" one; a new version of a linked course ("MEL 2027") takes the older one's place. **Change**
  on a card opens the plan: First time, 1st renewal, 2nd renewal …, and **After that** (keep repeating the last, or
  go back to an earlier one). **Save** sends the whole plan at once (`PUT /items/:itemId/plan { steps, after, keep }`,
  one audit entry `aerostudies.item_plan`). `keep` is older versions that still count when finished; they follow
  the plan of the step with the same name without its year.
- **Read the Training Master** also reads the workbook's "Auto Recurrent setup" sheet ("Same Module
  Again" / "Module: <name>") and the item's initial module, and sets the plan when the suggestions are accepted.
- **Start the course**: a pilot with no approved record for the item, or whose item lapsed past its validity rule
  (24 months, TPM 2.8.4), gets the first course, and is never given a later one. Anyone else gets the course after
  the one they last finished (the binder remembers which course each AeroStudies record was). If that is not known
  (a certificate entered by hand), the course after the first. The newest published version of a course is given.
- Every course in the plan files against the same item with the item's own expiry rule. A later course finished by
  a pilot who needed the first one always waits in the approval queue with a "CHECK" note.
- **Assign the next course automatically** (switch, off by default): when an item a pilot holds comes within the
  renewal window (Admin settings, 90 days) or has expired, the next course is assigned in AeroStudies by itself,
  once per record, at most 25 a sync. A first course is always started by a person. A course AeroStudies' own Auto
  Recurrent already assigned is used as it is, so the two can run side by side. Audit log: `aerostudies.auto_assigned`.
- **Who gets which course today**, inside the plan editor, lists which course each pilot would get, and why (as
  saved).

Code: `links.ts` (`planFor`, `firstCourse`, `courseAfter`, `nextCourse`, `needFor`, `masterPlan`), `enrolments.ts`
(`autoAssign`), columns `lms_course_items.first` / `next_module_id`, table `lms_record_courses`.

Code: `server/src/integrations/aerostudies/` (`adapter.ts` the calls to AeroStudies, `sync.ts` the sync and filing,
`enrolments.ts` the enrolments, `routes.ts` the API, `schema.ts` its own tables), `web/src/admin/Integrations.tsx`
and the pilot app's `pilot/src/screens/Item.tsx`. Tests: `server/test/aerostudies.test.ts`.

## Server settings

| Setting | What |
|---|---|
| `PB_AEROSTUDIES_CLIENT_ID`, `PB_AEROSTUDIES_CLIENT_SECRET` | **Secret.** The client made in Ascent > Utilities > API Management > New Client. |
| `PB_AEROSTUDIES_API_ID` | **Secret.** Only to let the server register its own client instead: Ascent > Utilities > API Management > "Enable API access" > API Access ID. |
| `PB_AEROSTUDIES_URL` | Where pilots take courses, if not `https://ascent.aerostudies.com`. |
| `PB_AEROSTUDIES_OAUTH_URL` | Approval, register and token, if not `https://api.aerostudies.com`. |
| `PB_AEROSTUDIES_API_URL` | The API, if not `https://api.aerostudies.com/api`. |
| `PB_AEROSTUDIES_PATHS` | JSON, only if a call moves, e.g. `{"progressUsers":"/training/progress/users"}`. Names: `listModules`, `listUsers`, `userByEmail`, `progressUsers`, `assign`, `progress`, `certificate`, `exam`, `withdraw`, `otp`, `tokens`. |
| `PB_AEROSTUDIES_SYNC_MINUTES` | How often to check, default 2 (1 or more). Callbacks make it sync at once in between. |

## Testing it on the Render beta

The beta is made-up pilots, so use one short course and one person who already has an AeroStudies account.

1. In Ascent: Utilities > API Management > New Client. Redirect URL and Callback URL:
   `https://pilot-binder-beta.onrender.com/api/integrations/aerostudies/callback`. Callbacks on, Simple Client off.
2. In Render: `pilot-binder-beta` > Environment > `PB_AEROSTUDIES_CLIENT_ID` and `PB_AEROSTUDIES_CLIENT_SECRET`.
3. In the beta, as `admin@demo.local`: **AeroStudies training** > **Register** > **Approve in AeroStudies**, allow it
   as a Registrar.
4. Match the short course to a training item, and under **People** match your own AeroStudies account to a demo
   pilot (or give a demo pilot your e-mail).
5. Assign the course to that pilot on **Online courses** (or press **Start the course** as that pilot in the phone app), finish the
   course in Ascent, then press **Check now**: the certificate is in the **Approvals**, marked
   "from AeroStudies".
6. When done: **Disconnect AeroStudies**, and in Ascent revoke the client.

If a step fails, the page says what AeroStudies answered; the **Technical details** box is what to send to support.
