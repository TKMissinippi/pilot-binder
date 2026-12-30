// Training calendar: an admin books training on a day by tapping (items, trainer, trainee, reminders), the trainee
// and trainer are told, the trainee sees it in the PTR app, and a change and a cancellation reach them too.
import { test, expect, ADMIN, TC, pageAs, signIn, pilotEmail, pilotId, pickForm, today, uniq } from '../lib';
import { fillablePdf } from '../../server/test/helpers/fillable';

test('book training from the calendar, and the trainer and trainee are told', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('BE20 PPC ride');
  const day = today(10);
  await page.goto('/calendar');
  await expect(page.getByRole('heading', { name: 'Calendar', exact: true })).toBeVisible();
  await page.getByTestId('book-training').click();
  const form = page.getByTestId('cal-form');
  // Training items: find one, tap it. The name fills itself in from it.
  await form.getByLabel('Find an item').fill('BE20 Recurrent');
  await form.locator('.combo-list li').first().click();
  await expect(form.getByLabel('Name')).toHaveValue(/BE20 Recurrent/);
  await form.getByLabel('Name').fill(name);
  await form.locator('input[type=date]').first().fill(day);
  await form.getByRole('button', { name: 'Set hours' }).click();
  await form.getByLabel('Starts at').fill('09:00');
  await form.getByLabel('Trainer', { exact: true }).selectOption({ label: 'Demo Training Captain (BE20)' });
  await form.getByLabel('Find a pilot').fill('Alex Gauthier');
  await form.locator('.combo-list li').first().click();
  await form.getByRole('group', { name: 'Reminders' }).getByRole('button', { name: '3 days' }).click();
  await expect(form).toContainText('2 people will be notified');
  await form.getByTestId('cal-save').click();
  await expect(page.locator('.flash.ok')).toContainText(`Booked: ${name}`);
  await expect(page.locator('.flash.ok')).toContainText('2 people notified.');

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
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByTestId('cal-form').getByLabel('Starts at').fill('13:00');
  await page.getByTestId('cal-save').click();
  await expect.poll(async () => (await alex.api.get('/my/notifications')).some((n: any) => n.subject.startsWith(`Training changed: ${name}`) && /1:00 pm/.test(n.body))).toBe(true);
  await page.getByRole('button', { name: 'Cancel training' }).click();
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
  await expect(page.locator('.cal-dayview').first()).toContainText(name);
  expect(errors).toEqual([]);
});

