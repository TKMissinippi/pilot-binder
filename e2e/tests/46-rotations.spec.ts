// Rotations: import a month's pilots' schedule (made-up names), see the medevac captains' flights to book, note a
// booked flight that lands too late, fix it, and see the schedule grid. Admins only.
import ExcelJS from 'exceljs';
import { test, expect, ADMIN, CHIEF, pageAs, today, uniq } from '../lib';

/** A schedule laid out like the office's: title, weekday letters, dates, bold group rows, a code per day. */
async function schedule(month: string, rows: (string | [string, number, number, string])[]) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  const [y, m] = month.split('-').map(Number);
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
  ws.getCell('I1').value = 'Pilots Schedule — DRAFT';
  for (let d = 1; d <= n; d++) ws.getCell(4, d + 1).value = new Date(Date.UTC(y, m - 1, d));
  let r = 5;
  for (const row of rows) {
    if (typeof row === 'string') { ws.getCell(r, 1).value = row; ws.getCell(r, 1).font = { bold: true }; }
    else { ws.getCell(r, 1).value = row[0]; for (let d = row[1]; d <= row[2]; d++) ws.getCell(r, d + 1).value = row[3]; }
    r++;
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('import a month, book a flight in, see what is left to book', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  // Ten months ahead, so the demo's own sample months are left alone.
  const month = today(300).slice(0, 7);
  const captain = uniq('Captain Sample');
  const fo = uniq('First Officer Sample');
  const buf = await schedule(month, ['CAPTAINS (B-200 Medevac)', [captain, 6, 18, 'JR3'], 'FIRST OFFICERS (B-200 Medevac)', [fo, 6, 18, 'JR3']]);

  await page.goto('/rotations');
  await page.getByTestId('rot-import').click();
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: buf });
  await expect(page.getByRole('cell', { name: captain })).toBeVisible();
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 2 people/)).toBeVisible();

  // Only the captain's flights are the office's to book.
  const row = page.getByTestId('rot-row').filter({ hasText: captain });
  await expect(row).toHaveCount(2);
  await expect(page.getByTestId('rot-row').filter({ hasText: fo })).toHaveCount(0);
  await expect(row.first()).toContainText('landing by 2:00 PM');

  // Book a flight that lands after 2 PM: flagged to check.
  await row.first().click();
  await page.getByTestId('rot-home').fill('YYZ');
  await page.getByLabel('Flight', { exact: true }).fill('AC 263');
  await page.getByLabel('Leaves').fill('13:00');
  await page.getByLabel('Lands').fill('15:30');
  await page.getByTestId('rot-save').click();
  await expect(page.getByTestId('rot-row').filter({ hasText: captain }).first()).toContainText('after 2:00 PM');
  // Fix it: an earlier flight.
  await page.getByTestId('rot-row').filter({ hasText: captain }).first().click();
  await page.getByLabel('Leaves').fill('08:00');
  await page.getByLabel('Lands').fill('09:45');
  await page.getByTestId('rot-save').click();
  await expect(page.getByTestId('rot-row').filter({ hasText: captain })).toHaveCount(1); // only the flight home is left
  await page.getByRole('button', { name: /^Booked/ }).click();
  await expect(page.getByTestId('rot-row').filter({ hasText: captain })).toContainText('AC 263 lands 9:45 AM');

  // A Melon calendar file for the flight home fills it in, after a look.
  const [y, mo] = month.split('-');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'SUMMARY:Flight AC264 to YYZ', `DTSTART:${y}${mo}19T170000Z`,
    `DESCRIPTION:Flight: AC264\\nDeparture: YWG at Sat Jan 19 ${y} 11:00:00 GMT-0600\\nArrival: YYZ at Sat Jan 19 ${y} 14:40:00 GMT-0500\\nConfirmation: E2EHOM`, 'END:VEVENT', 'END:VCALENDAR']
    .join('\r\n').replaceAll('Jan', ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(mo) - 1]);
  await page.getByTestId('rot-itinerary').click();
  await page.getByTestId('rot-itin-file').setInputFiles({ name: 'itinerary captain.ics', mimeType: 'text/calendar', buffer: Buffer.from(ics) });
  await expect(page.getByTestId('rot-itin-part')).toContainText('AC 264');
  await page.getByTestId('rot-itin-save').click();
  await expect(page.getByText('Saved 1 booking from the itinerary.')).toBeVisible();
  await expect(page.getByTestId('rot-row').filter({ hasText: captain }).filter({ hasText: 'home' })).toContainText('AC 264 leaves 11:00 AM');

  // The grid shows the month with the codes.
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(page.getByRole('button', { name: captain, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: new RegExp(`^${captain}, .*: JR3$`) })).toHaveCount(13);

  // A tag to remember a preference: on the person, the schedule, and the booking.
  await page.getByRole('button', { name: captain, exact: true }).click();
  await page.getByTestId('rot-tag-input').fill('Air Canada only');
  await page.getByTestId('rot-tag-add').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.rot-grid tr').filter({ hasText: captain }).locator('.rot-tag')).toHaveText('Air Canada only');
  await page.getByRole('button', { name: 'Flights', exact: true }).click();
  await page.getByRole('button', { name: /^All/ }).click();
  await page.getByTestId('rot-row').filter({ hasText: captain }).first().click();
  await expect(page.getByTestId('rot-booking-tags')).toContainText('Air Canada only');
  expect(errors).toEqual([]);
});

