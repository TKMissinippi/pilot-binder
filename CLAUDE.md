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
- Fix test, build, CI and installer failures without asking. Never merge any PR, fix-only included, without Taiyo's
  explicit OK (IT security review, Dec 2026). Every release is reviewed by hand.
- Installer stage failed on timing: Re-run failed jobs, don't push to retrigger.
- Add a plain-language entry to `CHANGELOG.md` (Unreleased) for every change.
- Keep `PB_*` settings, service, install folder, updater task and M365 app names: the PTR rename is display-only.
- Never commit real data. `*.xlsx` (Training Master) is ignored; the beta is made-up data only.

## Deploy
- Beta: https://pilot-binder-beta.onrender.com does not update itself: someone with Render access presses
  Manual Deploy, Deploy latest commit, once main is green. `docs/BETA.md`.
- Real install: Windows installer from GitHub Releases (`release.yml`, push tag `vX.Y.Z`). `docs/INSTALL.md`,
  `docs/OPERATIONS.md`. One-click updates: `server/src/lib/updates.ts`.

## AeroStudies
v4 API at api.aerostudies.com (approval starts there; ascent's /oauth answers 502). Training calls, not Express.
Contact: Justin at AeroStudies. Details: `docs/AEROSTUDIES.md`.
- Source of truth: the live docs, https://api.aerostudies.com/documentation (choose v4), spec at `/documentation/json/v4`.
  Not the PDF guide, and not memory. Too long to fetch whole from here: a copy (9 Dec 2026) is in the project files,
  `aerostudies/api-v4-spec-2026-12-09.json`. Guide versus live, call by call: `docs/AEROSTUDIES.md`.
- The guide is wrong for some requests, so trust AeroStudies' own answers over it.
- Found on the beta, 9 Dec 2026 (the guide says `{ userId, trainingId }` for all three): `/training/progress` wants
  `moduleId`; `/training/assign` wants `{ userId, assignments: [{ courseID }] }`; `/training/withdraw` wants `withdraws`.
- AeroStudies can refuse with HTTP 200 and no status, only `{ field: [reason] }`. Never read that as done.
- The build container can't reach AeroStudies or the beta. Only Taiyo pressing the button on the beta proves a call;
  Technical details on the AeroStudies training page shows what AeroStudies answered.
- `/student/learn/<module id>` shows "An error occurred" when the course is not assigned to that person.

## Working with Taiyo
- Plain language, short replies, no jargon. Lead with the result.
- Don't send failure reports or ask him to babysit; tell him when it's green again or a decision is truly his.
