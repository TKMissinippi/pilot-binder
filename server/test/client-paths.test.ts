import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The admin and pilot apps' api helpers add /api themselves. A call written as api.post('/api/...') goes to
// /api/api/... and answers "Not found" (the pilot app's Start the course did, 9 December 2026).
describe('app API calls', () => {
  it('never put /api in front of a path the api helper already prefixes', () => {
    const bad: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name)) fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
          if (/\bapi\.(get|post|put|patch|del|upload)\s*(<[^>]*>)?\s*\(\s*['"`]\/api\//.test(line)) bad.push(`${path.relative(process.cwd(), p)}:${i + 1}`);
        });
      }
    };
    for (const app of ['pilot', 'web']) walk(path.join(__dirname, '..', '..', app, 'src'));
    expect(bad).toEqual([]);
  });
});
