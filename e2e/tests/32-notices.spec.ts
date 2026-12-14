// Approval notices: the person who sent something in hears the result (sent back with the reason, or approved),
// under Notifications in the web app and under Reminders in the pilot app. The pilot is told the item and the
// result only. (Announcing what lands in the queue runs each minute and is covered by server/test/notices.test.ts.)
import { test, expect, ADMIN, CHIEF, pilotEmail, pageAs, signIn, today } from '../lib';

test('sent back with a reason: the chief pilot who entered it and the pilot both see why; opening it marks it read', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const chiefApi = await signIn(CHIEF);
  const pid = (await admin.get('/pilots')).find((p: any) => p.name === 'Sam Okafor').id as number;
  const item = (await admin.get(`/pilots/${pid}`)).sections.flatMap((s: any) => s.items)
    .find((i: any) => i.rule === 'recurrent' && i.assignment === 'active' && !i.personal && i.pending === 0);
  const rec = await chiefApi.post('/records', { pilotId: pid, itemId: item.itemId, completedOn: today(-3) });
  await admin.post(`/records/${rec.id}/decide`, { approve: false, note: 'The date on the certificate is a day later' });

  const { page, errors } = await pageAs(browser, CHIEF);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await nav.getByRole('button', { name: /^Approval queue/ }).click();
  const tabs = page.getByRole('tablist', { name: 'Approval queue' });
  await expect(tabs.getByTestId('unread-count')).toBeVisible();
  await tabs.getByRole('tab', { name: /^Notifications/ }).click();
  const notice = page.getByTestId('notices').getByRole('button', { name: new RegExp(`Sent back: ${item.name} \\(Sam Okafor\\)`) });
  await expect(notice).toContainText('Reason: The date on the certificate is a day later');
  await notice.click();
  await expect(page).toHaveURL(new RegExp(`/sent/r${rec.id}$`));
  expect(errors).toEqual([]);

  // The pilot, on their phone.
  const pilot = await pageAs(browser, pilotEmail(3));
  await pilot.page.setViewportSize({ width: 390, height: 844 });
  await pilot.page.goto('/pilot/alerts');
  const mine = pilot.page.getByRole('button', { name: new RegExp(`Sent back: ${item.name}`) });
  await expect(mine).toContainText('Reason: The date on the certificate is a day later');
  await expect(mine).not.toContainText('.pdf');
  expect(pilot.errors).toEqual([]);
});
