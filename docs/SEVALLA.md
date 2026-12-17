# Hosting the real PTR on Sevalla

For running the real PTR in the cloud until the company server is ready (or instead of it). Sevalla is Kinsta's
app hosting (Kinsta moved its app hosting there in February 2026). It runs `deploy/cloud/Dockerfile` with one
data disk, in Montréal, so the data stays in Canada.

This is the real install: real people and real records. The beta on Render stays as it is, with made-up data.

## What it costs (December 2026)

About US$23 a month: a 1 GB server (about $20) and a 10 GB disk (about $3). Sevalla shows the exact price as you
pick each size.

## What is different from the company server

- **Updates** come from Sevalla's **Deploy** button (the latest `main`), not from the updater in the app, which is
  for the Windows server. Test each change on the beta first, as now.
- **Backups**: PTR still makes its own backups on the disk. Sevalla also copies the whole disk every day and
  keeps 7 days (a restore is asked of Sevalla's support). The off-site copy in SharePoint
  (`PB_OFFSITE_SHAREPOINT_FOLDER`) is what keeps the records safe if the Sevalla account is lost: set it up.
- **HTTPS** is Sevalla's. There is no Entra application proxy in front, so PTR is reachable from the internet like
  the beta is. Everyone signs in with a password and a two-step code, or with Microsoft (with the company's MFA).
- **The signing address for outside examiners** (INSTALL.md, D2) needs a second port, which Sevalla does not
  give. Outside examiners sign on the office's iPad instead.

## Before you start

1. **Make the repository private.** GitHub > pilot-binder > Settings > General > Danger Zone > Change visibility.
2. **Make the master key** and put it in the company password vault. It locks every document and signature: if
   it is lost, the data cannot be opened. On a Windows PC, in PowerShell:

   ```powershell
   $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
   ```

   Copy the line it prints (44 characters ending in `=`). Never paste it into a chat or an email.

## 1. Create the app

1. Sign up at sevalla.com with a company account and add the payment card.
2. **Applications > Add application > Git repository.** Connect GitHub and pick `TKMissinippi/pilot-binder`,
   branch `main`.
3. **Location: Montréal.** It cannot be changed later.
4. **Automatic deployment: off.** The real PTR is only updated when you press Deploy, after checking the beta.
5. **Build:** choose **Dockerfile**. Dockerfile path `deploy/cloud/Dockerfile`, context `.` (the repository root).
6. **Size:** the 1 GB one (0.5 CPU, 1 GB). Pick the 2 GB one if reading big PDFs ever gets slow.
7. Create it, but don't deploy yet.

## 2. Add the disk

App > **Disks > Create disk**: process **web**, mount path `/var/lib/ptr`, size **10 GB**. (One disk holds the
database, the server copy of documents and PTR's own backups.)

## 3. Settings (environment variables)

App > **Environment variables**. Tick **secret** on every key, password and client secret.

Always:

| Name | Value |
| --- | --- |
| `PB_MASTER_KEY` | The master key from "Before you start". Secret. |
| `PB_PUBLIC_URL` | The app's address, e.g. `https://pilot-binder-xxxx.sevalla.app` (shown on the app's page), or your own (step 6). |
| `PB_FIRST_ADMIN_EMAIL` | Your work email. Makes you the first admin (step 4). |
| `PB_FIRST_ADMIN_NAME` | Your name. |

Email (needed for invites and reminders). Either Microsoft Graph, as on the company server (INSTALL.md, C):

| Name | Value |
| --- | --- |
| `PB_MAIL_FROM_GRAPH` | The sending mailbox, `portal@missinippiair.ca` (shared mailbox, display name "Missinippi Airways Portal") |
| `PB_GRAPH_TENANT_ID`, `PB_GRAPH_CLIENT_ID` | From the "Pilot Binder storage" app registration (INSTALL.md, B) |
| `PB_GRAPH_CLIENT_SECRET` | Its client secret. Secret. |

or SMTP: `PB_SMTP_HOST`, `PB_SMTP_PORT`, `PB_SMTP_USER`, `PB_SMTP_PASS` (secret), `PB_SMTP_FROM`.

Documents in SharePoint (recommended from day one; without it they stay encrypted on the disk only):

| Name | Value |
| --- | --- |
| `PB_STORAGE` | `sharepoint` |
| `PB_SHAREPOINT_SITE_ID`, `PB_SHAREPOINT_DRIVE_ID` | From INSTALL.md, B |
| `PB_SHAREPOINT_ROOT` | `Pilot Binders` |
| `PB_OFFSITE_SHAREPOINT_FOLDER` | `Pilot Binder Backups` (the off-site backup copy) |
| `PB_SHAREPOINT_RECORDS_FOLDER` | Leave unset: `PTR Records`, the readable records copy (docs/SHAREPOINT.md). The site must be admins only. |

The same `PB_GRAPH_*` settings as above are used for SharePoint.

Microsoft sign-in (optional; people can start with passwords):

| Name | Value |
| --- | --- |
| `PB_ENTRA_TENANT_ID`, `PB_ENTRA_CLIENT_ID` | The sign-in app registration (INSTALL.md, A) |
| `PB_ENTRA_CLIENT_SECRET` | Its client secret. Secret. |
| `PB_AUTH_MODES` | `entra,local` |

In that app registration, add the redirect URI `<PB_PUBLIC_URL>/api/auth/entra/callback`.

Already set by the Dockerfile, no need to add: `PB_ENV=production`, the disk folders, the time zone (Winnipeg),
and the proxy setting.

## 4. Deploy and sign in

1. Press **Deploy**. The first build takes about 10 minutes.
2. Open **Logs** (runtime). Find **Admin ready** and open the link under it within 7 days. Set your password and
   two-step sign-in. The link is only in the log, which only people on the Sevalla account can see.
3. Remove `PB_FIRST_ADMIN_EMAIL` and `PB_FIRST_ADMIN_NAME` (nothing happens if you leave them: once you have
   signed in, no new admin is made).
4. **Admin tools > Server health**: everything should be green, apart from the items about the Windows server.
5. **Admin tools > Audit log**: your sign-in should show your own internet address. If it shows a Cloudflare or
   Sevalla address instead, tell Claude: the proxy setting (`PB_TRUST_PROXY`, 2 for now) needs adjusting.

## 5. Bring over the setup from the beta

As in MOVE-TO-SERVER.md: on the beta, **Admin tools > Training setup > Move to the real server > Download the move
file**; on Sevalla, the same page > choose the file > **Import**. Delete the file afterwards.

## 6. Your own address

The real PTR's address is `portal.missinippiair.ca` (added in Sevalla on 17 December 2026; the employee portal and
training are the same app, so the name is neutral). App > **Domains > Add custom domain**, then add the records
Sevalla shows wherever missinippiair.ca's DNS is managed:

1. A **TXT** record, `_cf-custom-hostname.portal`, to prove the domain is ours. Its value is shown under
   **Show DNS records**.
2. Once that is verified, Sevalla shows the record that points the name at PTR (a CNAME). Add it too.

Only when `https://portal.missinippiair.ca` loads PTR: set `PB_PUBLIC_URL` to `https://portal.missinippiair.ca`,
update the Microsoft redirect URI to match, and deploy again. Then reconnect AeroStudies (**AeroStudies training >
Register > Approve in AeroStudies**), because its return address is the public URL. Changing `PB_PUBLIC_URL` before
the domain works breaks the links in PTR's emails and the AeroStudies connection.

## 7. Keep it running and watched (free)

Sevalla extras worth having. None of them costs anything.

1. **Restart if it freezes.** App > **Processes** > web > **Health checks**: a **liveness** check, path `/healthz`,
   port 8080, initial delay 60 seconds. If PTR stops answering, Sevalla restarts it. (A readiness check adds
   nothing here: an app with a disk is down for a moment on every deploy anyway.)
2. **Hibernation off.** App > **Settings** > **Hibernation**: off. PTR's backups, off-site copies and reminder
   emails run inside the app, so they stop while it sleeps.
3. **An alert when it is down.** Sevalla does not email anyone when an app stops. Use an outside uptime service
   (UptimeRobot's free plan is enough) with two checks every 5 minutes, emailing the admins:
   - `<PB_PUBLIC_URL>/healthz`: PTR is answering.
   - `<PB_PUBLIC_URL>/healthz/backup`: answers 503 when backups are late, failed their check, or are not copied
     off-site. It shows only times and short codes, nothing about the data.
4. **A spending alert.** Company > **Usage** > **Add alert**: budget about US$40, at 80% and 100%, to the admins.
5. **Not one person's account.** Company > **Users**: a second **Company owner**, and two-step sign-in for everyone
   on the account. If the only owner is locked out, nobody can deploy, restore or pay.
6. **Your own address**: step 6.
7. **Claude can look, read-only.** Sevalla's Claude connector (docs.sevalla.com, AI agents), signed in with the
   **Company viewer** role, lets Claude read PTR's logs and deploys without changing anything.

Leave these off or unused: **CDN and edge caching** (cached copies sit on Cloudflare outside Canada, and edge
caching can serve one person's page to another), **object storage** (no Canada location), a **managed database**
(PTR uses its own database file), **IP allowlists** (pilots sign in from anywhere), **cron jobs** (PTR schedules its
own work, and cron jobs can't reach the disk) and **more than one instance** (an app with a disk runs one copy).

## Updating

When a change has been checked on the beta: Sevalla > the app > **Deploy** (deploys the latest `main`). The app is
down for about a minute while it restarts.

## Moving to the company server later

Install PTR on the server (INSTALL.md) with the **same master key**, then restore the newest backup from the
SharePoint off-site folder (DISASTER-RECOVERY.md). Then delete the Sevalla app.
