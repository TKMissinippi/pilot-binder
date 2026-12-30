// The approval queue: phone submissions, nobody approves their own entry, sending back needs a note that the
// pilot sees, batch approval, and personal detail changes that need a second person.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, ADMIN, CHIEF, TC, pageAs, pilotEmail, signIn, tinyPng, today } from '../lib';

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
  // A photo is fitted to the box (in an iframe it showed at full size, only its corner visible); PDFs stay in an iframe.
  const photo = page.locator('.doc-img img');
  await expect(photo).toBeVisible();
  await expect.poll(() => photo.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
  const [box, img] = await Promise.all([page.locator('.doc-img').boundingBox(), photo.boundingBox()]);
  expect(img!.width).toBeLessThanOrEqual(box!.width + 1);
  expect(img!.height).toBeLessThanOrEqual(box!.height + 1);
  // A note typed for one record stays with it: opening another record starts with an empty note.
  const note = page.getByLabel(/^Note to/);
  await note.fill('Only about the first one');
  await page.getByRole('button', { name: new RegExp(`Morgan Lavallee.*${b.name}`) }).click();
  await expect(page.getByRole('heading', { name: b.name, exact: true })).toBeVisible();
  await expect(note).toHaveValue('');
  await page.getByRole('button', { name: new RegExp(`Morgan Lavallee.*${a.name}`) }).click();
  await expect(note).toHaveValue('Only about the first one');
  await note.fill('');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText(`${a.name} approved and filed in Morgan Lavallee's binder.`)).toBeVisible();

  await page.getByRole('button', { name: new RegExp(`Morgan Lavallee.*${b.name}`) }).click();
  // Sending back asks for the reason where the button is, and nothing is sent without one.
  await page.getByRole('button', { name: 'Send back', exact: true }).click();
  const why = page.getByLabel('Reason for sending it back');
  await expect(why).toBeFocused();
  await page.getByRole('button', { name: /^Send back to / }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'A reason is needed' })).toBeVisible();
  await expect(page.getByRole('button', { name: new RegExp(`Morgan Lavallee.*${b.name}`) })).toBeVisible(); // still in the queue
  await page.getByRole('button', { name: 'Blurry or cut off' }).click();
  await expect(why).toHaveValue(/blurry/);
  await why.fill('Photo is blurry, please rescan');
  await page.getByRole('button', { name: /^Send back to / }).click();
  await expect(page.getByText(`${b.name} sent back to Morgan Lavallee with your reason. They see it under Sent for approval.`)).toBeVisible();
  expect(errors).toEqual([]);

  const after = await pilot.get('/my/binder');
  expect(after.items.find((i: any) => i.itemId === a.itemId).completedOn).toBe(today(-1));
  const subs = await pilot.get<any[]>('/my/submissions');
  expect(subs.find((s) => s.item_id === b.itemId || s.itemId === b.itemId)).toMatchObject({ status: 'rejected' });
  expect(JSON.stringify(subs)).toContain('Photo is blurry, please rescan');
  // The pilot's own list of what they sent: one approved (by whom), one sent back with the reason. No documents.
  const sent = await pilot.get<{ needsYou: number; entries: any[] }>('/my/sent?own=1');
  expect(sent.needsYou).toBe(1);
  expect(sent.entries.find((e) => e.itemId === b.itemId)).toMatchObject({ result: 'sent_back', reason: 'Photo is blurry, please rescan', decidedBy: 'Demo Chief Pilot', sentAgain: false });
  expect(sent.entries.find((e) => e.itemId === a.itemId)).toMatchObject({ result: 'approved', decidedBy: 'Demo Chief Pilot' });
  expect(JSON.stringify(sent)).not.toMatch(/document/i);

  // A result link (as a notice carries it) opens the result in the pilot app, with the reason.
  const back = sent.entries.find((e) => e.itemId === b.itemId);
  const phone = await pageAs(browser, pilotEmail(5));
  await phone.page.goto(`/sent/${back.key}`);
  await phone.page.waitForURL(new RegExp(`/pilot/sent/${back.key}$`));
  await expect(phone.page.getByTestId('sent-result')).toContainText('Sent back');
  await expect(phone.page.getByTestId('sent-reason')).toContainText('Photo is blurry, please rescan');
  await expect(phone.page.getByTestId('sent-reason')).toContainText('Demo Chief Pilot');
  await expect(phone.page.getByTestId('sent-detail')).toContainText('Not filed');
  // The status screen says so at the top, and the list groups what needs the pilot, what waits and what was approved.
  await phone.page.goto('/pilot/');
  await expect(phone.page.getByTestId('sent-back-alert')).toContainText(b.name);
  await phone.page.goto('/pilot/sent');
  await expect(phone.page.getByTestId('sent-needs')).toContainText(b.name);
  await expect(phone.page.getByTestId('sent-approved')).toContainText(a.name);
  await phone.page.getByTestId('sent-approved').getByRole('button', { name: new RegExp(a.name) }).click();
  await expect(phone.page.getByTestId('sent-result')).toContainText('Approved');
  await expect(phone.page.getByTestId('sent-detail')).toContainText('Checked by Demo Chief Pilot');
  expect(phone.errors).toEqual([]);
});

