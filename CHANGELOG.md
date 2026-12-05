# Change log

Every bug found and fixed is listed with the round it was found in. "Smoke" means the manual browser check before the automated loop; "Loop N" is round N of the end-to-end improvement loop (e2e/); "Security review" is the separate security hardening thread.

## Unreleased

### Fixed

| Found in | Problem | Fix |
|---|---|---|
| CI | A dashboard test failed every evening from 6 PM to midnight Winnipeg time: it worked out "10 days from now" from the UTC date, while the app (correctly) counts from the company's date. The app was right. | The test counts from the company's date. The once-a-day audit-chain alert now also uses the company's date. |
| Build | Saving a tag without every field silently turned a combined tag back into an independent one (zod `.partial()` still applied defaults). | Tag updates use their own schema with no defaults. |
| Build | Saving one setting reset every other setting to its default, for the same reason. | Only the settings actually sent are changed; test added. |
| Smoke | Document preview in the approval queue would be blank in Chrome: the server sent PDFs with a `sandbox` content policy, and Chrome won't show a PDF in a sandboxed frame. | PDFs are served with the strict policy minus `sandbox`; other files keep it. |
| Smoke | The dashboard warned "last backup failed" after every good backup (it read a field the job never wrote), and a backup that crashed left the previous good result in place. | The nightly job and `backup` script record `ok` and the error, and write an audit entry; the dashboard reads them. |
| Smoke | "Back to library" was centred on the binder page. | Aligned left. |
| Security review | With `PB_TRUST_PROXY=true` any visitor could fake their address in `X-Forwarded-For`, getting past the sign-in rate limit and into the audit log under a made-up IP. | Only the configured proxy hop(s) are trusted; `true` means one. |
| Security review | An authenticator code could be used again within its 90-second window. | Each code works once (`users.totp_last_step`, migration 2). |
| Security review | PDFs with JavaScript, launch actions or embedded files were accepted. | Refused at upload, including content hidden in compressed streams. |
| Security review | Upload bodies were read before the sign-in check. | Sign-in and permission checked first; 30 uploads a minute per address. |
| Security review | After Microsoft sign-in, a return address like `/\evil.example` sent the browser to another site. | Only paths on this site are accepted. |
| Security review | The Microsoft sign-in code and state were written to the server log. | Redacted. |
| Security review | Locking an account through wrong authenticator codes left no `auth.locked` audit entry. | Audited like a password lockout. |
| Security review | The program folder could be changed by any signed-in Windows user on a D: drive. | `install.ps1` gives the service account read and run only. |
| Stress test | From one shared network (a crew room's Wi-Fi, an office) only 10 of 61 people could sign in within a minute; the rest got "Rate limit exceeded". The 600-a-minute general limit was shared by everyone on that network too. | Sign-in counts per address and account (10 a minute) under a per-address ceiling (300 a minute); signed-in use counts per session (security/limits.ts). |
| Stress test | The library, binder, dashboard and reminders read each pilot's binder with several queries per item. At 50 pilots screens took 2 to 3 seconds at busy times and the server stalled other people for up to 2.6 seconds. | One query each for a pilot's items, records and pending counts, with the catalogue loaded once per screen (binder.ts). Median screen 411 ms to 45 ms. |
| Stress test | A double tap on Send, or the phone sending again after a lost answer, filed the same document twice for approval. | The same file for the same item, still waiting, is answered with the submission already on file (pilots.ts /my/submit). |
| Stress test | 750 scans arriving together were all checked and stored at once: about 2 GB of memory and every other screen waiting behind them. | Files are received side by side, then scanned and stored four at a time (pace.ts, PB_UPLOAD_CONCURRENCY). |
| Stress test | The nightly backup, its trial restore and the storage check ran without a break, freezing the server for as long as they took (15 s at 5 times the size; longer as the archive grows). | They pause between documents so requests keep being answered (backup.ts verifyBackupPaced, reconcile.ts). |
| Loop 1 (02-security) | Signed-out requests for a document got "not found" for missing ids and "sign in" for real ones, so a stranger could tell which documents exist. | Every API call outside sign-in now needs a session before anything is looked up (app.ts). |
| Loop 1 (04-binder) | After onboarding a pilot, the app opened the new binder but dropped the confirmation, so with email not set up the admin never saw the invite link to send. | The message now carries over to the binder page (web ui.tsx, Library, Binder). |
| Loop 1 (04-binder) | An offboarded pilot's binder showed as frozen, but the server still accepted new records, uploads, tag changes and check forms for it. | The server refuses all of those until the pilot is reinstated (records.ts assertActivePilot, pilots.ts, forms.ts). |
| Loop 1 (16-pilot-app) | A pilot's submission that failed the date check (e.g. no completion date) still kept the uploaded file and sent it to SharePoint, with no record pointing at it. Reported by the security review. | The file and the dates are checked first; the file is only kept once both pass (documents.ts screen, pilots.ts /my/submit, forms.ts). |
| Loop 1 (07-training) | The training list said "Everyone" for an item with no tags, but no pilot was ever given it (the server needs at least one tag). | The list now says "Nobody yet (no tags)" and the editor explains it; the server rule is unchanged (Training.tsx). |
| Loop 1 (09-reminders) | Reminders limited to a tag never went out: the screen saved the tag's name and the server compared it with tag ids. | The server matches the tag by name or id (reminders.ts). |
| Loop 1 (09-reminders) | The reminder screen offered an {expiry} placeholder that the server never filled in, and the new-reminder message read "in 14 days days". | {expiry} is filled in, and the starting message is fixed (reminders.ts, Reminders.tsx). |
| Loop 1 (11-import) | The import screen said past records go in "as approved history", but they went into the approval queue as entered by the admin who imported them, who then could not approve them. | Imported rows go in as approved history, noted as imported after the preview; a row older than what is already approved goes in behind it as history (importMaster.ts, records.ts). |
| Assessment | A scanned PDF was sometimes refused as "contains scripts" (about 1 in 200 per megabyte): the two letters "/JS" turn up by chance in picture data. The same thing made the large-upload server test fail about one run in eight. | The check now relies on the `JavaScript` name every script action must carry and no longer flags a bare `/JS`; the storage tests use filler that cannot look like a PDF name (scan.ts, security.test.ts, storage.test.ts). |
| Loop 1 | The phone app's notification tables were created when the server started rather than by a migration, so a backup restored into an older build could miss them. Raised by the phone app thread. | Moved into migration 3 (`IF NOT EXISTS`, so installs that already have them are unaffected). |

| Fable review | A certificate counted as valid on its expiry date and turned Expired the next day. Flight Ops decided it is expired from that date (TPM 2.8.1 "valid to the 1st"). | Expired from the expiry date in the binder, dashboard, crew currency and reminders (engine.ts statusFor). |
| Fable review | Single-pilot passenger flying was a checkbox that defaulted to No and the import never set it, so a 40+ Caravan captain got a 12-month medical instead of 6. | Tags can carry it; C208B Captain does by default (migration 4). The medical rule uses the tag or the checkbox, and says which. |
| Fable review | An admin changing date of birth, licence type or single-pilot flying didn't recalculate approved medicals (only a pilot's approved request did). Same for gaining or losing a single-pilot tag. | All of these queue a recalculated medical for someone else to approve (records.ts recalcMedicals). |
| Fable review | A correction used the record it corrected as its own "previous expiry" for the renewal window. | The renewal window counts from the record before it. |
| Fable review | Approving an older record (e.g. one approved late) pushed a newer approved record into history. | The older one is filed as history behind the newer one. |
| Fable review | The import matched pilots by name only. | Email first, then name; two pilots with the same name and no email is reported, not guessed. Records sheet takes an optional Email column. |
| Fable review | Reminders went out only on the exact day of a threshold, so a day the server was down skipped them. | A threshold fires once it is crossed (still once each). |
| Fable review | "Today" was the UTC date, which turns over at 6 or 7 PM in Winnipeg. | Calendar dates use PB_TIMEZONE. |
| Fable review | A scanned PDF was refused as "contains scripts" about 1 in 200 times per megabyte, which also made a storage test flaky. | The two-letter name /JS alone no longer counts (a real script action always also names /JavaScript). PR 10. |
| Fable review | A reminder email that failed (mail server down, sign-in refused) was never tried again, and nobody was told. | Failed emails are retried hourly, up to 4 tries; the nightly check tells admins about any that never went, with the last error (migration 5). |
| Fable review | Uploads could sit in the approval queue for weeks without anyone noticing, leaving pilots' dates stale. | The nightly check tells admins about uploads and profile changes waiting more than 3 days. |
| CI | The Security workflow's signature check (`npm audit signatures`) failed now and then with "invalid attestation" on a different package each time (@fastify/busboy, toad-cache, @fastify/accept-negotiator). The same run verified every package's registry signature. Cause: on a fresh runner npm downloads Sigstore's newer trusted root while checking 20 packages at once, and a check can read the file half-written (sigstore/sigstore-js#1752). | A step fetches the trusted root once before the check (scripts/warm-sigstore-cache.mjs), using npm's own Sigstore library and cache. The check itself is unchanged and still fails on a real problem. |
| CI | A new advisory (GHSA-c6wh-w8c3-cv3g, moderate, published Dec 4) made the Security audit fail: old copies of `glob` (7.2.3) came in through exceljs (archiver, rimraf). The binder never passes them a path or pattern, so it was not exploitable here. | `glob` pinned to the fixed 14.0.7 for every package (root `overrides`). Excel import and export re-tested. |
| CI | The signature check failed again on main with EMISSINGSIGNATUREKEY ("lru-cache@11.5.4 has attestations but no corresponding public key(s)") while the same lockfile passed on its PR minutes earlier: a CDN edge served a stale copy of that package's attestations, and npm caches it (npm/cli#10300). | scripts/audit-signatures.mjs runs the check up to 3 times, 20 s apart, each with a fresh npm cache and the Sigstore root fetched first. A real problem fails all 3 and fails the job; a passing retry still shows the earlier failure as a warning. |

### Added

- Admin web app: dashboard, library with quick filters, more filters and saved views, binder by section, approval queue, crew currency, training, tags and positions, reminders, users, import, settings and storage health, audit log, check forms with signatures.
- Missinippi Airways logo in the apps; home-screen icons.
- Deployment: configuration example, Windows service (WinSW), install and upgrade script, admin command wrapper (`pb.ps1`), Docker, Windows release package with checksums, CI.
- `rekey` (change the master key), `find-sharepoint` (look up site and library IDs).
- Docs: INSTALL, OPERATIONS, DESIGN, GO-LIVE, SECURITY.
- End-to-end test suite (`e2e/`, `npm run test:e2e`): 60 tests across 16 areas, run against a real HTTPS server with demo data. Loop result: round 1 found the 9 bugs above; round 2 and a confirming round 3 passed 60 of 60.
- Security review: optional virus scan of uploads (`PB_AV_SCAN`), security alerts to admins every 15 minutes, `Permissions-Policy` header, Dependabot and a Security workflow (secret scan, full `npm audit`), docs SECURITY-REVIEW and INCIDENT-RESPONSE.
