// Training calendar: an admin books training on a day by tapping (items, trainer, trainee, reminders), the trainee
// and trainer are told, the trainee sees it in the PTR app, and a change and a cancellation reach them too.
import { test, expect, ADMIN, TC, pageAs, signIn, pilotEmail, today, uniq } from '../lib';

test('book training from the calendar, and the trainer and trainee are told', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('BE20 PPC ride');
  const day = today(10);
  await page.goto('/calendar');
  await expect(page.getByRole('heading', { name: 'Calendar', exact: true })).toBeVisible();
  await page.getByTestId('book-training').click();
  const form = page.getByTestId('cal-form');
  // Training items: tap + Add, find one, tap it. The name fills itself in from it.
  await form.locator('.picker').first().getByRole('button', { name: '+ Add' }).click();
  await form.getByLabel('Find an item').fill('BE20 Recurrent');
  await form.locator('.picker-list button').first().click();
  await form.getByRole('button', { name: 'Done' }).click();
  await expect(form.getByLabel('Name')).toHaveValue(/BE20 Recurrent/);
  await form.getByLabel('Name').fill(name);
  await form.locator('input[type=date]').first().fill(day);
  await form.locator('input[type=time]').first().fill('09:00');
  await form.getByRole('group', { name: 'Trainer' }).getByRole('button', { name: 'Demo Training Captain (BE20)' }).click();
  await form.locator('.picker').nth(1).getByRole('button', { name: '+ Add' }).click();
  await form.getByLabel('Find a pilot').fill('Alex Gauthier');
  await form.locator('.picker-list button').first().click();
  await form.getByRole('button', { name: 'Done' }).click();
  await form.getByRole('group', { name: 'Reminders' }).getByRole('button', { name: '3 days before' }).click();
  await expect(form).toContainText('2 people will be told');
  await form.getByTestId('cal-save').click();
  await expect(page.locator('.flash.ok')).toContainText(`Booked: ${name}`);
  await expect(page.locator('.flash.ok')).toContainText('2 people told.');

  // On the calendar, with the trainee's status on the item it covers.
  const ev = (await api.get(`/calendar?from=${day}&to=${day}`)).events.find((e: any) => e.title === name);
  expect(ev).toMatchObject({ startTime: '09:00', remindDays: [7, 3, 1], trainees: [{ name: 'Alex Gauthier' }] });
  await page.goto(`/calendar/${ev.id}`);
  await expect(page.getByTestId('cal-detail')).toContainText('Alex Gauthier');
  await expect(page.getByTestId('cal-detail')).toContainText('Demo Training Captain (BE20)');

  // The trainee: told, and it is on the Status screen of the PTR app.
  const alex = await pageAs(browser, pilotEmail(9));
  expect((await alex.api.get('/my/notifications')).some((n: any) => n.subject.startsWith(`Training booked: ${name}`))).toBe(true);
  await alex.page.goto('/pilot/');
  await expect(alex.page.getByTestId('booked-training')).toContainText(name);
  // The trainer is told too, and the notice opens the booking.
  const tc = await signIn(TC);
  const told = (await tc.get('/my/notifications')).find((n: any) => n.subject.startsWith(`Training booked: ${name}`));
  expect(told.link).toBe(`/calendar/${ev.id}`);

  // A change tells them what changed; a cancellation tells them it is off.
  await page.getByRole('button', { name: 'Change' }).click();
  await page.getByTestId('cal-form').locator('input[type=time]').first().fill('13:00');
  await page.getByTestId('cal-save').click();
  await expect.poll(async () => (await alex.api.get('/my/notifications')).some((n: any) => n.subject.startsWith(`Training changed: ${name}`) && /1:00 pm/.test(n.body))).toBe(true);
  await page.getByRole('button', { name: 'Cancel training…' }).click();
  await page.getByLabel(/Why is it cancelled/).fill('Simulator unserviceable');
  await page.getByRole('button', { name: 'Cancel the training' }).click();
  await expect(page.getByTestId('cal-detail')).toContainText('This training is cancelled.');
  const off = (await alex.api.get('/my/notifications')).find((n: any) => n.subject.startsWith(`Training cancelled: ${name}`));
  expect(off.body).toContain('Simulator unserviceable');
  expect((await alex.api.get('/my/calendar')).events.some((e: any) => e.title === name)).toBe(false);
  expect(errors).toEqual([]);
  expect(alex.errors).toEqual([]);
});

