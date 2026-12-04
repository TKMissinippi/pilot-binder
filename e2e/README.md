# End-to-end tests

These tests start a real Pilot Binder (HTTPS with a throwaway certificate, a fresh data folder and the demo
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
| 03-library | Quick filters, search, aircraft and seat filters, chips, address bar, saved views, section filter, sort order, training captain view |
| 04-binder | Onboarding with tags and invite link, record with upload, approval by someone else, history, tag changes that auto-sync, audit pack PDF, offboarding to the archive and reinstating, personal details |
| 05-approvals | Phone submissions, no self-approval, send back with a note the pilot sees, batch approval, date-of-birth changes waiting for approval |
| 06-tags | New tags, combined tags, a pilot holding the parts getting the position and its training, rename, delete with impact, pilots with mixed seats |
| 07-training | New items with "any" tags, the preview, turning an item off, items with no tags |
| 08-expiry | Recurrent (to the 1st, strict, renewal window), medicals by age and type of flying, printed document dates, overrides, status by date, the step-by-step explanation |
| 09-reminders | Default rules, a tag-limited rule, what would go out on a date, editing, turning off, validation |
| 10-users | Inviting staff and auditors, role changes and turning off signing people out, last-admin guard, auditor access ending |
| 11-import | Template, preview without changes, apply, positions, past records as history, problems reported |
| 12-forms | Tablet check form with a drawn signature, signed PDF, approval by someone else, failed checks |
| 13-dashboard | Tile numbers against every binder, filtering, look-ahead, backup notes, training captain view, crew currency |
| 14-settings | Switches, limits, partial changes, storage check, audit entries, audit log screen, every screen for every role |
| 15-backup | Backup, trial restore, restore into an empty folder, encrypted copy, a damaged backup refused |
| 16-pilot-app | Pilot redirected to the phone app, binder dates and reasons, sending documents, refused submissions leave nothing behind, notifications, personal details |

The phone app's own screens (scanner, offline, push) have their own flows: `npm run e2e -w pilot`.

## The improvement loop

Run everything, fix each failure at its cause (not in the test, unless the test was wrong), run everything
again, and stop at five rounds. Each real bug goes in `CHANGELOG.md` with the round it was found in.
