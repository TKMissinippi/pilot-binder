import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The pilots' phone app. The server serves the built files at /pilot/ (same origin as the admin app, so the
// sign-in cookie is shared). Dev: run the server with PB_DEV_INSECURE_COOKIES=true on port 8443, then
// `npm run dev -w pilot` and open http://localhost:5174/pilot/ after signing in through the admin app.
export default defineConfig({
  base: '/pilot/',
  plugins: [react()],
  server: { port: 5174, proxy: { '/api': 'http://127.0.0.1:8443', '/signin': 'http://127.0.0.1:8443' } },
  build: { outDir: 'dist', sourcemap: false, assetsInlineLimit: 0 },
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
} as any);
