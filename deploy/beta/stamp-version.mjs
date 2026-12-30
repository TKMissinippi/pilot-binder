// The hosted beta is built from main, not from a release, so it has no release version of its own. This writes
// server/dist/version.json with the newest release in CHANGELOG.md plus "+main" (for example 0.4.0+main): that
// release and every change approved since. Run after the build (deploy/beta/Dockerfile, and deploy/cloud/Dockerfile
// for the real PTR on Sevalla, which is also built from main).
import fs from 'node:fs';
const log = fs.readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');
const m = log.match(/^## v?(\d+\.\d+\.\d+)\b/m);
const version = `${m ? m[1] : '0.0.0'}+main`;
fs.writeFileSync(new URL('../../server/dist/version.json', import.meta.url), JSON.stringify({ version }) + '\n');
console.log(`Beta version: ${version}`);
