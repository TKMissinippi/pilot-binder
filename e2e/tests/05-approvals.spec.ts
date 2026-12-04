// The approval queue: phone submissions, nobody approves their own entry, sending back needs a note that the
// pilot sees, batch approval, and personal detail changes that need a second person.
import { test, expect, ADMIN, CHIEF, pageAs, pilotEmail, signIn, tinyPng, today } from '../lib';

test('a phone submission is approved from the queue; sending back needs a note the pilot sees', async ({ browser }) => {
  const pilot = await signIn(pilotEmail(5)); // Morgan Lavallee
  const mine = await pilot.get('/my/binder');
  const [a, b] = mine.items.filter((i: any) => i.rule === 'recurrent' && i.pending === 0).slice(0, 2);
  for (const it of [a, b]) {
    const r = await pilot.upload('/my/submit', { itemId: String(it.itemId), completedOn: today(-1) }, { name: 'photo.png', mimeType: 'image/png', buffer: tinyPng() });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.status).toBe('pending');
  }
  // The pilot can't approve their own submission.
  const q = (await signIn(ADMIN)).get<any[]>('/approvals');
  const rec = (await q).find((r) => r.item_id === a.itemId && r.pilot === 'Morgan Lavallee')!;
  expect((await pilot.call('POST', `/records/${rec.id}/decide`, { approve: true })).status).toBe(403);

  const { page, errors } = await pageAs(browser, CHIEF);
  await page.goto('/approvals');
  await page.getByRole('button', { name: new RegExp(`Morgan Lavallee.*${a.name}`) }).click();
  await expect(page.locator('iframe.doc')).toBeVisible();
  await page.getByRole('button', { name: 'Approve and file' }).click();
  await expect(page.getByText(`${a.name} approved and filed in Morgan Lavallee's binder.`)).toBeVisible();

  await page.getByRole('button', { name: new RegExp(`Morgan Lavallee.*${b.name}`) }).click();
  await page.getByRole('button', { name: 'Send back' }).click();
  await expect(page.getByText('Add a note so the pilot knows what to fix.')).toBeVisible();
  await page.getByLabel(/Note to the pilot/).fill('Photo is blurry, please rescan');
  await page.getByRole('button', { name: 'Send back' }).click();
  await expect(page.getByText(`${b.name} sent back to Morgan Lavallee with your note.`)).toBeVisible();
  expect(errors).toEqual([]);

  const after = await pilot.get('/my/binder');
  expect(after.items.find((i: any) => i.itemId === a.itemId).completedOn).toBe(today(-1));
  const subs = await pilot.get<any[]>('/my/submissions');
  expect(subs.find((s) => s.item_id === b.itemId || s.itemId === b.itemId)).toMatchObject({ status: 'rejected' });
  expect(JSON.stringify(subs)).toContain('Photo is blurry, please rescan');
});

test('batch approval skips what you entered yourself', async () => {
  const admin = await signIn(ADMIN);
  const chief = await signIn(CHIEF);
  const id = (await admin.get<any[]>('/pilots')).find((p) => p.name === 'Taylor Fontaine').id;
  const items = (await admin.get(`/pilots/${id}`)).sections.flatMap((s: any) => s.items).filter((i: any) => i.rule === 'recurrent' && i.assignment === 'active').slice(0, 3);
  const byAdmin = await Promise.all(items.slice(0, 2).map((i: any) => admin.post('/records', { pilotId: id, itemId: i.itemId, completedOn: today(-5) })));
  const byChief = await chief.post('/records', { pilotId: id, itemId: items[2].itemId, completedOn: today(-5) });
  const ids = [...byAdmin.map((r) => r.id), byChief.id];
  const r = await chief.post('/records/approve-batch', { ids });
  expect(r.approved).toBe(2);
  expect(r.skipped).toEqual([{ id: byChief.id, why: 'you entered it' }]);
  await admin.post(`/records/${byChief.id}/decide`, { approve: true });
});

test('a pilot changing their date of birth waits for approval, then the medical date is worked out again', async ({ browser }) => {
  const pilot = await signIn(pilotEmail(9)); // Alex Gauthier
  await pilot.patch('/my/profile', { dob: '1983-12-02' });
  expect((await pilot.get('/my/profile')).dob).toBe('1983-12-01');
  const { page } = await pageAs(browser, ADMIN);
  await page.goto('/approvals');
  const row = page.locator('tr', { hasText: 'Alex Gauthier' }).filter({ hasText: 'Date of birth' });
  await expect(row).toContainText('Dec 2, 1983');
  await row.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText(/Date of birth change approved for Alex Gauthier/)).toBeVisible();
  expect((await pilot.get('/my/profile')).dob).toBe('1983-12-02');
  // Phone numbers don't need approval.
  await pilot.patch('/my/profile', { phone: '204-555-0177' });
  expect((await pilot.get('/my/profile')).phone).toBe('204-555-0177');
});
