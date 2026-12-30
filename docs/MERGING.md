# How changes reach main

Adopted 5 December 2026 after a review of the build (a broken main sat for seven hours while new work piled on top,
four pull requests merged within seconds without being tested together, and most tests ran only on Linux while the
binder runs on Windows).

## The rules

1. **One pull request at a time.** Before merging, bring the branch up to date with main and wait for every check
   to pass on that up-to-date commit. Never merge two side by side.
2. **Never merge while main is red.** If main's checks fail, fixing main comes first; nothing else merges until it
   is green again.
3. **Fixes before features.** When several pull requests are waiting, merge the test, build and installer fixes
   first, then features.
4. **Every pull request needs Taiyo's explicit OK** to merge, fix-only ones included (IT security review, December
   2026). Every release is reviewed by hand before it is installed.

## What GitHub enforces on main

Branch protection on `main` requires these checks to pass before a change can merge, for everyone including
admins. Force-pushes and deleting main are blocked. GitHub does not check that the branch is up to date with main or
that a person approved it: rules 1 and 4 are kept by whoever merges.

| Check | Workflow | What it proves |
| --- | --- | --- |
| `test` | CI | Type checks, server and phone-app unit tests, build, production dependency audit (Linux) |
| `test-windows` | CI | The server and phone-app unit tests on Windows |
| `e2e` | CI | End-to-end tests through the browser and the API, phone and iPad flows, setup wizard |
| `beta-image` | CI | The hosted beta's image starts and passes its smoke check |
| `secrets`, `audit` | Security | No secrets in history; dependencies audited and their registry signatures checked |
| `installer-build` | Windows installer | The installer builds exactly as a release does |
| `installer-upgrade` | Windows installer | Clean offline install, setup wizard, backup, upgrade, broken upgrade rolled back |
| `installer-uninstall` | Windows installer | Uninstall keeping data, reinstall picks it up, uninstall removing everything |

If one installer stage fails on a timing hiccup, use **Re-run failed jobs** on that run: only the failed stage runs
again, using the installer already built.

## Still done by people

- Before go-live, install a test version in Windows Sandbox or on a spare Windows Server
  ([TEST-IN-SANDBOX.md](TEST-IN-SANDBOX.md)). No automated test fully replaces it.
- Someone who knows the TPM checks the expiry rules and the permissions against real pilots' records.
