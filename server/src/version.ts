import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The release workflow sets the version in the root package.json from the git tag (v1.4.0 -> 1.4.0) before it
// builds, so the installed app knows which release it is. PB_VERSION overrides it (tests); the hosted beta stamps its own (stampedVersion).
function packageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const p of ['../../package.json', '../../../package.json']) {
      const f = path.resolve(here, p);
      if (fs.existsSync(f)) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (j.name === 'pilot-binder' && j.version) return j.version; }
    }
  } catch { /* fall through */ }
  return '0.1.0';
}
/** The hosted beta, built from main: the newest release plus "+main" (deploy/beta/stamp-version.mjs). */
function stampedVersion(): string | null {
  try {
    const f = path.join(path.dirname(fileURLToPath(import.meta.url)), 'version.json');
    if (fs.existsSync(f)) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (typeof j.version === 'string') return j.version; }
  } catch { /* fall through */ }
  return null;
}
export const VERSION = process.env.PB_VERSION ?? stampedVersion() ?? packageVersion();
