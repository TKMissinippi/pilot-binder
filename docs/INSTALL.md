# Installing Pilot Binder (runbook for the security team)

This runbook takes a clean Windows server to a working Pilot Binder that stores documents in SharePoint, signs people in with their Microsoft work accounts, and is reachable from outside through Entra application proxy. Allow half a day. Do it on a **staging** server first (see [GO-LIVE.md](GO-LIVE.md)), then repeat for production.

Placeholders: `D:\PilotBinder` is the install root, `E:\PilotBinderBackups` the backup location, `pilotbinder.example.ca` the address people will use. Change them to suit.

## 0. What you need

| Item | Notes |
|---|---|
| Windows Server 2019 or later | 2 vCPU, 4 GB RAM, 100 GB data disk, joined to the domain or not, patched. |
| A second disk or a file share for backups | Not on the same disk as the data. |
| BitLocker on the data and backup disks | Personal data lives there. |
| A TLS certificate for `pilotbinder.example.ca` | From the company CA or a public CA, as PEM files (certificate + private key). Not needed if a reverse proxy on the same machine terminates HTTPS. |
| Microsoft Entra ID P1 or P2 | Needed for application proxy (step 7). |
| Someone with Global Administrator or Privileged Role Administrator | To consent to the two app registrations in step 3 and 4. |
| A SharePoint site for the binders | For example `https://<tenant>.sharepoint.com/sites/FlightOps`, with a document library such as "Pilot Binders". |
| A mailbox for reminders, for example a shared mailbox `pilotbinder@example.ca` | The app sends as it through Microsoft Graph (step 4b), so it needs no password. An Exchange administrator scopes the permission to this one mailbox. SMTP still works if you prefer it. |
| The release zip and its `.sha256` | From the GitHub release page of the repository. |

## 1. Check the release

```powershell
Get-FileHash .\pilot-binder-<version>-win-x64.zip -Algorithm SHA256
Get-Content .\pilot-binder-<version>-win-x64.zip.sha256
```

The two hashes must match. If they don't, stop and get the release again. The zip contains its own Node.js runtime (checked against nodejs.org's published hashes when it was built) and the WinSW service wrapper (pinned by hash). Nothing is downloaded on the server.

## 2. Service account and folders

1. Create a local account `svc-pilotbinder` (or a group managed service account), with no interactive sign-in and a long random password stored in the vault.
2. Give it **Log on as a service** (Local Security Policy, User Rights Assignment) and nothing else.
3. Unzip the release to a temporary folder, for example `C:\Temp\pilot-binder-<version>-win-x64`.

## 3. App registration for sign-in (Microsoft accounts)

In the Entra admin centre, under App registrations, choose New registration:

- Name: `Pilot Binder sign-in`. Supported accounts: this organisation only.
- Redirect URI (Web): `https://pilotbinder.example.ca/api/auth/entra/callback`.
- Certificates & secrets: upload a certificate (preferred) or create a client secret. For a certificate, keep the private key as a PEM file for the server and note the thumbprint (SHA-1, hex).
- API permissions: Microsoft Graph delegated `openid`, `profile`, `email` (granted by default). Grant admin consent.
- Optional: in Enterprise applications, set "Assignment required" and assign the Flight Ops groups, so only those people can sign in.

Note the **tenant ID** and **client ID**.

## 4. App registration for SharePoint storage

A second registration, so storage can never be used for sign-in and the other way round:

- Name: `Pilot Binder storage`. Single tenant. No redirect URI.
- Certificates & secrets: a certificate (preferred) or a client secret, as above.
- API permissions: Microsoft Graph **application** permission **Sites.Selected**. Grant admin consent. On its own this gives access to **no** site.
- Grant this app write access to the one binder site. Someone with `Sites.FullControl.All` (for example a SharePoint administrator, using Graph Explorer or PnP PowerShell) runs:

```http
POST https://graph.microsoft.com/v1.0/sites/{site-id}/permissions
Content-Type: application/json

{ "roles": ["write"],
  "grantedToIdentities": [{ "application": { "id": "<storage client ID>", "displayName": "Pilot Binder storage" } }] }
```

  or, with PnP PowerShell: `Grant-PnPAzureADAppSitePermission -AppId <storage client ID> -DisplayName "Pilot Binder storage" -Site <site URL> -Permissions Write`.

The app then sees that one site and nothing else in SharePoint.

## 4b. Email through Microsoft Graph

Reminders and invites are sent as one mailbox through Graph `sendMail`, using the storage app registration from step 4. There is no SMTP password to keep, and SMTP AUTH can stay off for the tenant.

Do **not** add `Mail.Send` under API permissions in Entra: granted there, it lets the app send as *any* mailbox. Instead, an Exchange administrator (Organization Management in Exchange, Exchange Administrator in Entra) gives it to the app for the one mailbox with RBAC for Applications, in Exchange Online PowerShell:

```powershell
# IDs from Enterprise applications > Pilot Binder storage (not from App registrations, which shows a different object ID)
New-ServicePrincipal -AppId <storage client ID> -ObjectId <enterprise app object ID> -DisplayName "Pilot Binder storage"
New-ManagementScope -Name "Pilot Binder mailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'pilotbinder@example.ca'"
New-ManagementRoleAssignment -App <storage client ID> -Role "Application Mail.Send" -CustomResourceScope "Pilot Binder mailbox"

# Check: InScope should be True for the binder mailbox and False for anyone else's
Test-ServicePrincipalAuthorization -Identity "Pilot Binder storage" -Resource pilotbinder@example.ca | Format-Table
Test-ServicePrincipalAuthorization -Identity "Pilot Binder storage" -Resource someone.else@example.ca | Format-Table
```

