# AeroStudies (Ascent) training

When a pilot finishes a course in AeroStudies, the certificate comes into the binder's approval queue by itself: the
certificate PDF is attached, filed in the section of the matching training item, and the record's expiry is worked
out from that item's own rule (recurrent, months, strict), exactly as for any other record. AeroStudies' own expiry and
"Auto Recurrent" settings are not used. Modelled on how Cirro connects to Ascent (studied 4 Dec 2026).

Admin page: **AeroStudies training** (`/integrations`), admins only.

## How it works

- **Only the server talks to AeroStudies.** The browser never sees the API Access ID, the client secret or a token.
  They are kept in the server's secret settings or encrypted in the database with the master key.
- **Approval:** OAuth 2.0 authorization code, the only kind AeroStudies supports. The server registers itself with
  the API Access ID, then an AeroStudies Registrar approves it and AeroStudies sends them back to
  `<PB_PUBLIC_URL>/api/integrations/aerostudies/callback`.
- **Pull, woken by a push:** every 2 minutes (`PB_AEROSTUDIES_SYNC_MINUTES`, 1 or more), on **Sync now**, and at
  once whenever AeroStudies calls back, the server reads the course list and the courses started or finished since
  the last one it saw (with a day of overlap).
- **Callbacks (instant):** when it registers, the binder asks AeroStudies for its System Callbacks
  (`callbackEnabled=true`). AeroStudies documents `redirect_uri` as the address "for receiving OAuth and other API
  calls", so callbacks come to `<PB_PUBLIC_URL>/api/integrations/aerostudies/callback` as a POST. That POST needs no
  sign-in (nor the beta's access code), because AeroStudies has none of ours and documents no signature. So nothing in
  the call is used: it only makes the binder sync now, reading from AeroStudies over its own approved connection, and
  a forged call can't put anything in a binder (60 a minute at most, and syncs are merged into one at a time). The
  page shows when AeroStudies last called and the field names it sent (never the values). If AeroStudies refuses a
  registration with callbacks on, the binder registers without them and the 2-minute check carries on.
- **People** are matched to pilots by e-mail (their sign-in, or the e-mail in their profile). Anyone who doesn't
  match waits on the page for an admin to choose the pilot. Two pilots on one address match neither.
- **Courses** are matched by an admin to a binder training item. Courses left on "Not used" are ignored.
- **Filing:** a finished course is filed once its course and person are matched. By default it waits in the approval
  queue, entered in the pilot's name like an upload of their own (so any approver, the admin who connected
  AeroStudies included, can approve it) and marked "from AeroStudies". The switch "File finished courses as approved"
  on files them straight in as approved instead (the certificate is the evidence, like Cirro's LMS certificates).
  A course already in the binder from AeroStudies for the same pilot, item and day is not filed again. An older completion than one already on file goes in
  as history. If the certificate can't be fetched, it is tried again on each sync and, after 5 tries, the record is
  filed without it and its note says so. The binder shows "from AeroStudies" on those records, and every filing is
  in the audit log (`aerostudies.filed`).
- **Read only.** The binder never creates students, assigns or enrols courses, or requests tokens, so it never uses
  AeroStudies student or module tokens.
- **Approval expired:** the page says "needs approval again" and the admins get a notice. Approving again carries on
  where it left off.
- **Disconnect** forgets the keys. Everything already filed stays in the binders.

Code: `server/src/integrations/aerostudies/` (`adapter.ts` the calls to AeroStudies, `sync.ts` the sync and
filing, `routes.ts` the admin API, `schema.ts` its own tables) and `web/src/admin/Integrations.tsx`.
Tests: `server/test/aerostudies.test.ts`.

## Enrolling pilots in courses (Express, as Cirro does it)

This is how Cirro's "Enroll in courses" works, using the calls AeroStudies documents under **Express**
(assignTraining, progress, generateCertificate, generateExamPDF, trainingLink, withdraw). Express is part of the
Ascent API, not a separate product: the courses are the ordinary Ascent courses.

1. Once a course is matched to a training item (Courses table), the item shows **Start the course** in the pilot's
   phone app. An admin can also enrol a pilot under **Enrolments** on the Integrations page.
2. The binder assigns the course in AeroStudies (with the pilot's name and e-mail) and opens the course link. Each
   assignment uses one AeroStudies token, so a course the pilot already started is reopened, never assigned again.
   The token and the link are kept encrypted and only ever given to that pilot.
3. Every sync checks each open enrolment's progress, and at once when the pilot comes back to the app. When the
   course is finished, the certificate and the exam report (one PDF, certificate first) are filed exactly like a
   finished course from the list: in the approval queue, in the pilot's name, unless the auto-approve switch is on.
4. An admin can withdraw an open enrolment.

If AeroStudies has no list of finished courses at any address tried, the sync still checks enrolments, and the
page shows which call was missing.

Code: `server/src/integrations/aerostudies/express.ts`, the pilot app's `pilot/src/screens/Item.tsx`.

## Server settings

| Setting | What |
|---|---|
| `PB_AEROSTUDIES_API_ID` | **Secret.** Ascent > Utilities > API Management > turn on "Enable API access" > API Access ID. |
| `PB_AEROSTUDIES_URL` | Your AeroStudies address, if it is not `https://ascent.aerostudies.com`. |
| `PB_AEROSTUDIES_API_URL` | The API's address, once AeroStudies confirms it. Until then `<URL>/api` and `<URL>` are tried. |
| `PB_AEROSTUDIES_PATHS` | JSON, once AeroStudies confirms the addresses, e.g. `{"listTraining":"/training/listTraining","certificate":"/training/generateModuleCertificate"}`. |
| `PB_AEROSTUDIES_CLIENT_ID`, `PB_AEROSTUDIES_CLIENT_SECRET` | **Secret.** Only if AeroStudies issues the client by hand instead of through registration. |
| `PB_AEROSTUDIES_SYNC_MINUTES` | How often to check, default 2 (1 or more). Callbacks make it sync at once in between. |

## What AeroStudies hasn't documented yet

Their API reference (wp.aerostudies.com/api-documentation) documents the OAuth calls and the course list, but lists
**Training** (List Training, Get Training Progress, Generate Module Certificate), **Users** and **System Callbacks**
by name only. The binder tries the likely addresses for those calls, named the way the documented ones are, and
remembers the first one that answers. The page's **Technical details** show which address answered and the names
of the fields it sent (never the values), so the reading can be adjusted quickly if their answer looks different.

## Testing it on the Render beta

The beta is made-up pilots, so use one sample course and one person who already has an AeroStudies account.

1. In Ascent: create a sample course (or use an existing short one) and publish it.
2. **Tokens:** don't create a new student for the test; that would most likely use one of your remaining student
   tokens. Take the course yourself, or ask someone who already has an Ascent account.
3. In Ascent: Utilities > API Management > turn on "Enable API access" and copy the API Access ID.
4. In Render: open the `pilot-binder-beta` service > Environment > add `PB_AEROSTUDIES_API_ID` with that value
   (and `PB_AEROSTUDIES_URL` if your Ascent address is different). Save; Render restarts the beta.
5. In the beta, sign in as `admin@demo.local`, open **AeroStudies training**, press **Register**, then **Approve in
   AeroStudies** and approve it as a Registrar. Leave "File finished courses as approved" off: certificates then
   come into the approval queue.
6. Finish the sample course in AeroStudies, then press **Sync now**.
7. Match the sample course to a training item (for example *WHMIS CCOHS*), and match yourself to one of the demo
   pilots under **People** (your e-mail won't match a demo pilot). **Sync now** again: the course appears as
   "In the binder" and the certificate is in the **Approval queue**, marked "from AeroStudies". Approve it and the
   pilot's binder shows the certificate and the new expiry.
8. Finish the course again (or another short one). Without pressing anything, the certificate should be in the
   queue within about 2 minutes, or within seconds if "Instant updates from AeroStudies" on the page says
   AeroStudies has called.
9. When done: **Disconnect AeroStudies** on the page, delete `PB_AEROSTUDIES_API_ID` in Render, and in Ascent
   remove the API client it registered. A beta reset also forgets the connection.

If a step fails, the page says what AeroStudies answered; the **Technical details** box is what to send to support.

## Questions to send AeroStudies

1. What is the API's base address (`{{apiUrl}}`) and the OAuth address (`{{url}}`) for our Ascent account?
2. What does `POST /oauth/register` return? Does it give a `client_id` and `client_secret`, or do you issue them?
   What redirect URI rules apply (must it be registered exactly, can there be more than one for test and live)?
3. Does `/oauth/token` return a refresh token, and how long do access and refresh tokens last?
4. **Training > List Training** and **Get Training Progress**: the exact paths, parameters (can we filter by
   completion date or status?), paging, and an example answer. Which field is the student's id and e-mail, the
   module id, the percent complete and the completion date-time (and its time zone)?
5. **Generate Module Certificate**: path, parameters (student id + module id, or a training id?), and does it return
   a PDF link or the PDF itself? Does the link expire?
6. Do any of these calls use student or module tokens? (We only read: no creating students or assigning courses.)
7. **System Callbacks > Training**: are callbacks sent to the `redirect_uri` given at registration (we send
   `callbackEnabled=true`)? What does the call hold, and is it signed?
   The binder already syncs the moment it is called; without callbacks it checks every 2 minutes.
8. Are completions done in Ascent without an API enrolment (assigned by a Registrar) included in List Training?
9. **Users > List Students**: path and fields, so we can match people before they finish a course.
10. Rate limits, and is there a test (sandbox) account we can use?