test('fly in a whole group, add someone mid-month and fill their days', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  const month = today(330).slice(0, 7);
  const jets = uniq('CITATION 550').toUpperCase();
  const jet = uniq('Jet Captain');
  const extra = uniq('Extra Jet');
  await page.goto('/rotations');
  await page.getByTestId('rot-import').click();
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: await schedule(month, [jets, [jet, 8, 15, '550']]) });
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 1 people/)).toBeVisible();
  await expect(page.getByTestId('rot-row').filter({ hasText: jet })).toHaveCount(0); // jets aren't flown in yet

  // Tick the whole jets group.
  await page.getByTestId('rot-flyin').click();
  await page.getByRole('button', { name: `All in ${jets}` }).click();
  await page.getByLabel(`${jet} flies from`).fill('YVR');
  await page.getByTestId('rot-fly-save').click();
  await expect(page.getByTestId('rot-row').filter({ hasText: jet })).toHaveCount(2);
  await expect(page.getByTestId('rot-row').filter({ hasText: jet }).first()).toContainText('YVR → YWG');

  // Extra flying mid-month: add someone to the jets and fill a week in one go.
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await page.getByTestId('rot-add-person').click();
  await page.getByTestId('rot-add-name').fill(extra);
  await page.getByTestId('rot-add-group').fill(jets);
  await page.getByTestId('rot-add-save').click();
  await page.getByRole('button', { name: new RegExp(`^${extra}, .* 20: nothing$`) }).click();
  await page.getByTestId('rot-day-to').selectOption(`${month}-24`);
  await page.getByRole('button', { name: '550: Citation', exact: true }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${extra}, .*: 550`) })).toHaveCount(5);
  await page.getByRole('button', { name: 'Flights', exact: true }).click();
  await page.getByRole('button', { name: /^All/ }).click();
  await expect(page.getByTestId('rot-row').filter({ hasText: extra })).toHaveCount(2); // in the jets group, so flown in
  expect(errors).toEqual([]);
});

test('rest check: too long without days off is flagged, and every legend code can be picked', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  const month = today(390).slice(0, 7);
  const tired = uniq('Tired Captain');
  const rested = uniq('Rested Captain');
  // One day off between two medevac rotations: 18 days without 3 days off in a row (14 allowed). The other captain
  // has a week off.
  // (First officers: the office books no flights for them, so their days carry no flight in or home.)
  const buf = await schedule(month, ['FIRST OFFICERS (B-200 Medevac)', [tired, 3, 10, 'YTH'], [tired, 12, 20, 'YTH'], [rested, 3, 10, 'JR3'], [rested, 18, 24, 'JR3']]);
  await page.goto('/rotations');
  await page.getByTestId('rot-import').click();
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: buf });
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 2 people/)).toBeVisible();

  await page.getByTestId('rot-rest-tab').click();
  const finding = page.getByTestId('rot-finding');
  await expect(finding).toHaveCount(1);
  // One line for the problem and its fix, under the person's name; the long explanation stays out of the list.
  await expect(page.getByTestId('rot-rest-person')).toHaveCount(1);
  await expect(page.getByTestId('rot-rest-person')).toContainText(tired);
  await expect(finding).toContainText('18 days without 3 days off in a row');
  await expect(finding).toContainText('Fix: Give 3 days off in a row');
  await expect(finding).not.toContainText('Medevac pilots can work');
  await expect(page.getByTestId('rot-rest')).toContainText('Days off only, not hours flown');

  // Tap it: the whole explanation and the rule. From there, the schedule, with the protected days greyed.
  await finding.click();
  const more = page.getByTestId('rot-finding-more');
  await expect(more).toContainText(`${tired} works 18 days`);
  await expect(more).toContainText('Medevac pilots can work at most 14 days before they must get 3 days off in a row');
  await expect(more).toContainText('Rule: CARs 700.119(1)(b)');
  await more.getByRole('button', { name: 'Show on the schedule' }).click();
  // 2 before the 3rd, the 11th between the rotations, 3 after the 20th. Work on a protected day isn't marked.
  await expect(page.getByRole('button', { name: new RegExp(`^${tired}, .*: nothing, protected day off$`) })).toHaveCount(6);
  // 2 before the 3rd, 3 after the 10th, 3 before the 18th, 3 after the 24th.
  await expect(page.getByRole('button', { name: new RegExp(`^${rested}, .*: nothing, protected day off$`) })).toHaveCount(11);
  // The key lists every code, used this month or not.
  await page.getByTestId('rot-key-open').click();
  await expect(page.getByTestId('rot-key')).toContainText('Protected days off');
  await expect(page.getByTestId('rot-key')).toContainText('Unavailable');
  await expect(page.getByTestId('rot-key')).toContainText('Line indoc');

  // Every legend entry can be picked for a day, and extra days extend the rotation: the rested captain works two more.
  await page.getByRole('button', { name: new RegExp(`^${rested}, .* 11: nothing, protected day off$`) }).click();
  for (const code of ['OFF: Protected days off', 'UNAV: Unavailable', 'INDOC: Line indoc', 'STBY: Standby between protected days', 'VAC: Vacation / time off'])
    await expect(page.getByRole('button', { name: code, exact: true })).toBeVisible();
  await page.getByTestId('rot-day-to').selectOption(`${month}-12`);
  await page.getByRole('button', { name: 'EXT: Extra days', exact: true }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${rested}, .*: EXT$`) })).toHaveCount(2);
  await page.getByRole('button', { name: rested, exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText(/\w+ \w+ 3 – \w+ \w+ 12/);   // one rotation, the 3rd to the 12th
  await page.keyboard.press('Escape');
  // Print: the sheet it prints has the schedule, the legend, the flights and the rest check.
  await expect(page.getByTestId('rot-print')).toBeVisible();
  const sheet = page.getByTestId('rot-print-sheet');
  await expect(sheet).toContainText(`Pilot schedule, `);
  await expect(sheet).toContainText(tired);
  await expect(sheet).toContainText('Protected day off');
  await expect(sheet).toContainText('Rest check');
  await expect(sheet).toContainText('18 days');
  expect(errors).toEqual([]);
});

