# Go-live plan

## Two environments

| | Staging | Production |
|---|---|---|
| Purpose | Trying releases, training people, restore tests | Real pilots and records |
| Server | Small VM; can share hardware | As in INSTALL.md |
| Data | Demo data (`seed-demo`) or a copy of production restored with care | Real |
| SharePoint | A separate test site and library | The binder site |
| Entra apps | Their own two app registrations | Their own two app registrations |
| Master key | Its own key | Its own key, in the vault |
| `PB_ENV` | `staging` | `production` (blocks demo scripts) |

Every release goes to staging first, then production after a quick check. Never point staging at the production SharePoint site.

## Steps

1. **Security approval.** The security team reviews SECURITY.md and INSTALL.md and agrees the outside-access route (application proxy or VPN), how people without a company account get in (guests for inspectors; outside examiners sign in person or on paper: INSTALL.md, D), and whether everyone signs in with Microsoft only.
2. **Staging install** (INSTALL.md), with demo data. Flight Ops admin and chief pilot try every page.
3. **Load the real catalogue.** Import the Training Master on staging and check the 25 sections, items, rules and tags. Fix anything in the workbook or in the app's Training page.
4. **Production install.** Import the Training Master with pilots (no invites yet). Check every pilot's tags and positions, especially pilots who fly different seats on different aircraft (set their positions directly).
5. **Back-load records.** Enter or import current certificates per pilot. Pilots can also send what's missing from their phones once invited. Compare each binder with the paper binder and the Skyline tracker.
6. **Pilot trial (2 to 4 weeks).** Invite 5 to 8 pilots across fleets, plus one training captain per fleet. Run paper and app side by side. Collect what's confusing.
7. **Everyone.** Invite all pilots. Keep paper binders read-only for one month, then archive them.
8. **Retire Skyline** once a month passes with the app's dashboard matching it.

## The Go-live checklist in the app

Admin tools, **Go-live checklist** keeps this list for you: it checks what the app can see (two-step sign-in, the off-site copy, the virus scan, the signing address, the master key copies checked by two people) and records, with the person's name and the date, what is done outside the app (the restore drill, the outside security test, and each test on staging and real phones). Items for IT have a message ready to copy and send. When every line is green it says the binder is ready for real pilot records.

## What can only be tried for real

The automated tests run against stand-ins for these. Try each one on staging, on real phones, before the pilot trial, and tick it on the Go-live checklist:

- Documents reach SharePoint (a record with a PDF shows in the pilot's folder within 5 minutes).
- Microsoft sign-in from a phone on mobile data, Wi-Fi off.
- A guest (a test inspector account) signs in with Microsoft's emailed code.
- An outside examiner signs a test check form in person on a staff tablet. (Only if a signing address is set up: from an emailed link, on a phone on mobile data.)
- Reminder and invitation emails arrive (check junk folders) and read well.
- Scanning with a real iPhone and Android camera.
- Phone notifications arrive.
- The Windows installer: install, then an upgrade over it, on the real server.

## When each stage is ready

| Stage | Ready when |
|---|---|
| Staging install with demo data, everyone tries it | Now |
| Trial with 5 to 8 pilots, paper alongside | The access decision is made and set up (INSTALL.md, D), and the tests above pass on staging |
| All pilots, real records | After the trial, the outside security test ([PENTEST-SCOPE.md](PENTEST-SCOPE.md)) and a restore drill: the Go-live checklist is all green |

## Release numbers

The app is version 0.x until go-live. The production install starts at **1.0.0**; after that, each release goes up: the last number for fixes only (1.0.1), the middle one for new features (1.1.0), the first for a change IT must act on before upgrading (2.0.0, explained at the top of its CHANGELOG entry). The version shows on Server health and the Go-live checklist, and is in the installer's name, so IT always knows what is installed. Each release's CHANGELOG section lists what changed.

## Ready for production when

- [ ] The security team has signed off and outside access works from a phone on mobile data.
- [ ] A guest inspector can sign in. Only if a signing address is set up: an outside examiner's emailed link opens on a phone on mobile data.
- [ ] Two-step sign-in is on for staff (or everyone signs in with Microsoft accounts).
- [ ] The virus scan of uploads is on.
- [ ] The outside penetration test is done and its serious findings fixed (PENTEST-SCOPE.md).
- [ ] The Go-live checklist in the app is all green.
- [ ] `check-storage --write-test` passes, and an upload appears in SharePoint.
- [ ] A backup and a trial restore have passed, and the master key is in the vault (two people can open it) and in a sealed offline copy, checked by two people in the app.
- [ ] An off-site copy is set up (`PB_OFFSITE_DIR`, ideally append-only, and/or `PB_OFFSITE_SHAREPOINT_FOLDER`), `.\pb.cmd offsite --full` says GOOD, and monitoring watches `/healthz/backup`.
- [ ] A restore from the off-site copy onto a spare machine has been done once (DISASTER-RECOVERY.md, Drills).
- [ ] Reminder emails arrive and look right.
- [ ] Every pilot's binder has been checked against paper.
- [ ] At least one restore has been tested on staging.
- [ ] Admin, chief pilot and training captains have had a 30-minute walkthrough.