test('on a phone the month shows dots, and a tapped day lists its bookings', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.setViewportSize({ width: 390, height: 844 });
  const day = today(5);
  const name = uniq('Ground school');
  await api.post('/calendar', { title: name, startsOn: day, remindDays: [1] });
  await page.goto('/calendar');
  await page.getByRole('button', { name: 'Month', exact: true }).click();
  if (day.slice(0, 7) !== today().slice(0, 7)) await page.getByRole('button', { name: 'Next month' }).click();
  const cell = page.getByTestId(`day-${day}`);
  await expect(cell.locator('.cal-dots i').first()).toBeVisible();
  await cell.click();
  await expect(page.locator('.cal-dayview')).toContainText(name);
  expect(errors).toEqual([]);
});

test('double-click a day to book it quickly, drag across days for several, double-click a booking to change it', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  // Days in the month shown, away from its edges so the drag stays inside it.
  const first = `${today().slice(0, 7)}-09`, last = `${today().slice(0, 7)}-11`;
  await page.goto('/calendar');
  // Double-click: the quick box, booked with a name and a time chip.
  const name = uniq('Quick ground school');
  await page.getByTestId(`day-${first}`).dblclick();
  const qc = page.getByTestId('quick-create');
  await expect(qc).toBeVisible();
  await qc.getByLabel('Name, or find a training item').fill(name);
  await qc.getByRole('group', { name: 'Time' }).getByRole('button', { name: '9 am' }).click();
  await qc.getByTestId('qc-save').click();
  await expect(qc).toBeHidden();
  const one = (await api.get(`/calendar?from=${first}&to=${first}`)).events.find((e: any) => e.title === name);
  expect(one).toMatchObject({ startsOn: first, endsOn: null, startTime: '09:00' });
  // Drag from the first day to the last: one booking over the three days.
  const range = uniq('Three-day course');
  const a = await page.getByTestId(`day-${first}`).boundingBox(), b = await page.getByTestId(`day-${last}`).boundingBox();
  await page.mouse.move(a!.x + a!.width / 2, a!.y + a!.height - 8);
  await page.mouse.down();
  await page.mouse.move(b!.x + b!.width / 2, b!.y + b!.height - 8, { steps: 8 });
  await page.mouse.up();
  await expect(qc).toContainText('3 days');
  await qc.getByLabel('Name, or find a training item').fill(range);
  await qc.getByTestId('qc-save').click();
  const many = (await api.get(`/calendar?from=${first}&to=${last}`)).events.find((e: any) => e.title === range);
  expect(many).toMatchObject({ startsOn: first, endsOn: last });
  // Double-click a booking: the full form to change it.
  await page.getByTestId(`day-${first}`).getByText(name).dblclick();
  await expect(page.getByTestId('cal-form')).toBeVisible();
  await expect(page.getByTestId('cal-save')).toHaveText('Save changes');
  expect(errors).toEqual([]);
});

test('on a big monitor the quick box fits the screen with Book it in view, and a tap in Week books that hour', async ({ browser }) => {
  // Over 1700 px wide the whole page is zoomed (styles.css): the box was placed in unzoomed pixels and ran off the bottom.
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.setViewportSize({ width: 1920, height: 950 });
  await page.goto('/calendar');
  const day = today(0).slice(0, 8) + '23';
  await page.getByTestId(`day-${day}`).dblclick({ position: { x: 10, y: 40 } });
  const qc = page.getByTestId('quick-create');
  await qc.getByLabel('Name, or find a training item').fill('BE20 Recurrent');
  await qc.locator('.qc-found button').first().click();
  await qc.getByRole('button', { name: '8 am' }).click();
  await qc.getByRole('group', { name: 'Trainer' }).getByRole('button').first().click();
  await qc.locator('.picker').getByRole('button', { name: '+ Add' }).click();
  const box = (await qc.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(950);
  await expect(qc.getByTestId('qc-save')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Week', exact: true }).click();
  // A day with nothing booked: the demo's sample bookings (6 days from today) and the tests' own would catch the tap.
  const col = page.locator('.wk-col').filter({ hasNotText: /\S/ }).first();
  const zoom = await col.evaluate((el) => el.getBoundingClientRect().height / (el as HTMLElement).offsetHeight);
  expect(zoom).toBeGreaterThan(1.1);
  const first = Number((await page.locator('.wk-hours span').first().textContent())!.match(/\d+/)![0]);
  await col.dblclick({ position: { x: 20, y: (4 * 48 + 8) * zoom } }); // 4 hours and 10 minutes below the first hour
  await expect(page.getByTestId('quick-create').locator('input[type=time]').first()).toHaveValue(`${String(first + 4).padStart(2, '0')}:00`);
  expect(errors).toEqual([]);
});