test('staff see what they entered under Sent for approval: waiting, approved, or sent back with the reason', async ({ browser }) => {
  const tc = await signIn(TC);
  const chief = await signIn(CHIEF);
  const pilots = await tc.get<any[]>('/pilots');
  const p = pilots.find((x) => x.name === 'Alex Gauthier')!;
  const items = (await tc.get<any>(`/pilots/${p.id}`)).sections.flatMap((x: any) => x.items).filter((i: any) => i.rule === 'recurrent' && i.assignment === 'active' && !i.pending).slice(0, 3);
  const recs = [];
  for (const i of items) recs.push(await tc.post<any>('/records', { pilotId: p.id, itemId: i.itemId, completedOn: today(-2) }));
  await chief.post(`/records/${recs[0].id}/decide`, { approve: true });
  await chief.post(`/records/${recs[1].id}/decide`, { approve: false, note: 'Wrong aircraft type on the certificate' });

  const { page, errors } = await pageAs(browser, TC);
  await page.goto('/sent');
  await expect(page.getByRole('heading', { name: 'Sent for approval', exact: true })).toBeVisible();
  // Sent for approval is a tab of Approvals, with the number that needs them.
  await expect(page.getByRole('tablist', { name: 'Approvals' }).getByRole('tab', { name: /Sent by you/ })).toContainText('1');
  await expect(page.getByTestId('sent-needs')).toContainText(items[1].name);
  await expect(page.getByTestId('sent-waiting')).toContainText(items[2].name);
  await expect(page.getByTestId('sent-approved')).toContainText(items[0].name);
  // The one that needs them is open: the reason and who gave it.
  await expect(page.getByTestId('sent-reason')).toContainText('Wrong aircraft type on the certificate');
  await expect(page.getByTestId('sent-reason')).toContainText('Demo Chief Pilot');
  // A notice's link opens its own entry.
  await page.goto(`/sent/r${recs[0].id}`);
  await expect(page.getByTestId('sent-result')).toContainText('Approved');
  await expect(page.getByTestId('sent-detail')).toContainText(`Filed in Alex Gauthier's binder`);
  // "Mark as done" takes it off the count.
  await page.goto(`/sent/r${recs[1].id}`);
  await page.getByRole('button', { name: 'Mark as done' }).click();
  await expect(page.getByTestId('sent-needs')).toHaveCount(0);
  expect(errors).toEqual([]);
  await chief.post(`/records/${recs[2].id}/decide`, { approve: true });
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

test('a pilot changing their date of birth waits for approval, then the medical date is worked out again (currency only off)', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  await admin.patch('/settings', { pilotsCurrencyOnly: false });
  try {
    await dobChange(browser);
  } finally {
    await admin.patch('/settings', { pilotsCurrencyOnly: true });
  }
});
async function dobChange(browser: import('@playwright/test').Browser) {
  const pilot = await signIn(pilotEmail(9)); // Alex Gauthier
  await pilot.patch('/my/profile', { dob: '1983-12-02' });
  expect((await pilot.get('/my/profile')).dob).toBe('1983-12-01');
  const { page } = await pageAs(browser, ADMIN);
  await page.goto('/approvals');
  const row = page.getByRole('region', { name: 'Changes to personal details' }).getByRole('listitem').filter({ hasText: 'Alex Gauthier' }).filter({ hasText: 'Date of birth' });
  await expect(row).toContainText('Dec 2, 1983');
  // Declining asks for a reason, and the pilot reads it under Sent for approval (never the date itself).
  await row.getByRole('button', { name: 'Decline' }).click();
  await row.getByRole('button', { name: 'Decline change' }).click();
  await expect(row.getByRole('alert')).toContainText('A reason is needed');
  await row.getByLabel('Reason for declining').fill('Send a photo of your licence first');
  await row.getByRole('button', { name: 'Decline change' }).click();
  await expect(page.getByText(/Date of birth change declined\. Alex Gauthier sees your reason/)).toBeVisible();
  const declined = (await pilot.get<{ entries: any[] }>('/my/sent?own=1')).entries.find((e) => e.kind === 'detail');
  expect(declined).toMatchObject({ item: 'Date of birth', result: 'sent_back', reason: 'Send a photo of your licence first' });
  expect(JSON.stringify(declined)).not.toContain('1983');
  await pilot.patch('/my/profile', { dob: '1983-12-02' });
  await page.reload();
  await row.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText(/Date of birth change approved for Alex Gauthier/)).toBeVisible();
  expect((await pilot.get('/my/profile')).dob).toBe('1983-12-02');
  // Phone numbers don't need approval.
  await pilot.patch('/my/profile', { phone: '204-555-0177' });
  expect((await pilot.get('/my/profile')).phone).toBe('204-555-0177');
}

