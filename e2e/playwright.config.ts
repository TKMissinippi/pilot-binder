import { defineConfig } from '@playwright/test';

const port = Number(process.env.PB_E2E_PORT ?? 8555);
export const BASE = `https://127.0.0.1:${port}`;

// One server, one database, tests in a fixed order: the suite is a walk through the whole system,
// and each file makes its own pilots, tags and items so files don't depend on each other's changes.
export default defineConfig({
  testDir: './tests',
  outputDir: './.state/results',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 8_000 },
  reporter: [['list'], ['html', { outputFolder: './.state/report', open: 'never' }], ['json', { outputFile: './.state/results.json' }]],
  use: {
    baseURL: BASE,
    ignoreHTTPSErrors: true,
    serviceWorkers: 'block',
    viewport: { width: 1400, height: 900 },
    timezoneId: 'America/Winnipeg', // the server's time zone: see TZ in lib.ts
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // The flag lets the browser register a service worker from the tests' self-signed certificate (33-offline-forms).
    launchOptions: { executablePath: process.env.PB_E2E_CHROME || undefined, args: ['--ignore-certificate-errors'] },
  },
  webServer: {
    command: 'node serve.mjs',
    url: `${BASE}/healthz`,
    ignoreHTTPSErrors: true,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
  },
});
