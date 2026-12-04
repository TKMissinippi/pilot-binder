# Pilot Binder: incident response plan

What to do if the Pilot Binder, the server it runs on, or the Microsoft 365 accounts that reach it may have been
misused. Print this page and keep it with the server's emergency contacts. Review it once a year and after any
incident.

The binder holds personal information about pilots (dates of birth, addresses, licence and passport numbers,
medical certificates). Under PIPEDA, Missinippi Airways is responsible for it, including when it is lost or
seen by someone who should not see it.

## Who does what

| Role | Who (fill in) | Job in an incident |
|---|---|---|
| Incident lead | Director of Operations or delegate | Decides, keeps the timeline, makes the call on notification |
| Binder admin | Taiyo Kinemura | Uses the app: signs people out, locks accounts, exports the audit log |
| IT | Company IT / MSP | Server, firewall, Microsoft 365 / Entra, backups, evidence |
| Privacy officer | (name) | PIPEDA assessment, reports to the Privacy Commissioner, letters to pilots |
| Accountable Executive | (name) | Informed of every confirmed incident; Transport Canada contact if records are affected |

Keep phone numbers for each, plus Microsoft support and the outside security firm (if one is retained), on the
printed copy.

## What counts as an incident

Start this plan for any of these:

- A **security alert** email from the binder (account lockouts, a burst of failed sign-ins, someone opening an
  unusual number of documents, a new admin, security settings changed, a file blocked by the virus scan).
- The audit log **tamper check fails** (Admin > Audit log > Verify, or the nightly check emails you).
- A pilot or staff member says someone else signed in as them, or they lost a phone or laptop that was signed in.
- A Microsoft 365 account that can reach the binder is compromised (Microsoft Entra "risky user" or
  "risky sign-in" alert, unexpected MFA prompts, mailbox rules nobody made).
- The server is infected with malware or ransomware, or anything on it looks wrong.
- Binder documents, exports or audit packs are found somewhere they should not be (email, USB stick, shared drive).

If unsure, treat it as an incident. Starting the plan costs little; a late start can cost a lot.

## Step 1: Contain (first hour)

Do the parts that apply. Write down the time and who did what as you go.

**A single account looks misused**
1. Binder: Admin > Users > the person > **Sign out everywhere**, then **Disable**. (Takes effect on their next click.)
2. Entra: IT resets the person's password, **revokes sessions** (Entra admin center > Users > Revoke sessions)
   and re-registers their MFA.
3. Binder: if they use the binder's own password, **Reset password** and **Reset two-step**.
4. Re-enable the account only after the person has confirmed the new sign-in works and the device is clean.

**A lost or stolen phone or laptop**
1. Do the steps above for its owner.
2. IT: remove the device in Intune/Entra if it is enrolled; ask the owner to wipe it from their account if not.

**Several accounts, an admin account, or the server itself**
1. IT: in Entra, **disable the App Proxy application** for the binder (or block it with Conditional Access).
   This cuts all outside access in one step and keeps everything on the server for investigation.
2. If the server may be compromised: **disconnect it from the network**, do not switch it off (memory holds
   evidence), and call IT or the outside security firm.
3. If the master key or the Graph app credential may have been seen: IT removes the Graph app's certificate or
   secret in Entra (SharePoint access stops at once) and plans a key rotation (step 4).

## Step 2: Preserve evidence (same day)

Before changing more, copy these to a folder only the incident lead and IT can read:

- The binder audit log: Admin > Audit log, export, and run `npm run verify-audit` on the server.
- The binder's logs folder (`D:\PilotBinder\data\logs`).
- Entra sign-in logs and audit logs for the affected users and for the binder's two app registrations.
- SharePoint audit log for the binder's site (Microsoft Purview > Audit).
- Windows Security event log of the server and Defender's detection history.
- The latest backups (do not let them rotate away: copy the `snapshots` folder).

## Step 3: Find out what happened (days 1 to 3)

Answer, in writing:

1. **How** did it happen and **when** did it start? (First odd entry in the audit log or sign-in logs.)
2. **Whose** information was involved? The audit log shows every document opened (`document.viewed`), every
   audit pack exported (`auditpack.exported`) and every profile viewed or changed, with who and from which address.
3. **What** information: dates only, or personal details, medicals, passports?
4. Was it **seen or taken**, changed, or deleted? (Records are never edited in place, so changes show as new
   versions; documents carry a checksum, and the nightly reconcile reports any that changed.)
5. Is the cause **fixed**?

## Step 4: Recover

- Fix the cause first (patch, close the account, change the setting).
- If records were changed: each has its history; an admin enters corrections as new records, approved by a second
  person as usual. If the database itself is damaged: restore the last good backup (`npm run restore`, see
  OPERATIONS.md) and re-enter anything newer from the audit log.
- If the master key may be exposed: rotate it with `npm run rekey` (see OPERATIONS.md), store the new key in the
  company password vault, and delete the old copies.
- If the Graph credential may be exposed: IT creates a new certificate, uploads it to the app registration,
  updates `config\pilot-binder.env`, restarts the service, then deletes the old certificate.
- Re-enable the App Proxy application and tell users.

## Step 5: Decide on notification (PIPEDA)

The privacy officer decides, with the incident lead, whether the breach creates a **real risk of significant harm**
to any pilot. Things that point to yes: medical information, passport or licence numbers, dates of birth with
addresses (identity theft), information taken on purpose rather than seen by mistake, information not recovered.

If yes, PIPEDA requires, **as soon as feasible**:

1. A **report to the Office of the Privacy Commissioner of Canada** (online form on priv.gc.ca).
2. A **notice to each affected pilot**: what happened, what information, what the company has done, what they can
   do (for example, watch for identity theft, replace a passport), and who to contact.
3. A notice to any other organisation that can reduce the harm (for example, the passport office or a bank),
   where that helps.

**Every** breach of safeguards, reportable or not, goes in the **breach record**, kept for at least **24 months**
(date, what happened, what information, whether it was reported and why). The Privacy Commissioner can ask to see
it. Keep it in the company's records system, not in the binder.

If training or medical records were affected or cannot be trusted, the Accountable Executive decides whether
Transport Canada should be told, and which pilots must be re-checked before flying.

## Step 6: Learn

Within two weeks, a short meeting: what happened, what worked, what to change. Update this plan, the alert
thresholds (`server/src/lib/securityAlerts.ts`) or the settings as needed, and note it in the breach record.

## Practice

Once a year, run a 30-minute table-top exercise with the people above. Suggested scenario: "A pilot's phone with
the binder app open was stolen at an airport; the next morning the binder emails that someone opened 60 documents
overnight." Walk through the steps and time how long containment takes.
