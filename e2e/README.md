# End-to-end tests

These tests start a real PTR (HTTPS with a throwaway certificate, a fresh data folder and the demo
data), then use it the way people do: through the browser for the admin screens and through the same API the
phone app uses. Nothing here touches a real install, and no real pilot names are used.

```
npm run test:e2e            # from the repository root: builds everything, then runs the suite
npm test -w e2e             # run again without rebuilding
npm run report -w e2e       # open the HTML report of the last run
```

You need Chromium for Playwright once: `npx playwright install chromium` (or set `PB_E2E_CHROME` to an
installed Chrome). `openssl` must be on the PATH (the server's test certificate is made with it).

## What is covered

| File | Area |
|---|---|
| 01-auth | Sign-in, same message for wrong password and unknown email, cookie flags, rate limit, sign-out ends the session, idle sign-out, invite and reset links, lockout and unlock, two-step enrolment, codes that work once, two-step reset |
| 02-security | No API without a session, request forgery checks, security headers, what each role can and cannot do, pilots not seeing documents, training captains limited to their fleet without medicals, auditors read-only, upload screening (type, virus scan, PDFs with scripts), sandboxed documents, tamper-evident audit log |
| 03-library | The tiles, search by name and inside documents, the list of departments, jobs and positions, aircraft and seat filters, address bar, saved views, section filter, sort order, training captain view |
| 04-binder | Onboarding with tags and invite link, record with upload, approval by someone else, history, tag changes that auto-sync, audit pack PDF, offboarding to the archive and reinstating, personal details |
| 05-approvals | Phone submissions, no self-approval, send back with a note the pilot sees, batch approval, date-of-birth changes waiting for approval |
| 06-tags | New tags, combined tags, a pilot holding the parts getting the position and its training, rename, delete with impact, pilots with mixed seats |
| 07-training | New items with "any" tags, the preview, turning an item off, items with no tags |
| 08-expiry | Recurrent (to the 1st, strict, renewal window), medicals by age and type of flying, printed document dates, overrides, status by date, the step-by-step explanation |
| 09-reminders | Default rules, a tag-limited rule, what would go out on a date, editing, turning off, validation |
| 10-users | Inviting staff (several kinds of access, several aircraft) and auditors, a line pilot made training captain and put back, access changes and turning off signing people out, last-admin guard, auditor access ending |
| 25-access-levels | Admins approving their own entries (marked in the queue and the audit log), switching it on for the chief pilot from the screen with a confirmation, fixed rules shown as fixed and refused by the server |
| 36-office-boxes | Office boxes on a form (entered in PTR: initials, date) left off the tablet, filled in on the page in the approval queue on an iPad with the date and initials already in, printed on the filed form, in the audit log |
| 37-form-date-parts | A date printed as three blanks: the admin marks the boxes Day, Month and Year, the examiner types each part in its own box (which says Day, Month or Year until filled in), Validate asking for a missing part |
| 41-form-columns | A table's column of boxes set up at once from the sentence beside a box: "All 4" changes every Mark box, and "needed when the Mark is U" set once on the Comments points at each row's own Mark |
| 42-form-parts | The parts of a page under the form: a column of boxes is one line, picking it turns "All 4" on so one change sets the column, and boxes in no column are under "Other boxes" |
| 11-import | Template, preview without changes, apply, positions, past records as history, problems reported |
| 12-forms | Tablet check form with a drawn signature, signed PDF, approval by someone else, failed checks |
| 27-form-on-page | An official form filled in on the page itself: fields read from the PDF (pilot's name and licence fill themselves in), rules set per box, Validate listing and outlining what is wrong and keeping up as boxes are fixed, signing in the form's own box, sent to the approval queue in one go; the server refusing the same mistakes; the typing panel on a phone |
| 31-form-whole | A six-page form with 665 boxes read whole, the page-by-page check blocking publishing until pages 3 and 5 are settled, boxes staying on their place at every zoom, Repeat and copy and paste, and filling on the page down to page 6 with a signature signed once and placed in a second box with one tap |
| 28-form-layout | Staff changing a form in use: moving one of the PDF's own boxes, trying the form out with Validate, publishing version 2 with the changes listed and a note that is kept with the version |
| 45-training-calendar | Booking training on a day by tapping (items, trainer, trainee, reminders), the trainer and trainee told, the trainee seeing it in the PTR app, a change and a cancellation with its reason reaching them; the phone month with dots and the tapped day's bookings |
| 47-reading | A one-page memo read and signed; a memo written and sent in the two steps, its title changed afterwards, and one person reminded without the others |
| 48-form-kept | A check form half filled in and signed, kept on the iPad when the page is closed: the banner's Continue brings it back with its signature and it files as usual, Start again empties it, it is sealed in the browser's storage, and the same with no signal behind the PIN |
| 49-form-grading | The Grade button on a form with grade boxes: one list with large buttons per item and the company's words for each grade, tap again to clear, "Fill the rest", the grades landing in their boxes on the page and boxes typed on the page showing in the list; the company's 11.9 training form with no signal: one session at a time, B (briefed) and N/A beside the grades, Fill the rest for a session, and every grade still there after the app is closed and opened again |
| 50-departments | Admin tools > Departments: the four departments and their jobs, a job added, moved to another department and to none, a used name refused, a department added, renamed and removed; a memo sent to a department labelled and filtered in Memos and manuals, By department when adding a document, and the memo on the right people's board in the PTR app |
| 48-linked-features | Booking training from an expiring line on the dashboard with the pilot and item filled in, the line and the binder saying it is booked, and a finished booking's results entered as records in the approval queue |
| 52-binder-screens | One binder to the next with nothing left over from the first, menus that close, the header keeping up with approvals and edits, archived people not counted as ready, back to the filtered list, the phone's menus and long links, flip-through tabs |
| 13-dashboard | Tile numbers against every binder, filtering, look-ahead, backup notes, training captain view, crew currency |
| 14-settings | Switches, limits, partial changes, storage check, audit entries, audit log screen, every screen for every role |
| 15-backup | Backup, trial restore, restore into an empty folder, encrypted copy, a damaged backup refused |
| 20-recover | Bring back a deleted tag (with its pilots and training), a pilot's tags, a training item and a setting from a backup, without a restore |
| 21-key-and-binder-copies | Master key copy checked by fingerprint, confirmed in settings and checked by a second person; readable PDF of every binder |
| 23-go-live | The Go-live checklist: plain-language status, the message for IT, recording a restore drill and a staging test, the penetration test scope download, who may open it |
| 30-training-setup | Export the training setup, import the same file (nothing changes), a changed file previewed before saving |
| 19-disaster | Server lost: backup copied off-site, `/healthz/backup`, pull onto a new machine, restore, start the app, sign in, the document comes back byte for byte |
| 16-pilot-app | Pilot redirected to the phone app, binder dates and reasons, sending documents, refused submissions leave nothing behind, notifications, personal details |
| 18-working | Sync training by hand with auto-sync off, correcting an approved record from its history, sending the day's reminders now and the email log |

The phone app's own screens (scanner, offline, push) have their own flows: `npm run e2e -w pilot`.

## Many people at once (stress test)

`node e2e/stress/stress.mjs` (after `npm run build`) starts its own throwaway server with made-up pilots and
staff, then has them all use it together: everyone signs in within a few seconds, every pilot sends three
scans at once while staff browse and approve, several admins approve the same item at the same moment, two
admins change the same pilot's tags at once, pilots double-tap Send, and then a stretch of ordinary use with the
nightly backup and the reminders running underneath. Afterwards it checks the data itself: nothing approved
twice, training in step with tags, every document stored and readable, the audit chain and the database file
intact. Report: `e2e/.state/stress/report.md`.

| Option | |
|---|---|
| `--scale 1` | the real size: 50 pilots, 5 admins and chief pilots, 4 training captains. `--scale 5` is five times that |
| `--shared-ip` | everyone comes from one network address, like a crew room on one Wi-Fi |
| `--steady 90` | seconds of ordinary use at the end |

It passes when there are no server errors, nobody is turned away, 95% of screens load within 2 seconds, the
server never stalls for more than 3 seconds, and every data check holds. The scheduled full run
(`.github/workflows/scheduled.yml`, every 12 hours) runs it at the real size, at 3 times the size and from one
shared network.

## Reading scans on an installed server

`ocr-offline.mjs` reads made-up scans with an installed copy of the program, using its own Node.js, OCR engine and
language data, and pdf.js with its own `@napi-rs/canvas` to draw each scanned page. The Windows installer test runs
it on a clean offline server with the medical certificate fixtures and several of the scanner and copier formats in
`server/test/fixtures/scanners` (a copier's layered "compact" PDF, JBIG2, JPEG 2000, a page turned with /Rotate):

```
<install>\app\node\node.exe e2e\ocr-offline.mjs <install>\app <scan.pdf> [<scan.pdf> ...]
```

Every scan in `server/test/fixtures/scanners` is also read by `server/test/scanners.test.ts` on every change.

## The improvement loop

Run everything, fix each failure at its cause (not in the test, unless the test was wrong), run everything
again, and stop at five rounds. Each real bug goes in `CHANGELOG.md` with the round it was found in.
