# Change log

Every bug found and fixed is listed with the round it was found in. "Smoke" means the manual browser check before the automated loop; "Loop N" is round N of the end-to-end improvement loop (e2e/); "Security review" is the separate security hardening thread.

## Unreleased

### Fixed

| Found in | Problem | Fix |
|---|---|---|
| Build | Saving a tag without every field silently turned a combined tag back into an independent one (zod `.partial()` still applied defaults). | Tag updates use their own schema with no defaults. |
| Build | Saving one setting reset every other setting to its default, for the same reason. | Only the settings actually sent are changed; test added. |
| Smoke | Document preview in the approval queue would be blank in Chrome: the server sent PDFs with a `sandbox` content policy, and Chrome won't show a PDF in a sandboxed frame. | PDFs are served with the strict policy minus `sandbox`; other files keep it. |
| Smoke | The dashboard warned "last backup failed" after every good backup (it read a field the job never wrote), and a backup that crashed left the previous good result in place. | The nightly job and `backup` script record `ok` and the error, and write an audit entry; the dashboard reads them. |
| Smoke | "Back to library" was centred on the binder page. | Aligned left. |

### Added

- Admin web app: dashboard, library with quick filters, more filters and saved views, binder by section, approval queue, crew currency, training, tags and positions, reminders, users, import, settings and storage health, audit log, check forms with signatures.
- Missinippi Airways logo in the apps; home-screen icons.
- Deployment: configuration example, Windows service (WinSW), install and upgrade script, admin command wrapper (`pb.ps1`), Docker, Windows release package with checksums, CI.
- `rekey` (change the master key), `find-sharepoint` (look up site and library IDs).
- Docs: INSTALL, OPERATIONS, DESIGN, GO-LIVE, SECURITY.