test('double-click a day to book it quickly, drag across days for several, double-click a booking to change it', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  // Days in the month shown, away from its edges so the drag stays inside it.
  const first = `${today().slice(0, 7)}-09`, last = `${today().slice(0, 7)}-11`;
  await page.goto('/calendar');
  // Double-click: the quick box, booked with a name and hours.
  const name = uniq('Quick ground school');
  await page.getByTestId(`day-${first}`).dblclick({ position: { x: 45, y: 14 } }); // beside the number, clear of any booking
  const qc = page.getByTestId('quick-create');
  await expect(qc).toBeVisible();
  await qc.getByLabel('Name or training item').fill(name);
  await qc.getByRole('button', { name: 'Set hours' }).click();
  await expect(qc.getByLabel('Starts at')).toHaveValue('09:00');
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
  await qc.getByLabel('Name or training item').fill(range);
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
  await qc.getByLabel('Name or training item').fill('BE20 Recurrent');
  await qc.locator('.combo-list li').first().click();
  await qc.getByRole('button', { name: 'Set hours' }).click();
  await qc.getByLabel('Trainer', { exact: true }).selectOption({ index: 1 });
  await qc.getByLabel('Find a pilot').click();
  await expect(qc.locator('.combo-list li').first()).toBeVisible();
  const box = (await qc.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(950);
  await expect(qc.getByTestId('qc-save')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape'); // the list
  await page.keyboard.press('Escape'); // the box
  await expect(qc).toBeHidden();

  await page.getByRole('button', { name: 'Week', exact: true }).click();
  // A day with nothing booked: the demo's sample bookings (6 days from today) and the tests' own would catch the tap.
  const col = page.locator('.wk-col').filter({ hasNotText: /\S/ }).first();
  const zoom = await col.evaluate((el) => el.getBoundingClientRect().height / (el as HTMLElement).offsetHeight);
  expect(zoom).toBeGreaterThan(1.1);
  const first = Number((await page.locator('.wk-hours span').first().textContent())!.match(/\d+/)![0]);
  await col.click({ position: { x: 20, y: (4 * 48 + 8) * zoom } }); // 4 hours and 10 minutes below the first hour
  await expect(page.getByTestId('quick-create').getByLabel('Starts at')).toHaveValue(`${String(first + 4).padStart(2, '0')}:00`);
  expect(errors).toEqual([]);
});

test('a booking over several days is one bar, opens with one click, and the list has it', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const month = today().slice(0, 7);
  // Monday to Wednesday of the month's second full week, so the bar never wraps.
  const first = new Date(`${month}-08T12:00:00Z`);
  while (first.getUTCDay() !== 1) first.setUTCDate(first.getUTCDate() + 1);
  const on = (n: number) => new Date(first.getTime() + n * 86_400_000).toISOString().slice(0, 10);
  const name = uniq('Sim week');
  const { event } = await api.post('/calendar', { title: name, startsOn: on(0), endsOn: on(2) });
  await page.goto('/calendar');
  const bar = page.locator('.cal-ev').filter({ hasText: name });
  await expect(bar).toHaveCount(1);
  const day = (await page.getByTestId(`day-${on(0)}`).boundingBox())!;
  expect((await bar.boundingBox())!.width).toBeGreaterThan(day.width * 2.5);
  // Clicked over its last day: that day is picked, and the booking opens.
  await bar.click({ position: { x: day.width * 2.5, y: 10 } });
  await expect(page).toHaveURL(new RegExp(`/calendar/${event.id}$`));
  await expect(page.getByTestId('cal-detail')).toContainText('(3 days)');
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByTestId('cal-detail')).toHaveCount(0);
  // Closed straight after opening: it closes, and is not taken for a double-click.
  await bar.click();
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await bar.click({ position: { x: day.width * 2.5, y: 10 } });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId(`day-${on(2)}`)).toHaveAttribute('aria-selected', 'true');
  await api.post(`/calendar/${event.id}/cancel`, {});

  // The list, with cancelled ones only when asked for.
  const later = uniq('Later class');
  const b = await api.post('/calendar', { title: later, startsOn: today(9) });
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(page.getByTestId('cal-row').filter({ hasText: later })).toBeVisible();
  await api.post(`/calendar/${b.event.id}/cancel`, {});
  await page.reload();
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(page.locator('.cal-up')).toBeVisible();
  await expect(page.getByTestId('cal-row').filter({ hasText: later })).toHaveCount(0);
  await page.getByText('Filter', { exact: true }).click();
  await page.getByLabel('Show cancelled').check();
  await expect(page.getByTestId('cal-row').filter({ hasText: later })).toContainText('Cancelled');
  expect(errors).toEqual([]);
});

test('the quick box is ready to type in, a filled-in form survives a click outside, and a week next year reads right', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/calendar');
  const name = uniq('Typed at once');
  await page.getByTestId(`day-${today().slice(0, 8)}12`).dblclick({ position: { x: 10, y: 40 } });
  await expect(page.getByTestId('quick-create').getByLabel('Name or training item')).toBeFocused();
  await page.keyboard.type(name);
  await page.keyboard.press('Enter');
  await expect(page.locator('.flash')).toContainText(`Booked: ${name}`);

  // The full form: empty, a click outside closes it; filled in, it stays.
  await page.getByTestId('book-training').click();
  await expect(page.getByTestId('cal-form')).toBeVisible();
  await page.mouse.click(5, 500);
  await expect(page.getByTestId('cal-form')).toHaveCount(0);
  await page.getByTestId('book-training').click();
  await page.getByLabel('Location').fill('Hangar 3');
  await page.mouse.click(5, 500);
  await expect(page.getByLabel('Location')).toHaveValue('Hangar 3');
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByTestId('cal-form')).toHaveCount(0);

  // On to a week inside one month of next year.
  const next = Number(today().slice(0, 4)) + 1;
  await page.clock.setFixedTime(new Date(`${next - 1}-12-29T18:00:00Z`));
  await page.goto('/calendar');
  await page.getByRole('button', { name: 'Week', exact: true }).click();
  for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'Next week' }).click();
  await expect(page.locator('.cal-name')).toHaveText(new RegExp(`^Jan \\d+ – \\d+, ${next}$`));
  expect(errors).toEqual([]);
});

