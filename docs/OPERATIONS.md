# Running PTR

For IT. Commands are run on the server in `D:\PilotBinder\app\deploy\windows` with `.\pb.cmd <command>` (it uses the service's configuration). On Docker, use `docker exec <container> node dist/scripts/<command>.js`.

## What runs by itself

| When | What | If it fails |
|---|---|---|
| Every 5 minutes | Copies new documents from the server to SharePoint; retries failed copies. | After 5 failed attempts a document shows as stuck in Admin settings, Document storage. It stays safe on the server meanwhile. |
| Nightly (default 02:00) | Storage check (reconcile), then backup, then a trial restore of that backup, then the off-site copy and its check (Sundays: a full trial restore of the off-site copy). | Admins get an in-app notice and email saying what failed. The dashboard and `/healthz/backup` show it too. |
| Every hour (Admin settings) | Database snapshot with a quick check, copied off-site. | One alert when they start failing; the dashboard shows it until fixed. |
| Straight after each upload, and every minute | Reads the text in new documents on this server (OCR for scans), one page at a time. Documents already on file are read too, oldest first, after an upgrade. | A document that can't be read after 3 tries shows in Admin settings, Document storage ("could not be read") with a Read again button. Uploads and approvals carry on without it. |
| Daily (default 07:00) | Reminders by the rules on the Reminders page: one summary email per person, and one in-app notice per item. | Each notice is recorded before sending, so a crash never sends it twice. Bounces show on the Reminders page. |

Times follow `PB_TIMEZONE` and Admin settings.

## Logs

`D:\PilotBinder\data\logs`, JSON lines, rotated at 10 MB, 30 files kept. They contain request lines and errors, never document contents or personal values. The audit log (who did what) is in the database, not in these files: see it in the app or with `verify-audit`.

## Health checks

- `https://<server>:8443/healthz` returns `{"ok":true,"version":"…"}`. Point monitoring at it.
- `https://<server>:8443/healthz/backup` answers 200 while backups are recent, checked and copied off-site, 503 otherwise. Point monitoring at it too: a stopped server can't send its own alerts.
- `.\pb.cmd check-storage` checks SharePoint (or local storage). Add `--write-test` to write and read back a small file in `_healthcheck`.
- `.\pb.cmd verify-audit` checks the audit log end to end: the hash chain, each entry's seal (made with a key that only opens with the master key), and that the newest entry recorded by the last backup is still there unchanged. The same check runs every 15 minutes and emails the admins if it fails.

## Backups

The full plan (targets, where every copy is, the master key, each kind of bad day, drills) is [DISASTER-RECOVERY.md](DISASTER-RECOVERY.md).

Each snapshot is a folder in `PB_BACKUP_DIR\snapshots\<stamp>` holding the encrypted database, the encrypted server settings and a signed manifest; documents are kept once each in `PB_BACKUP_DIR\docs`, encrypted. Kept: every snapshot for 48 hours, one a day for 35 days, one a month for 3 years (Admin settings); documents still referenced are kept.

- Take one now: `.\pb.cmd backup` (also runs the trial restore and the off-site copy).
- Trial-restore the newest, or all: `.\pb.cmd verify-backup` / `.\pb.cmd verify-backup --all`. Nothing live is touched.
- A mistake (a deleted tag, a changed training item or setting): Admin, **Bring back from a backup** puts back just that one thing.
- Readable binders for when the app is down: `PB_BINDER_EXPORT_DIR` gets every binder as a PDF once a month; `.\pb.cmd export-binders` makes one now.
- Master key copies: `.\pb.cmd key-check --key-file <copy>` says whether a stored copy matches, then confirm it in Admin settings.
- Off-site copies (`PB_OFFSITE_DIR`, `PB_OFFSITE_SHAREPOINT_FOLDER`): `.\pb.cmd offsite` sends and checks now, `--list` shows what is there, `--full` also trial-restores the off-site copy, `--pull <folder>` downloads one for a restore.

### Restoring

1. Stop the service: `Stop-Service PilotBinder`.
2. `.\pb.cmd restore --list`, pick a stamp, then `.\pb.cmd restore --stamp <stamp> --yes`. The current database is moved aside (`data\pre-restore-<time>`), not deleted. From an off-site copy: `.\pb.cmd offsite --pull <folder>`, then `.\pb.cmd restore --from <folder> --stamp <stamp> --yes`.
3. Start the service. The next nightly check re-copies any documents SharePoint is missing and flags anything it finds there that the restored database does not know about (it never deletes it).
   The database inside a backup made since PTR encrypts its database can't be read by an older PTR version: restore with the version that made it, or a newer one. Backups made before that restore as usual and are encrypted on the way in.
4. Test a restore at least every quarter on a spare machine, and a full rebuild once a year (DISASTER-RECOVERY.md, Drills). Write the result down.

## The master key

One key (`config\master.key`) unlocks the database, the server copy of documents and every backup.

**The file is locked to this server.** Once a copy is confirmed in the vault, Windows encrypts `master.key` so it opens on this server only (Server health says whether it is). PTR and every `pb.cmd` command work as before. The locked file is **not** a copy of the key: only the vault and offline copies can bring the data back anywhere else.

- Lock it by hand: `.\pb.cmd protect-key --yes` (says a copy is in the vault). The setup locks it when you confirm the copy, and an update locks an older install's file if the copy was confirmed.
- Need another copy for the vault: `.\pb.cmd protect-key --save-copy <file>`, put it in the vault, delete the file. The audit log records it.
- If Windows was reinstalled, or the disk was moved to another machine, the locked file no longer opens and PTR says so when it starts: put the vault copy in `config\master.key`, start PTR, then `.\pb.cmd protect-key --yes`.

- Keep a copy in the company password vault that two named people can open, and a second copy offline (sealed, in the safe), never with the off-site backups. See DISASTER-RECOVERY.md.
- Two people check the copies: one confirms where they are (Admin settings, Master key copies), then a different person (another admin or the chief pilot) checks them and presses "I am the second person" on the Go-live checklist. Until both have, the dashboard and the checklist keep asking. A new confirmation needs a new second check.
- If the server is lost: install fresh, put the vault copy of the key in `config\master.key`, restore the latest backup, then `.\pb.cmd protect-key --yes`.

### Changing the master key

Do this if the key may have been exposed, or on the company's rotation schedule.

1. `.\pb.cmd backup`, then `Stop-Service PilotBinder`.
2. `.\pb.cmd rekey --new-key-file D:\PilotBinder\config\master-<year>.key`. It creates the new key if the file doesn't exist, saves a copy of the database, re-encrypts the database, every protected field and file and the server's saved passwords, and records the change in the audit log. If interrupted, run it again: it continues where it stopped.
3. Point `PB_MASTER_KEY_FILE` at the new file, start the service, run `.\pb.cmd backup`.
4. Put the new key in the vault, confirm it in Admin settings, then `.\pb.cmd protect-key --yes`. **Keep the old key** next to the older backups: they stay encrypted with it until they are pruned.
5. Delete the `before-rekey-*.db` copy in the data folder once all is well.

## Certificates and secrets to renew

| What | Where | Effect if it lapses |
|---|---|---|
| TLS certificate | `config\tls` | Browsers refuse the site. |
| Sign-in app credential (certificate or secret) | Entra app "Pilot Binder sign-in" | Microsoft sign-in fails; email and password still work if enabled. |
| Storage app credential | Entra app "Pilot Binder storage" | Uploads queue on the server and the nightly check alerts; nothing is lost. |
| Storage app credential, when used for email (`PB_MAIL_FROM_GRAPH`) | Entra app "Pilot Binder storage" | Same credential as storage: reminders and invites also fail and are retried hourly; in-app notices continue. |
| SMTP password (only if you use SMTP instead of Graph) | `pilot-binder.env` | Reminders and invites stop; in-app notices continue. |

Restart the service after changing any of them.

## Storage issues (Admin settings, Document storage)

| Issue | Meaning | What the app already did | What to do |
|---|---|---|---|
| missing remote | A file was deleted from SharePoint. | Uploaded it again from the server copy. | Find out who deleted it; nothing else. |
| changed remote | A file was edited in SharePoint. | Put the original back as the newest version (SharePoint keeps the edit in its version history). | Check the edit. Changes must come through the app so they are approved. |
| missing mirror | The server copy was missing. | Rebuilt it from SharePoint. | Check the data disk. |
| lost | Neither copy could be read. | Flagged it. | Restore from backup, or ask the pilot for the document again. |
| unknown remote | A file in the binder library the app didn't write. | Nothing (it never deletes). | Move it out, or add it through the app. |
| stuck upload | A copy keeps failing. | Kept it on the server, retrying. | Read the error; usually credentials or permissions. |

Mark each issue resolved with a note once handled.

## Reading the text in documents (OCR)

Every upload is read on this server with tesseract.js, an open-source OCR engine that ships with the app; no page leaves the server. Scans get an invisible text layer when they are opened, so Ctrl+F and copy work; the stored file is never changed (add `?original=1` to a document's address for the exact file uploaded). The words are kept encrypted, and the search index holds only keyed hashes of words, so neither can be read from the database.

- **Speed:** about 1 to 3 seconds per scanned page on a normal server. A back-scanned binder of 80 pages takes a few minutes in the background.
- **What reads well:** typed certificates and forms. Handwriting mostly doesn't; those documents show "no text found" in the approval queue and are checked by eye, as before.
- **Turning it off:** `PB_OCR=off` in `pilot-binder.env` (for a very small server). Search then finds only documents read before.
- **Suggestions:** the approval queue shows what each document looks like and the dates printed on it, beside what was entered, with the line each came from. They are only suggestions: approvers check the page, and a differing date is sent back to the pilot rather than changed by the approver (two people still see every record).
- **Changing the master key** (`rekey`) also re-encrypts the stored text and rebuilds the search index.

## Check forms from PDF

Admins add check forms on **Check form templates**: upload the blank PDF from the authority or training provider, check the fields that were read, pick the binder item the form renews, and publish. Forms with scripts are cleaned on upload; if one still has active content it is refused, and IT can save a copy without scripts (in Acrobat, Tools, JavaScript, Document JavaScripts, delete them all) or ask the provider for a plain edition. A new edition of a form is uploaded on the same template and published as a new version; forms already filled are not touched. The blank forms are in the database, encrypted, so they are in the nightly backup and `rekey` re-encrypts them.

**Every page, every box.** The whole form is read, however long: every fillable field on every page (a six-page training form has about 800), each radio button as its own tick box (ticking one clears the others of its set), and a field the PDF repeats on a later page as a box that shows the same answer. A form with more than 5000 fillable boxes is refused rather than set up in part. Every page is also looked at on its own (its lines, boxes and tick squares, or the picture of a scanned page), and the **Page-by-page check** on the form's page lists each page: Ready, boxes seen on the page that are not set up yet (**Review the boxes** shows them on the page to add; **They are not answer boxes** sets them aside), no boxes at all (**Nothing to fill in on this page** for an instructions page), or a page that could not be read (**I checked this page by eye**). The form cannot be published, by the screen or by the server, until every page is ready; each decision is in the audit log. When the pages of the PDF are pictures (a scan, or a form saved as an image), the check says how sharp they are: below 200 dots per inch the form looks soft on screen and in the filed copy, and the fix is a PDF saved straight from the original document.

**Working on a long form.** The preview opens on the whole page; zoom with − and +, Ctrl and the mouse wheel or a pinch, and scroll or drag around when zoomed in. A selected box can be copied and pasted (Ctrl+C, Ctrl+V; Ctrl+D makes a copy under it), given another box's kind and rules (**Paste settings only**, Ctrl+Shift+V), or repeated across or down the page (**Repeat…**), named in step. The shortcuts do nothing while typing in a box. The list of fields shows one page at a time; pick another page or All pages above it.

**Finding the answer boxes** (flat or scanned forms): when a PDF with no fillable fields is uploaded, the app looks for where the answers go and suggests a field for each: lines to write on, typed blanks (`Date: ______`), empty boxes and table cells, and small squares to tick. Each is named after the words beside it (a table cell after its row and column heading, so "Climb and cruise – Pass"); a narrow Pass / Fail / Yes / No column becomes tick boxes, a line labelled as a signature becomes a signature box (the pilot's or the examiner's, from its label), "Name", "Licence number" and "Date" fill themselves in. A scanned page is read with OCR on the server, a few seconds a page; nothing leaves the server. Untick any suggestion that is not an answer (in the list, or by clicking its green box on the form), press **Add**, then check each field and save. **Find the answer boxes** looks again at any time, on every page, and leaves out boxes that already have a field. It is a starting point, not a guarantee: a box it missed can be drawn by hand, and handwriting, colour shading or very faint lines may not be found.

**Flat or scanned forms** (a PDF with no fillable fields): on the form's page, press **Draw a new field** and drag a box on the preview where the answer goes, then give it a label and kind (text, long text, date, tick box, signature...). A field already in the list can be drawn with **Draw on the form**. Drawn boxes (dashed) can be dragged, resized from their corner, or nudged with the arrow keys (Shift: 10 points, Alt: resize). When the form is signed, each answer is printed inside its box on the original page (a tick box gets an X, long text wraps inside its box), and the signing record page follows as usual. The fillable fields of an official PDF can be moved the same way; the answer is printed where the box is.

**Signing on the form.** Tapping a signature box opens a signing window with a large pad; **Use this signature** trims it and fits it into that box only. The same person's other boxes then take the signature with one tap each, and tapping a signed box offers to take it out of that box or sign again. Only the boxes that were signed carry the signature in the filed PDF. A signature box can be set to be needed only when another box is ticked (Rules for Validate, Must be signed), for a certification that does not always apply. A box whose label says "training pilot" or "training captain" is signed by the examiner.

Signed forms file themselves: the date and result are taken from the form, and the expiry from the item's rule, shown to the examiner before signing. On a one-step form the record still waits in the approval queue for a second person.

**Sign-off steps.** On a form's page, under "Sign-off steps and who sees it", add steps (for example "Chief Pilot countersign"), tick who signs each, and give fields to a step. Forms waiting for someone are on their **Forms to sign** page. The last signature on a form with two or more steps approves the record, so it goes straight into the binder. "Who sees completed forms" decides who can open the filed PDF (Admin always); if someone reports a 403 on a form, check that list. Tags work as permission groups here, but only for staff accounts linked to a pilot record. Pilots are not picked by name: choose "The candidate" for a step the pilot signs in their own app (they need an active pilot login; otherwise the form waits), or use a candidate signature box on an examiner's step to have them sign in person on the tablet.

**Outside signers.** Choose "Someone without a login" for a step signed by someone without a login (an inspector, another operator's check pilot). When the form reaches that step, the person who signed the step before (or an admin) opens it under Forms to sign and has them sign there in person. An examiner who marked the form on paper or as a PDF instead: the training captain adds it to the record (Binder, **Add record**).

Emailed signing links are off unless IT sets up a signing address (INSTALL.md, D2); Server health says which. With one, and email set up, the same page also offers to email a link. The link works once, for 7 days, for that form only; the outside person confirms a six-digit code sent to the same address. If they say the link does not work: it was used, replaced by a newer one, expired, or the form was sent back; send a new one from the same page. Everything they do is in the audit log under "outside signer". Their signature never approves the record; approve it from the queue as usual.

## Back-scanning the paper binders

A whole paper binder is scanned as one PDF (up to 300 MB and 1,500 pages) and split on the server. Everything is on the admin page **Back-scan paper binders**. Print separator sheets for a pilot there: a pilot sheet goes on top, a section sheet in front of each section, and a break sheet between two documents in the same section. Scan at 200 to 300 dpi, greyscale or black and white; duplex is fine, because blank backs are left out.

**Double-sided paper.** Let the copier scan both sides in one pass (its "2-sided original" setting on the document feeder), with one-sided pages mixed in. The scan comes out front, back, front, back, and the blank backs are left out, including those with a staple, staple holes, punched holes or the page edge's shadow on them. Turn off the copier's own blank-page skipping: the app's leaves the pages it drops under Left out, to put back.

**Without separator sheets.** The sheets are optional. Put the whole stack through the copier and upload it as it is: it opens on **Split into documents**, every page large enough to read, in the order of the paper. Tap **New document starts here** at the first page of each document. Places where a document seems to start are marked (a heading that reads like a training item or a binder section, "page 1 of 3", a different pilot's name, a different paper size) and can all be accepted with one tap, then corrected. Each document shows what it looks like and its suggested section as soon as it is cut out. Nothing is saved until **Done**; each document is then checked and filed as below. **Split the pages by hand** opens the same screen on any scan, with or without sheets.

- **Reading** runs in the background, one page at a time, also with `PB_OCR=off` (separators and blank pages are still found; there is just no text). It carries on where it stopped after a restart. A page that cannot be read is kept, with no text, to be checked by eye.
- **Separators** are found by their QR code; if a code is smudged, the code printed under it is read instead. A sheet from another installation (unknown pilot) leaves the pilot blank for the administrator to choose.
- **Nothing is filed by itself**: the split is a proposal that an administrator corrects if needed and confirms, document by document, checking each against the paper. The training item is picked for you only when its name is printed as the document's title; a weaker guess (one word found somewhere on the page) is shown as a hint and the box is left on "None". Filed records are marked "from the paper binder" and wait in the approval queue with their dates filled in: each is checked against the page and approved, and only then does it count. Whether the admin who filed it may approve it is set in Access levels ("Records they entered themselves"); if it is, the record is marked "entered and approved by the same person". With it off, plan for a chief pilot or another admin to work through that queue. An older certificate goes in as history behind a newer one.
- **Finishing a scan**: when every document is filed or skipped, the scan is finished. Skipping the last document asks first. The uploaded file is kept for 7 more days, so a skip can still be undone ("Undo skip" opens the scan again), then it is deleted with its page pictures and text.
- **Storage:** the scan is kept encrypted in `<data>\backscan\` until 7 days after its documents are filed, with each page's text and a small thumbnail encrypted in the database. These waiting scans are **not** in the nightly backup, so keep the paper until its documents show in the binders. `rekey` re-encrypts them.


## Crew schedule (Rotations) and flight suggestions

The crew schedule, under Company in the menu (admins, and the chief pilot unless Access levels says no) holds the monthly Pilots Schedule, imported from its spreadsheet, and the flights the office booked for each rotation of the people it flies in (chosen under **More**, **Crew travel**, by group or person; medevac captains to start). Nothing leaves the server except when someone taps **Suggest flights**: the server then asks `https://serpapi.com/search.json` (Google Flights results, search only). For that, the server needs outbound HTTPS to serpapi.com, and an admin pastes a SerpApi API key under Crew schedule, More, Settings, Travel (kept encrypted; removed there too). The free SerpApi plan has 250 searches a month; each answer is kept for six hours, so tapping again costs nothing. Without a key, or if serpapi.com is blocked, **Google Flights** still opens Google Flights in the browser.

**Legend and days off.** Every entry of the spreadsheet's key has a code under Crew schedule, More, Settings, Codes. Three entries are a cell colour with nothing typed (Protected days off, Unavailable, Line Indoc): they import as `OFF`, `UNAV` and `INDOC`, read from the cell fills using the key under the grid (or the office's usual colours when a sheet has no key). Each code is a rotation (medevac or sked), standby/training (joins a rotation; `EXT` extra days extend one), a day off, or other work.

**Rest check.** The Rest check tab audits days off only, from the day codes: the longest run of work without days off in a row (medevac 14 days, from CARs 700.119(1)(b), 3 days in every 17; sked 16 days, from 700.29(1)(d), 5 days in every 21). The numbers are in Settings. A day off is a blank day or a "Day off" code; every other code counts as work, training (simulator included) too, because the CARs count training as duty. The protected days before and after each rotation (medevac 3, sked/charter 5) are shown greyed as the office's planning, but work on them is not flagged by itself: the CARs set no days off around a rotation, only the runs of days off above. It reads the months either side when they are imported and says so when they are not. It cannot check anything counted in hours (flight time, flight duty periods, rest after a duty day): those need the flight records. The dashboard counts the problems in its look-ahead (14 days unless changed), as for the flights.

**Flight reminders.** Each morning at the reminder hour (Admin settings), PTR looks for flights in or home that the office books and that have nothing booked yet, and tells the chosen people in the app and by email: at 14, 7, 3 and 1 days before the flight is needed by default, once each. Who hears is every admin unless people are picked under Crew schedule, More, Settings, **Reminders** (office staff only; someone who isn't an admin gets the reminder but can't open Rotations). The email is one per person a day and goes out with the other notices within a minute; failures are retried hourly like the expiry reminders and show in the email log. Booking a flight, or marking it not needed, marks its in-app reminders as read. **Send today's now** runs the same job by hand; it never sends the same flight twice at the same reminder day.

## People

- **Someone leaves:** Binders, open their binder, Offboard. Their sign-in stops at once, and their binder is frozen and kept for audits. Their SharePoint folder moves to `_Offboarded`.
- **Lost phone or leaked password:** Users and access, "Sign out everywhere", then "Reset password" (and "Reset two-step" if their authenticator was on that phone).
- **Locked out:** Users and access, Unlock.
- **Transport Canada inspection:** IT invites the inspector as a guest in Entra with their own email (INSTALL.md, D4); then, in Users and access, add an Auditor with the same email and an end date. They sign in with a code Microsoft emails them and see binders read-only until that date. Or export an audit pack PDF from each binder.
- **Lost phone or leaked password, with Microsoft accounts only:** "Sign out everywhere" in Users and access, and IT resets the Microsoft password and sign-in methods. There is no binder password to reset.
- **Microsoft sign-in is down, with Microsoft accounts only:** an admin uses the emergency sign-in (the link under "Sign in with Microsoft", or `/signin?admin`) with their binder password from the vault and their authenticator. The other admins get an alert.

## Incidents

1. Contain: turn off affected accounts (Users and access) or stop the service.
2. Keep evidence: copy `data\logs` and run `.\pb.cmd verify-audit` (save the output). Don't restore over the data until a copy is kept.
3. If the master key may be exposed, change it (above) after containment.
4. Record what happened and what was done, and tell the Flight Ops manager.
