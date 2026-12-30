# Disaster recovery plan

For IT and PTR administrators. It says what is protected, where the copies are, how much could be lost, and the steps for each kind of bad day. Commands are run in `D:\PilotBinder` with `.\pb.cmd` (see [OPERATIONS.md](OPERATIONS.md)).

## Targets

| | Target | How it is met |
|---|---|---|
| Most work that can be lost | **1 hour** | A database snapshot every hour (Admin settings, "Database snapshot every"), copied off the server straight away. Documents are copied to SharePoint within 5 minutes and kept on the server as well. |
| Back in service after losing the server | **1 business day** | Reinstall (INSTALL.md), pull the newest off-site copy, restore. The yearly drill below times it. |
| How long old copies are kept | Every snapshot for 48 hours (fewer when the disk is getting full: the newest 3 and the last of each day stay; lib/diskRoom.ts), one a day for 35 days, one a month for 3 years on the server; one a month for 7 years off-site | Admin settings ("Keep daily backups", "Keep one backup a month for"); `PB_OFFSITE_KEEP_DAYS`, `PB_OFFSITE_KEEP_MONTHS`. CARs 703.99 / 705.127 training records: at least 3 years. |
| While the app is down | Pilots and Transport Canada can still be shown the records | Once a month every binder is written as a readable audit-pack PDF (with its documents) to `PB_BINDER_EXPORT_DIR`, away from the server; the last 3 months are kept. Documents also stay readable in SharePoint. |

The records themselves are never deleted inside the app: a new medical keeps the old one as history, a correction keeps the original, an offboarded pilot's binder is frozen, and the audit log is a hash chain that shows any edit. Backups protect against losing the server, its disks, or the database.

## What is copied, and where

| Copy | Where | Holds | Who can delete it |
|---|---|---|---|
| Live data | `PB_DATA_DIR` on the server | Encrypted database, encrypted server copy of every document | The server |
| Backups | `PB_BACKUP_DIR` (a second disk) | Encrypted snapshots: database, server settings, every document | The server |
| Off-site copy A | `PB_OFFSITE_DIR`: a share on another machine (a NAS in another building) | The same encrypted files | Set `PB_OFFSITE_DIR_APPEND_ONLY=true` and give the service account **create files / write** but **no delete** on that share: then nothing on the server, ransomware included, can remove or overwrite a copy there. Thin it by hand once a year. |
| Off-site copy B | `PB_OFFSITE_SHAREPOINT_FOLDER`: a folder in a SharePoint library (best: its own library, `PB_OFFSITE_SHAREPOINT_DRIVE_ID`) | The same encrypted files | The app (old snapshots only, to the recycle bin, 93 days). Put a Microsoft 365 retention policy on that library so deleted files are kept. |
| Documents | SharePoint binder library | Each document, with SharePoint version history | Nobody through the app. M365 retention applies. |
| Master key | `config\master.key`, and **two** copies away from the server | The one key that opens everything | See below |
| Readable binders | `PB_BINDER_EXPORT_DIR` (a restricted share, or a folder synced to SharePoint/OneDrive) | One PDF per pilot, **not encrypted**, last 3 months | The server (older months) |

Use at least one off-site place that is **not** Microsoft 365 (copy A), so one problem with the tenant or one stolen admin account can't take every copy. Copy A also gives the documents a second home outside SharePoint.

Every copy is encrypted with the master key (AES-256-GCM) and signed, so the off-site places do not need to be trusted with the data, and an edited copy is refused.

### The master key

The file on the server is locked to that server by Windows (OPERATIONS.md, The master key), so it is **not** one of the copies: on any other machine it opens nothing.

Without it, no backup can be read. With it, anyone holding a backup can read it. So:

1. One copy in the company password vault, in an entry two named people can open (for example the Director of Flight Operations and IT).
2. A second copy offline: printed or on a USB key, sealed, in the company safe or another building.
3. Never in the same place as the off-site backups.
4. After changing the key (`rekey`), store the new one the same way, and keep the old one until the backups made with it have aged out.

Check both copies once a year with `.\pb.cmd key-check --key-file <the stored copy>`: it compares the copy with the server's key and prints only a short fingerprint (write it on the copy's label), never the key. Then record it in Admin settings, **Master key copies** (where the copies are and who can get to them), and have a **second, different person** (another admin or the chief pilot) check the copies and confirm it on the Go-live checklist, so no single person is the only one who knows where the key is. The dashboard reminds admins when nobody has confirmed, when the second check is missing, when the key has changed since, or after a year.

## Setting up the off-site copy

In `config\pilot-binder.env`, then restart the service:

```
PB_OFFSITE_DIR=\\nas01\PilotBinderBackups
PB_OFFSITE_DIR_APPEND_ONLY=true
# and/or
PB_OFFSITE_SHAREPOINT_FOLDER=Pilot Binder Backups
PB_OFFSITE_SHAREPOINT_DRIVE_ID=<a separate library's drive id>   # optional; default is the binder library
```

The SharePoint copy uses the storage app registration (Sites.Selected on the binder site), so a library on that site needs no new permission. Then run `.\pb.cmd offsite`: it sends every snapshot not there yet and checks the newest one. The first run sends every document, so it takes longer.

## What runs by itself

| When | What | If it fails |
|---|---|---|
| Every hour | Database snapshot, quick check (database decrypted and checked, document copies present), copied off-site | One alert to admins when it starts failing; the dashboard shows it until fixed |
| Nightly, 02:00 | Full snapshot, full trial restore (every document decrypted and compared), off-site copy, off-site check (manifest signature, database checksum, integrity and audit chain, every document copy there) | Alert email and in-app notice to admins; dashboard |
| Sunday nights | The newest off-site snapshot is downloaded whole into a scratch folder and fully trial-restored | Same |

