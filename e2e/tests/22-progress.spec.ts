// Getting a new pilot's binder to complete: "N of M on file" on the binder, each section and the library; the
// dashboard's one line per binder still being filled; marking an item not applicable; the invite signing the pilot
// in; and the phone splitting what the pilot sends from what the office files.
import path from 'node:path';
import { test, expect, ADMIN, STATE, go, pageAs, tagId, totp, saveSecret, uniq, rowMenu } from '../lib';

const shot = (name: string) => path.join(STATE, 'shots', 'progress', `${name}.png`);

test('a new binder shows its progress, collapses on the dashboard, and takes "not applicable"', async ({ browser }) => {
  test.setTimeout(120_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('Robin Newhire');
  const email = `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`;
  const r = await api.post<{ pilotId: number; assigned: number; link?: string }>('/pilots', { name, email, dob: '1984-03-02', licenceType: 'ATPL', tagIds: [await tagId(api, 'BE20'), await tagId(api, 'Captain')] });
  const pid = r.pilotId;
  const b = await api.get(`/pilots/${pid}`);
  expect(b.progress.total).toBe(r.assigned);

  // Binder header and section counts: nothing on file yet, "0 / n" per section instead of the total in red.
  await go(page, `/pilots/${pid}`);
  await expect(page.getByTestId('binder-progress')).toContainText(`${b.progress.done} of ${b.progress.total} on file`);
  const first = b.sections[0];
  await expect(page.getByTestId(`sec-count-${first.num}`)).toHaveText(`${first.progress.done} / ${first.progress.total}`);

  // Not applicable: an admin gives a reason; the item and the counts follow.
  const item = first.items.find((i: any) => i.status === 'missing')!;
  const row = page.locator(`#item-${item.itemId}`);
  await rowMenu(row, 'Not applicable');
  const dlg = page.getByRole('dialog', { name: `Not applicable: ${item.name}` });
  await dlg.getByLabel('Why it does not apply').fill('Made-up reason for the test run');
  await dlg.getByRole('button', { name: 'Mark not applicable' }).click();
  await expect(row).toContainText('Not applicable: Made-up reason for the test run');
  await expect(page.getByTestId('binder-progress')).toContainText(`${b.progress.done + 1} of ${b.progress.total} on file`);
  await expect(page.getByTestId('binder-progress')).toContainText('1 not applicable');
  await page.screenshot({ path: shot('1-binder-progress') });

  // Dashboard: the new hire is one line with a bar, not dozens of "Not done" rows.
  await go(page, '/');
  const filling = page.getByTestId('binders-filling');
  // The five emptiest binders show first; the rest are one press away.
  await expect(filling).toBeVisible();
  const rest = filling.getByRole('button', { name: /^Show all \d+$/ });
  if (await rest.count()) await rest.click();
  const line = filling.getByRole('button', { name: new RegExp(name) });
  await expect(line).toHaveCount(1);
  await expect(line).toContainText(`${b.progress.done + 1} of ${b.progress.total} on file`);
  await expect(page.getByTestId('dash-row').filter({ hasText: name })).toHaveCount(0);
  await page.screenshot({ path: shot('2-dashboard-one-line'), fullPage: true });
  await line.click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Binder sections' }).getByRole('button', { name: /^Needs attention/ })).toHaveAttribute('aria-current', 'true');

  // Library: the same count under the pilot's name.
  await go(page, '/library');
  await expect(page.getByRole('button', { name: new RegExp(name) })).toContainText(`${b.progress.done + 1} of ${b.progress.total} on file`);

  // And back again: required again, audited both ways.
  await api.del(`/pilots/${pid}/items/${item.itemId}/not-applicable`);
  expect((await api.get(`/pilots/${pid}`)).progress.na).toBe(0);
  expect(errors).toEqual([]);

  // The invite: setting the password signs the pilot in (two-step first, if it is on) and opens the phone app,
  // where what they send is split from what the office files.
  const ctx = await browser.newContext({ baseURL: page.url().replace(/\/library.*$/, ''), ignoreHTTPSErrors: true, timezoneId: 'America/Winnipeg', serviceWorkers: 'block', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const phone = await ctx.newPage();
  await phone.goto(r.link!.replace(/^https:\/\/[^/]+/, ''));
  await phone.getByLabel('New password').fill('A long enough passphrase 42');
  await phone.getByLabel('Type it again').fill('A long enough passphrase 42');
  await phone.getByRole('button', { name: 'Set password' }).click();
  const enrol = phone.getByRole('heading', { name: 'Set up two-step sign-in' });
  await expect(enrol.or(phone.getByTestId('overall'))).toBeVisible({ timeout: 15_000 });
  if (await enrol.isVisible()) {
    await expect(phone.getByRole('link', { name: 'Open in authenticator app' })).toHaveAttribute('href', /^otpauth:\/\/totp\//);
    await phone.screenshot({ path: shot('3-two-step-on-phone') });
    await phone.getByText('Neither works?').click();
    const secret = (await phone.locator('details code').textContent())!.trim();
    saveSecret(email, secret);
    await phone.getByLabel('Six-digit code').fill(totp(secret));
    await phone.getByRole('button', { name: 'Turn on and sign in' }).click();
  }
  await expect(phone.getByTestId('overall')).toBeVisible({ timeout: 15_000 });
  await expect(phone.getByTestId('progress')).toContainText(`0 of ${b.progress.total} on file`);
  await expect(phone.getByTestId('todo')).toContainText('Missing');
  await expect(phone.getByTestId('office-missing')).toContainText('for the office to file');
  // What the office files is a number to open, not in the way of what the pilot does.
  const office = (await api.get(`/pilots/${pid}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.by === 'office' && i.status === 'missing');
  await expect(phone.getByRole('button', { name: new RegExp(office.name) })).toHaveCount(0);
  await phone.screenshot({ path: shot('4-phone-split'), fullPage: true });
  await ctx.close();
});
