// Fetches Sigstore's trusted root into npm's own cache, once, before `npm audit signatures` runs.
//
// Why: on a fresh CI runner npm's cached trusted_root.json is older than the one Sigstore publishes, so the
// signature check downloads the new one. It verifies up to 20 packages at once, and each of them rewrites that
// file in place while the others read it. A package that reads a half-written file is reported as
// "invalid attestation ... Someone might have tampered with this package", a different one each time
// (sigstore/sigstore-js#1752). Fetching it here first means the check only reads it.
//
// It uses the copy of @sigstore/tuf that ships inside npm and npm's own cache folder, so the check that follows
// uses exactly this file. If the fetch fails, this fails, and the job stops: the check is never skipped.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (...a) => execFileSync(npm, a, { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
const npmDir = path.join(run('root', '-g'), 'npm');
const cachePath = path.join(run('config', 'get', 'cache'), '_tuf'); // npm: flatOptions.tufCache = join(cache, '_tuf')
const tuf = createRequire(path.join(npmDir, 'package.json'))('@sigstore/tuf');

const root = await tuf.getTrustedRoot({ cachePath });
console.log(`Sigstore trusted root ready in ${cachePath} (${root.tlogs.length} transparency logs, ${root.certificateAuthorities.length} certificate authorities).`);