### Watching it from outside

If the server is off, it can't email anyone. Point the company's monitoring (or any uptime service) at:

- `https://<server>/healthz`: the app is up.
- `https://<server>/healthz/backup`: **200** while the last nightly backup is under 30 hours old and passed, the hourly snapshots are on time, and the off-site copy is current and checked; **503** otherwise. It returns times and short codes only (`nightly-stale`, `offsite-failed`, ...), never data.

Alert someone on any 503 or no answer for over an hour.

## The bad days

### Someone changed or removed something by mistake

Records and documents: look at the item's history in the binder; old versions and corrections are all there, and the audit log says who did what. Nothing to restore.

A tag, a pilot's tags, a training item, a reminder rule or a setting: **Admin, Bring back from a backup**. Pick a backup from before the mistake; the page lists what is different now (a deleted tag, a changed training rule...) with the backup's version beside today's, and **Bring back** / **Put back** restores just that one thing. A deleted tag comes back with the pilots who held it and the training it drove, and every pilot's training is re-synced. Each change goes through the normal checks and is in the audit log. Nothing else is touched, so work done since the backup is kept. Do not restore the whole server for one mistake.

### A file in SharePoint was deleted or edited

The nightly check puts it back from the server copy by itself and lists it in Admin settings, Document storage.

### The data disk failed or the database is damaged

1. `Stop-Service PilotBinder`.
2. `.\pb.cmd restore --list`, choose the newest snapshot, `.\pb.cmd restore --stamp <stamp> --yes`. The damaged data is moved aside, not deleted.
3. Start the service. Work since that snapshot (at most an hour) has to be entered again: the audit log of the old database, if readable, shows what.

### What a full restore does to everyone

A full restore puts **every account** back to the moment of the backup, not just the part that went wrong. On the first start after it, the service:

- signs everyone out (a session signed out after the backup, such as an offboarded pilot's phone, would otherwise work again);
- cancels every unused password reset, invite and outside-signing link (a link already used after the backup would otherwise work a second time): send new ones where needed;
- writes the restore in the audit log ("restored the whole system from the backup of ..."), so the gap in the log is explained to an auditor;
- reads the replaced database and lists on the admin dashboard what was done after the backup, in three groups: access and sign-in (offboarding, access changes, password resets: redo these first), records and documents (ask pilots to send these again), and settings. **Done, hide this** clears it once everything is redone.

### The server is gone (hardware, fire, ransomware)

1. Contain first if it was an attack: [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md). Rebuild on a clean machine; do not restore onto the attacked one.
2. Install the app on the new server (INSTALL.md) with the same `pilot-binder.env` settings. The settings and certificates at the time of the backup are inside each snapshot and come back in step 4.
3. Put the master key **from the vault** in `config\master.key`. A `master.key` file saved from the old server does not work: it was locked to that server. Install the same PTR version as the old server, or a newer one.
4. Pull and restore:
   ```
   .\pb.cmd offsite --pull E:\Restore              (newest; --stamp <stamp> for an older one, --list to see them)
   .\pb.cmd restore --from E:\Restore --stamp <stamp> --yes
   ```
   The pull checks the download with a full trial restore before you restore it. The restore prints where it put `server-settings-from-backup.json`: compare it with the new `pilot-binder.env`, copy back what is missing, then delete that file (it holds secrets).
5. Start the service. In Admin settings, Document storage, run **Check now**: anything SharePoint is missing is re-sent from the restored server copy.
6. Run `.\pb.cmd backup` and confirm `/healthz/backup` answers 200.
7. Run `.\pb.cmd protect-key --yes` to lock the key file to the new server.

If ransomware may have reached the off-site share too, use the newest snapshot that passes `verify-backup --from`, going back by date. With the append-only share, older copies cannot have been changed.

### Showing records while the app is down

Open the newest month in `PB_BINDER_EXPORT_DIR`: one PDF per pilot with every record, its history and approvals, and the documents. Offboarded pilots are under `_Offboarded`. Run `.\pb.cmd export-binders` to make a fresh set whenever the app is running.

### The master key is lost

Backups and the server copy of documents can't be read without it. Get a stored copy (vault, then the offline copy). If both are gone, the documents in SharePoint are still readable (unless `PB_SHAREPOINT_ENCRYPT=true`), but the database is lost. This is why there are two copies in two places.

## Drills

| How often | Drill | Written record |
|---|---|---|
| Every code change | Automatic: the build's tests take a backup, pull it from the off-site copy onto a "new server", restore it, start the app, sign in and open a document (e2e test 19-disaster) | CI results |
| Every quarter | On a spare PC: `offsite --pull`, `verify-backup --from`, look at a binder | Date, snapshot, result, who |
| Every year | **Full rebuild**: install on a clean machine from INSTALL.md, restore from the off-site copy only, using the vault's master key; time it against the 1 business day target; check both stored key copies | Date, time taken, problems found, what was changed in this plan |

Record each drill in the app too: Admin tools, **Go-live checklist**, "Restore drill on a spare computer" has the steps in plain words and keeps the date, how long it took and who did it. It turns amber a year after the last one. Keep the records with the company's SMS records as well: an inspector may ask how records are protected.

## Known limits

- Back-scans waiting to be filed are not in the backups; keep the paper until its documents show in the binders.
- The app does not delete from an append-only share, so it grows by roughly the database size each day plus new documents. Thin it by hand once a year, keeping one snapshot a month.
