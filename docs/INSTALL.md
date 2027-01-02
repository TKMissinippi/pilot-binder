# Installing PTR (for IT)

PTR installs like any Windows server software: one installer, then a setup page in the browser that walks through the rest and tests each part as it goes. Allow about an hour, most of it in Microsoft 365. Do it on a **staging** server first (see [GO-LIVE.md](GO-LIVE.md)), then repeat for production.

**Nothing is downloaded during install or upgrade.** (Only the optional updater, below, downloads a new version's installer, when an admin asks for it.) The installer holds everything: its own Node.js runtime (checked against nodejs.org's published hashes when the release was built), the WinSW service wrapper (pinned by hash), every library, and the language data for reading text in scans. The automated tests install it on a clean Windows Server with the internet blocked for everything it runs.

To try a test version on your own PC first, without a server, see [TEST-IN-SANDBOX.md](TEST-IN-SANDBOX.md).

## What you need

| Item | Notes |
|---|---|
| Windows Server 2019 or later, 64-bit | 2 vCPU, 4 GB RAM, a 100 GB data disk (D:), patched. Joined to the domain or not. |
| BitLocker on the system, data and backup disks | Personal data lives there. PTR encrypts its database, documents and backups itself; BitLocker covers the rest, and Windows' own key that opens the locked master key. If the server is backed up as a whole image or is a virtual machine, encrypt those images and copies too: they hold both. |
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

The last page shows a **one-time setup code** and opens the setup page. The code works until the setup is finished. If it is lost, Start menu > **PTR** > **PTR setup** makes a new one and opens the page.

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
8. **Outside access and virus scan.** The application proxy values to enter in Entra, filled in (Reference D), with a test of the address; the **signing address** for outside examiners (D2); **how people sign in** (Microsoft accounts only, or Microsoft or a binder password: D3); and Microsoft Defender scanning of uploads, with a test.
9. **Check and finish.** Lists anything missing (red stops Finish, amber is a warning) and can show the exact settings file that will be written. **Finish** writes it and starts PTR with it; the page moves on by itself.

Then sign in as the administrator and open **Server health** (bottom of the menu). It checks every part for real: the service, master key, certificate (what is really served on the port, and its expiry), database, admin account, SharePoint (writes a test file), Microsoft sign-in (asks Entra), email (last test, and a button to send one), backups (last backup, off-site share reachable), virus scanner, the public address, the signing address (reaches the signing door with no Microsoft sign-in in front), disk space, and that no secret sits in plain text. Each line says what to do when it is not green.

Then open **Admin tools, Go-live checklist**: what must be in place before real pilot records go in (two-step sign-in, the off-site copy, the virus scan, the master key copies checked by two people, a restore drill, the outside security test, and the tests on real phones). Items for IT have a ready-made message to copy.

**The training setup is already there.** On its first start a new install takes in `deploy\training-setup.json`, the training setup made on the beta: the licences, certificates and training with who needs each, the essential (CARs) list, validity rules, kinds, tags and positions, the binder layout, check forms with their PDFs, reminders and access levels. No pilots, staff accounts, records or documents come with it. It happens once; after that, your own changes stay. To carry later changes over from the beta, open **Admin tools, Training setup** on the beta, press **Export training setup**, then on this server choose the file under **Import**: it shows what will change before anything is saved, and importing the same file twice changes nothing.

Next for Flight Ops: **Import spreadsheet** (pilots and their dates from the Training Master), then **Users and access**.

### Where the settings live

| File | What |
|---|---|
| `config\pilot-binder.env` | The settings, readable text, nothing secret. Every setting is explained in `deploy\pilot-binder.env.example`. |
| `config\secrets.pbe` | Client secrets, SMTP and .pfx passwords, encrypted with the master key. No page or API ever returns them. |
| `config\master.key` | The master key, locked to this server by Windows once you confirm the copy in the vault. It is not a copy for another machine (OPERATIONS.md, The master key). |
| `config\setup.json` | Where the setup is up to. The setup code is kept only as a hash. |
| `config\tls`, `config\entra`, `config\graph` | Certificates and their private keys. |

To change settings later, run the setup again: Start menu > **PTR setup** (or `.\pb.cmd reconfigure`). Current settings are filled in; secrets are kept unless re-entered. Until Finish is pressed again, people see the setup page instead of the binder, so do it out of hours. If the service cannot start with the settings from a Finish, the setup page opens again showing why, instead of the service failing in a loop.

## Upgrading

Run the newer `PilotBinder-Setup-<version>.exe` on the server (check its hash first, and read the release notes). It:

1. takes a backup and test-restores it, and stops without changing anything if that fails;
2. stops the service, keeps the current program as `app.previous`, puts the new one in place;
3. starts it (it updates the database itself) and checks it answers;
4. **if the new version does not start, puts the previous version and that backup back by itself**, starts it again, and says so.

