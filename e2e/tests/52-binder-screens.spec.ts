// The binder screens as people use them: menus, moving between binders, numbers that keep up, archived people,
// and the phone, where menus and long links used to be cut off.
import type { Page } from '@playwright/test';
import { test, expect, ADMIN, TC, go, pageAs, pilotId, uniq, type Api } from '../lib';

const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Someone of this test's own, so nobody else's binder is changed. */
async function onboard(api: Api, tagNames = ['BE20', 'F/O']) {
  const tags = await api.get<{ id: number; name: string }[]>('/tags');
  const name = uniq('Binder Screens');
  const r = await api.post<{ pilotId: number }>('/pilots', { name, email: `${name.replace(/\s/g, '.').toLowerCase()}@demo.local`, licenceType: 'CPL', dob: '1990-05-04', singlePilotPax: false, tagIds: tagNames.map((n) => tags.find((t) => t.name === n)!.id) });
  return { id: r.pilotId, name };
}
const phone = (page: Page) => page.setViewportSize({ width: 390, height: 844 });
const wide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('going straight to another binder never shows the first person\'s forms', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const [a, b] = [await onboard(api), await onboard(api)];
  const form = (await api.get<any>('/forms/templates')).templates.find((t: any) => t.name === 'Ground training sign-off');
  await api.post('/forms/submissions', { templateId: form.id, pilotId: a.id, completedOn: '2026-11-30', result: 'fail', data: { course: 'CRM', covered: true }, examinerSignature: SIG });
  await page.goto(`/pilots/${a.id}?tab=forms`);
  await expect(page.locator('tr', { hasText: 'Ground training sign-off' })).toContainText('Not passed');
  await go(page, `/pilots/${b.id}?tab=forms`);
  await expect(page.getByRole('heading', { name: b.name })).toBeVisible();
  await expect(page.getByText('None signed yet.')).toBeVisible();
  await expect(page.getByText('Ground training sign-off')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('menus close on a press elsewhere and on Escape, and an empty one is not offered', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const id = await pilotId(api, 'Sam Okafor');
  await page.goto(`/pilots/${id}`);
  const open = page.locator('details.more-menu[open]');
  await page.locator('.row-menu summary').first().click();
  await expect(open).toHaveCount(1);
  await page.locator('.row-menu summary').nth(2).click();
  await expect(open).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(open).toHaveCount(0);
  await page.locator('.bd-more').click();
  await expect(open).toHaveCount(1);
  await page.locator('h1').click();
  await expect(open).toHaveCount(0);

  const tc = await pageAs(browser, TC);
  const [mine] = await tc.api.get<any[]>('/pilots');
  await tc.page.goto(`/pilots/${mine.id}`);
  await expect(tc.page.getByRole('tab', { name: 'Binder' })).toBeVisible();
  await expect(tc.page.locator('.bd-more')).toHaveCount(0);
});

test('the top of the binder keeps up with approvals and personal details', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const p = await onboard(api);
  const chief = (await pageAs(browser, 'chief@demo.local')).api;
  const item = (await api.get<any>(`/pilots/${p.id}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.rule !== 'document' && i.essential);
  await chief.post('/records', { pilotId: p.id, itemId: item.itemId, completedOn: '2026-12-01', documentId: null });
  await page.goto(`/pilots/${p.id}?tab=approve`);
  await expect(page.getByRole('tab', { name: 'To approve (1)' })).toBeVisible();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'To approve', exact: true })).toBeVisible();
  await expect(page.getByTestId('binder-progress')).toContainText('1 of ');

  await page.getByRole('tab', { name: 'Personal details' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Mobile phone').fill('204-555-0123');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.flash')).toHaveText(/^Saved\.Dismiss$/); // a phone number moves no medical date
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Licence type').selectOption('ATPL');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.bd-meta')).toContainText('ATPL');
  expect(errors).toEqual([]);
});

test('someone archived is neither ready nor not ready, and their sign-in has nothing to reset', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const p = await onboard(api);
  await api.post(`/pilots/${p.id}/offboard`, { reason: 'Resigned', date: '2026-12-01' });
  const active = await api.get<any[]>('/pilots');
  await page.goto('/library?show=all');
  await expect(page.locator('.pilot-row', { hasText: p.name })).toContainText('Archived');
  await expect(page.getByRole('button', { name: /^Ready/ })).toContainText(`${active.filter((x) => !x.cantFly.length).length} of ${active.length}`);
  await page.goto(`/pilots/${p.id}?tab=access`);
  await expect(page.getByText('Turned off')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset password' })).toHaveCount(0);
});

test('back to the list keeps the filters it was opened from', async ({ browser }) => {
  const { page } = await pageAs(browser, ADMIN);
  await page.goto('/library?quick=cantfly&sort=name');
  await page.locator('.pilot-row').first().click();
  await page.getByRole('button', { name: '‹ Binders' }).click();
  await expect(page).toHaveURL(/\/library\?quick=cantfly&sort=name$/);
});

test('on a phone: menus are whole, nothing runs off the side, the open tab is in view', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await phone(page);
  const p = await onboard(api);
  await page.goto(`/pilots/${p.id}`);
  await page.locator('.bd-more').click();
  // A real press: it fails if the menu is cut off or covered.
  await page.getByRole('button', { name: 'Edit tags' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.locator('.row-menu summary').last().click();
  await expect(page.locator('.row-menu[open] .menu')).toBeInViewport({ ratio: 1 });
  await page.locator('.row-menu[open]').getByRole('button', { name: 'History' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

  await page.goto(`/pilots/${p.id}?tab=access`);
  await page.getByRole('button', { name: 'Send invite again' }).click();
  await expect(page.getByText(/send this link yourself/)).toBeVisible();
  expect(await wide(page)).toBe(0);
  await expect(page.getByRole('tab', { name: 'Sign-in and access' })).toBeInViewport({ ratio: 1 });

  // The invite link after onboarding is one long word.
  await page.goto('/library');
  await page.getByRole('button', { name: 'Onboard staff' }).click();
  const d = page.getByRole('dialog');
  const name = uniq('Phone Onboard');
  await d.getByRole('button', { name: 'Ramp Attendant', exact: true }).click();
  await d.getByLabel('Full name').fill(name);
  await d.getByLabel('Email').fill(`${name.replace(/\s/g, '.').toLowerCase()}@demo.local`);
  await d.getByRole('button', { name: 'Create and invite' }).click();
  await expect(page.locator('.bd-flash')).toContainText('/welcome#');
  expect(await wide(page)).toBe(0);
  expect(errors).toEqual([]);
});

test('flip through: the open section\'s tab stays in view', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  await page.goto(`/pilots/${await pilotId(api, 'Sam Okafor')}`);
  await page.getByRole('button', { name: 'Flip through' }).click();
  await expect(page.getByRole('article', { name: 'Cover' })).toBeVisible();
  await page.locator('.book-body').evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await page.keyboard.press('End');
  await expect(page.locator('.book-tab.on')).toBeInViewport({ ratio: 0.9 });
  await page.keyboard.press('Home');
  await expect(page.locator('.book-tab.on')).toHaveText('Cover');
  await expect(page.locator('.book-tab.on')).toBeInViewport({ ratio: 0.9 });
  await page.getByRole('button', { name: 'List', exact: true }).click();
});

test('a record half filled in stays when the scanner can\'t open because PTR was updated', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const who = await onboard(api);
  const binder = await api.get<any>(`/pilots/${who.id}`);
  const sec = binder.sections.find((s: any) => s.items.some((i: any) => i.rule === 'recurrent'));
  const item = sec.items.find((i: any) => i.rule === 'recurrent');
  await page.goto(`/pilots/${who.id}`);
  await page.evaluate(() => { (window as any).stillHere = true; });
  await page.getByRole('navigation', { name: 'Binder sections' }).getByRole('button', { name: new RegExp(`^${sec.num}`) }).click();
  await page.locator(`#item-${item.itemId}`).getByRole('button', { name: 'Add record' }).click();
  const dlg = page.getByRole('dialog', { name: `Add record: ${item.name}` });
  await dlg.getByLabel('Date completed').fill('2026-03-15');
  await dlg.getByLabel('Note').fill('Half filled in');
  // The new version is installed: the scanner's file from the version this page came from is gone.
  await page.route(/\/assets\/ScanCapture-[^/]+\.js$/, (r) => r.fulfill({ status: 404, body: '' }));
  await dlg.getByRole('button', { name: 'Scan with camera' }).click();
  await expect(dlg.getByTestId('screen-stale')).toContainText('PTR may have been updated');
  await expect(dlg.getByLabel('Note')).toHaveValue('Half filled in');
  await expect(dlg.getByLabel('Date completed')).toHaveValue('2026-03-15');
  expect(await page.evaluate(() => (window as any).stillHere)).toBe(true);
  // It can still be saved, with a file or without one.
  await expect(dlg.getByRole('button', { name: 'Save for approval' })).toBeEnabled();
});
