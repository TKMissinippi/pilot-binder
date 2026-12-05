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

1. **Security approval.** The security team reviews SECURITY.md and INSTALL.md and agrees the outside-access route (application proxy or VPN).
2. **Staging install** (INSTALL.md), with demo data. Flight Ops admin and chief pilot try every page.
3. **Load the real catalogue.** Import the Training Master on staging and check the 25 sections, items, rules and tags. Fix anything in the workbook or in the app's Training page.
4. **Production install.** Import the Training Master with pilots (no invites yet). Check every pilot's tags and positions, especially pilots who fly different seats on different aircraft (set their positions directly).
5. **Back-load records.** Enter or import current certificates per pilot. Pilots can also send what's missing from their phones once invited. Compare each binder with the paper binder and the Skyline tracker.
6. **Pilot trial (2 to 4 weeks).** Invite 5 to 8 pilots across fleets, plus one training captain per fleet. Run paper and app side by side. Collect what's confusing.
7. **Everyone.** Invite all pilots. Keep paper binders read-only for one month, then archive them.
8. **Retire Skyline** once a month passes with the app's dashboard matching it.

## Ready for production when

- [ ] The security team has signed off and outside access works from a phone on mobile data.
- [ ] Two-step sign-in is on for staff (or everyone signs in with Microsoft accounts).
- [ ] `check-storage --write-test` passes, and an upload appears in SharePoint.
- [ ] A backup and a trial restore have passed, and the master key is in the vault (two people can open it) and in a sealed offline copy.
- [ ] An off-site copy is set up (`PB_OFFSITE_DIR`, ideally append-only, and/or `PB_OFFSITE_SHAREPOINT_FOLDER`), `.\pb.ps1 offsite --full` says GOOD, and monitoring watches `/healthz/backup`.
- [ ] A restore from the off-site copy onto a spare machine has been done once (DISASTER-RECOVERY.md, Drills).
- [ ] Reminder emails arrive and look right.
- [ ] Every pilot's binder has been checked against paper.
- [ ] At least one restore has been tested on staging.
- [ ] Admin, chief pilot and training captains have had a 30-minute walkthrough.
