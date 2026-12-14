// Things that must work from the screens, not only behind them: syncing training by hand when auto-sync is off,
// correcting an approved record from its history, sending the day's reminders now and reading the email log.
import { test, expect, ADMIN, CHIEF, pageAs, signIn, uniq, rowMenu } from '../lib';

test('auto-sync off: the binder shows what is waiting and Sync training now applies it', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const tag = await api.post('/tags', { name: uniq('Floats'), color: '#3B82F6' });
  const item = await api.post('/training', { name: uniq('Float rating'), sectionId: (await api.get<any[]>('/sections'))[14].id, rule: 'recurrent', months: 12, anyTags: [tag.id], allTags: [], essential: true });
  const p = await api.post('/pilots', { name: uniq('Sync Pilot'), email: `${uniq('sync').replace(/\W/g, '')}@demo.local`, tagIds: [] });
  await api.patch('/settings', { autoSync: false });
  try {
    await api.put(`/pilots/${p.pilotId}/tags`, { tagIds: [tag.id] });
    await page.goto(`/pilots/${p.pilotId}`);
    await expect(page.getByText("Training not in step with this pilot's tags.")).toBeVisible();
    await expect(page.getByText(/will be assigned/)).toBeVisible();
    await page.getByRole('button', { name: 'Sync training now' }).click();
    await expect(page.getByText('Synced: 1 assigned, 0 archived.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sync training now' })).toHaveCount(0);
    const b = await api.get(`/pilots/${p.pilotId}`);
    expect(b.sections.flatMap((s: any) => s.items).some((i: any) => i.itemId === item.id && i.assignment === 'active')).toBe(true);
  } finally {
    await api.patch('/settings', { autoSync: true });
  }
  expect(errors).toEqual([]);
});

test('correct an approved record from its history; it replaces that version once someone else approves', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const chief = await signIn(CHIEF);
  const tag = await api.post('/tags', { name: uniq('Skis'), color: '#10B981' });
  const item = await api.post('/training', { name: uniq('Ski training'), sectionId: (await api.get<any[]>('/sections'))[14].id, rule: 'recurrent', months: 12, anyTags: [tag.id], allTags: [], essential: true });
  const p = await api.post('/pilots', { name: uniq('Fix Pilot'), email: `${uniq('fix').replace(/\W/g, '')}@demo.local`, tagIds: [tag.id] });
  const r = await api.post('/records', { pilotId: p.pilotId, itemId: item.id, completedOn: '2026-03-10' });
  await chief.post(`/records/${r.id}/decide`, { approve: true });

  await page.goto(`/pilots/${p.pilotId}?item=${item.id}`);
  await rowMenu(page.locator(`#item-${item.id}`), 'History');
  await page.getByRole('button', { name: 'Correct' }).click();
  await page.getByLabel('Date completed').fill('2026-03-12');
  await page.getByLabel('What was wrong').fill('Wrong day typed in');
  await page.getByRole('button', { name: 'Save correction for approval' }).click();
  await expect(page.getByText(/Correction of .* v1 saved/)).toBeVisible();

  const queue = await chief.get<any[]>('/approvals');
  const fix = queue.find((x) => x.pilot_id === p.pilotId && x.item_id === item.id)!;
  expect(fix.replaces_id).toBe(r.id);
  await chief.post(`/records/${fix.id}/decide`, { approve: true });
  const h = await api.get<any[]>(`/pilots/${p.pilotId}/items/${item.id}/history`);
  expect(h.map((x) => [x.completed_on, x.status])).toEqual([['2026-03-10', 'superseded'], ['2026-03-12', 'approved']]);
  expect(errors).toEqual([]);
});

test("send today's reminders now, see who got what today, and read the sent emails", async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/reminders');
  await page.getByRole('button', { name: 'Send now' }).click();
  await expect(page.getByText(/^Sent: |Nothing new to send/)).toBeVisible();
  // Pressing again never sends the same notice twice.
  await page.getByRole('button', { name: 'Send now' }).click();
  await expect(page.getByText('Nothing new to send')).toBeVisible();
  const log = await api.get('/reminders/emails');
  expect(log.emails.every((e: any) => ['sent', 'failed', 'demo', 'queued'].includes(e.status))).toBe(true);

  // Today: one row per person with plain labels, never raw role codes, and never "sent" when it was not.
  await page.getByRole('tab', { name: 'Today' }).click();
  await expect(page).toHaveURL(/\/reminders\/today/);
  await expect(page.getByText('chief_pilot')).toHaveCount(0);
  const people = await api.get<any[]>('/reminders/people');
  for (const p of people.filter((x) => x.emailStatus === 'failed')) await expect(page.getByRole('row', { name: new RegExp(p.name) })).toContainText('Not sent');
  await expect(page.getByText('Already sent')).toHaveCount(0);

  // Sent emails: grouped by day, names instead of addresses, the email itself beside the list.
  await page.getByRole('tab', { name: /^Sent emails/ }).click();
  const summary = log.emails.find((e: any) => e.kind === 'summary');
  if (summary) {
    expect(summary.name).toBeTruthy();
    await page.locator('.mail-row', { hasText: summary.name }).first().click();
    await expect(page.frameLocator('iframe[title="The email"]').getByText(/Hi /).first()).toBeVisible();
    if (!log.configured && !log.demo) {
      await expect(page.getByTestId('email-warning')).toHaveText(/Email isn't set up\. Ask IT\./);
      await expect(page.getByRole('button', { name: /^Try the \d+ again$/ })).toBeDisabled();
    }
  }
  expect(errors).toEqual([]);
});
