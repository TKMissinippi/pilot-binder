// A King Air captain moves to the C550 as F/O (Taiyo, 5 Dec 2026): the editor shows what stays, what is new and what
// is kept on file; the binder keeps the BE20 records under Archive; mixed seats on two aircraft ask which positions.
import { test, expect, ADMIN, pageAs } from '../lib';

test('switch a King Air captain to C550 Garmin F/O without losing anything they hold', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const pilots = await api.get<any[]>('/pilots');
  const alex = pilots.find((p) => p.name === 'Alex Gauthier')!; // demo: BE20 Captain, records on file
  const before = await api.get<any>(`/pilots/${alex.id}`);
  const held = before.sections.flatMap((s: any) => s.items).filter((i: any) => i.record && /^BE20 /.test(i.name));
  expect(held.length).toBeGreaterThan(0);
  await page.goto(`/pilots/${alex.id}`);
  await page.getByRole('button', { name: 'Edit tags' }).click();
  const dlg = page.getByRole('dialog', { name: 'Edit tags' });
  // Ticking C550 Garmin and F/O beside BE20 and Captain would make four positions: the editor asks which.
  await dlg.getByRole('button', { name: 'C550 Garmin', exact: true }).click();
  await dlg.getByRole('button', { name: 'F/O', exact: true }).click();
  const which = dlg.getByTestId('which-positions');
  await expect(which).toBeVisible();
  await expect(dlg.getByRole('button', { name: 'Save tags' })).toBeDisabled();
  await expect(which.getByRole('button')).toHaveText(['BE20 Captain', 'BE20 F/O', 'C550 Garmin Captain', 'C550 Garmin F/O', 'Use these positions']);
  await which.getByRole('button', { name: 'C550 Garmin F/O', exact: true }).click();
  await which.getByRole('button', { name: 'Use these positions' }).click();
  await expect(which).toHaveCount(0);
  // Only C550 Garmin F/O was picked, so that is the one position now.
  const pv = dlg.getByTestId('switch-preview');
  await expect(pv).toContainText('BE20 Captain → C550 Garmin F/O');
  await expect(dlg.getByTestId('stays')).toContainText('Stays required (50)');
  await expect(dlg.getByRole('heading', { name: 'New for C550 Garmin F/O (16)' })).toBeVisible();
  await expect(dlg.getByRole('heading', { name: 'No longer required (17)' })).toBeVisible();
  await expect(pv).toContainText('Kept in the binder under Archive. Nothing is deleted.');
  await dlg.screenshot({ path: '.state/tag-switch-preview.png' });
  await dlg.getByRole('button', { name: 'Save tags' }).click();
  await expect(page.getByText(/50 items stay, 16 new for C550 Garmin F\/O.*17 no longer required and kept on file/)).toBeVisible();
  // The BE20 records are still there, under Archive, with their dates and why.
  await page.getByRole('navigation', { name: 'Binder sections' }).getByRole('button', { name: /^Archive/ }).click();
  const row = page.locator('.item-row', { hasText: held[0].name });
  await expect(row).toContainText('No longer required since');
  await expect(row).toContainText('BE20 Captain to C550 Garmin F/O');
  const after = await api.get<any>(`/pilots/${alex.id}`);
  for (const h of held) expect(after.sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === h.itemId)).toMatchObject({ assignment: 'archived', record: { id: h.record.id } });
  await page.screenshot({ path: '.state/tag-switch-archive.png', fullPage: true });
  // Back to BE20 Captain: everything as before.
  await api.put(`/pilots/${alex.id}/tags`, { tagIds: before.tags.filter((t: any) => t.how === 'given').map((t: any) => t.id) });
  const back = await api.get<any>(`/pilots/${alex.id}`);
  const strip = (b: any) => b.sections.flatMap((s: any) => s.items).filter((i: any) => i.assignment === 'active').map((i: any) => [i.itemId, i.status, i.record?.id ?? null]).sort();
  expect(strip(back)).toEqual(strip(before));
  expect(errors).toEqual([]);
});