Settings, data and the service account are untouched. The installer log is `D:\PilotBinder\install.log`.

**Rolling back by hand** (for a problem found later): run the previous version's installer, then restore the backup the upgrade took (`.\pb.cmd restore --list`, then `.\pb.cmd restore --stamp <stamp> --yes`, with the service stopped). Work done since that backup is lost, so prefer a fix.

New versions appear on the repository's **Releases** page, with what changed. Merging code does not make a release; a release is made when a version is tagged (`v1.4.0`), and its installer is published only after it has passed the full install, upgrade, rollback and uninstall test on a clean, offline Windows Server. Watch the repository's releases (GitHub: Watch > Custom > Releases) to be emailed when one is out.

## Updates from the app (the updater)

So that nobody has to sign in to the server for each new version, the installer also sets up the **updater**: a scheduled task, "Pilot Binder updater", that runs as SYSTEM every 5 minutes. Admins then see new versions under **Admin tools > Updates**, with what changed, and press **Install now** or **Install tonight** (between 2 and 3 AM, server time). The updater downloads that version's installer, checks its SHA-256 and runs it silently, which does exactly what is described under Upgrading: a backup first, and the previous version and that backup put back by themselves if the new one does not start. The result shows on the Updates page and in the audit log.

The app cannot install anything itself: it runs as an account that may not change the program, and it can only ask. The updater looks the version up again at the source, installs only a published release newer than the one installed, only if its SHA-256 matches, and from GitHub only if it is signed by the publisher IT pinned (below). Test versions (pre-releases) are never offered.

**What IT does once** (PowerShell as administrator, in `D:\PilotBinder\app\deploy\windows`):

- Allow the server outbound HTTPS to `api.github.com`, `objects.githubusercontent.com` and `release-assets.githubusercontent.com`. Through a proxy: `.\pb.cmd update-source --proxy http://proxy:8080`.
- If the repository is **private**: create a GitHub fine-grained personal access token with access to that one repository and only **Contents: Read-only** (it can download releases and nothing else), then run `.\pb.cmd update-key` and paste it. It is kept encrypted for this machine in `D:\PilotBinder\updater`, which only administrators and SYSTEM can open. Give it an expiry and put the renewal date in the IT calendar; when it expires, the Updates page says so.
- **Installing from the app needs signed releases** (IT security review, December 2026). A version found on GitHub is only installed if its installer is signed by the code-signing certificate IT pinned on this server: `.\pb.cmd update-source --publisher <certificate thumbprint>`. The certificate's key must not be kept in GitHub, so that a compromised GitHub account or a bad merge cannot produce an installer this server will run. Until a publisher is pinned, the Updates page shows new versions and what changed, but says that IT installs them: by hand (Upgrading, above), or by copying each version IT has reviewed into a release folder (below). No setting turns this off.
- Optional: `.\pb.cmd update-source --require-signed` to refuse unsigned installers from the release folder too.

**Signing a release.** GitHub never signs: a key kept there would sign whatever a stolen GitHub account builds. Whoever reviewed the release (IT) signs it on their own machine, with the certificate's key on its hardware token or in the signing service: `signtool sign /sha1 <thumbprint> /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 PilotBinder-Setup-<version>.exe`. Signing changes the file, so write its new SHA-256 into the `.sha256` file, then replace both files on the release (or copy both into the release folder).

**No internet on the server, or IT wants to review each release by hand?** Point the updater at a folder instead: `.\pb.cmd update-source --folder D:\PilotBinderReleases`, and copy each new `PilotBinder-Setup-<version>.exe` and its `.sha256` there once IT has checked it. Admins then install from the app as above, and only what IT put in the folder can be installed.

**From PowerShell instead:** `.\pb.cmd update` shows the newest version and what changed; `.\pb.cmd update --now` installs it. The updater writes to `D:\PilotBinder\install.log` like the installer.

To turn the updater off, disable the "Pilot Binder updater" task in Task Scheduler; updates are then installed by running the installer, as above.

## Uninstalling

Settings > Apps > **PTR** > Uninstall. It stops and removes the service, the firewall rule and the program. It asks whether to delete the settings, master key, data and local backups too: **No** is the default, because they are the company's records, and installing again in the same folder picks them up as they were.

## Scripted install

```powershell
# Silent install or upgrade; the setup code is written to a file only administrators can read
.\PilotBinder-Setup-<version>.exe /VERYSILENT /SUPPRESSMSGBOXES /DIR=D:\PilotBinder /PORT=8443 /CODEFILE=C:\Secure\pb-code.txt /LOG=C:\Temp\pb-install.log
# Exit code: 0 done, 1 failed (nothing changed, see install.log), 2 upgrade failed and was rolled back
# Silent uninstall, keeping data (add /DELETEDATA to remove settings, data and local backups too)
D:\PilotBinder\unins000.exe /VERYSILENT
```

