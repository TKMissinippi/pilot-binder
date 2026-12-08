# PTR (pilot-binder)

Missinippi Airways' self-hosted pilot binder (formerly "Pilot Binder"), used for Transport Canada audits.
Overview: `README.md`. Design: `docs/DESIGN.md`. History: `CHANGELOG.md`.

## Layout
- `server/` Node 22 + TS, Fastify, SQLite, vitest. Rules `src/rules`, logic `src/lib`, auth/permissions `src/security`,
  SharePoint/local `src/storage`, setup wizard `src/setup`, AeroStudies `src/integrations/aerostudies`.
- `web/` admin app (React, Vite), served at `/`. `pilot/` phone PWA, served at `/pilot/`.
- `e2e/` Playwright tests. `deploy/windows` installer, service, updater (`update.ps1`). `deploy/beta` + `render.yaml` beta.

## Commands
- `npm ci`, `npm test`, `npm run typecheck`, `npm run test:e2e`. Local run: README "Developing".
- Re-run only what failed while fixing.

## Rules
- Follow `docs/MERGING.md`: one PR at a time, branch up to date with main, all required checks green, never merge
  while main is red, fixes before features.
- Fix test, build, CI and installer failures without asking; merge fix-only PRs yourself once green.
  Features and behaviour changes need Taiyo's approval to merge.
- Installer stage failed on timing: Re-run failed jobs, don't push to retrigger.
- Add a plain-language entry to `CHANGELOG.md` (Unreleased) for every change.
- Keep `PB_*` settings, service, install folder, updater task and M365 app names: the PTR rename is display-only.
- Never commit real data. `*.xlsx` (Training Master) is ignored; the beta is made-up data only.

## Deploy
- Beta: https://pilot-binder-beta.onrender.com auto-deploys from main after all main's checks pass (~15-20 min).
  `docs/BETA.md`.
- Real install: Windows installer from GitHub Releases (`release.yml`, push tag `vX.Y.Z`). `docs/INSTALL.md`,
  `docs/OPERATIONS.md`. One-click updates: `server/src/lib/updates.ts`.

## AeroStudies
v4 API at api.aerostudies.com (approval starts there; ascent's /oauth answers 502). Training calls, not Express.
Contact: Justin at AeroStudies. Details: `docs/AEROSTUDIES.md`.

## Working with Taiyo
- Plain language, short replies, no jargon. Lead with the result.
- Don't send failure reports or ask him to babysit; tell him when it's green again or a decision is truly his.
