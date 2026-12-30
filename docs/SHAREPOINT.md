# PTR in SharePoint

PTR keeps its own database (on Sevalla, or the company server later) as the master copy. SharePoint holds a copy
the office can browse, search and keep for Transport Canada, and an encrypted backup to rebuild PTR from. Nothing
edited in SharePoint flows back into PTR.

## What PTR puts there

All in one SharePoint site, which PTR's app registration can write to and nothing else (Sites.Selected, INSTALL.md B):

| Folder | What | When |
| --- | --- | --- |
| `Pilot Binders\<Pilot>\<NN Section>\` (`PB_SHAREPOINT_ROOT`) | Every document, once approved or filed, in a folder per pilot laid out like the binder. | Within 5 minutes of the upload. |
| `Pilot Binders\_Offboarded\<Pilot>\` | The folder of a pilot who left, moved there whole. Nothing is deleted. | At off-boarding. |
| `PTR Records\` (`PB_SHAREPOINT_RECORDS_FOLDER`) | Readable Excel files: **Expiry dates**, **Training history** (every record, who entered and who approved it), **Training bookings** (the calendar, past and future), and **Audit log\Audit log YYYY-MM** (in plain words, a file a month). Each has a filter on every column. | Every night, after the backup. **Copy now** in Admin settings, Storage. |
| `Pilot Binder Backups\` (`PB_OFFSITE_SHAREPOINT_FOLDER`) | The full encrypted backup (database, settings and every document). Only PTR's master key opens it. Rebuilds PTR if its server is lost (DISASTER-RECOVERY.md). | Every night (and the hourly snapshots). |

SharePoint keeps every earlier version of each file. `PB_SHAREPOINT_RECORDS_FOLDER=off` turns the records copy off.

## Admins only

Everything above is personal information. Only the office's admins should open the site: not staff, not pilots.
PTR can't set who opens a SharePoint site; that is done once in SharePoint by IT (Securiv) or a SharePoint admin:

1. **Use a site of its own for PTR**, not the company's general site or a Teams team everyone is in. A private
   site (SharePoint admin centre, **Sites > Active sites > Create**, *Team site*, privacy **Private**), named for
   example *PTR Records*.
2. **Owners: the office's admins only.** Leave **Members** and **Visitors** empty (or put only admins in them).
   In **Site settings > Site permissions**, check that *Everyone*, *Everyone except external users* and any
   company-wide group are not listed.
3. **Sharing off.** In the SharePoint admin centre, the site's **Sharing** set to *Only people in your
   organization*, and **Site settings > Site permissions > Change how members can share** set to *Only site owners
   can share*. Remove any "Anyone" or "People in your organization" links.
4. **An inspector** who needs to look is given read access to `PTR Records` and the one pilot's folder, for the
   visit, and removed after. In PTR itself, an auditor account does the same job with its access ending on its own.

**Check it from PTR:** Admin settings, Storage, lists who the binder library and the records folder are shared with.
If either is shared with everyone in the company, or by an "anyone" or company-wide link, it shows in red and the
nightly check emails the admins until it is removed. (If SharePoint doesn't let PTR see the sharing, the line says
so: then check by hand as above.)

**Keeping records (optional).** Retention labels in Microsoft Purview can stop files in the site being deleted
before the keeping period ends. They need the right Microsoft 365 plan: ask Securiv.
