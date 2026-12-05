import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The release workflow sets the version in the root package.json from the git tag (v1.4.0 -> 1.4.0) before it
// builds, so the installed app knows which release it is. PB_VERSION overrides it (tests, the hosted beta).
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
export const VERSION = process.env.PB_VERSION ?? packageVersion();
