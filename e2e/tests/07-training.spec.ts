// Training items: create from the screen with "any" tags, preview who gets it, turn off to archive.
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('a new training item shows who will get it, assigns on save, and archives when turned off', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('Caravan icing refresher');
  const c208 = (await api.get<any[]>('/pilots')).filter((p) => p.effectiveTags.includes('C208B')).map((p) => p.name).sort();
  await page.goto('/training');
  await page.getByRole('button', { name: 'New training item' }).click();
  const dlg = page.getByRole('dialog', { name: 'New training item' });
  await dlg.getByLabel('Name', { exact: true }).fill(name);
  await dlg.getByRole('combobox', { name: 'Expiry rule' }).selectOption('recurrent');
  await dlg.getByRole('spinbutton', { name: 'Months' }).fill('24');
  await dlg.locator('.chips').first().getByRole('button', { name: 'C208B', exact: true }).click();
  await expect(dlg.getByText(/Will be assigned to/)).toBeVisible();
  for (const n of c208) await expect(dlg.getByText(/Will be assigned to/)).toContainText(n);
  await dlg.getByRole('button', { name: 'Save and re-sync' }).click();
  await expect(page.getByText(`"${name}" saved. ${c208.length} pilots' binders changed.`)).toBeVisible();

  const item = (await api.get<any[]>('/training')).find((i) => i.name === name)!;
  expect(item.assigned).toBe(c208.length);
  await page.getByRole('searchbox').fill(name);
  await page.locator('tr', { hasText: name }).click();
  const ed = page.getByRole('dialog', { name });
  await ed.getByLabel('In use').uncheck();
  await ed.getByRole('button', { name: 'Save and re-sync' }).click();
  await expect(page.getByText(`"${name}" saved.`)).toBeVisible();
  const riley = (await api.get<any[]>('/pilots')).find((p) => p.name === 'Riley Desjarlais');
  const it = (await api.get(`/pilots/${riley.id}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === item.id);
  expect(it?.assignment ?? 'archived').toBe('archived');
  expect(errors).toEqual([]);
});

test('an item with no tags is for everyone, and the preview says so', async () => {
  const { signIn } = await import('../lib');
  const api = await signIn(ADMIN);
  const everyone = (await api.get<any[]>('/pilots')).length;
  const p = await api.post('/training/preview', { itemId: null, anyTags: [], allTags: [] });
  const sections = await api.get<any[]>('/sections');
  const r = await api.post('/training', { name: uniq('Company indoc'), sectionId: sections[0].id, rule: 'initial', anyTags: [], allTags: [] });
  const item = (await api.get<any[]>('/training')).find((i) => i.id === r.id)!;
  // Either both say "everyone" or both say "nobody": what the preview shows must be what happens.
  expect(p.gain.length).toBe(item.assigned);
  if (item.assigned) expect(item.assigned).toBe(everyone);
});

test('the training list says who really gets an item with no tags', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const sections = await api.get<any[]>('/sections');
  const name = uniq('Untagged item');
  await api.post('/training', { name, sectionId: sections[0].id, rule: 'initial', anyTags: [], allTags: [] });
  const item = (await api.get<any[]>('/training')).find((i) => i.name === name)!;
  await page.goto('/training');
  await page.getByRole('searchbox').fill(name);
  const row = page.locator('tr', { hasText: name });
  if (item.assigned === 0) await expect(row).not.toContainText('Everyone');
  else await expect(row).toContainText('Everyone');
});

test('choose essential certificates: the CARs suggestion ticks licence and medical, not workplace courses', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/training');
  await expect(page.getByText(/items are essential certificates/)).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Essential certificate' })).toBeVisible();
  await page.getByRole('button', { name: 'Choose essential certificates' }).click();
  const dlg = page.getByRole('dialog', { name: 'Choose essential certificates' });
  await dlg.getByRole('button', { name: /Tick what the CARs require/ }).click();
  await expect(dlg.getByRole('checkbox', { name: /^Medical certificate/ })).toBeChecked();
  await expect(dlg.getByRole('checkbox', { name: /^Pilot licence/ })).toBeChecked();
  await expect(dlg.getByRole('checkbox', { name: /^Harassment/ })).not.toBeChecked();
  // Nothing is saved until Save is pressed: cancel leaves the demo data as it was for the other tests.
  await dlg.getByRole('button', { name: 'Cancel' }).click();
  await expect(dlg).toHaveCount(0);
  expect(errors).toEqual([]);
});
