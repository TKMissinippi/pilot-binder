// "Forgot password?" when the server has no email set up (like this test server): the sign-in page keeps
// "Ask Flight Ops", and the request endpoint is off. The emailing flow itself is tested in server/test/forgot.test.ts.
import { test, expect, BASE, anon, freshIp } from '../lib';

test('without email set up, the sign-in page says to ask Flight Ops and self-service reset is off', async ({ browser }) => {
  const a = await anon();
  expect((await a.call('GET', '/auth/config')).body.forgot).toBe('off');
  expect((await a.call('POST', '/auth/forgot', { email: 'admin@demo.local' })).status).toBe(404);
  const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, timezoneId: 'America/Winnipeg', serviceWorkers: 'block', extraHTTPHeaders: { 'x-forwarded-for': freshIp() } });
  const page = await ctx.newPage();
  await page.goto('/');
  await expect(page.getByText('Ask Flight Ops to send you a reset link')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Forgot password?' })).toHaveCount(0);
  await page.goto('/forgot');
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  await expect(page.getByText('Ask Flight Ops to send you a reset link.')).toBeVisible();
  await ctx.close();
});
