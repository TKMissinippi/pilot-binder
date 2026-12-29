# Moving from the beta to the real server

The beta holds the training setup Taiyo built (items, tags, validity rules, forms, reminders, access levels), the
real people (Taiyo, Cheryl, Michelle) with their binders, and the AeroStudies course links. One file carries all of
it to the real Windows server. The demo pilots stay behind, and so does every secret.

What travels in the file (`server/src/lib/moveBundle.ts`):

- The whole training setup, exactly as Admin tools > Training setup > Export makes it. Taken in by name; on the real
  server nothing is switched off, so what the installer brought (the 12 training forms, 11.7 to 11.19) stays.
- Each person ticked: name, email, access (admin, chief pilot, training captain and aircraft), and their binder:
  profile (date of birth, phone and so on), tags, and every record (approved, waiting, and history) with its document.
  Records say "Brought over from the beta" and who approved them there.
- AeroStudies: which course counts for which item and in what order (the course plan), the people matched by hand,
  the Approve and Assign switches, and for Accounts and documents which AeroStudies document each item is and the
  accounts linked to pilots. "Update accounts and documents automatically" starts off on the new server: switch it on after checking its first
  preview there.

What never travels: passwords, two-step codes, Microsoft sign-in links, the AeroStudies API Access ID, AeroStudies'
client secret or tokens, the audit log, the beta's settings for email, storage or sign-in.

## Steps

1. **On the beta**: Admin tools > Training setup > Move to the real server. The real people are ticked; the demo
   ones (`@demo.local`) are not. Press **Download the move file**. It holds personal documents: keep it on a company
   computer and delete it once imported.
2. **On the server**: install PTR (`PilotBinder-Setup-<version>.exe`, docs/INSTALL.md) and finish the setup wizard.
   The first admin is made there.
3. **In PTR on the server**, signed in as that admin: Admin tools > Training setup > Move to the real server >
   choose the file. Check what it lists, then **Import**.
4. **People sign in**: with Microsoft sign-in they just sign in with their company account. With passwords: Users and
   access > **Send invite again** for each new person.
5. **AeroStudies** (once): in Ascent, Utilities > API Management, copy the API Access ID. On the server, in PowerShell
   as administrator, in `D:\PilotBinder\app\deploy\windows`: `.\pb.cmd aerostudies-key`, paste it (it stays hidden),
   Enter. PTR restarts. Then Admin tools > AeroStudies training: **Register**, then **Approve in AeroStudies** (a
   Registrar signs in to AeroStudies). The first sync puts the course links, hand matches and switches from the beta
   in place by themselves; anything it could not place is in the audit log (`aerostudies.carried_applied`).

Importing the same file again changes nothing: people are matched by email, someone already on the server keeps
their access (anything extra from the file is added) and a binder already there is left as it is.
