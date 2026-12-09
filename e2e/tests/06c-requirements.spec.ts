// What each tag requires: the mock-up's path. BE20 drops 1300 Differences and gains TKS Training; review who is
// affected, save, the binder shows the archive and Not done, the audit sentence, then Undo through the same review.
import { test, expect, ADMIN, pageAs } from '../lib';

test('BE20: remove 1300 Differences, add TKS Training, review, save, Undo', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const alex = (await api.get<any[]>('/pilots')).find((p) => p.name === 'Alex Gauthier')!; // BE20 Captain
  const before = await api.get<any>(`/pilots/${alex.id}`);
  const items = (b: any) => b.sections.flatMap((s: any) => s.items);
  await page.goto('/requirements');
  await page.getByRole('navigation', { name: 'Tags' }).getByRole('button', { name: /^BE20\s*\d+$/ }).click();
  await expect(page.getByTestId('scope-title')).toHaveText('BE20 requires 67 items');
  await page.getByLabel('Search items').fill('1300');
  await page.getByRole('checkbox', { name: 'BE20 requires 1300 Differences' }).uncheck();
  await page.getByRole('button', { name: /^Not required/ }).click();
  await page.getByLabel('Search items').fill('TKS');
  await page.getByRole('checkbox', { name: 'BE20 requires TKS Training' }).check();
  await expect(page.getByTestId('save-bar')).toContainText('2 changes not saved');
  await page.getByRole('button', { name: 'Review who is affected' }).click();
  const dlg = page.getByRole('dialog', { name: 'Review before saving' });
  await expect(dlg.getByTestId('review-item')).toHaveCount(2);
  await expect(dlg.getByTestId('review-item').filter({ hasText: '1300 Differences' })).toContainText('Alex Gauthier');
  await expect(dlg.getByTestId('review-item').filter({ hasText: 'TKS Training' })).toContainText(/Alex Gauthier: (will show Not done|already on file)/);
  await expect(dlg).toContainText('Nothing is deleted.');
  await dlg.getByRole('button', { name: /^Save and re-sync \d+ pilots?$/ }).click();
  await expect(page.getByText(/Saved\. \d+ pilots? re-synced\. No records were deleted\./)).toBeVisible();
  const after = await api.get<any>(`/pilots/${alex.id}`);
  expect(items(after).find((i: any) => i.name === 'TKS Training')).toMatchObject({ assignment: 'active' });
  const was1300 = items(before).find((i: any) => i.name === '1300 Differences');
  const now1300 = items(after).find((i: any) => i.name === '1300 Differences');
  expect(now1300.assignment).toBe('archived');
  if (was1300.record) expect(now1300.record.id).toBe(was1300.record.id);
  // The audit sentence, and Undo through the same review.
  await page.getByText(/^Recent changes/).click();
  const entry = page.locator('li', { hasText: 'changed what tags require for BE20: − 1300 Differences, + TKS Training' });
  await expect(entry).toContainText('no records deleted');
  await entry.getByRole('button', { name: 'Undo' }).click();
  await expect(dlg.getByTestId('review-item')).toHaveCount(2);
  await dlg.getByRole('button', { name: /^Save and re-sync/ }).click();
  await expect(page.getByText(/Saved\./)).toBeVisible();
  const back = await api.get<any>(`/pilots/${alex.id}`);
  const strip = (b: any) => items(b).filter((i: any) => i.assignment === 'active').map((i: any) => [i.itemId, i.status, i.record?.id ?? null]).sort();
  expect(strip(back)).toEqual(strip(before));
  expect(errors).toEqual([]);
});
