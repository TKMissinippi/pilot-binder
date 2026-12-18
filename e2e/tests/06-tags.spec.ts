// Tags: independent tags, combining them into positions, auto-sync of training when tags change, edit impact
// preview, and deleting with a confirmation that lists what changes.
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('create tags, combine them, a pilot with the parts gets the position and its training, delete re-syncs', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const ac = uniq('PC12');
  await page.goto('/tags');
  await page.getByRole('button', { name: 'New tag' }).click();
  let dlg = page.getByRole('dialog', { name: 'New tag' });
  await dlg.getByLabel('Name').fill(ac);
  await dlg.getByRole('combobox', { name: 'Category' }).selectOption('Aircraft');
  await dlg.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText(/Tag saved\./)).toBeVisible();

  // Combine the new aircraft with Captain; the name defaults to the parts.
  await page.getByRole('button', { name: 'Combine tags' }).click();
  dlg = page.getByRole('dialog', { name: 'Combine tags' });
  await dlg.getByRole('button', { name: ac, exact: true }).click();
  await dlg.getByRole('button', { name: 'Captain', exact: true }).click();
  await expect(dlg.getByLabel(/^Name/)).toHaveAttribute('placeholder', `${ac} Captain`);
  await dlg.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('tr', { hasText: `${ac} Captain` })).toContainText(`${ac} + Captain`);

  // A training item for that position.
  const tags = await api.get<any[]>('/tags');
  const pos = tags.find((t) => t.name === `${ac} Captain`)!;
  const acTag = tags.find((t) => t.name === ac)!;
  const sections = await api.get<any[]>('/sections');
  const item = await api.post('/training', { name: uniq('Type rating check'), sectionId: sections[10].id, rule: 'recurrent', months: 12, anyTags: [pos.id] });

  // Give Sam Okafor the two parts: the position and the item arrive by themselves.
  const sam = (await api.get<any[]>('/pilots')).find((p) => p.name === 'Sam Okafor');
  const given = (await api.get(`/pilots/${sam.id}`)).tags.filter((t: any) => t.how === 'given').map((t: any) => t.id);
  const captain = tags.find((t) => t.name === 'Captain')!.id;
  const preview = await api.post<any[]>(`/pilots/${sam.id}/tags/preview`, { tagIds: [...new Set([...given, acTag.id, captain])] });
  expect(preview.some((c) => c.itemId === item.id && c.change === 'assigned')).toBe(true);
  await api.put(`/pilots/${sam.id}/tags`, { tagIds: [...new Set([...given, acTag.id, captain])] });
  let b = await api.get(`/pilots/${sam.id}`);
  expect(b.tags.find((t: any) => t.name === `${ac} Captain`)?.how).toBe('combined');
  expect(b.sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === item.id)?.assignment).toBe('active');

  // Renaming shows who is affected (nobody, for a rename) and saves.
  await page.reload();
  await page.locator('tr', { hasText: `${ac} Captain` }).getByRole('button', { name: 'Edit' }).click();
  dlg = page.getByRole('dialog', { name: `Edit ${ac} Captain` });
  await dlg.getByLabel('Name').fill(`${ac} PIC`);
  await dlg.getByRole('button', { name: /^Save/ }).click();
  await expect(page.locator('tr', { hasText: `${ac} PIC` })).toBeVisible();

  // Deleting asks first and lists the impact; afterwards the item is archived for Sam, records kept.
  await page.locator('tr', { hasText: `${ac} PIC` }).getByRole('button', { name: 'Delete' }).click();
  dlg = page.getByRole('dialog', { name: `Delete "${ac} PIC"?` });
  await expect(dlg).toContainText('Sam Okafor');
  await dlg.getByRole('button', { name: 'Delete tag' }).click();
  await expect(page.getByText(new RegExp(`"${ac} PIC" deleted`))).toBeVisible();
  b = await api.get(`/pilots/${sam.id}`);
  expect(b.sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === item.id)?.assignment).toBe('archived');

  // Put Sam back as he was.
  await api.put(`/pilots/${sam.id}/tags`, { tagIds: given });
  expect(errors).toEqual([]);
});

test('a pilot flying different seats on different aircraft gets positions set directly, not a mix', async () => {
  const { api } = await (async () => ({ api: await (await import('../lib')).signIn(ADMIN) }))();
  const riley = (await api.get<any[]>('/pilots')).find((p) => p.name === 'Riley Desjarlais');
  const b = await api.get(`/pilots/${riley.id}`);
  const positions = b.tags.filter((t: any) => t.kind === 'combined' && t.category === 'Position').map((t: any) => t.name).sort();
  expect(positions).toEqual(['BE20 F/O', 'C208B Captain']);
  expect(positions).not.toContain('BE20 Captain');
  expect(positions).not.toContain('C208B F/O');
});
