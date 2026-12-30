// Sign-in, two-step, lockout, rate limit, idle sign-out, sign-out, invite and reset links.
import { test, expect, ADMIN, BASE, PW, anon, pageAs, signIn, totp, uniq, nextWindow, saveSecret, watchErrors, freshIp } from '../lib';

test.describe('sign-in', () => {
  test('signs in with email and password and lands on the dashboard with the logo', async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, timezoneId: 'America/Winnipeg', serviceWorkers: 'block', extraHTTPHeaders: { 'x-forwarded-for': freshIp() } });
    const page = await ctx.newPage();
    const errors = watchErrors(page);
    await page.goto('/');
    await expect(page.getByRole('img', { name: 'Missinippi Airways' })).toBeVisible();
    await page.getByLabel('Email').fill(ADMIN);
    await page.getByLabel('Password').fill(PW);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    // The browser never sees the session token from script.
    expect(await page.evaluate(() => document.cookie)).not.toMatch(/session/i);
    expect(errors).toEqual([]);
    await ctx.close();
  });

  test('a wrong password and an unknown email get the same message', async () => {
    const a = await anon();
    const wrong = await a.call('POST', '/auth/signin', { email: ADMIN, password: 'not-the-password' });
    const unknown = await a.call('POST', '/auth/signin', { email: 'nobody@demo.local', password: 'not-the-password' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error).toBe(unknown.body.error);
  });

  test('the session cookie is HttpOnly, Secure and SameSite', async () => {
    const a = await anon();
    const r = await a.ctx.post('/api/auth/signin', { data: { email: ADMIN, password: PW } });
    const set = r.headers()['set-cookie'] ?? '';
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/Secure/i);
    expect(set).toMatch(/SameSite=(Strict|Lax)/i);
  });

  test('too many sign-in attempts from one address are slowed down (HTTP 429)', async () => {
    const a = await anon();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await a.call('POST', '/auth/signin', { email: 'nobody@demo.local', password: 'x' })).status);
    expect(codes).toContain(429);
  });

  test('signing out ends the session on the server', async ({ browser }) => {
    const { page, api } = await pageAs(browser, ADMIN);
    await page.goto('/');
    await page.getByRole('button', { name: /sign out/i }).click();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    // The old cookie no longer works anywhere.
    const after = await page.request.get('/api/me', { headers: { 'x-pb-request': '1' }, failOnStatusCode: false });
    expect(after.status()).toBe(401);
    await api.dispose();
  });

  test('the app signs out by itself after the idle time', async ({ browser }) => {
    const { page } = await pageAs(browser, ADMIN);
    await page.clock.install();
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    await page.clock.fastForward('31:00'); // default idle time is 30 minutes
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  });
});

test.describe('accounts', () => {
  test('invite link: a new staff member sets a password and is signed in by it; a short password is refused', async ({ browser }) => {
    const admin = await signIn(ADMIN);
    const email = `${uniq('invitee').replace(' ', '.')}@demo.local`;
    const r = await admin.post<{ link?: string }>('/users', { email, name: 'E2E Invitee', role: 'chief_pilot', fleet: null });
    expect(r.link).toMatch(/\/welcome#/);
    const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, timezoneId: 'America/Winnipeg', serviceWorkers: 'block' });
    const page = await ctx.newPage();
    await page.goto(r.link!.replace(/^https:\/\/[^/]+/, ''));
    await page.getByLabel('New password').fill('short-pw-1');
    await page.getByLabel('Type it again').fill('short-pw-1');
    await page.getByRole('button', { name: 'Set password' }).click();
    await expect(page.getByRole('alert')).toContainText(/12|characters/i);
    await page.getByLabel('New password').fill('A long enough passphrase 42');
    await page.getByLabel('Type it again').fill('A long enough passphrase 42');
    await page.getByRole('button', { name: 'Set password' }).click();
    // Setting the password signs them in: no second sign-in straight after.
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    // The token is gone from the address bar and can't be used again.
    expect(page.url()).not.toContain('#');
    const again = await (await anon()).call('POST', '/auth/redeem', { token: r.link!.split('#')[1], password: 'Another long passphrase 43' });
    expect(again.status).toBeGreaterThanOrEqual(400);
    const me = await signIn(email, 'A long enough passphrase 42');
    expect((await me.get('/me')).role).toBe('chief_pilot');
    await ctx.close();
  });

  test('wrong passwords stop the guessing address, not the owner; spread guessing locks the account; an admin unlocks; a reset link signs out old sessions', async () => {
    const admin = await signIn(ADMIN);
    const email = `${uniq('lockme').replace(' ', '.')}@demo.local`;
    const { id, link } = await admin.post<{ id: number; link: string }>('/users', { email, name: 'E2E Lock', role: 'chief_pilot', fleet: null });
    await (await anon()).post('/auth/redeem', { token: link.split('#')[1], password: 'Correct horse battery 99' });
    const s = await admin.get('/settings');
    // One address guessing is stopped there, even with the right password, but the owner still gets in from elsewhere.
    const guesser = await anon();
    for (let i = 0; i < s.maxFailedAttempts; i++) await guesser.call('POST', '/auth/signin', { email, password: 'wrong password!' });
    expect((await guesser.call('POST', '/auth/signin', { email, password: 'Correct horse battery 99' })).status).toBe(401);
    expect((await admin.get<any[]>('/users')).find((u) => u.id === id).status).toBe('active');
    expect((await (await anon()).call('POST', '/auth/signin', { email, password: 'Correct horse battery 99' })).status).toBe(200);
    // Guessing spread over many addresses (4 times the limit in a row) locks the whole account.
    for (let i = 0; i < s.maxFailedAttempts * 4; i++) await (await anon()).call('POST', '/auth/signin', { email, password: 'wrong password!' });
    const locked = await (await anon()).call('POST', '/auth/signin', { email, password: 'Correct horse battery 99' });
    expect(locked.status).toBe(401);
    const users = await admin.get<any[]>('/users');
    expect(users.find((u) => u.id === id).status).toBe('locked');
    await admin.post(`/users/${id}/unlock`);
    const ok = await signIn(email, 'Correct horse battery 99');
    expect((await ok.get('/me')).email).toBe(email);
    // A reset link turns off every session at once.
    const reset = await admin.post<{ link: string }>(`/users/${id}/reset-password`);
    expect((await ok.call('GET', '/me')).status).toBe(401);
    await (await anon()).post('/auth/redeem', { token: reset.link.split('#')[1], password: 'Brand new passphrase 100' });
    await signIn(email, 'Brand new passphrase 100');
  });
});

