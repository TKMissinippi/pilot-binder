import fs from 'node:fs';
import path from 'node:path';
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

// Dev: run the server with PB_DEV_INSECURE_COOKIES=true on port 8443 (http), then `npm run dev -w web`.
export default defineConfig({
  plugins: [react(), pdfjsAssets()],
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8443' } },
  build: { outDir: 'dist', sourcemap: false, assetsInlineLimit: 0 },
});