The release zip (`pilot-binder-<version>-win-x64.zip`) does the same from an unpacked folder: `.\deploy\windows\install.cmd -Root D:\PilotBinder`.

An install made this way has no entry in Settings > Apps. To remove it, run `<install folder>\app\deploy\windows\uninstall.cmd` as administrator: it stops and removes the service, the program and the firewall rule, and keeps the settings, master key, data and backups (reinstalling in the same folder picks them up). Add `-DeleteData` to remove those too.

Use the `.cmd` files (`install.cmd`, `pb.cmd`), not the `.ps1` files behind them: Windows 11 blocks `.ps1` scripts by default ("running scripts is disabled on this system"), and the `.cmd` files run them for that one command without changing the computer's setting. In PowerShell the same thing by hand is `powershell -ExecutionPolicy Bypass -File .\pb.ps1 backup`.

## Admin commands on the server

In PowerShell or a Command Prompt opened as administrator, in `<install folder>\app\deploy\windows` (`C:\PilotBinder\…` or `D:\PilotBinder\…`): `.\pb.cmd update [--now]`, `update-key`, `update-source`, `backup`, `verify-backup`, `restore --list`, `check-storage --write-test`, `create-admin --email … --name …`, `setup-code`, `reconfigure`, `aerostudies-key` (stores the AeroStudies API Access ID, typing hidden). See [OPERATIONS.md](OPERATIONS.md).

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

Who needs to reach the binder from outside, and how:

| Who | Company Microsoft account? | How they get in |
|---|---|---|
| Pilots and staff | Yes | The main address (D1): Microsoft sign-in first, then the binder. With "Microsoft accounts only" (D3) that is one sign-in. |
| A Transport Canada inspector, or a pilot without a company account | No | Invite them as a **guest** in Entra (D4). They then pass the same Microsoft sign-in with a code emailed to their own address. |
| An outside examiner signing one check form | No | They don't need to: they sign in person on a staff tablet, or on paper or a PDF that the training captain files. (Emailed signing links are off: D2.) |

#### D1. The main address