test('flight reminders: who is reminded and when, under Settings, and sent by hand', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/rotations');
  await page.getByTestId('rot-settings').click();
  const box = page.getByTestId('rot-reminders');
  await expect(box).toContainText('Flight reminders');
  await expect(page.getByTestId('rot-remind-on')).toBeChecked();
  await expect(box.getByRole('checkbox', { name: '14 days' })).toBeChecked();
  await expect(box.getByRole('checkbox', { name: '1 day', exact: true })).toBeChecked();
  await expect(page.getByTestId('rot-remind-admins')).toHaveAttribute('aria-pressed', 'true');
  await expect(box).toContainText('Now: ');
  // Picking people lists the office staff, starting with whoever is reminded now.
  await page.getByTestId('rot-remind-pick').click();
  await expect(box.locator('.rot-remind-people input:checked').first()).toBeVisible();
  await page.getByTestId('rot-remind-admins').click();
  await page.getByTestId('rot-remind-now').click();
  await expect(box).toContainText(/Sent: \d+ reminders? in the app|No flights need a reminder today|already reminded today/);
  expect(errors).toEqual([]);
});

test('add the schedule\'s people to PTR as pilots: a name and a position only', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  const month = today(330).slice(0, 7);
  const captain = uniq('Onboard Captain');
  const buf = await schedule(month, ['CAPTAINS (B-200 Medevac)', [captain, 6, 18, 'JR3']]);
  await page.goto('/rotations');
  await page.getByTestId('rot-import').click();
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: buf });
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 1 people/)).toBeVisible();
  await page.getByTestId('rot-onboard').click();
  const row = page.getByTestId('rot-onboard-row').filter({ hasText: captain });
  await expect(row.getByRole('combobox')).toHaveValue('BE20 Captain');
  await expect(row.getByRole('checkbox', { name: `${captain}: medevac` })).toBeChecked();
  await page.getByTestId('rot-onboard-save').click();
  await expect(page.getByText(/Added 1 pilot to PTR/)).toBeVisible();
  await expect(page.getByTestId('rot-onboard')).toHaveCount(0);
  await page.goto('/library');
  await expect(page.getByText(captain)).toBeVisible();
  expect(errors).toEqual([]);
});

test('a chief pilot has no Rotations page', async ({ browser }) => {
  const { page, api } = await pageAs(browser, CHIEF);
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Rotations' }).or(page.getByRole('button', { name: 'Rotations' }))).toHaveCount(0);
  expect((await api.call('GET', '/rotations')).status).toBe(403);
});
