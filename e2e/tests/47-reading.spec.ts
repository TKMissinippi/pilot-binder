// The document reader: a page counts as seen while it is still on screen, so the only page of a memo (and the last
// page of any document) unlocks signing without having to leave it (found on the beta, 14 December 2026).
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('a one-page memo can be read and signed', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const memo = await api.post('/reading/memo', { title: 'One-page memo (e2e)', rev: 'Rev 1', to: 'Everyone', from: 'E2E', body: 'Read this one page, then sign.' });
  const doc = await api.post('/reading', {
    title: 'One-page memo (e2e)', kind: 'sign', category: 'Memo', audience: { kind: 'roles', roles: ['admin'], tags: [] },
    dueDays: 14, remindBefore: [], remindEvery: null, tellChief: false, notCurrent: false,
    revision: { file: memo.file, rev: 'Rev 1', note: null, memo: { to: 'Everyone', from: 'E2E', body: 'Read this one page, then sign.' } }, publish: true,
  });
  expect(doc.id).toBeTruthy();
  await page.goto('/my-reading');
  await page.getByRole('button', { name: /One-page memo \(e2e\)/ }).click();
  await expect(page.locator('.rd-sheet img:not(.rd-loading)')).toBeVisible();
  // Stays on the only page; signing unlocks once it has been on screen a moment.
  await expect(page.getByText('1 of 1 pages seen')).toBeVisible({ timeout: 8000 });
  const sign = page.getByRole('button', { name: /I have read and understood/ });
  await expect(sign).toBeEnabled();
  expect(errors).toEqual([]);
});

test('a memo is written and sent in two steps, and only the late person is reminded', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const title = uniq('Winter parking');
  await page.goto('/reading');
  await page.getByRole('button', { name: 'Add document' }).click();
  await page.getByRole('button', { name: 'Write a memo' }).click();
  const next = page.getByRole('button', { name: 'Continue' });
  await expect(next).toBeDisabled();
  await page.getByLabel('Subject').fill(title);
  const text = page.getByLabel('Memo', { exact: true });
  await text.fill('Park in the south lot');
  await page.getByRole('button', { name: 'Bullets' }).click();
  await expect(text).toHaveValue('- Park in the south lot');
  await next.click();
  await page.getByRole('group', { name: 'For', exact: true }).getByRole('button', { name: 'Role' }).click();
  // Nobody picked yet: it cannot be sent.
  await expect(page.getByRole('button', { name: /^Publish/ })).toBeDisabled();
  await page.getByRole('group', { name: 'Roles' }).getByRole('button', { name: 'Pilots' }).click();
  await page.getByRole('button', { name: /^Publish to \d+ people$/ }).click();
  await expect(page.getByText(/^Published\. \d+ people notified\.$/)).toBeVisible();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();

  // Its settings are changed from the document, the title too.
  await page.getByRole('button', { name: 'Change', exact: true }).click();
  await page.getByLabel('Title').fill(`${title} (south lot)`);
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: `${title} (south lot)` })).toBeVisible();

  // One person reminded: the audit log and the other people's lines say nobody else was.
  const id = Number(new URL(page.url()).pathname.split('/')[2]);
  const before = (await api.get(`/reading/${id}`)).people as { userId: number; name: string; remindedAt: string | null }[];
  const row = page.locator('.dl-person', { hasText: before[0].name });
  await row.getByRole('button', { name: 'Remind' }).click();
  await expect(row.getByRole('button', { name: '✓ Reminded' })).toBeDisabled();
  const after = (await api.get(`/reading/${id}`)).people as typeof before;
  expect(after.filter((p) => p.remindedAt).map((p) => p.name)).toEqual([before[0].name]);
  await api.post(`/reading/${id}/archive`, { archived: true });
  expect(errors).toEqual([]);
});