1. In the Entra admin centre, under Global Secure Access (Application proxy), download the private network connector and install it on a server **inside** the network that can reach `https://<server>:8443` (it can be this server). It only makes outbound connections; no inbound firewall rule is needed.
2. Add an on-premises application:
   - Internal URL: `https://<server name>:8443/`
   - External URL: `https://pilotbinder.example.ca/` (custom domain with the TLS certificate), or the `msappproxy.net` address it offers.
   - Pre-authentication: **Microsoft Entra ID**.
   - Translate URLs in headers: on. Backend TLS certificate validation: on (the server's certificate must be trusted by the connector machine).
3. Assign the Flight Ops groups to the application, and apply the company's conditional access (MFA, compliant or approved device).
4. The external URL is the address entered in the setup wizard's first step (`PB_PUBLIC_URL`).

If the company prefers its VPN instead, skip this step and publish `https://pilotbinder.example.ca` on the internal DNS only. Inspectors and outside examiners then cannot reach it from outside: they use it in the office, or the examiner signs in person on a staff tablet.

#### D2. The signing address for outside examiners (off)

**Leave this out.** An emailed signing link needs an address anyone on the internet can reach, which the IT security review (December 2026) rules out: PTR is reached only through the application proxy or the VPN. With no signing address, PTR offers no emailed link, the server refuses to send one, and any link sent earlier no longer opens. Outside examiners sign in person, on the tablet of the staff member who signed the step before, or mark the form on paper or as a PDF, which the training captain adds to the record (Binder, **Add record**).

If IT later agrees to a public signing address, the steps below bring the links back. Nothing else has to be changed or installed.

The main address asks for a company Microsoft account, which an outside examiner (another company's check pilot, a Transport Canada examiner) does not have, so the emailed signing link would stop there. The signing address is a **second door**: a separate port on the same server that answers only the signing page, its files and the four calls it makes. Sign-in, the binders, the API and everything else answer "not found" there, before any other code runs, and no session cookie is read. The examiner proves who they are with the one-time link and a six-digit code emailed to them (7 days, used once, 5 tries per code).

1. In the setup wizard, Outside access step: fill in the signing address (for example `https://sign.example.ca`) and its port (the main port plus one, 8444, by default). The wizard writes `PB_SIGN_URL` and `PB_SIGN_PORT`, and invitation emails then use that address.
2. In Entra, add a **second** on-premises application, *Pilot Binder signing*:
   - Internal URL: `https://<server name>:8444/`
   - External URL: `https://sign.example.ca/` (custom domain with the TLS certificate, or the `msappproxy.net` address)
   - Pre-authentication: **Passthrough**.
   - Users and groups: none needed.
3. If the connector is on another server, open the port: `New-NetFirewallRule -Name PilotBinder-Signing -DisplayName "Pilot Binder signing (8444)" -Direction Inbound -Protocol TCP -LocalPort 8444 -Action Allow -Profile Domain`.
4. Server health, **Signing links for outside examiners**, must be green: it opens the address and checks it reaches the signing door with no Microsoft sign-in in front. From a phone on mobile data, `https://sign.example.ca/healthz` shows `{"ok":true,"door":"sign"}` and `https://sign.example.ca/` shows "This address is only for signing links".

When it is set up, the signing address is in the penetration test's scope ([PENTEST-SCOPE.md](PENTEST-SCOPE.md)).

#### D3. How people sign in

When the Microsoft sign-in app is set up (setup step 5), the Outside access step asks:

- **Company Microsoft account only** (`PB_AUTH_MODES=entra`), recommended when every pilot and staff member has a company account or a guest account (D4). Behind the application proxy, people sign in to Microsoft once and go straight into the binder; Microsoft's own two-step sign-in applies. There are no binder passwords, so no "forgot password" or reset links: welcome emails say to open the binder and sign in with Microsoft. Admins keep one **emergency sign-in** for when Microsoft is down (the link under the Microsoft button, or `/signin?admin`): their binder password plus their authenticator code, admins only, and every use alerts the other admins. Keep that password in the company vault.
- **Microsoft account, or an email and binder password** (`PB_AUTH_MODES=entra,local`), for when some people have no Microsoft account and are not guests. People with a password sign in to Microsoft (the proxy) and then to the binder.

The administrator from setup step 2 must sign in with the Microsoft account for the same email when Microsoft only is chosen; check it exists before Finish.

#### D4. Guests: inspectors and pilots without a company account

Microsoft's guest accounts (Entra B2B) let someone use their own email to pass the company sign-in, with a code Microsoft emails them. Application proxy supports guests ([Microsoft: B2B users and on-premises apps](https://learn.microsoft.com/entra/external-id/hybrid-cloud-to-on-premises)). Guests are billed as External ID monthly active users, with the first 50,000 a month free ([pricing](https://learn.microsoft.com/entra/external-id/external-identities-pricing)); the tenant may need linking to an Azure subscription for that.

1. Entra admin centre, Users, **New user, Invite external user**: their email, display name, and a message such as "Transport Canada inspection, access to PTR until 31 January".
2. Add them to the group assigned to the main-address application (D1 step 3). Conditional Access applies to guests too.
3. In the binder, Users and access: add them with the **same email**. An inspector is an **Auditor** with an end date (read-only, until that date); a pilot without a company account is onboarded in the Library as usual.
4. They open the binder's address, choose their email at Microsoft, enter the code Microsoft emails them, and land in the binder. With Microsoft accounts only (D3) that is the only sign-in; otherwise they also set the binder password from the welcome email.
5. After the inspection, the auditor access ends by itself on its end date; remove the guest in Entra too.

### E. Checks by hand

| Check | How |
|---|---|
| HTTPS only | `http://` on port 8443 refuses; the browser shows the company certificate. |
| Sign-in with Microsoft | From outside, go to the external URL, sign in, land on the dashboard. |
| Signing address (only if set up, D2) | From a phone on mobile data, `https://sign.example.ca/healthz` shows `{"ok":true,"door":"sign"}` and `https://sign.example.ca/` shows "This address is only for signing links". |
| Guest sign-in | A test guest (D4) added as an auditor signs in from a phone on mobile data with Microsoft's emailed code. |
| Two-step for local accounts | A local staff account is asked for an authenticator code. |
| Upload reaches SharePoint | Add a record with a PDF on a test pilot; it shows in the site under `Pilot Binders\<Pilot>\<NN Section>` within 5 minutes. |
| Pilots don't see documents | Sign in as a pilot on a phone: dates only. |
| Audit chain | Admin settings, Audit log, "Check the chain" says all entries check out. |
| Backup and restore test | `.\pb.cmd backup` then `.\pb.cmd verify-backup` both report OK. |
| Off-site copy | `.\pb.cmd offsite --full` reports GOOD; `/healthz/backup` answers 200. |
| Email | Reminders, "Who hears what": then wait for the morning run, or invite a test user. |

## Linux

The setup page and Server health work the same on Linux. `deploy/docker/` has a Dockerfile and a compose file: it runs as an unprivileged user with a read-only filesystem, with `config`, `data` and `backups` as volumes. For the guided setup, start it once with `node server/dist/scripts/setup-init.js --config /config` and `PB_CONFIG_DIR=/config` (the config volume must then be writable by the app until setup is finished). A packaged Linux installer is not built yet.
