# Pilot phone app (`/pilot/`)

The app pilots add to their phone's Home Screen. It is a separate Vite + React build served by the same server
at `/pilot/`, so it shares the admin app's sign-in (Microsoft 365 / Entra ID with MFA, or a local account) and session cookie.

| Screen | What it does | API |
|---|---|---|
| Status | How the pilot stands, one To do list (sent back, courses, reading, forms, documents to send), booked training, what expires in 90 days, what was sent | `GET /api/my/binder`, `GET /api/my/submissions` |
| Binder | Every item by section, with a search and filters; on an iPad on its side the chosen item opens beside it | `GET /api/my/binder` |
| Scan | Camera (or photos / a PDF), automatic page edges, drag corners, turn, "Document" clean look, several pages into one PDF, sent to the approval queue | `POST /api/my/preview`, `POST /api/my/submit` |
| Reminders | In-app reminders, phone notifications on/off and test | `GET /api/my/notifications`, `/api/my/push*`, `POST /api/my/notifications/read-all` |
| My info | Personal details; date of birth and licence type go to admin approval | `GET/PATCH /api/my/profile` |

Pilots never see documents in this app. What stays on the phone: the last expiry list (so it opens with no signal)
and an unsent scan (so nothing is lost). Both are removed on sign-out.

## Develop and test

```
npm run dev -w pilot          # http://localhost:5174/pilot/ (server on 8443 with PB_DEV_INSECURE_COOKIES=true)
npm test -w pilot             # scanner geometry unit tests
npm run e2e -w pilot          # every phone flow against the real server in a phone-sized Chromium (fake camera)
```

The e2e run starts a real server on a free port with demo data, prints PASS/FAIL per flow, exits 1 on any failure,
and saves screenshots plus the scanned PDF to `pilot/e2e/screenshots/`.
Server-side tests for the phone endpoints are in `server/test/me.test.ts`.

Phone notifications use Web Push. Android: Chrome, Edge, Firefox. iPhone: iOS 16.4 or later, after
"Add to Home Screen". The server creates its VAPID keys on first use (stored encrypted in settings).
