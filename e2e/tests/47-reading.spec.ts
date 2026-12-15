// The document reader: a page counts as seen while it is still on screen, so the only page of a memo (and the last
// page of any document) unlocks signing without having to leave it (found on the beta, 14 December 2026).
import { test, expect, ADMIN, pageAs } from '../lib';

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
