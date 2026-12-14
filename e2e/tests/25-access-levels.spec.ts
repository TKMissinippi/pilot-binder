// Access levels: an admin sets what each kind of access can do. Admins approve their own entries (marked), the
// chief pilot does once it is switched on from the screen, a training captain never, and fixed rules stay fixed.
import { test, expect, ADMIN, CHIEF, TC, pageAs, signIn, today } from '../lib';

async function someItems(api: any, pilot: string, n: number) {
  const id = (await api.get('/pilots')).find((p: any) => p.name === pilot).id as number;
  const items = (await api.get(`/pilots/${id}`)).sections.flatMap((s: any) => s.items).filter((i: any) => i.rule === 'recurrent' && i.assignment === 'active' && !i.personal && i.pending === 0);
  return { id, items: items.slice(0, n) as any[] };
}

test('an admin approves a record they entered, and the queue and the audit log say so', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const { id, items } = await someItems(api, 'Sam Okafor', 1);
  const rec = await api.post('/records', { pilotId: id, itemId: items[0].itemId, completedOn: today(-3) });
  await page.goto('/approvals');
  const row = page.getByRole('button', { name: new RegExp(`Sam Okafor.*${items[0].name}`) });
  await expect(row).toContainText('Entered by you');
  await row.click();
  await expect(page.getByTestId('own-entry')).toContainText('Approving skips the second check');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('status')).toBeVisible();
  const hist = await api.get<any[]>(`/pilots/${id}/items/${items[0].itemId}/history`);
  expect(hist.find((r) => r.id === rec.id)).toMatchObject({ status: 'approved' });
  await page.goto('/audit');
  await expect(page.getByText(`approved ${items[0].name} for Sam Okafor (entered and approved by the same person).`).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('the chief pilot is switched on from the screen, with a confirmation; fixed rules cannot be changed', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const chief = await signIn(CHIEF);
  const { id, items } = await someItems(admin, 'Riley Desjarlais', 2);
  const first = await chief.post('/records', { pilotId: id, itemId: items[0].itemId, completedOn: today(-3) });
  expect((await chief.call('POST', `/records/${first.id}/decide`, { approve: true })).status).toBe(403);

  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/admin-tools');
  await page.getByRole('button', { name: /Access levels/ }).click();
  await expect(page.getByRole('heading', { name: 'Access levels' })).toBeVisible();
  const kinds = page.getByRole('navigation', { name: 'Kinds of access' });
  await expect(kinds.getByRole('button', { name: /Chief Pilot/ })).toHaveAttribute('aria-current', 'true');
  const own = page.locator('[data-rule=approveOwn]');
  await expect(own.getByRole('combobox')).toHaveAttribute('title', 'A record they entered waits for another person to approve it.');
  await expect(page.getByRole('button', { name: 'Save Chief Pilot' })).toBeDisabled();
  await own.getByRole('combobox').selectOption('yes');
  await expect(own.getByRole('combobox')).toHaveAttribute('title', /The audit pack marks it "entered and approved by the same person"\./);
  // Leaving with an unsaved change is stopped, with a reason.
  await kinds.getByRole('button', { name: /Training Captain/ }).click();
  await expect(page.getByRole('status')).toContainText('Save or undo your change to Chief Pilot first.');
  await page.getByRole('button', { name: 'Save Chief Pilot' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('Needs someone else → Can approve');
  await expect(dlg).toContainText('removes the second check for Chief Pilot');
  await dlg.getByRole('button', { name: 'Yes, save' }).click();
  await expect(page.getByRole('status')).toContainText('Chief Pilot saved.');
  expect((await chief.call('POST', `/records/${first.id}/decide`, { approve: true })).status).toBe(200);

  // A training captain's entries always need a second person: shown as fixed, and refused by the server.
  await kinds.getByRole('button', { name: /Training Captain/ }).click();
  await expect(own.getByRole('combobox')).toHaveCount(0);
  await expect(own).toContainText('Fixed');
  await expect(own.locator('.level-fixed')).toHaveAttribute('title', "Fixed. A training captain's entries always need a second person.");
  await expect(page.locator('[data-rule=personalDocs] .level-fixed')).toHaveAttribute('title', /Fixed to protect personal documents\./);
  expect((await admin.call('PUT', '/access-levels/training_captain', { values: { approveOwn: 'yes' } })).status).toBe(400);
  expect((await chief.call('PUT', '/access-levels/chief_pilot', { values: { approveOwn: 'yes' } })).status).toBe(403);
  const tc = await signIn(TC);
  const mine = await someItems(tc, 'Alex Gauthier', 1);
  const byTc = await tc.post('/records', { pilotId: mine.id, itemId: mine.items[0].itemId, completedOn: today(-2) });
  expect((await tc.call('POST', `/records/${byTc.id}/decide`, { approve: true })).status).toBe(403);
  await admin.post(`/records/${byTc.id}/decide`, { approve: true });

  // Put back, so the chief pilot needs someone else again.
  await kinds.getByRole('button', { name: /Chief Pilot/ }).click();
  await own.getByRole('combobox').selectOption('no');
  await page.getByRole('button', { name: 'Save Chief Pilot' }).click();
  await dlg.getByRole('button', { name: 'Yes, save' }).click();
  await expect(page.getByRole('status')).toContainText('Chief Pilot saved.');
  const second = await chief.post('/records', { pilotId: id, itemId: items[1].itemId, completedOn: today(-3) });
  expect((await chief.call('POST', `/records/${second.id}/decide`, { approve: true })).status).toBe(403);
  await admin.post(`/records/${second.id}/decide`, { approve: true });
  expect(errors).toEqual([]);
});