test('a booking whose trainee was archived since can still be changed', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const who = uniq('Gone Pilot');
  await api.post('/pilots', { name: who, email: `gone${Date.now()}@demo.local`, tagIds: [], sendInvite: false });
  const made = { id: await pilotId(api, who) };
  const { event } = await api.post('/calendar', { title: uniq('Left behind'), startsOn: today(12), traineeIds: [made.id] });
  await api.post(`/pilots/${made.id}/offboard`, { reason: 'Left the company' });
  await page.goto(`/calendar/${event.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: `Remove ${who} (archived)` }).click();
  await page.getByTestId('cal-save').click();
  await expect(page.getByTestId('cal-form')).toHaveCount(0);
  expect((await api.get(`/calendar/${event.id}`)).event.trainees).toEqual([]);
  expect(errors).toEqual([]);
});

test('a booking that is filed by a check form: Sign check form opens it, and the signed form shows on the booking', async ({ browser }) => {
  const admin = await signIn(ADMIN);
  const who = 'Alex Gauthier';
  const pid = await pilotId(admin, who);
  const item = (await admin.get(`/pilots/${pid}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.name === 'BE20 Recurrent Training and PPC/PCC');
  const form = uniq('Calendar PPC form');
  const up = await admin.upload('/forms/templates/upload', { name: form }, { name: 'ppc.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await fillablePdf({ title: form })) });
  expect(up.status).toBe(200);
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  await admin.put(`/forms/templates/${up.body.id}`, { name: form, itemId: item.itemId, fields: tpl.fields });
  await admin.post(`/forms/templates/${up.body.id}/publish`);
  const tc = (await admin.get('/calendar/options')).trainers.find((t: any) => /Training Captain/.test(t.name));
  const { event } = await admin.post('/calendar', { title: uniq('PPC with a form'), startsOn: today(), trainerId: tc.id, traineeIds: [pid], itemIds: [item.itemId] });

  const { page, errors } = await pageAs(browser, TC);
  await page.goto(`/calendar/${event.id}`);
  // Filed by its form only: there is nothing to tick.
  await expect(page.getByTestId('cal-results').getByRole('checkbox')).toHaveCount(0);
  // Entering records alone does not offer the form: signing one is its own access level.
  await admin.put('/access-levels/training_captain', { values: { checkForms: 'no' } });
  await page.reload();
  await expect(page.getByTestId('cal-detail')).toContainText(item.name);
  await expect(page.getByRole('button', { name: 'Sign check form' })).toHaveCount(0);
  await admin.put('/access-levels/training_captain', { values: { checkForms: 'sign' } });
  await page.reload();
  await page.getByRole('button', { name: 'Sign check form' }).click();
  await expect(page).toHaveURL(new RegExp(`/pilots/${pid}/check$`));
  await pickForm(page, form);
  await page.getByRole('button', { name: 'Fill in as a list' }).click();
  await page.getByLabel(/Aircraft type and registration/).fill('BE20 C-DEMO');
  await page.getByLabel('Seat').selectOption('Left (PIC)');
  await page.getByRole('checkbox', { name: 'Overall result: Pass' }).check();
  for (const label of ['Examiner signature', 'Candidate signature']) {
    const pad = page.getByLabel(label);
    await pad.scrollIntoViewIfNeeded();
    const box = (await pad.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + box.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 15, box.y + box.height / 2 + (i % 2 ? 12 : -12));
    await page.mouse.up();
  }
  await page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(page.locator('.flash.ok')).toContainText('Signed.');

  await page.goto(`/calendar/${event.id}`);
  await expect(page.getByTestId('cal-results')).toContainText('Waiting for approval');
  await expect(page.getByRole('button', { name: 'Sign check form' })).toHaveCount(0);
  expect(errors).toEqual([]);
  await admin.post(`/calendar/${event.id}/cancel`, {});
});
