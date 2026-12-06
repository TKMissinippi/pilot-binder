// A tag that adds people (Ramp Attendant): ticking items for it keeps everyone who already needs them, and the review
// says so. Before this fix every extra narrowed the item to "All pilots with Ramp Attendant" and archived it for all.
import { test, expect, ADMIN, pageAs } from '../lib';

test('Ramp Attendant adds its holders; nobody loses an item', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const ra = (await api.post<{ id: number }>('/tags', { name: 'Ramp Attendant', kind: 'independent', category: 'Department' })).id;
  await page.goto('/requirements');
  await page.getByRole('navigation', { name: 'Tags' }).getByRole('button', { name: /^Ramp Attendant\s*\d+$/ }).click();
  await expect(page.getByText('Ticking an item makes it required for anyone with Ramp Attendant as well.')).toBeVisible();
  await page.getByRole('button', { name: /^Not required/ }).click();
  for (const name of ['Pilot licence', 'Medical certificate']) {
    await page.getByLabel('Search items').fill(name);
    await page.getByRole('checkbox', { name: `Ramp Attendant requires ${name}` }).first().check();
  }
  await page.getByRole('button', { name: 'Review who is affected' }).click();
  const dlg = page.getByRole('dialog', { name: 'Review before saving' });
  await expect(dlg.getByTestId('review-item').first()).toContainText('All pilots → All pilots, and anyone with Ramp Attendant');
  await expect(dlg.getByTestId('review-removes')).toHaveText(/^Nobody loses an item\./);
  await page.setViewportSize({ width: 1100, height: 800 });
  await dlg.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/2-review-nobody-loses.png` : test.info().outputPath('review.png') });
  await dlg.getByRole('button', { name: /^Save/ }).click();
  await expect(page.getByText(/Saved\./)).toBeVisible();
  // The tag says what ticking items for it does, and can be set to narrow instead (Medevac-style).
  await page.goto('/tags');
  await page.getByRole('row', { name: /Ramp Attendant/ }).getByRole('button', { name: 'Edit' }).click();
  const ed = page.getByRole('dialog', { name: 'Edit Ramp Attendant' });
  await expect(ed.getByTestId('tag-requires').getByRole('radio', { name: /Add its holders/ })).toBeChecked();
  if (process.env.SHOT_DIR) await ed.screenshot({ path: `${process.env.SHOT_DIR}/1-tag-setting.png` });
  await ed.getByRole('button', { name: 'Cancel' }).click();
  // Leave the shared demo as it was for the specs after this one.
  await api.del(`/tags/${ra}?confirm=1`);
});