test('the queue shows what a scanned document says beside what the pilot entered', async ({ browser }) => {
  const pilot = await signIn(pilotEmail(6));
  const mine = await pilot.get('/my/binder');
  const it = mine.items.find((i: any) => i.rule === 'recurrent' && i.pending === 0);
  const scan = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'test', 'fixtures', 'scan-medical.pdf'));
  const r = await pilot.upload('/my/submit', { itemId: String(it.itemId), completedOn: today(-1) }, { name: 'scan.pdf', mimeType: 'application/pdf', buffer: scan });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const admin = await signIn(ADMIN);
  // Read on the server in the background.
  await expect.poll(async () => (await admin.get<any[]>('/approvals')).find((x) => x.id === r.body.recordId)?.read?.issued?.date ?? null, { timeout: 60_000 }).toBe('2026-03-14');

  const { page, errors } = await pageAs(browser, CHIEF);
  await page.goto('/approvals');
  await page.getByRole('button', { name: new RegExp(`${(await admin.get<any[]>('/approvals')).find((x) => x.id === r.body.recordId).pilot}.*${it.name}`) }).click();
  const box = page.getByLabel('Dates', { exact: true });
  await expect(box).toContainText('Document says Mar 14, 2026');
  await expect(box.getByTitle('from “Date of examination 2026-03-14”')).toBeVisible();
  await expect(box).toContainText('Document says Mar 31, 2027');
  await box.getByRole('button', { name: 'Ask to fix' }).first().click();
  await expect(page.getByLabel('Reason for sending it back')).toHaveValue(/The document shows Mar 14, 2026 as the date it was issued or completed/);
  expect(errors).toEqual([]);
});

test('on a phone: the buttons stay on the screen, back returns to the list, and a failure is seen where the button is', async ({ browser }) => {
  // Made-up records on one pilot, by the training captain: the chief pilot approves them from a phone.
  const tc = await signIn(TC);
  const p = (await tc.get<any[]>('/pilots')).find((x) => x.name === 'Alex Gauthier')!;
  const items = (await tc.get<any>(`/pilots/${p.id}`)).sections.flatMap((x: any) => x.items).filter((i: any) => i.rule === 'recurrent' && i.assignment === 'active' && !i.pending).slice(0, 3);
  const recs: any[] = [];
  for (const i of items) recs.push(await tc.post<any>('/records', { pilotId: p.id, itemId: i.itemId, completedOn: today(-2) }));

  const { page, api, errors } = await pageAs(browser, CHIEF);
  await page.setViewportSize({ width: 390, height: 600 });
  await page.goto('/approvals');
  const row = (n: number) => page.getByRole('button', { name: `Alex Gauthier · ${items[n].name}` }).last();
  const approve = page.getByRole('button', { name: 'Approve', exact: true });
  await row(0).click();
  await expect(approve).toBeInViewport();
  // The phone's back button closes the record, not the page.
  await page.goBack();
  await expect(page).toHaveURL(/\/approvals$/);
  await expect(row(0)).toBeVisible();
  await expect(approve).toBeHidden();

  // Approving opens the next one at its top.
  await row(0).click();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const count = page.getByRole('tab', { name: /Waiting for you/ }).locator('.count');
  const before = Number(await count.textContent());
  await approve.click();
  await expect(page.getByRole('status').filter({ hasText: 'approved and filed' })).toBeInViewport();
  await expect(page.locator('.ap-title h2')).toBeInViewport();
  await expect(count).toHaveText(String(before - 1)); // the menu's own number follows
  await page.getByRole('button', { name: /^‹ All/ }).click();

  // Someone else decides it first: said on the screen, and the list no longer has it.
  await row(1).click();
  await api.post(`/records/${recs[1].id}/decide`, { approve: true });
  await approve.click();
  await expect(page.getByRole('alert').filter({ hasText: 'already been decided' })).toBeInViewport();
  await expect(approve).toBeHidden();
  await expect(row(2)).toBeVisible();
  await api.post(`/records/${recs[2].id}/decide`, { approve: true });
  expect(errors).toEqual([]);
});
