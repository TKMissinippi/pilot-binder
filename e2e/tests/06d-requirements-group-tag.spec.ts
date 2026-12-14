// A tag that adds people (Ramp Attendant): ticking items for it keeps everyone who already needs them, and the review
// says so. Before this fix every extra narrowed the item to "All pilots with Ramp Attendant" and archived it for all.
import { test, expect, ADMIN, pageAs } from '../lib';

test('Ramp Attendant adds its holders; nobody loses an item', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  // Ramp Attendant is one of the jobs every install starts with.
  await page.goto('/requirements');
  await page.getByRole('navigation', { name: 'Tags' }).getByRole('button', { name: /^Ramp Attendant\s*\d+$/ }).click();
  await expect(page.getByText('Ticking an item makes it required for anyone with Ramp Attendant as well.')).toBeVisible();
  await page.getByRole('button', { name: /^Not required/ }).click();
  // Respirator is a Medevac item (every position with Medevac): it can be shared with Ramp Attendant too.
  for (const name of ['Pilot licence', 'Medical certificate', 'Respirator']) {
    await page.getByLabel('Search items').fill(name);
    await page.getByRole('checkbox', { name: `Ramp Attendant requires ${name}` }).first().check();
  }
  await page.getByRole('button', { name: 'Review who is affected' }).click();
  const dlg = page.getByRole('dialog', { name: 'Review before saving' });
  await expect(dlg.getByTestId('review-item').first()).toContainText('All pilots → All pilots, and anyone with Ramp Attendant');
  await expect(dlg.getByTestId('review-item').filter({ hasText: 'Respirator' })).toContainText('All pilots with Medevac → Anyone with Medevac or Ramp Attendant');
  await expect(dlg.getByTestId('review-removes')).toHaveText(/^Nobody loses an item\./);
  await page.setViewportSize({ width: 1100, height: 800 });
  await dlg.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/2-review-nobody-loses.png` : test.info().outputPath('review.png') });
  await dlg.getByRole('button', { name: /^Save/ }).click();
  await expect(page.getByText(/Saved\./)).toBeVisible();
  // Leave the shared demo as it was for the specs after this one: undo the save (the job itself stays).
  const last = (await api.get<any[]>('/tags/requirements/history'))[0];
  const undo = await api.post<{ expect: string }>('/tags/requirements/review', { changes: last.undo });
  await api.put('/tags/requirements', { changes: last.undo, expect: undo.expect, scope: 'Ramp Attendant', undoOf: last.id });
});
