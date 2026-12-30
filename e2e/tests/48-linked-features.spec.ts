// Features linked to each other (server lib/crossLinks.ts): an expiring line on the dashboard books training with the
// pilot and item filled in, the line and the binder then say it is booked, and once the training has happened its
// results are entered from the booking as records in the approval queue. (The schedule checks are in the server tests.)
import { test, expect, ADMIN, pageAs, today, uniq } from '../lib';

test('book from the dashboard, see it booked, and enter the result from the booking', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const dash = await api.get('/dashboard?days=400');
  const line = dash.upcoming.find((u: any) => u.canBook && !u.pending && !u.booked && u.days > 1);
  expect(line, 'an expiring line that can be booked').toBeTruthy();
  const name = uniq('Linked booking');

  // Book training from the line: the form opens with the pilot and the item in it.
  await page.goto(`/calendar?book=${line.pilotId}&item=${line.itemId}`);
  const form = page.getByTestId('cal-form');
  await expect(form.getByTestId('pick-items')).toContainText(line.item);
  await expect(form.getByTestId('pick-trainees')).toContainText(line.pilot);
  await form.getByLabel('Name').fill(name);
  await form.locator('input[type=date]').first().fill(today(1));
  await form.getByTestId('cal-save').click();
  await expect(page.locator('.flash.ok')).toContainText(`Booked: ${name}`);
  const ev = (await api.get(`/calendar?from=${today(1)}&to=${today(1)}`)).events.find((e: any) => e.title === name);

  // The dashboard line and the binder say so, and nothing can be entered before the day.
  const after = (await api.get('/dashboard?days=400')).upcoming.find((u: any) => u.pilotId === line.pilotId && u.itemId === line.itemId);
  expect(after.booked).toEqual({ id: ev.id, on: today(1) });
  await page.goto(`/pilots/${line.pilotId}?item=${line.itemId}`);
  await expect(page.locator(`#item-${line.itemId}`).getByTestId('item-booked')).toContainText('Training booked for');
  await page.locator(`#item-${line.itemId}`).getByTestId('item-booked').click();
  await expect(page.getByTestId('cal-detail')).toContainText(line.pilot);
  await expect(page.getByTestId('cal-results')).toHaveCount(0);
  await api.post(`/calendar/${ev.id}/cancel`, {});

  // A training that has happened: tick who completed it, and the record is in the approval queue.
  const past = await api.post('/calendar', { title: uniq('Linked class'), startsOn: today(-1), traineeIds: [line.pilotId], itemIds: [line.itemId] });
  await page.goto(`/calendar/${past.event.id}`);
  const results = page.getByTestId('cal-results');
  const state = (await api.get(`/calendar/${past.event.id}`)).results[0].state;
  if (state === 'can') {
    await results.locator('input[type=checkbox]').check();
    await results.getByTestId('cal-results-enter').click();
    await expect(page.locator('.flash.ok')).toContainText('1 record sent for approval');
    await expect(results).toContainText('Waiting for approval');
    const queued = (await api.get('/approvals')).find((r: any) => r.pilot_id === line.pilotId && r.item_id === line.itemId && /^From the calendar: /.test(r.note ?? ''));
    expect(queued).toBeTruthy();
    // Tidy up: sent back, so later counts are as they were.
    await api.post(`/records/${queued.id}/decide`, { approve: false, note: 'Browser test' });
  } else {
    // Filed another way (a check form, or a certificate with its own date): the booking links to where.
    await expect(results.getByRole('button', { name: /Sign check form|Add certificate/ })).toBeVisible();
  }
  await api.post(`/calendar/${past.event.id}/cancel`, {});
  expect(errors).toEqual([]);
});