The assignment can take up to two hours to apply. Then set `PB_MAIL_FROM_GRAPH=pilotbinder@example.ca` and leave the `PB_SMTP_*` lines out. If Graph refuses, the error in Reminders says why (403: the permission above is missing; 404: the address is not a mailbox), and failed emails are retried hourly. See Microsoft's [RBAC for Applications in Exchange Online](https://learn.microsoft.com/exchange/permissions-exo/application-rbac).

## 5. Install and configure

In an elevated PowerShell:

```powershell
cd C:\Temp\pilot-binder-<version>-win-x64
.\deploy\windows\install.ps1 -Root D:\PilotBinder -FirstInstall
```

This copies the app to `D:\PilotBinder\app`, locks `config` and `data` to Administrators and the service account, creates `config\master.key`, and copies `config\pilot-binder.env` from the example.

1. **Put a copy of `D:\PilotBinder\config\master.key` in the company password vault now.** Without it, the data and every backup are unreadable.
2. Put the TLS certificate and key in `D:\PilotBinder\config\tls\`, and the two app registrations' private keys in `config\entra\` and `config\graph\`.
3. Fill in `config\pilot-binder.env`. Every setting is explained in the file. At least: `PB_PUBLIC_URL`, `PB_DATA_DIR`, `PB_BACKUP_DIR`, `PB_MASTER_KEY_FILE`, the TLS paths, the `PB_ENTRA_*` lines from step 3, the `PB_GRAPH_*` lines from step 4, and `PB_MAIL_FROM_GRAPH` from step 4b.
4. Find the SharePoint IDs and test the connection:

```powershell
cd D:\PilotBinder\app\deploy\windows
.\pb.ps1 find-sharepoint --site "https://<tenant>.sharepoint.com/sites/FlightOps"
# copy PB_SHAREPOINT_SITE_ID and PB_SHAREPOINT_DRIVE_ID into pilot-binder.env, then:
.\pb.ps1 check-storage --write-test
```

`check-storage` must print two `OK` lines. A 403 means step 4's site grant is missing.

## 6. Start the service and make the first admin

```powershell
C:\Temp\pilot-binder-<version>-win-x64\deploy\windows\install.ps1 -Root D:\PilotBinder
```

It installs the `PilotBinder` service (automatic, delayed start, restarts on failure), asks for the service account's password, starts it and checks `https://localhost:8443/healthz`. Logs are in `D:\PilotBinder\data\logs`.

```powershell
D:\PilotBinder\app\deploy\windows\pb.ps1 create-admin --email flightops.admin@example.ca --name "Flight Ops Admin"
```

It prints a one-time link to set a password; or the admin signs in with Microsoft if that address matches their work account. Then in the app: **Admin settings** and check two-step sign-in is on for staff, and **Import spreadsheet** to load the Training Master.

## 7. Outside access: Entra application proxy

1. In the Entra admin centre, under Global Secure Access (Application proxy), download the private network connector and install it on a server **inside** the network that can reach `https://<server>:8443` (it can be this server). It only makes outbound connections; no inbound firewall rule is needed.
2. Add an on-premises application:
   - Internal URL: `https://<server name>:8443/`
   - External URL: `https://pilotbinder.example.ca/` (custom domain with the TLS certificate), or the `msappproxy.net` address it offers.
   - Pre-authentication: **Microsoft Entra ID**.
   - Translate URLs in headers: on. Backend TLS certificate validation: on (the server's certificate must be trusted by the connector machine).
3. Assign the Flight Ops groups to the application, and apply the company's conditional access (MFA, compliant or approved device).
4. Set `PB_PUBLIC_URL` to the external URL and restart the service.

If the company prefers its VPN instead, skip this step and publish `https://pilotbinder.example.ca` on the internal DNS only.

## 8. Check it works

| Check | How |
|---|---|
| HTTPS only | `http://` on port 8443 refuses; the browser shows the company certificate. |
| Sign-in with Microsoft | From outside, go to the external URL, sign in, land on the dashboard. |
| Two-step for local accounts | A local staff account is asked for an authenticator code. |
| Upload reaches SharePoint | Add a record with a PDF on a test pilot; it shows in the site under `Pilot Binders\<Pilot>\<NN Section>` within 5 minutes. |
| Pilots don't see documents | Sign in as a pilot on a phone: dates only. |
| Audit chain | Admin settings, Audit log, "Check the chain" says all entries check out. |
| Backup and restore test | `.\pb.ps1 backup` then `.\pb.ps1 verify-backup` both report OK. |
| Off-site copy | `.\pb.ps1 offsite --full` reports GOOD; `/healthz/backup` answers 200. |
| Email | Reminders, "What would go out": then wait for the morning run, or invite a test user. |

## Upgrading

1. Check the new zip's hash (step 1) and read CHANGELOG.md.
2. `.\pb.ps1 backup` (a backup before every upgrade).
3. Run `deploy\windows\install.ps1 -Root D:\PilotBinder` from the new unpacked release. It stops the service, keeps the previous version as `app.previous`, installs and starts the new one. Database changes are applied automatically at start.

**Rollback:** stop the service, rename `app` to `app.failed` and `app.previous` to `app`, then restore the backup taken in step 2 if the new version changed the database (`.\pb.ps1 restore --stamp <stamp> --yes`), and start the service.

## Docker instead of Windows

`deploy/docker/` has a Dockerfile and a compose file for a Linux host: it runs as an unprivileged user with a read-only filesystem, with `config` mounted read-only and `data` and `backups` as volumes. The same `pilot-binder.env` applies, with Linux paths (`/config/master.key`, `/data`, `/backups`).
