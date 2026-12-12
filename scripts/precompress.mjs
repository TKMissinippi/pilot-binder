// Run after a build (web and pilot): writes a Brotli-compressed copy (.br) beside each built text file, so the
// server can send the small copy to browsers that ask for it (server/src/app.ts, preCompressed). The browser unpacks
// it to exactly the same file. Pictures and the PDF reader's character maps are already compressed and are left
// alone, and so is any file that would not come out smaller.
//   node scripts/precompress.mjs <build folder>
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const dir = path.resolve(process.argv[2] ?? 'dist');
const TEXT = /\.(js|mjs|css|html|json|webmanifest|svg|txt|wasm|pfb|ttf|icc)$/;
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

let files = 0; let before = 0; let after = 0;
for (const file of walk(dir)) {
  if (!TEXT.test(file)) continue;
  const raw = fs.readFileSync(file);
  if (raw.length < 1024) continue;
  const br = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: zlib.constants.BROTLI_MAX_QUALITY, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
  if (br.length >= raw.length * 0.9) continue;
  fs.writeFileSync(`${file}.br`, br);
  files++; before += raw.length; after += br.length;
}
console.log(`precompress: ${files} files, ${(before / 1e6).toFixed(2)} MB -> ${(after / 1e6).toFixed(2)} MB`);
