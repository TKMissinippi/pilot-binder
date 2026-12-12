import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// pdf.js (the flip-through view) loads a few files at run time from the site itself: its WebAssembly image
// decoders (black-and-white and JPEG 2000 scans), the standard PDF fonts, character maps and colour profiles.
// They are copied from the installed package into /pdfjs/ of the build, and served from there in development.
const require = createRequire(import.meta.url);
const PDFJS = path.dirname(require.resolve('pdfjs-dist/package.json'));
const PDFJS_DIRS = ['wasm', 'standard_fonts', 'cmaps', 'iccs'];
function pdfjsAssets(): Plugin {
  let outDir = 'dist';
  return {
    name: 'pdfjs-assets',
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); },
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const [dir, ...rest] = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\/+/, '').split('/');
        const file = path.join(PDFJS, dir, ...rest);
        if (!PDFJS_DIRS.includes(dir) || !file.startsWith(path.join(PDFJS, dir) + path.sep) || !fs.existsSync(file)) return next();
        res.setHeader('content-type', file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
        fs.createReadStream(file).pipe(res);
      });
    },
    writeBundle() { for (const d of PDFJS_DIRS) fs.cpSync(path.join(PDFJS, d), path.join(outDir, 'pdfjs', d), { recursive: true, filter: (f) => !/quickjs/.test(f) }); },
  };
}

// The service worker (public/sw.js) stores the whole build on the device, so the app opens with no signal. The list
// of built files, and a stamp that changes when any of them does, are written into the built sw.js here.
// Left out: the PDF reader's character maps (170 small files only some foreign-language PDFs need; kept if ever
// fetched), licence texts, and the page itself, which the worker stores as "/".
function swPrecache(): Plugin {
  let outDir = 'dist';
  const walk = (dir: string, base = ''): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name), `${base}/${e.name}`) : [`${base}/${e.name}`]);
  return {
    name: 'sw-precache',
    apply: 'build',
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); },
    closeBundle() {
      const sw = path.join(outDir, 'sw.js');
      if (!fs.existsSync(sw)) return;
      const files = walk(outDir).filter((f) => !['/sw.js', '/index.html'].includes(f) && !f.startsWith('/pdfjs/cmaps/') && !/\/LICENSE/.test(f)).sort();
      const h = crypto.createHash('sha256');
      for (const f of ['/index.html', ...files]) h.update(f).update(fs.readFileSync(path.join(outDir, f)));
      const src = fs.readFileSync(sw, 'utf8');
      if (!src.includes("'__PB_BUILD__'") || !src.includes("['__PB_FILES__']")) throw new Error('sw.js has no place for the build stamp and file list.');
      fs.writeFileSync(sw, src.replace("'__PB_BUILD__'", JSON.stringify(h.digest('hex').slice(0, 16))).replace("['__PB_FILES__']", JSON.stringify(files)));
    },
  };
}

// Dev: run the server with PB_DEV_INSECURE_COOKIES=true on port 8443 (http), then `npm run dev -w web`.
export default defineConfig({
  plugins: [react(), pdfjsAssets(), swPrecache()],
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8443' } },
  build: { outDir: 'dist', sourcemap: false, assetsInlineLimit: 0 },
});
