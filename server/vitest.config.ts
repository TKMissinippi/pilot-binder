import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    environment: 'node', include: ['test/**/*.test.ts'], testTimeout: 20000,
    // npm run test:coverage (CI runs it): how much of the server the tests exercise. The floors sit just under the
    // level reached in December 2026 (81% of statements), so coverage can rise but a change cannot quietly lower it.
    coverage: {
      provider: 'v8', include: ['src/**'], exclude: ['src/scripts/**', 'src/demo/**'], reporter: ['text-summary', 'json-summary', 'html'],
      thresholds: { statements: 79, branches: 67, functions: 84, lines: 85 },
    },
  },
});
