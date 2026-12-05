# AeroStudies (Ascent) training

When a pilot finishes a course in AeroStudies, the binder files it in their binder by itself: the certificate PDF
goes into the section of the matching training item, and a record is added whose expiry the binder works out from
that item's own rule (recurrent, months, strict), exactly as for any other record. AeroStudies' own expiry and
"Auto Recurrent" settings are not used. Modelled on how Cirro connects to Ascent (studied 4 Dec 2026).

Admin page: **AeroStudies training** (`/integrations`), admins only.

## How it works

- **Only the server talks to AeroStudies.** The browser never sees the API Access ID, the client secret or a token.
  They are kept in the server's secret settings or encrypted in the database with the master key.
- **Approval:** OAuth 2.0 authorization code, the only kind AeroStudies supports. The server registers itself with
  the API Access ID, then an AeroStudies Registrar approves it and AeroStudies sends them back to
  `<PB_PUBLIC_URL>/api/integrations/aerostudies/callback`.
- **Pull, not push:** every 10 minutes (`PB_AEROSTUDIES_SYNC_MINUTES`, 5 or more), and on **Sync now**, the server
  reads the course list and the courses started or finished since the last one it saw (with a day of overlap).
- **People** are matched to pilots by e-mail (their sign-in, or the e-mail in their profile). Anyone who doesn't
  match waits on the page for an admin to choose the pilot. Two pilots on one address match neither.
- **Courses** are matched by an admin to a binder training item. Courses left on "Not used" are ignored.
- **Filing:** a finished course is filed once its course and person are matched. By default it goes straight in as
  approved (the certificate is the evidence, like Cirro's LMS certificates); the switch "File finished courses as
  approved" off sends each one to the approval queue instead. An older completion than one already on file goes in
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

## Server settings

| Setting | What |
|---|---|
| `PB_AEROSTUDIES_API_ID` | **Secret.** Ascent > Utilities > API Management > turn on "Enable API access" > API Access ID. |
| `PB_AEROSTUDIES_URL` | Your AeroStudies address, if it is not `https://ascent.aerostudies.com`. |
| `PB_AEROSTUDIES_API_URL` | The API's address, once AeroStudies confirms it. Until then `<URL>/api` and `<URL>` are tried. |
| `PB_AEROSTUDIES_PATHS` | JSON, once AeroStudies confirms the addresses, e.g. `{"listTraining":"/training/listTraining","certificate":"/training/generateModuleCertificate"}`. |
| `PB_AEROSTUDIES_CLIENT_ID`, `PB_AEROSTUDIES_CLIENT_SECRET` | **Secret.** Only if AeroStudies issues the client by hand instead of through registration. |
| `PB_AEROSTUDIES_SYNC_MINUTES` | How often to check, default 10. |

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
   AeroStudies** and approve it as a Registrar.
6. Finish the sample course in AeroStudies, then press **Sync now**.
7. Match the sample course to a training item (for example *WHMIS CCOHS*), and match yourself to one of the demo
   pilots under **People** (your e-mail won't match a demo pilot). **Sync now** again: the course appears as
   "In the binder", and the pilot's binder shows the certificate and the new expiry, marked "from AeroStudies".
8. When done: **Disconnect AeroStudies** on the page, delete `PB_AEROSTUDIES_API_ID` in Render, and in Ascent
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
7. **System Callbacks > Training**: can Ascent call our server when a course is completed (URL, payload, how it is
   signed)? That would let us file it straight away instead of every 10 minutes.
8. Are completions done in Ascent without an API enrolment (assigned by a Registrar) included in List Training?
9. **Users > List Students**: path and fields, so we can match people before they finish a course.
10. Rate limits, and is there a test (sandbox) account we can use?
