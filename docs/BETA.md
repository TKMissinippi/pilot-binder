# The hosted beta

A demo copy of PTR for showing and testing, on **made-up data only**. It is not the real install, which
runs on Missinippi's own server (INSTALL.md).

## What it is

- Every page shows a red **BETA – demo data** banner.
- An **access code** is needed before anything else, then the normal sign-in with a demo account.
- Demo accounts (their password is set by Render, `PB_DEMO_PASSWORD`, and shown on `/beta/help` once past the access code): `admin@demo.local`, `chief@demo.local`, `tc.be20@demo.local`,
  `auditor@demo.local`, and pilots `pilot1@demo.local` to `pilot9@demo.local` (and Flight Operations staff `pilot10` to `pilot13`). `/beta/help` lists them with
  things to try.
- Made-up pilots, dates and sample PDF certificates marked DEMO. Seeded on first start.
- **Reset:** the demo admin opens `/beta/reset` (or the link in the banner). Everything is wiped and seeded again,
  and everyone is signed out.
- It refuses to start with production settings, SharePoint, Microsoft sign-in or real email (config.ts), and
  sends no email. The exceptions are the real-email switch and the Microsoft 365 test switch below.

## Onboarding real people with real invite emails

Off unless these are set on the service's Environment page. With it on, onboarding a pilot (Binders, **Onboard
pilot**) or inviting staff (Users) with a real email address sends the real "Your PTR account" email, with
the link to set a password, exactly as the real install does. The new person sets a password, then signs in to the
binder and the phone app. The made-up demo accounts (`@demo.local` and other addresses that can't be real) still get
no real email: theirs stays in Reminders, Email log, and an invite for one shows its link on screen as before.

| Setting | Value |
| --- | --- |
| `PB_BETA_ALLOW_EMAIL` | `true` |
| `PB_SMTP_HOST`, `PB_SMTP_PORT`, `PB_SMTP_USER`, `PB_SMTP_PASS`, `PB_SMTP_FROM` | An SMTP mailbox to send from, for example `smtp.office365.com`, `587`, the mailbox, its password, and `PTR <that mailbox>`. Microsoft 365 needs "Authenticated SMTP" allowed for that mailbox. |
| or `PB_MAIL_FROM_GRAPH` with `PB_GRAPH_TENANT_ID`, `PB_GRAPH_CLIENT_ID`, `PB_GRAPH_CLIENT_SECRET` | Instead of SMTP: send through Microsoft Graph, as on the real server (INSTALL.md, Mail.Send for that one mailbox). |

Keep in mind: a **reset wipes everyone you onboarded** along with the demo data, and the beta is still a demo
host, so test with your own documents or SAMPLE copies, not pilots' real medicals or passports. Reminders and the
daily summary also go to real people once they are in the beta. To switch it off, remove `PB_BETA_ALLOW_EMAIL`
and the mail settings, and redeploy.

## Testing Microsoft sign-in and SharePoint on the beta

Off unless these are set on the service's Environment page. The demo data, the demo sign-ins, the access code and
"no email" all stay; production settings and off-site copies in SharePoint are still refused.

| Setting | Value |
| --- | --- |
| `PB_BETA_ALLOW_M365` | `true` |
| `PB_BETA_M365_ADMIN` | The Microsoft work email that is the beta's admin. Created on start (no password: Microsoft sign-in only) and kept after a reset. |
| `PB_AUTH_MODES` | `local,entra` (the demo sign-ins stay) |
| `PB_ENTRA_TENANT_ID`, `PB_ENTRA_CLIENT_ID`, `PB_ENTRA_CLIENT_SECRET` | The sign-in app registration (a client secret is fine here; INSTALL.md uses certificates on the real server). Its redirect URI: `https://<beta address>/api/auth/entra/callback`, or set `PB_ENTRA_REDIRECT_URI`. |
| `PB_STORAGE` | `sharepoint`, only to test SharePoint (otherwise leave it out) |
| `PB_GRAPH_TENANT_ID`, `PB_GRAPH_CLIENT_ID`, `PB_GRAPH_CLIENT_SECRET` | The SharePoint app registration (Sites.Selected, granted to the test site only). |
| `PB_SHAREPOINT_SITE_ID`, `PB_SHAREPOINT_DRIVE_ID` | The **test** site and its document library. |
| `PB_SHAREPOINT_ROOT` | Required, and must have "beta" or "test" in its name, for example `PTR beta`, so demo files never land in real binders. |

Either half can be tested alone: Microsoft sign-in without SharePoint, or SharePoint without Microsoft sign-in.
The banner then also says the beta is connected to Microsoft 365 for testing. The demo files are written to the
SharePoint test folder on first start; a reset does not delete files from SharePoint (empty the folder there if
you want it clean). Only the admin named above should sign in with Microsoft: the beta is for made-up data.
To switch it off, remove `PB_BETA_ALLOW_M365` (and the settings above) and redeploy.

## Hosting on Render

`render.yaml` at the repository root is a Render Blueprint: one web service built from `deploy/beta/Dockerfile`,
with a 1 GB disk for the database and documents.

1. Sign in at render.com with GitHub and give Render access to this repository.
2. New > Blueprint > choose this repository (and the branch that has `render.yaml`).
3. Render asks for `PB_BETA_ACCESS_CODE`: the code people type to open the beta (8 characters or more).
   The master key is generated by Render (`generateValue`) and never leaves it.
4. Deploy. The beta's address is shown at the top of the service page (…onrender.com).

**Updating the beta.** The beta does not update itself (`autoDeployTrigger: 'off'`; project security rules, January
2027). Once main's checks are green, someone with Render access opens the `pilot-binder-beta` service and chooses
**Manual Deploy**, **Deploy latest commit**. One press brings in everything merged since the last one, and takes 5 to
10 minutes. During the restart (about 20 seconds) both apps say "The binder is restarting" and try reads again by
themselves. In Render the setting is Settings, Build & Deploy, Auto-Deploy: "Off".

To take the beta down, delete the service in Render; its disk and all demo data go with it.

## Checks

- `server/test/beta.test.ts`: the access code, the reset, and the refusals.
- The `beta-image` job in CI builds the image, starts it on an empty disk and runs `deploy/beta/smoke.mjs`.
