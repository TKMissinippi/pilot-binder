// A pilot's whole life in the binder: onboard with tags, records with uploads, approval by someone else,
// history, tag changes that auto-sync, the audit pack, offboarding to the archive, and reinstating.
import { test, expect, ADMIN, CHIEF, anon, fmt, pageAs, signIn, tinyPdf, uniq, adminsNeedSomeoneElse } from '../lib';

adminsNeedSomeoneElse(); // these tests are about the second pair of eyes

test('onboard, record with upload, approve, history, tags, audit pack, offboard, reinstate', async ({ browser }) => {
  test.setTimeout(120_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('Quinn Test');
  const email = `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`;

  // Onboard through the screen: BE20 + Captain gives BE20 Captain; the preview counts the items.
  await page.goto('/library');
  await page.getByRole('button', { name: 'Onboard pilot' }).click();
  const dlg = page.getByRole('dialog', { name: 'Onboard a pilot' });
  await dlg.getByLabel('Full name').fill(name);
  await dlg.getByLabel('Email for the sign-in invite').fill(email);
  await dlg.getByLabel(/Date of birth/).fill('1990-05-20');
  await dlg.getByRole('button', { name: 'BE20', exact: true }).click();
  await dlg.getByRole('button', { name: 'Captain', exact: true }).click();
  await expect(dlg.getByText(/\d+ training items will be assigned/)).toBeVisible();
  const planned = Number((await dlg.getByText(/\d+ training items will be assigned/).textContent())!.match(/(\d+)/)![1]);
  expect(planned).toBeGreaterThan(5);
  await dlg.getByRole('button', { name: 'Create binder and send invite' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(page.getByRole('status')).toContainText(`${planned} training items assigned`);
  await expect(page.getByRole('status')).toContainText('/welcome#');
  await expect(page.getByText(/BE20 Captain \(from BE20 \+ Captain\)/)).toBeVisible();
  const pid = Number(page.url().match(/pilots\/(\d+)/)![1]);
  const binder = await api.get(`/pilots/${pid}`);
  const items = binder.sections.flatMap((s: any) => s.items);
  expect(items.filter((i: any) => i.assignment === 'active')).toHaveLength(planned);
  expect(items.every((i: any) => i.status === 'missing' || i.rule === 'confirm' || i.status === 'confirm')).toBe(true);

  // Add a record with a PDF in the first section.
  const item = items.find((i: any) => i.rule === 'recurrent')!;
  const sec = binder.sections.find((s: any) => s.items.some((i: any) => i.itemId === item.itemId));
  await page.getByRole('navigation', { name: 'Binder sections' }).getByRole('button', { name: new RegExp(`^${sec.num}`) }).click();
  const row = page.locator(`#item-${item.itemId}`);
  await row.getByRole('button', { name: 'Add record' }).click();
  const rec = page.getByRole('dialog', { name: `Add record: ${item.name}` });
  await rec.getByLabel('Date completed').fill('2026-03-15');
  await expect(rec.getByText(/New expiry: /)).toBeVisible();
  await rec.getByLabel(/Certificate or document/).setInputFiles({ name: 'cert.pdf', mimeType: 'application/pdf', buffer: tinyPdf('Recurrent cert') });
  await rec.getByRole('button', { name: 'Save for approval' }).click();
  await expect(page.getByText(`${item.name} saved. Someone else must approve it before it counts.`)).toBeVisible();
  await expect(row).toContainText('1 waiting for approval');

  // The admin who entered it can't approve it; the chief pilot can, from the queue, with the document shown.
  const mine = (await api.get<any[]>('/approvals')).find((r) => r.pilot_id === pid && r.item_id === item.itemId)!;
  expect(mine.canApprove).toBe(false);
  expect((await api.call('POST', `/records/${mine.id}/decide`, { approve: true })).status).toBe(403);
  const chief = await pageAs(browser, CHIEF);
  await chief.page.goto('/approvals');
  await chief.page.getByRole('button', { name: new RegExp(`${name}.*${item.name}`) }).click();
  await expect(chief.page.locator('iframe.doc')).toBeVisible();
  await chief.page.getByRole('button', { name: 'Approve and file' }).click();
  await expect(chief.page.getByText(`${item.name} approved and filed in ${name}'s binder.`)).toBeVisible();
  expect(chief.errors).toEqual([]);

  // Back on the binder: done, with an expiry, and the history shows who entered and who approved.
  await page.reload();
  await page.getByRole('navigation', { name: 'Binder sections' }).getByRole('button', { name: new RegExp(`^${sec.num}`) }).click();
  await expect(row).toContainText('Done Mar 15, 2026');
  const expected = (await api.post('/records/preview', { pilotId: pid, itemId: item.itemId, completedOn: '2026-03-15' })).expiresOn as string;
  await expect(row).toContainText(`expires ${fmt(expected)}`);
  await row.getByRole('button', { name: 'History' }).click();
  const hist = page.getByRole('dialog', { name: `History: ${item.name}` });
  await expect(hist.locator('tbody tr')).toHaveCount(1);
  await expect(hist).toContainText('Demo Admin');
  await expect(hist).toContainText('Demo Chief Pilot');
  await expect(hist).toContainText('approved');
  await hist.press('Escape');

  // Add Medevac: new items are previewed and assigned. Remove it again: they go to the archive, records kept.
  await page.getByRole('button', { name: 'Edit tags' }).click();
  const tags = page.getByRole('dialog', { name: 'Edit tags' });
  await tags.getByRole('button', { name: 'Medevac', exact: true }).click();
  await expect(tags.getByRole('heading', { name: /^New for .+ \([1-9]\d*\)/ })).toBeVisible();
  await expect(tags.getByTestId('stays')).toContainText(`Stays required (${planned})`);
  await tags.getByRole('button', { name: 'Save tags' }).click();
  await expect(page.locator('.tag', { hasText: 'Medevac' })).toBeVisible();
  const withMedevac = (await api.get(`/pilots/${pid}`)).sections.flatMap((s: any) => s.items).filter((i: any) => i.assignment === 'active').length;
  expect(withMedevac).toBeGreaterThan(planned);
  await page.getByRole('button', { name: 'Edit tags' }).click();
  await tags.getByRole('button', { name: 'Medevac', exact: true }).click();
  await expect(tags.getByRole('heading', { name: /^No longer required \([1-9]\d*\)/ })).toBeVisible();
  await expect(tags).toContainText('Kept in the binder under Archive. Nothing is deleted.');
  await tags.getByRole('button', { name: 'Save tags' }).click();
  await expect(page.locator('.tag', { hasText: 'Medevac' })).toHaveCount(0);
  expect((await api.get(`/pilots/${pid}`)).sections.flatMap((s: any) => s.items).filter((i: any) => i.assignment === 'active')).toHaveLength(planned);

  // Audit pack downloads as a PDF.
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Audit pack (PDF)' }).click()]);
  const pdf = await dl.createReadStream().then(async (s) => { const c: Buffer[] = []; for await (const x of s) c.push(x as Buffer); return Buffer.concat(c); });
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  // Past records are a separate, quieter download.
  const [histDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('history-pack').click()]);
  expect(histDl.suggestedFilename()).toMatch(/^Audit pack with history /);

  // The invite works; offboarding signs the pilot out and freezes the binder; reinstating brings it back.
  const invite = (await api.post<{ link: string }>(`/users/${(await api.get<any[]>('/users')).find((u) => u.email === email).id}/reset-password`)).link;
  await (await anon()).post('/auth/redeem', { token: invite.split('#')[1], password: 'Pilot passphrase 2026!' });
  const pilot = await signIn(email, 'Pilot passphrase 2026!');
  expect((await pilot.get('/my/binder')).items.length).toBe(planned);
  await page.getByRole('button', { name: 'Remove…' }).click();
  const off = page.getByRole('dialog', { name: `Remove ${name}` });
  await expect(off).toContainText(`Would you like ${name} archived or permanently deleted?`);
  await off.getByRole('radio', { name: /Archive \(recommended\)/ }).click();
  await off.getByLabel('Reason').fill('Resigned');
  await off.getByRole('button', { name: `Archive ${name}` }).click();
  await expect(page.getByText('This binder is frozen and kept read-only for audits.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add record' })).toHaveCount(0);
  expect((await pilot.call('GET', '/my/binder')).status).toBe(401);
  expect((await (await anon()).call('POST', '/auth/signin', { email, password: 'Pilot passphrase 2026!' })).status).toBe(401);
  expect((await api.call('POST', '/records', { pilotId: pid, itemId: item.itemId, completedOn: '2026-04-01' })).status).toBeGreaterThanOrEqual(400);

  await page.goto('/library?show=offboarded');
  await expect(page.locator('.pilot-row', { hasText: name })).toContainText('Archived');
  await page.locator('.pilot-row', { hasText: name }).click();
  await page.getByRole('button', { name: 'Reinstate' }).click();
  await expect(page.getByText(`${name} reinstated.`)).toBeVisible();
  await signIn(email, 'Pilot passphrase 2026!');
  // Approved history survived the round trip.
  const after = (await api.get(`/pilots/${pid}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === item.itemId);
  expect(after.record.expiresOn).toBe(expected);
  expect(errors).toEqual([]);
});

test('personal details: admins edit, others see numbers partly hidden, auditors see none', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const id = (await api.get<any[]>('/pilots')).find((p) => p.name === 'Casey Nakamura').id;
  await page.goto(`/pilots/${id}`);
  await page.getByRole('tab', { name: 'Personal details' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Licence number').fill('XYZ-123456');
  await page.getByLabel('Mobile phone').fill('204-555-0142');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  await expect(page.getByText('XYZ-123456')).toBeVisible();
  const chief = await signIn(CHIEF);
  const seen = await chief.get(`/pilots/${id}/profile`);
  expect(seen.licenceNumber).not.toBe('XYZ-123456');
  expect(String(seen.licenceNumber)).toMatch(/56$/);
  const aud = await pageAs(browser, 'auditor@demo.local');
  await aud.page.goto(`/pilots/${id}`);
  await expect(aud.page.getByRole('heading', { name: 'Casey Nakamura' })).toBeVisible();
  await expect(aud.page.getByRole('tab', { name: 'Personal details' })).toHaveCount(0);
  await expect(aud.page.getByRole('button', { name: 'Add record' })).toHaveCount(0);
});
