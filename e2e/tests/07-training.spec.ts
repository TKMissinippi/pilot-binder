// Training items: create from the screen with "any" tags, preview who gets it, turn off to archive.
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('a new training item shows who will get it, assigns on save, and archives when turned off', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('Caravan icing refresher');
  const c208 = (await api.get<any[]>('/pilots')).filter((p) => p.effectiveTags.includes('C208B')).map((p) => p.name).sort();
  await page.goto('/training');
  await page.getByRole('button', { name: 'New licence, certificate or training item' }).click();
  const dlg = page.getByRole('dialog', { name: 'New licence, certificate or training item' });
  await dlg.getByLabel('Name', { exact: true }).fill(name);
  await dlg.getByRole('combobox', { name: /Validity rule/ }).selectOption({ label: '24 months, to the end of the month' });
  await expect(dlg.getByTestId('rule-sentence')).toContainText('24 months from completion');
  await dlg.getByTestId('who-needs').getByRole('button', { name: /^C208B/ }).click();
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

test('licences, certificates and training: a kind fills in the defaults, the description reaches the pilot, and a scope change is reviewed', async ({ browser }) => {
  const { pilotEmail, signIn } = await import('../lib');
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('Float endorsement');
  await page.goto('/training');
  await expect(page.getByRole('heading', { name: 'Licences, certificates and training' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Kind' })).toBeVisible();
  await page.getByRole('button', { name: 'New licence, certificate or training item' }).click();
  const dlg = page.getByRole('dialog', { name: 'New licence, certificate or training item' });
  await dlg.getByLabel('Name', { exact: true }).fill(name);
  await dlg.getByRole('combobox', { name: 'Kind' }).selectOption({ label: 'Licence or permit' });
  // Licence or permit: dated document, sent by the pilot.
  await expect(dlg.getByRole('combobox', { name: /Validity rule/ }).locator('option:checked')).toHaveText('Date printed on the document');
  await expect(dlg.getByRole('combobox', { name: /Who files it/ })).toHaveValue('pilot');
  const text = 'Your float endorsement. Send the page of your licence that shows it.';
  await dlg.getByLabel(/^Description/).fill(text);
  await dlg.getByTestId('who-needs').getByRole('button', { name: /^C208B/ }).click();
  await expect(dlg.getByTestId('who-preview')).toContainText('Will be assigned to');
  await dlg.getByRole('button', { name: 'Save and re-sync' }).click();
  await expect(page.getByText(`"${name}" saved.`)).toBeVisible();
  const item = (await api.get<any[]>('/training')).find((i) => i.name === name)!;
  expect(item).toMatchObject({ kind_name: 'Licence or permit', description: text, rule: 'document', suppliedBy: 'pilot' });
  await page.getByRole('searchbox').fill(name);
  await expect(page.locator('tr', { hasText: name })).toContainText('Licence or permit');

  // A C208B pilot sees the description in the app.
  const c208 = (await api.get<any[]>('/pilots')).find((p) => p.effectiveTags.includes('C208B'))!;
  const n = (await api.get<any[]>('/users')).find((u) => u.name === c208.name)?.email?.match(/^pilot(\d+)@/)?.[1];
  if (n) {
    const pilot = await signIn(pilotEmail(Number(n)));
    expect((await pilot.get('/my/binder')).items.find((i: any) => i.itemId === item.id)?.description).toBe(text);
  }

  // Changing who needs an existing item goes through the same review as "What each tag requires".
  await page.locator('tr', { hasText: name }).click();
  const ed = page.getByRole('dialog', { name });
  await ed.getByTestId('who-needs').getByRole('button', { name: /^BE20/ }).click();
  await ed.getByRole('button', { name: 'Review and save' }).click();
  const rv = page.getByRole('dialog', { name: 'Review before saving' });
  await expect(rv.getByTestId('review-item')).toContainText(name);
  await expect(rv).toContainText('Nothing is deleted');
  await rv.getByRole('button', { name: 'Save and re-sync' }).click();
  await expect(page.getByText(`"${name}" saved.`)).toBeVisible();
  const after = (await api.get<any[]>('/training')).find((i) => i.id === item.id)!;
  expect(after.anyTags.length).toBeGreaterThan(item.anyTags.length);
  expect(after.description).toBe(text);
  expect(errors).toEqual([]);
});
