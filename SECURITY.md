# Security

This is the security write-up for PTR: what it protects, how, and what the company still has to do. The install steps are in [docs/INSTALL.md](docs/INSTALL.md). The independent security review (findings, fixes, the full IT checklist, privacy and the penetration test) is in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md), and what to do if something goes wrong is in [docs/INCIDENT-RESPONSE.md](docs/INCIDENT-RESPONSE.md).

## What it holds

| Data | Where | Protection |
|---|---|---|
| Certificates and documents (medicals, licences, passports, training) | SharePoint document library, plus a copy on the server | SharePoint: Microsoft 365 encryption and the library's permissions. Server copy: AES-256-GCM per file. Optional app-level encryption in SharePoint too (`PB_SHAREPOINT_ENCRYPT`). |
| Personal details (date of birth, phone, address, licence and passport numbers, emergency contact) | Server database | AES-256-GCM per field (`profile_enc`) inside the encrypted database, shown masked to anyone but admins and the pilot. |
| Training records, assignments, tags, users | Server database (SQLite) | The whole database file is encrypted (SQLCipher 4 format: AES-256 with an HMAC-SHA512 check on every page, `server/src/db/encrypt.ts`), its write-ahead log included. Folder permissions limited to the service account and administrators. |
| Two-step sign-in secrets | Server database | AES-256-GCM per field. |
| Passwords | Server database | argon2id hashes only. |
| Backups | Backup folder (a different disk or share) | Database and documents encrypted with the master key; manifest signed (HMAC) so a changed backup is refused. |

The **master key** (32 random bytes) encrypts all of the above. It sits in a file only the service account and administrators can read, and on Windows that file is itself encrypted by Windows for this one server (DPAPI, `server/src/security/keyLock.ts`): copied to another computer, or taken from a backup of PTR's files, it opens nothing. A whole-server image or a copy of the virtual machine holds Windows' own key too, so encrypt those and restrict who can reach them. It is locked once someone has confirmed that a copy is in the vault. What this does not stop: a program running on the server itself as an administrator or the service account, or someone who takes the whole system disk while it has no BitLocker. A copy must be kept in the company password vault: without it, data and backups cannot be read. It can be changed with `rekey` (see [docs/OPERATIONS.md](docs/OPERATIONS.md)).

## Who can see what

Every request is checked on the server (`server/src/security/permissions.ts`), whatever the screen shows.

| Role | Can |
|---|---|
| Admin | Everything, including settings, users, tags, training, onboarding and offboarding. Can approve records they entered or that are about them, marked as such in the audit log and audit pack, unless Access levels says someone else must. |
| Chief Pilot | Every binder, including medical documents. Enters and approves records (never their own record, and never their own entries unless Access levels allows it). No settings. |
| Training Captain | Pilots who fly their fleet, and only items for that fleet or general items. Never medical or identity documents. |
| Auditor | Read-only binders, documents and audit packs for an inspection, until an end date. No personal details. |
| Pilot | Their own dates and status, sending documents for approval, their own personal details. Not their documents (an admin switch, off by default). |

Any change to an approved record creates a new version that must be approved by the same rules; the old one is kept.

## Sign-in and sessions

