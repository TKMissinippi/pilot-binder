import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev: run the server with PB_DEV_INSECURE_COOKIES=true on port 8443 (http), then `npm run dev -w web`.
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8443' } },
  build: { outDir: 'dist', sourcemap: false, assetsInlineLimit: 0 },
});
