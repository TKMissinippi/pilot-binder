# Pilot Binder: security review, December 2026

An independent review of the Pilot Binder code (server, admin web app, deployment scripts) against the OWASP
Top 10 (2021) and the OWASP Application Security Verification Standard (ASVS 4.0, level 2), done before go-live.
It lists what was checked, what was found and fixed, and what IT must set up, because much of the protection
depends on how the server and Microsoft 365 are configured. The phone app is reviewed with the same checks when
its code lands in this repository.

SECURITY.md describes the design. This page is the review and the checklist; INCIDENT-RESPONSE.md is what to do
when something goes wrong.

## Summary

The application was already built with security in mind: every request is checked on the server against the
person's role, sign-in uses Microsoft Entra ID (with the company's MFA) or a strong local password plus an
authenticator code, sessions time out, personal fields and every document are encrypted with AES-256-GCM, the
audit log is append-only and hash-chained, and all database queries are parameterised. No critical or high
findings remained in the code after this review. Eight medium and low issues were fixed (below).

The biggest remaining risks are **outside the code**: how the server, the App Proxy and Microsoft 365 are set up,
and who holds the master key. The IT checklist below covers them. An outside penetration test is recommended
before real pilot data goes in.

## Findings and fixes

| # | Finding | Risk | Status |
|---|---|---|---|
| 1 | **Forged visitor addresses.** With `PB_TRUST_PROXY=true` the app believed any `X-Forwarded-For` value, so an attacker could type a new address on every request: the 10-per-minute sign-in limit never applied and the audit log recorded made-up IPs. | Medium (A07) | Fixed: the setting is now a hop count or the proxy's addresses; `true` means exactly one proxy. Test included. |
| 2 | **Authenticator codes could be reused** for up to 90 seconds, so a code seen over someone's shoulder or captured could be replayed (ASVS 2.8.4). | Medium (A07) | Fixed: each code works once (new `totp_last_step` column, migration 2). Test included. |
| 3 | **PDFs with active content accepted.** Uploads were checked for type (PDF, JPEG, PNG by their first bytes) and size, but a PDF can carry JavaScript, "launch a program" actions or embedded files, which then reach admins and SharePoint. | Medium (A03/A08) | Fixed: such PDFs are refused with a plain message, including content hidden in compressed streams or escaped names. PDFs the app makes, and ordinary scans, pass. |
| 4 | **No virus scan of uploads.** | Medium | Fixed in code: optional scan with Microsoft Defender (`PB_AV_SCAN=defender`) or another scanner, before the file is accepted. It fails closed and alerts admins if the scanner is broken. **IT must turn it on** (checklist). |
| 5 | **Upload body read before sign-in check.** Anyone who could reach the app could make it receive 25 MB per request. Pre-authentication at App Proxy limits this to company accounts, but it should not depend on it. | Low (A04) | Fixed: sign-in and permission are checked first, and uploads are limited to 30 a minute per address. |
| 6 | **Redirect after Microsoft sign-in** accepted `/\evil.example`, which browsers treat as another site (open redirect, useful for phishing). | Low (A01) | Fixed, with test. |
| 7 | **Sign-in code in logs.** The Microsoft sign-in reply's one-time code and state were written to the server log. | Low (A09) | Fixed: redacted. |
| 8 | **No alerting on suspicious activity.** Everything was in the audit log, but nobody was told. | Medium (A09) | Fixed: every 15 minutes the app emails and notifies admins about lockouts, bursts of failed sign-ins, one person opening 40+ documents or 5+ audit packs, new admins, changed security settings, blocked files, a broken scanner, and a failed audit-log tamper check. |
| 9 | Missing `Permissions-Policy` header. | Low | Fixed: only the camera is allowed, and only for this site (the pilot app's scanner). |
| 10 | Program folder writable by other users on a D: drive (default Windows permissions). | Medium | Fixed in `install.ps1`: the service account can run but not change the program. |
| 11 | `uuid` advisory through `exceljs` (moderate, not reachable in this app). | Low | Already fixed on main with an override. `npm audit`: 0 vulnerabilities. |
| 12 | Secrets in the repository or its history. | | None found (keys, tokens, passwords, connection strings). `.gitignore` excludes keys, `.env` files and data. |

### Checked and found sound

- **Access control (A01):** every route calls the permission check; training captains see only their fleet and
  never medical or identity items; auditors are read-only and expire; nobody approves their own record or profile
  change; pilots see only their own binder. Tests cover each role.
- **Cryptography (A02):** AES-256-GCM with a random IV per item and authentication tag; argon2id password hashes
  (OWASP parameters); session and link tokens are 256-bit random values stored only as SHA-256 hashes; HTTPS
  required (the server refuses to listen on the network without TLS or a proxy); HSTS one year.
- **Injection (A03):** all SQL is parameterised; React escapes all output; no `innerHTML`; emails are plain text;
  documents are served with `nosniff`, their own strict CSP and `Content-Disposition`.
- **Sessions (ASVS V3):** `__Host-` cookie, HttpOnly, Secure, SameSite=Lax; new session id at each sign-in
  stage; 30-minute idle and 12-hour absolute limits; revoked at once on disable, role change, password reset or
  offboarding; "sign out everywhere" for admins.
- **CSRF:** a custom header on every change plus an Origin check.
- **Microsoft sign-in:** authorization code with PKCE, state and nonce, ID token signature and claims checked,
  tenant-locked; a Microsoft account only gets in if an admin added that person first.
- **Security headers:** CSP without inline scripts or `eval` (`'wasm-unsafe-eval'` allows WebAssembly only, for pdf.js's scan decoders in the flip-through view), `frame-ancestors 'none'`, no referrer, same-origin resource
  policy, `no-store` on every API response, service worker never caches personal data.
- **Check forms:** each sign-off step is checked on the server (who may sign, never a form about yourself, one step
  per person, the training captain's fleet limit); signatures are stored encrypted with a fingerprint of the answers
  at that moment and are withdrawn, never deleted. A completed form's PDF opens only for the people its form allows,
  on every route that returns a document (and for whoever may approve its pending record).
- **Outside signers:** the only unauthenticated API besides sign-in (`/api/outside/*`, 20 requests a minute per address).
  The link token is 256 random bits, kept only as a hash, sent in the URL fragment (never in server logs or Referer),
  single-use, 7-day expiry, revoked by a newer link or a send-back. Before anything of the form is shown, a six-digit
  code is emailed to the invited address (hashed, 10-minute expiry, 5 tries per code, 5 codes per link, 30 s apart,
  constant-time compare); a confirmed code opens that one step for 30 minutes. The person sees only that form's
  answers up to their step, never documents or the binder. Their signature never approves the record. A pilot account
  can sign only a "candidate" step of a form about themselves, and cannot open the filed PDF afterwards.
- **Integrity:** audit log append-only (database triggers) and hash-chained; documents checksummed; backups
  encrypted, HMAC-signed and trial-restored every night.

## What IT must do before go-live

Tick each line and keep this list with the go-live sign-off.

### Microsoft 365 and Entra ID
- [ ] **App Proxy pre-authentication = Microsoft Entra ID** (not passthrough) on the main application. Only company
      and guest accounts then reach the binder at all. This is the single most important setting.
- [ ] If the signing address is used (INSTALL.md, D2): its own application, **Passthrough**, Internal URL on the
      signing port only. Server health's "Signing links" line is green.
- [ ] Inspectors and pilots without a company account: Entra **guests** in the binder's group (INSTALL.md, D4),
      removed after the inspection.
- [ ] **Conditional Access policy** for the binder's app: require MFA (phishing-resistant methods such as the
      Authenticator app with number matching or passkeys for admins and chief pilots), block legacy
      authentication, block sign-ins from outside Canada and the US unless a pilot is travelling (or require a
      compliant device for admin roles).
- [ ] `PB_AUTH_MODES=entra` (setup wizard: "Company Microsoft account only") once every pilot has a company or
      guest account. Keep **one** admin with a binder password and authenticator for the emergency sign-in
      (`/signin?admin`), the password in the company vault, and test it twice a year.
- [ ] **Graph app (documents):** application permission `Sites.Selected` only, granted **write on the binder site
      only**. No `Sites.ReadWrite.All`, `Files.ReadWrite.All` or delegated permissions. Use a **certificate**, not
      a client secret. Where the tenant supports it, `Lists.SelectedOperations.Selected` on the one document
      library is narrower still (test uploads and the nightly check after switching).
- [ ] **Sign-in app:** delegated `openid profile email` only; redirect URI is exactly
      `https://<binder address>/api/auth/entra/callback`; certificate credential.
- [ ] SharePoint site: only binder admins as members; no "anyone" sharing links; versioning on; a retention
      policy that matches the records retention decision below.
- [ ] Turn on Entra ID Protection risky-user and risky-sign-in alerts if licensed (Entra ID P2 or Microsoft 365 E5).

### The Windows server
- [ ] Windows Server with automatic monthly updates, Microsoft Defender on, **BitLocker** on every disk that holds
      data or backups.
- [ ] `PB_AV_SCAN=defender` in `config\pilot-binder.env`. After the first start, the log shows "virus scanner
      ready". Test it once: upload the harmless EICAR test file; it must be refused and an alert must arrive.
      Do **not** add Defender exclusions for `D:\PilotBinder\data\scan`.
- [ ] Service runs as its own virtual account **`NT SERVICE\PilotBinder`** (the installer sets this: no password,
      never LocalSystem or a domain admin). Installs made before the guided installer keep `svc-pilotbinder`.
- [ ] Folder permissions as the installer sets them (`deploy/windows/setup-service.ps1`), and the same for the
      backup folder (`E:\PilotBinderBackups`): Administrators, SYSTEM and the service account only. The off-site
      share: the computer account (`DOMAIN\SERVER$`) may write, ideally not delete (append-only).
- [ ] Server health (in the app, admins) shows no red line, and "Configuration folder" confirms no secret is in
      plain text in `pilot-binder.env` (the setup keeps them encrypted in `secrets.pbe`).
- [ ] **Master key:** a copy in the company password vault (two people can open it), **not** on the backup disk.
      Without it nobody, including us, can read the backups; with it, anyone holding a backup can.
- [ ] The server is not reachable from the internet except through the App Proxy connector (outbound only). The
      Windows firewall allows port 8443 from the connector machine only, or the app listens on 127.0.0.1.
- [ ] `PB_TRUST_PROXY` = the number of proxies really in front of the app (usually `true` = one), or the
      connector's address.
- [ ] Remote Desktop to the server only from the IT network or VPN, with MFA.
- [ ] Backups: one copy off the server (another site or immutable cloud storage), so ransomware on the server
      cannot reach every copy. Test a restore every quarter (`npm run verify-backup`).
- [ ] Forward the binder log folder and the Windows Security log to the company's monitoring, if there is one.

### Email
- [ ] SMTP relay over TLS (port 587 STARTTLS is enforced by the app). SPF, DKIM and DMARC for the sending domain,
      so binder emails are not spoofed and invites are not used for phishing.

### GitHub
- [ ] Dependabot alerts and security updates on (Settings > Code security). The `dependabot.yml` in this repo
      opens weekly update PRs.
- [x] Branch protection on `main`: CI, Security and Windows installer checks must pass on an up-to-date branch; no force-pushes (docs/MERGING.md).
- [ ] Optional, paid: **GitHub Code Security** turns on CodeQL code scanning and push protection for secrets on a
      private repository. The free `Security` workflow already scans for secrets and vulnerable packages.
- [ ] Two-factor authentication on every GitHub account with access.

## Privacy (PIPEDA)

The app is built for data minimisation: it holds only what a pilot's training file needs, masks passport and
licence numbers for everyone except admins and the pilot, hides medical and identity documents from training
captains, keeps personal values out of the audit log, and never deletes records (offboarded binders are frozen
and archived). The company must still decide and write down:

1. **Purpose and consent.** Tell pilots, in the onboarding package, what the binder holds, why (Transport Canada
   training and qualification records, CARs Part VII and the company operations manual), who can see it, and how
   long it is kept. Their account invite is a good place to link this notice.
2. **Retention.** How long after a pilot leaves their binder is kept (it must at least cover Transport Canada's
   record-keeping periods for training and qualification records), then a yearly review to destroy what is past
   it. The app's Settings has a retention note field for the decision; deletion after that period is a manual,
   logged admin step.
3. **Access requests.** A pilot can ask for their information. The audit pack export gives them a full copy.
4. **Accountability.** Name a privacy officer (PIPEDA principle 1) and record the breach-handling steps
   (INCIDENT-RESPONSE.md). Keep a record of every breach for at least 24 months.
5. **Where the data lives.** The server is on site; SharePoint data stays in the company's Microsoft 365 tenant,
   whose data location is shown in the Microsoft 365 admin center (Settings > Org settings > Data location).

## Outside penetration test before go-live

Recommended: a **web application penetration test** by an independent firm, about 3 to 5 days of effort, after the
IT checklist is done and before real pilot data is loaded. Scope:

- **The signing address**, the only door open without a company account (outside examiners' emailed links).
- The binder through the App Proxy, exactly as pilots reach it, with one test account per role (admin, chief
  pilot, training captain, pilot, auditor), to test that each role really is limited to what it should see.
- The pilot phone app (PWA) and its upload and camera flow.
- The Entra app registrations and Conditional Access policy (a short configuration review).
- The Windows server from the inside network (patching, services, folder permissions).

Ask for testers with OSCP, OSWE, GWAPT or CREST certification, a written report with risk ratings, and a free
re-test after fixes. Give them the scope document ([PENTEST-SCOPE.md](PENTEST-SCOPE.md); the app's Go-live checklist
downloads it with this install's addresses filled in), SECURITY.md and this page. Record the test in the Go-live checklist. Fix any high finding before go-live; schedule a re-test
every year or after major changes.

## Keeping it secure

- Merge Dependabot and security PRs within a week (within two days for "high" or "critical").
- Review the admin and chief pilot list every quarter; remove anyone who changed role.
- Review the alert emails; tune thresholds in `server/src/lib/securityAlerts.ts` if they are noisy, rather than
  ignoring them.
- Run the table-top exercise in INCIDENT-RESPONSE.md once a year.