test.describe('two-step sign-in', () => {
  test('staff enrol with an authenticator, then need a code; a code works once; admins can reset it', async ({ browser }) => {
    test.setTimeout(150_000);
    const admin = await signIn(ADMIN);
    const email = `${uniq('twostep').replace(' ', '.')}@demo.local`;
    const { id, link } = await admin.post<{ id: number; link: string }>('/users', { email, name: 'E2E Two Step', role: 'chief_pilot', fleet: null });
    const pw = 'Two step passphrase 2026';
    await (await anon()).post('/auth/redeem', { token: link.split('#')[1], password: pw });
    await admin.patch('/settings', { twoStepStaff: true });
    try {

    // First sign-in in the browser: password, then the QR code and key, then the code.
    const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, timezoneId: 'America/Winnipeg', serviceWorkers: 'block', extraHTTPHeaders: { 'x-forwarded-for': freshIp() } });
    const page = await ctx.newPage();
    await page.goto('/');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(pw);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Set up two-step sign-in' })).toBeVisible();
    await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
    // On a phone the same phone can't scan its own screen: a link opens the authenticator app with the account.
    await expect(page.getByRole('link', { name: 'Open in authenticator app' })).toHaveAttribute('href', /^otpauth:\/\/totp\/.+secret=/);
    await page.getByText('Neither works?').click();
    const secret = (await page.locator('details code').textContent())!.trim();
    saveSecret(email, secret);
    await page.getByLabel('Six-digit code').fill('000000');
    await page.getByRole('button', { name: 'Turn on and sign in' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    const code = totp(secret);
    await page.getByLabel('Six-digit code').fill(code);
    await page.getByRole('button', { name: 'Turn on and sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

    // The password alone is not enough: the session is not signed in until the code.
    const half = await anon();
    const r = await half.post<{ stage: string }>('/auth/signin', { email, password: pw });
    expect(r.stage).toBe('password');
    expect((await half.call('GET', '/me')).status).toBe(401);
    // The code just used is refused a second time.
    const reuse = await half.call('POST', '/auth/code', { code });
    expect(reuse.status).toBe(401);
    await nextWindow();
    expect((await half.call('POST', '/auth/code', { code: totp(secret) })).status).toBe(200);
    expect((await half.get('/me')).email).toBe(email);

    // An admin resets two-step: sessions end and the next sign-in enrols again.
    await admin.post(`/users/${id}/reset-two-step`);
    expect((await half.call('GET', '/me')).status).toBe(401);
    const again = await anon();
    const r2 = await again.post<{ stage: string; enrolNeeded: boolean }>('/auth/signin', { email, password: pw });
    expect(r2).toMatchObject({ stage: 'password', enrolNeeded: true });
    saveSecret(email, null);
    await ctx.close();
    } finally {
      await admin.patch('/settings', { twoStepStaff: false });
    }
  });
});
