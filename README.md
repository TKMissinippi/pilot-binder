# PTR

Missinippi Airways' digital pilot binder. It replaces the paper binders and the Skyline tracker with a self-hosted app:

- one binder per pilot, in the 25 PTR sections of the Training Master;
- training assigned automatically from tags (independent tags such as **BE20** and **Captain** combine into positions such as **BE20 Captain**);
- expiry rules worked out for you (TPM 2.8.1 / 2.8.2 recurrent cycles, CAR 404.04 age-based medicals, dates on documents);
- a dashboard of who and what expires on which day, crew currency, reminders by email and in the app;
- an approval queue (nobody approves their own record), check forms signed on a tablet, an audit pack PDF per pilot for Transport Canada;
- a phone app for pilots to scan and send certificates and see their own dates (served at `/pilot/`).

Documents live in SharePoint (Microsoft Graph, `Sites.Selected`), with an encrypted copy on the server. The database stays on the company server.

## Where to read next

| You are | Read |
|---|---|
| The security team installing it | [docs/INSTALL.md](docs/INSTALL.md), then [SECURITY.md](SECURITY.md) |
| IT running it day to day | [docs/OPERATIONS.md](docs/OPERATIONS.md) |
| Flight Ops planning the switch-over | [docs/GO-LIVE.md](docs/GO-LIVE.md) |
| A developer or reviewer | [docs/DESIGN.md](docs/DESIGN.md), [CHANGELOG.md](CHANGELOG.md) |

## Repository layout

```
server/   Node 22 + TypeScript API (Fastify, SQLite). Rules, permissions, storage, jobs, scripts, tests.
web/      Admin and staff web app (React, Vite). Built to web/dist and served by the server at /.
pilot/    Pilot phone app (PWA). Built to pilot/dist and served at /pilot/.
deploy/   Configuration example, Windows service files, Docker files.
scripts/  Release packaging.
docs/     Install runbook, operations, design, go-live plan.
```

## Developing

```bash
npm ci
export PB_MASTER_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")
export PB_DATA_DIR=./data PB_DEV_INSECURE_COOKIES=true PB_PUBLIC_URL=http://127.0.0.1:5173
npm run dev:seed -w server        # made-up pilots; never run against real data
npm run dev -w server             # API on http://127.0.0.1:8443
npm run dev -w web                # admin app on http://127.0.0.1:5173 (proxies /api)
npm test                          # server tests
npm run test:e2e                  # browser tests of every function (see e2e/README.md)
```

Demo sign-ins: `admin@demo.local`, `chief@demo.local`, `tc.be20@demo.local`, `auditor@demo.local`, `pilot1@demo.local` … `pilot13@demo.local` (10 to 13 are Flight Operations staff who are not only pilots). On your own computer their password is `DEMO_PASSWORD` in `server/src/lib/demo.ts`; the hosted beta has its own secret one, shown on its help page once past the access code.

The Training Master workbook contains real names and is never committed (`*.xlsx` is ignored). Import it in the app (Import spreadsheet) or with `npm run import-master`.
