// Runs `npm audit signatures` (every installed package matches what the npm registry signed), tolerating the
// registry's own hiccups without ever skipping the check.
//
// Two registry-side faults make the check fail on a package that is fine, a different one each time:
//   - "invalid attestation": npm's parallel checks read Sigstore's trusted root while it is being rewritten
//     (sigstore/sigstore-js#1752). warm-sigstore-cache.mjs fetches it once first.
//   - EMISSINGSIGNATUREKEY "has attestations but no corresponding public key(s)": a CDN edge serves a stale
//     copy of a package's attestations, saved before the registry added its publish attestation
//     (npm/cli#10300). npm then caches that stale copy, so retrying in the same cache fails the same way.
// So each attempt uses a fresh, empty npm cache, warms the trusted root into it, and runs the full check. A real
// problem (a tampered package, a bad signature) fails every attempt and fails the job; a registry hiccup
// passes on a later attempt, and the earlier failure is still printed and flagged as a warning.
// The stale copy can stay at an edge for over a minute (Dec 5: lru-cache@11.5.4 failed three tries 20 s apart on
// one run and passed on runs a minute either side, same lockfile), so the pauses grow: about 4 minutes in all.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PAUSES_MS = [20_000, 40_000, 60_000, 90_000]; // between attempts
const ATTEMPTS = PAUSES_MS.length + 1;
const here = path.dirname(fileURLToPath(import.meta.url));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const shell = process.platform === 'win32';

for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-signatures-'));
  const env = { ...process.env, npm_config_cache: cache };
  try {
    console.log(`\n=== Registry signatures, attempt ${attempt} of ${ATTEMPTS} (fresh npm cache) ===`);
    const warm = spawnSync(process.execPath, [path.join(here, 'warm-sigstore-cache.mjs')], { env, stdio: 'inherit' });
    if (warm.status === 0) {
      const r = spawnSync(npm, ['audit', 'signatures'], { env, encoding: 'utf8', shell });
      process.stdout.write(r.stdout ?? '');
      process.stderr.write(r.stderr ?? '');
      if (r.status === 0) {
        if (attempt > 1) console.log(`::warning title=npm audit signatures::Passed on attempt ${attempt}; the earlier failure above was not repeated (registry-side fault).`);
        process.exit(0);
      }
    }
    console.log(`::warning title=npm audit signatures::Attempt ${attempt} failed (output above).`);
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
  if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, PAUSES_MS[attempt - 1]));
}
console.log(`::error title=npm audit signatures::Failed ${ATTEMPTS} times in a row, each with a fresh cache. Treat this as real until shown otherwise: check the package named above.`);
process.exit(1);
