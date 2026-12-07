// Reads made-up scans with the text reader of an installed copy of the program, using its own Node.js and its own
// libraries, so CI proves OCR works on an offline server (no language data or engine is fetched at run time).
//   <installed node.exe> e2e/ocr-offline.mjs <install folder>\app <scan.pdf> [<scan.pdf> ...]
// Each scan is a made-up medical certificate (server/test/fixtures, and the scanner and copier formats in
// server/test/fixtures/scanners); every one must read with its key words. Scanned pages are drawn with pdf.js and the
// install's own @napi-rs/canvas, so this also proves that native module loads on the installed server.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [app, ...scans] = process.argv.slice(2);
if (!app || !scans.length) { console.error('usage: ocr-offline.mjs <app folder> <scan.pdf> ...'); process.exit(2); }
const { readText, plainText, wordsOf, closeOcr } = await import(pathToFileURL(path.join(app, 'server', 'dist', 'lib', 'doctext.js')).href);

const need = ['medical', 'certificate', 'expiry', '2027', 'demo', '123456'];
let failed = false;
for (const f of scans) {
  const started = Date.now();
  const t = await readText(fs.readFileSync(f), 'application/pdf');
  const words = new Set(wordsOf(plainText(t)));
  const missing = need.filter((w) => !words.has(w));
  const source = t.pages.map((p) => p.source).join(',');
  console.log(`${path.basename(f)}: source ${source}, confidence ${Math.round(t.confidence ?? 0)}, ${words.size} words, ${Date.now() - started} ms${missing.length ? `, MISSING ${missing.join(' ')}` : ''}`);
  if (!t.pages.every((p) => p.source === 'ocr') || missing.length) failed = true;
}
await closeOcr();
if (failed) { console.error('The installed program could not read the scans offline.'); process.exit(1); }
console.log('The installed program reads scans offline.');
