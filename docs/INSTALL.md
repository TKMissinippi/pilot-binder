# Installing Pilot Binder (for IT)

Pilot Binder installs like any Windows server software: one installer, then a setup page in the browser that walks through the rest and tests each part as it goes. Allow about an hour, most of it in Microsoft 365. Do it on a **staging** server first (see [GO-LIVE.md](GO-LIVE.md)), then repeat for production.

**Nothing is downloaded during install or upgrade.** The installer holds everything: its own Node.js runtime (checked against nodejs.org's published hashes when the release was built), the WinSW service wrapper (pinned by hash), every library, and the language data for reading text in scans. The automated tests install it on a clean Windows Server with the internet blocked for everything it runs.

To try a test version on your own PC first, without a server, see [TEST-IN-SANDBOX.md](TEST-IN-SANDBOX.md).

## What you need

| Item | Notes |
|---|---|
| Windows Server 2019 or later, 64-bit | 2 vCPU, 4 GB RAM, a 100 GB data disk (D:), patched. Joined to the domain or not. |
| BitLocker on the data and backup disks | Personal data lives there. |
| A second disk, and a share on another machine, for backups | The setup tests both. |
| Microsoft Entra ID P1 or P2 | For application proxy (outside access). |
| A **Global Administrator** (or Privileged Role Administrator) for 10 minutes | To approve the app permissions in Microsoft 365. Microsoft does not let any software skip this. |
| A **SharePoint Administrator** who is a member of the binder site | Often the same person. To give the app access to that one site. |
| An **Exchange administrator** | To run four PowerShell lines that limit email to one mailbox. |
| The company's TLS certificate for the address people will use | As a .pfx with its password (or PEM files). The setup can start with a temporary one. |
| A SharePoint site and document library for the binders | For example `https://<tenant>.sharepoint.com/sites/FlightOps`. |
| A mailbox to send from, for example a shared mailbox `pilotbinder@company.ca` | No licence and no password needed. |
| `PilotBinder-Setup-<version>.exe` and its `.sha256` | From the repository's Releases page. |

## 1. Check the installer

```powershell
Get-FileHash .\PilotBinder-Setup-<version>.exe -Algorithm SHA256
Get-Content .\PilotBinder-Setup-<version>.exe.sha256
```

The two hashes must match. If they don't, stop and download it again. Until the company has a code-signing certificate, Windows says "unknown publisher" when it starts: that is expected, and is why the hash check matters.

## 2. Run the installer

Run it on the server as an administrator. It asks for two things:

- **Folder**: `D:\PilotBinder` by default (the system drive if there is no D:). It holds `app` (the program), `config` (settings and the master key), `data` (database, documents, logs) and `backups`.
- **Port**: 8443 unless something else uses it.

It then checks the server (Windows version, 64-bit, disk space, port free), and:

- creates the **PilotBinder** service, automatic (delayed) start, restarting by itself if it stops. It runs as its own virtual account, **`NT SERVICE\PilotBinder`**: Windows manages it, there is no password to store or rotate, and it has no rights beyond the folders below. On the network it acts as the computer account (`DOMAIN\SERVER$`), which matters for the backup share.
- locks the folders: `config`, `data` and `backups` to Administrators, SYSTEM and the service; `app` read-and-run only for the service, so a compromised service cannot change the program.
- makes the **master key** (`config\master.key`), a temporary HTTPS certificate for this server's name, and a starting configuration.
- opens the port in Windows Firewall for the domain and private networks only.
- starts the service and checks that it answers.

The last page shows a **one-time setup code** and opens the setup page. The code works until the setup is finished. If it is lost, Start menu > **Pilot Binder** > **Pilot Binder setup** makes a new one and opens the page.

## 3. The setup page

Open `https://<server>:8443/setup` (from the server or any computer that can reach it) and type the code. The browser warns about the temporary certificate: that is expected until step 4 of the setup. Each step is saved as soon as it is done, so the page can be closed and opened again. Each test runs on the server, as the service, so a green tick means the service itself can do it.

1. **Company and address.** Company name, time zone, logo (replaces the built-in one), and the address people will use (for example the application proxy address). The certificate and Microsoft sign-in are checked against this address.
2. **First administrator.** Usually the Flight Ops person who runs the binder, not IT. They set up an authenticator app at their first sign-in.
3. **Master key.** Download it once, put it in the company password vault (an entry two people can open) and a sealed copy offline. This is the only time it can be downloaded from the web. **Without it the data and every backup are unreadable.**
4. **HTTPS certificate.** Upload the company's .pfx (with its password) or PEM files. The setup checks the key matches and the certificate covers the address. Or keep a temporary self-signed one for now.
5. **Microsoft 365.** Choose **Set it up for me**:
   - A Global Administrator signs in with a code at `microsoft.com/devicelogin` (on any computer) and approves the permissions, ticking *Consent on behalf of your organization*. The sign-in uses Microsoft's own "Microsoft Graph Command Line Tools" app, lasts only for the setup and is never saved. If the company has blocked that app or device-code sign-in, use **Enter the details myself** (below).
   - **Create the app registrations** makes *Pilot Binder sign-in (<address>)* and *Pilot Binder storage (<address>)* exactly as described in [Reference A and B](#reference-doing-the-microsoft-365-part-by-hand), each with a certificate made on the server (the private key never leaves it; there is no client secret to expire), and grants admin consent. Running it again reuses them.
   - **Choose the site and library.** Search for the site, pick the library, and the setup gives the storage app write access to **that one site only** (Sites.Selected) and writes a test file. This needs the person signed in to be a SharePoint Administrator *and a member of the site*; if not, the page shows the one PnP PowerShell line a SharePoint admin can run instead.
   - **Enter the details myself**: create the two apps by hand (Reference A and B), paste the tenant and client IDs, and either upload the certificate the page offers (.cer) or paste a client secret. The page checks them with Microsoft. Client secrets are stored encrypted and never shown again.
6. **Email.** Type the mailbox to send from. Because Microsoft only allows "send as this one mailbox" from Exchange Online PowerShell, the page shows the commands filled in with the app's IDs and the mailbox (Reference C explains them). After the Exchange admin runs them, **Send a test email** confirms it; it can take up to two hours to apply. SMTP is there for an on-site relay instead.
7. **Backups.** The backup folder on another disk, and an off-site share (for example `\\nas01\PilotBinderBackups`). Give the computer account (`DOMAIN\SERVER$`) write access on the share; with *append-only*, give it write but not delete, so ransomware on the server cannot wipe the backups. Each has a **Test** button. With SharePoint connected, a SharePoint folder can hold a second copy too.
8. **Outside access and virus scan.** The application proxy values to enter in Entra, filled in (Reference D), with a test of the address; and Microsoft Defender scanning of uploads, with a test.
9. **Check and finish.** Lists anything missing (red stops Finish, amber is a warning) and can show the exact settings file that will be written. **Finish** writes it and starts Pilot Binder with it; the page moves on by itself.

Then sign in as the administrator and open **Server health** (bottom of the menu). It checks every part for real: the service, master key, certificate (what is really served on the port, and its expiry), database, admin account, SharePoint (writes a test file), Microsoft sign-in (asks Entra), email (last test, and a button to send one), backups (last backup, off-site share reachable), virus scanner, the public address, disk space, and that no secret sits in plain text. Each line says what to do when it is not green.

Next for Flight Ops: **Import spreadsheet** (the Training Master), then **Users and access**.

### Where the settings live

| File | What |
|---|---|
| `config\pilot-binder.env` | The settings, readable text, nothing secret. Every setting is explained in `deploy\pilot-binder.env.example`. |
| `config\secrets.pbe` | Client secrets, SMTP and .pfx passwords, encrypted with the master key. No page or API ever returns them. |
| `config\master.key` | The master key. |
| `config\setup.json` | Where the setup is up to. The setup code is kept only as a hash. |
| `config\tls`, `config\entra`, `config\graph` | Certificates and their private keys. |

To change settings later, run the setup again: Start menu > **Pilot Binder setup** (or `.\pb.ps1 reconfigure`). Current settings are filled in; secrets are kept unless re-entered. Until Finish is pressed again, people see the setup page instead of the binder, so do it out of hours. If the service cannot start with the settings from a Finish, the setup page opens again showing why, instead of the service failing in a loop.

## Upgrading

Run the newer `PilotBinder-Setup-<version>.exe` on the server (check its hash first, and read the release notes). It:

1. takes a backup and test-restores it, and stops without changing anything if that fails;
2. stops the service, keeps the current program as `app.previous`, puts the new one in place;
3. starts it (it updates the database itself) and checks it answers;
4. **if the new version does not start, puts the previous version and that backup back by itself**, starts it again, and says so.

Settings, data and the service account are untouched. The installer log is `D:\PilotBinder\install.log`.

**Rolling back by hand** (for a problem found later): run the previous version's installer, then restore the backup the upgrade took (`.\pb.ps1 restore --list`, then `.\pb.ps1 restore --stamp <stamp> --yes`, with the service stopped). Work done since that backup is lost, so prefer a fix.

New versions appear on the repository's **Releases** page, with what changed. Merging code does not make a release; a release is made when a version is tagged (`v1.4.0`), and its installer is published only after it has passed the full install, upgrade, rollback and uninstall test on a clean, offline Windows Server. Watch the repository's releases (GitHub: Watch > Custom > Releases) to be emailed when one is out.

## Uninstalling

Settings > Apps > **Pilot Binder** > Uninstall. It stops and removes the service, the firewall rule and the program. It asks whether to delete the settings, master key, data and local backups too: **No** is the default, because they are the company's records, and installing again in the same folder picks them up as they were.

## Scripted install

```powershell
# Silent install or upgrade; the setup code is written to a file only administrators can read
.\PilotBinder-Setup-<version>.exe /VERYSILENT /SUPPRESSMSGBOXES /DIR=D:\PilotBinder /PORT=8443 /CODEFILE=C:\Secure\pb-code.txt /LOG=C:\Temp\pb-install.log
# Exit code: 0 done, 1 failed (nothing changed, see install.log), 2 upgrade failed and was rolled back
# Silent uninstall, keeping data (add /DELETEDATA to remove settings, data and local backups too)
D:\PilotBinder\unins000.exe /VERYSILENT
```

The release zip (`pilot-binder-<version>-win-x64.zip`) does the same from an unpacked folder: `.\deploy\windows\install.ps1 -Root D:\PilotBinder`.

## Admin commands on the server

In PowerShell as administrator, in `D:\PilotBinder\app\deploy\windows`: `.\pb.ps1 backup`, `verify-backup`, `restore --list`, `check-storage --write-test`, `create-admin --email … --name …`, `setup-code`, `reconfigure`. See [OPERATIONS.md](OPERATIONS.md).

## Reference: doing the Microsoft 365 part by hand

The setup page does A and B for you (automatic option), and shows C and D filled in. This is what they are, for the manual option and for the security review.

### A. App registration for sign-in (Microsoft accounts)

In the Entra admin centre, under App registrations, choose New registration:

- Name: `Pilot Binder sign-in`. Supported accounts: this organisation only.
- Redirect URI (Web): `https://pilotbinder.example.ca/api/auth/entra/callback`.
- Certificates & secrets: upload a certificate (preferred) or create a client secret. For a certificate, keep the private key as a PEM file for the server and note the thumbprint (SHA-1, hex).
- API permissions: Microsoft Graph delegated `openid`, `profile`, `email` (granted by default). Grant admin consent.
- Optional: in Enterprise applications, set "Assignment required" and assign the Flight Ops groups, so only those people can sign in.

Note the **tenant ID** and **client ID**.

### B. App registration for SharePoint storage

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

### C. Email through Microsoft Graph (one mailbox only)

Reminders and invites are sent as one mailbox through Graph `sendMail`, using the storage app registration (B). There is no SMTP password to keep, and SMTP AUTH can stay off for the tenant.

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

### D. Outside access: Entra application proxy

1. In the Entra admin centre, under Global Secure Access (Application proxy), download the private network connector and install it on a server **inside** the network that can reach `https://<server>:8443` (it can be this server). It only makes outbound connections; no inbound firewall rule is needed.
2. Add an on-premises application:
   - Internal URL: `https://<server name>:8443/`
   - External URL: `https://pilotbinder.example.ca/` (custom domain with the TLS certificate), or the `msappproxy.net` address it offers.
   - Pre-authentication: **Microsoft Entra ID**.
   - Translate URLs in headers: on. Backend TLS certificate validation: on (the server's certificate must be trusted by the connector machine).
3. Assign the Flight Ops groups to the application, and apply the company's conditional access (MFA, compliant or approved device).
4. The external URL is the address entered in the setup wizard's first step (`PB_PUBLIC_URL`).

If the company prefers its VPN instead, skip this step and publish `https://pilotbinder.example.ca` on the internal DNS only.

### E. Checks by hand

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

## Linux

The setup page and Server health work the same on Linux. `deploy/docker/` has a Dockerfile and a compose file: it runs as an unprivileged user with a read-only filesystem, with `config`, `data` and `backups` as volumes. For the guided setup, start it once with `node server/dist/scripts/setup-init.js --config /config` and `PB_CONFIG_DIR=/config` (the config volume must then be writable by the app until setup is finished). A packaged Linux installer is not built yet.