- **Microsoft work accounts** (Entra ID, OpenID Connect with PKCE, state and nonce, tokens checked against the tenant's signing keys, issuer locked to the tenant). The company's own MFA and conditional access apply. Accounts are linked to existing users only; signing in with Microsoft never creates an account.
- **Email and password** for anyone without a Microsoft account (off with Microsoft accounts only, apart from the admins' emergency sign-in): argon2id, minimum length set by the admin (12 by default), wrong passwords counted per account and address (5 by default in 15 minutes, then that address gets no more tries at that account for a while; an IPv6 connection counts as one address), the whole account locked for 15 minutes only after four times as many from several addresses in that time (so knowing someone's email is not enough to keep them out; an admin's Unlock or a new password clears it sooner), wrong authenticator codes counted until the next full sign-in, and an authenticator code (TOTP) required for staff by default and optionally for pilots. Each code works only once.
- Sessions: random 256-bit tokens stored only as hashes; cookie `__Host-pb_session` (HttpOnly, Secure, SameSite=Lax); idle timeout (30 minutes by default) and a maximum length (12 hours); turning someone off, changing their role or resetting their password ends their sessions at once.
- Invite and reset links work once and expire (7 days and 24 hours). The token is in the part of the address after `#`, so it never reaches server logs.
- "Forgot password?" (security/forgot.ts; on by default, Admin settings can turn it off; shown only when email is set up): the sign-in page emails a one-time reset link that lasts 30 minutes, and asking again replaces any earlier link, an admin's included. The answer and the time it takes (400-500 ms) are the same whether or not the email has an account, and the email is sent after the answer. Nothing is sent to unknown, turned-off or expired accounts; Microsoft-only accounts get an email pointing to Microsoft's reset (aka.ms/sspr). Asking signs no one out; using the link ends every session, clears failed attempts and unlocks a locked account, never changes two-step sign-in, and emails "your password was changed". Limits: 3 emails a day per account at least 2 minutes apart (silent), 200 a day for the app, 10 a minute per address and email, 20 an hour per address. Every request is in the audit log (auth.reset_requested / suppressed / sent / send_failed), and the security alerts report 10 or more requests from one address, or the daily cap being reached. Real reset emails are never copied into the database.

## Web protections

- HTTPS only: the server refuses to listen on a network address without TLS, and sends HSTS.
- Content Security Policy (scripts and styles from the app only, no framing), `X-Content-Type-Options`, `Referrer-Policy`, `Cross-Origin-Resource-Policy`.
- Cross-site request forgery: every state-changing request needs a custom header and a same-origin `Origin`.
- Rate limits on sign-in and sensitive endpoints, keyed on the visitor's real address: only the configured proxy hop(s) may report it (`PB_TRUST_PROXY`), so it cannot be faked. Sign-in steps: 10 a minute per address and account, and 300 a minute per address in all, so a whole crew on one Wi-Fi can sign in together while one machine still cannot try many accounts quickly. Once signed in, the general limit (600 a minute) counts per signed-in session (a person on one device), not per shared address (`server/src/security/limits.ts`).
- `Permissions-Policy`: the camera (the pilot app's scanner) for this site only; microphone, location, payment and USB off.
- Uploads: signed-in users only (checked before the file is read), 30 a minute per signed-in session, 25 MB, PDF, JPEG or PNG judged by the file's own bytes. PDFs with scripts, launch actions, attachments or forms that submit data are refused. With `PB_AV_SCAN=defender` every file is scanned by Microsoft Defender before it is accepted; if the scanner is not working, uploads are refused and admins are alerted.
- Documents are served with a strict policy and `nosniff`.
- The phone app caches only its own files. Records, documents and personal details are never cached on the device.

## Tamper-evident audit log

Every sign-in, sign-out, record, approval, document view, tag or setting change, export, backup and restore is written to `audit_log`. Each entry includes the hash of the one before (SHA-256 chain), so editing or deleting an entry breaks the chain. Admins can check it in the app (Audit log, "Check the chain") and IT with `verify-audit`. Personal values are never written to the log, only which fields changed.

## Security alerts

Every 15 minutes the app reads the new audit-log entries and emails the admins (and shows it in the app) when it sees: an account locked, a burst of failed sign-ins, one person opening 40 or more documents or exporting 5 or more audit packs, someone given admin rights, security settings changed, a file blocked by the virus scan, the virus scanner not working, or the audit log's chain broken. Thresholds are in `server/src/lib/securityAlerts.ts`.

## Outside access

The app is not exposed directly to the internet. Pilots and staff reach it from outside through **Microsoft Entra application proxy** (Entra ID pre-authentication, so only signed-in company accounts, and invited guest accounts, reach the server), or through the company VPN. The choice and its configuration belong to the security team; see [docs/INSTALL.md](docs/INSTALL.md), section D.

- **Inspectors and pilots without a company account** are invited as Entra guests with their own email, so they pass the same Microsoft sign-in and Conditional Access (INSTALL.md, D4).
- **The signing address** (optional, `PB_SIGN_URL` and `PB_SIGN_PORT`) is the one door published without Microsoft sign-in, for an outside examiner's emailed link. It is a separate port that answers only the signing page, its files and four `/api/outside/` calls; everything else is 404 before any other code runs, no session cookie is read, the overall limit is 120 requests a minute per address (20 a minute on the signing calls), and its `/healthz` gives no version. The examiner needs the one-time link (256-bit, hash stored, 7 days, used once, cancelled by a newer one) and a six-digit code emailed to the invited address (10 minutes, 5 tries, 5 codes per link). An examiner never approves a record. It is the first item in the penetration test scope ([docs/PENTEST-SCOPE.md](docs/PENTEST-SCOPE.md)).
- **Microsoft accounts only** (`PB_AUTH_MODES=entra`): no binder passwords at all, except one emergency sign-in for admins when Microsoft is down, which always asks for the authenticator code and alerts the admins on every use.

## SharePoint access

The app uses its own Entra app registration with the **Sites.Selected** application permission, granted to one site only. It cannot see any other site. Certificate credentials are recommended over client secrets. Writes go one way: the app writes, the database records each file's ID and checksum, failed copies queue and retry, and a nightly check repairs or flags any drift (it never deletes anything it does not recognise). See [docs/DESIGN.md](docs/DESIGN.md).

## Data that leaves the server

Every outside service PTR can talk to. Nothing else is called, and none is added without the company's OK. Each is off until someone sets it up, with two exceptions: a person turns phone notifications on for their own phone, and the installed server looks for new versions by itself.

| Service | What it gets | When | To leave it off |
|---|---|---|---|
| **Microsoft 365: SharePoint** | The filed documents and, if chosen, the readable records copy and the off-site backup (encrypted before it is sent) | As documents are filed, and nightly | Keep documents on the server only (`PB_STORAGE`) |
| **Microsoft 365: sign-in** (Entra ID) | The sign-in itself. Microsoft sends back the person's name, email and account number | Each Microsoft sign-in | Email and password only (`PB_AUTH_MODES`) |
| **Email**: Microsoft 365, or the mail server IT picks | The person's address and the message, which names people and items: what expires and when (medicals included), what was approved or sent back and why, training bookings, sign-in links, security alerts. Never a document. Encrypted on the way to the mail server; after that it is as private as the mailbox it lands in | Each morning, and as things happen | Set no email: notices then stay in the app |
| **Phone notifications**: Apple, Google, Mozilla or Microsoft, whichever made the person's browser | A short text (an item and a date, or what was approved or sent back), encrypted so that only that phone can read it. The service itself sees which phone, when, how long the message is, and PTR's own web address. The text can show on a locked screen | Within a minute of the notice, only for people who turned them on | Block the addresses below |
| **AeroStudies** (online courses) | A pilot's email or AeroStudies number, and the course | When a course is assigned or checked | Do not connect it |
| **SerpApi** (flight suggestions) | Airports and dates, never a name | When the office asks for suggested flights | Enter no key |
| **GitHub** (new versions) | Nothing about the company or its people: the server asks which version is newest and downloads it | Every 6 hours, or when an admin presses Check now | Use a release folder instead |

Phone notifications go out over HTTPS to `fcm.googleapis.com`, `android.googleapis.com`, `push.services.mozilla.com`, `push.apple.com` and `notify.windows.com` (and addresses under them) and nowhere else (`server/src/routes/me.ts`).

**Who a notice may reach.** A reminder, an approval notice or an alert is written only for people who may see what it names: a training captain never hears about a medical or another aircraft's pilot. It is checked again each time it is shown, sent to a phone or emailed a second time (`server/src/lib/noticeAccess.ts`), so when someone's access is reduced, older notices stop naming what they may no longer see. What was already delivered to a phone or a mailbox can't be called back.

## Backups

Nightly encrypted snapshots of the database and new documents, kept for 35 days by default, each one trial-restored automatically and the result recorded. Admins are told if a backup or its trial restore fails. Restoring is a separate, deliberate step that moves current data aside rather than deleting it.

## What the company must do

The full checklist is in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md#what-it-must-do-before-go-live). The essentials:


1. Turn on BitLocker (or equivalent) on the server's system, data and backup disks (the system disk holds Windows' own key, which opens the locked master key).
2. Keep the master key in the password vault, and the backup disk or share away from the server.
3. Choose application proxy or VPN for outside access and keep it to company and guest accounts with MFA; publish the signing address (if used) with Passthrough to the signing port only.
4. Patch Windows and update PTR releases (each release has a SHA-256 checksum to check before installing).
5. Review users each quarter (Users and access), and end auditor access after inspections.
6. Set App Proxy pre-authentication to Microsoft Entra ID, and turn on the upload virus scan (`PB_AV_SCAN=defender`).
7. Have an outside penetration test done before real pilot data goes in ([docs/PENTEST-SCOPE.md](docs/PENTEST-SCOPE.md)).

The app's **Go-live checklist** (Admin tools) tracks the items it can see and records the rest.

## Reporting a problem

Tell the Flight Ops administrator and IT security. Do not post details in public channels. Include what you saw, when, and which account. The steps that follow are in [docs/INCIDENT-RESPONSE.md](docs/INCIDENT-RESPONSE.md).
