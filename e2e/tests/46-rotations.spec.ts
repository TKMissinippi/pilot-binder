// The crew schedule: import a month's pilots' schedule (made-up names), see the medevac captains' flights to book, note a
// booked flight that lands too late, fix it, and see the schedule grid. Admins only.
import ExcelJS from 'exceljs';
import { type Page } from '@playwright/test';
import { test, expect, ADMIN, BASE, CHIEF, TC, pageAs, pilotEmail, signIn, today, uniq } from '../lib';

/** Opens More and picks what isn't done every day: importing, crew travel, settings. */
const more = async (page: Page, id: string) => { await page.getByTestId('rot-more').click(); await page.getByTestId(id).click(); };
const tab = (page: Page, v: 'schedule' | 'flights' | 'rest') => page.getByTestId(`rot-tab-${v}`).click();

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
  await more(page, 'rot-import');
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: buf });
  await expect(page.getByRole('cell', { name: captain })).toBeVisible();
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 2 people/)).toBeVisible();

  // Only the captain's flights are the office's to book.
  await tab(page, 'flights');
  const row = page.getByTestId('rot-row').filter({ hasText: captain });
  await expect(row).toHaveCount(2);
  await expect(page.getByTestId('rot-row').filter({ hasText: fo })).toHaveCount(0);
  await expect(row.first()).toContainText('Land by 2:00 PM');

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
  await more(page, 'rot-itinerary');
  await page.getByTestId('rot-itin-file').setInputFiles({ name: 'itinerary captain.ics', mimeType: 'text/calendar', buffer: Buffer.from(ics) });
  await expect(page.getByTestId('rot-itin-part')).toContainText('AC 264');
  await page.getByTestId('rot-itin-save').click();
  await expect(page.getByText('Saved 1 booking from the itinerary.')).toBeVisible();
  await expect(page.getByTestId('rot-row').filter({ hasText: captain }).filter({ hasText: 'Flight home' })).toContainText('AC 264 leaves 11:00 AM');

  // The grid shows the month with the codes.
  await tab(page, 'schedule');
  await expect(page.getByRole('button', { name: captain, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: new RegExp(`^${captain}, .*: JR3$`) })).toHaveCount(13);

  // A tag to remember a preference: on the person, the schedule, and the booking.
  await page.getByRole('button', { name: captain, exact: true }).click();
  await page.getByTestId('rot-tag-input').fill('Air Canada only');
  await page.getByTestId('rot-tag-add').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.rot-grid tr').filter({ hasText: captain }).locator('.rot-tag')).toHaveText('Air Canada only');
  await tab(page, 'flights');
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
  await more(page, 'rot-import');
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: await schedule(month, [jets, [jet, 8, 15, '550']]) });
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 1 person/)).toBeVisible();
  await tab(page, 'flights');
  await expect(page.getByTestId('rot-row').filter({ hasText: jet })).toHaveCount(0); // jets aren't flown in yet

  // Tick the whole jets group.
  await more(page, 'rot-flyin');
  await page.getByRole('button', { name: `All in ${jets}` }).click();
  await page.getByLabel(`${jet} flies from`).fill('YVR');
  await page.getByTestId('rot-fly-save').click();
  await expect(page.getByTestId('rot-row').filter({ hasText: jet })).toHaveCount(2);
  await expect(page.getByTestId('rot-row').filter({ hasText: jet }).first()).toContainText('YVR → YWG');

  // Extra flying mid-month: add someone to the jets and fill a week in one go.
  await tab(page, 'schedule');
  await page.getByTestId('rot-add-person').click();
  await page.getByTestId('rot-add-name').fill(extra);
  await page.getByTestId('rot-add-group').fill(jets);
  await page.getByTestId('rot-add-save').click();
  await page.getByRole('button', { name: new RegExp(`^${extra}, .* 20: nothing$`) }).click();
  await page.getByTestId('rot-day-to').selectOption(`${month}-24`);
  await page.getByRole('button', { name: '550: Citation', exact: true }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${extra}, .*: 550`) })).toHaveCount(5);
  await tab(page, 'flights');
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
  await more(page, 'rot-import');
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: buf });
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 2 people/)).toBeVisible();

  await tab(page, 'rest');
  const finding = page.getByTestId('rot-finding');
  await expect(finding).toHaveCount(1);
  // One line for the problem and its fix, under the person's name; the long explanation stays out of the list.
  await expect(page.getByTestId('rot-rest-person')).toHaveCount(1);
  await expect(page.getByTestId('rot-rest-person')).toContainText(tired);
  await expect(finding).toContainText('18 days without 3 days off in a row');
  await expect(finding).toContainText('Give 3 days off in a row');
  await expect(finding).not.toContainText('Medevac pilots can work');
  await expect(page.getByTestId('rot-rest')).toContainText('Medevac 3 days off in a row in every 17');

  // Tap it: the whole explanation and the rule. From there, the schedule, with the protected days greyed.
  await finding.click();
  const why = page.getByTestId('rot-finding-more');
  await expect(why).toContainText(`${tired} works 18 days`);
  await expect(why).toContainText('Medevac pilots can work at most 14 days before they must get 3 days off in a row');
  await expect(why).toContainText('CARs 700.119(1)(b)');
  await why.getByRole('button', { name: 'Show on schedule' }).click();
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
  await page.getByTestId('rot-more').click();
  await expect(page.getByTestId('rot-print-sheet')).toHaveCount(0);   // made when it is asked for, not each time the page opens
  await page.evaluate(() => { window.print = () => { document.title = `printing ${!!document.querySelector('body.print-rot .rot-print')}`; }; });
  await page.getByTestId('rot-print').click();
  expect(await page.title()).toBe('printing true');   // it is there when the browser takes the page
  const sheet = page.getByTestId('rot-print-sheet');
  await expect(sheet).toContainText(`Pilot schedule, `);
  await expect(sheet).toContainText(tired);
  await expect(sheet).toContainText('Protected day off');
  await expect(sheet).toContainText('Rest check');
  await expect(sheet).toContainText('18 days');
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await expect(sheet).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('flight reminders: who is reminded and when, under Settings, and sent by hand', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/rotations');
  await more(page, 'rot-settings');
  await page.getByTestId('rot-set-reminders').click();
  const box = page.getByTestId('rot-reminders');
  await expect(box).toContainText('Flight reminders');
  await expect(page.getByTestId('rot-remind-on')).toBeChecked();
  await expect(box.getByRole('checkbox', { name: '14 days' })).toBeChecked();
  await expect(box.getByRole('checkbox', { name: '1 day', exact: true })).toBeChecked();
  await expect(page.getByTestId('rot-remind-admins')).toHaveAttribute('aria-pressed', 'true');
  await expect(box).toContainText('Demo Admin');
  // Picking people lists the office staff, starting with whoever is reminded now.
  await page.getByTestId('rot-remind-pick').click();
  await expect(box.locator('.rot-remind-people input:checked').first()).toBeVisible();
  await page.getByTestId('rot-remind-admins').click();
  await page.getByTestId('rot-remind-now').click();
  await expect(box).toContainText(/Sent: \d+ reminders? in the app|No flights need a reminder today|already reminded today/);
  expect(errors).toEqual([]);
});

test('draft of a month: type codes like in Excel, move, fill, paste, swap, undo; nothing changes until it is published', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const month = today(450).slice(0, 7);
  const mover = uniq('Mover Sample');
  const other = uniq('Other Sample');
  const spare = uniq('Spare Sample');
  const X = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  await page.goto('/rotations');
  await more(page, 'rot-import');
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: X, buffer: await schedule(month, ['CAPTAINS (B-200 Medevac)', [mover, 6, 18, 'JR3'], [other, 10, 14, 'YTH'], [spare, 2, 2, 'TRN']]) });
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 3 people/)).toBeVisible();
  // The mover's flight in is booked, so moving the rotation has to say the flight no longer fits.
  const me = (await api.get(`/rotations?month=${month}`)).people.find((p: any) => p.name === mover);
  await api.patch(`/rotations/people/${me.id}`, { homeAirport: 'YYZ' });
  await api.put('/rotations/bookings', { personId: me.id, kind: 'in', day: `${month}-06`, status: 'booked', legs: [{ flight: 'AC 263', from: 'YYZ', to: 'YWG', date: `${month}-05`, departs: '08:00', arrives: '09:45' }] });
  await page.reload();
  // Edit schedule, at the top of the page, opens the draft from any view.
  await page.getByTestId('rot-build').click();
  const editor = page.getByTestId('rot-editor');
  const cell = (who: string, day: number) => editor.getByRole('button', { name: new RegExp(`^${who}, \\w+ \\w+ ${day}: `) });
  const has = (who: string, code: string) => editor.getByRole('button', { name: new RegExp(`^${who}, .*: ${code}\\b`) });
  const dragTo = async (from: ReturnType<typeof editor.locator>, to: ReturnType<typeof cell>) => {
    const f = (await from.boundingBox())!; const t = (await to.boundingBox())!;
    const [x1, y1, x2, y2] = [f.x + f.width / 2, f.y + f.height / 2, t.x + t.width / 2, t.y + t.height / 2];
    await page.mouse.move(x1, y1); await page.mouse.down(); await page.mouse.move((x1 + x2) / 2, (y1 + y2) / 2, { steps: 4 }); await page.mouse.move(x2, y2, { steps: 4 }); await page.mouse.up();
  };
  await expect(page.getByTestId('rot-edit-save')).toBeDisabled();
  await expect(page.getByTestId('rot-edit-count')).toHaveText('No changes');

  // Someone new is added without leaving the planner.
  const added = uniq('Added Sample');
  await page.getByTestId('rot-plan-add').click();
  await page.getByTestId('rot-add-name').fill(added);
  await page.getByTestId('rot-add-save').click();
  await expect(cell(added, 1)).toHaveAccessibleName(/: nothing$/);

  // Like Excel: click a cell, type a code, Tab. Shift and the arrows pick more days, and one code fills them all.
  await cell(spare, 20).click();
  await page.keyboard.type('vac');
  await page.keyboard.press('Tab');
  await expect(cell(spare, 20)).toHaveAccessibleName(/: VAC, changed/);
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.type('vac');
  await page.keyboard.press('Enter');
  await expect(has(spare, 'VAC')).toHaveCount(4);
  // A code that isn't on the list isn't taken.
  await cell(spare, 28).click();
  await page.keyboard.type('zz');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('rot-type')).toHaveClass(/bad/);
  await page.keyboard.press('Escape');
  await expect(cell(spare, 28)).toHaveAccessibleName(/: nothing$/);
  // Undo and redo.
  await page.getByTestId('rot-undo').click();
  await expect(has(spare, 'VAC')).toHaveCount(1);
  await page.getByTestId('rot-redo').click();
  await expect(has(spare, 'VAC')).toHaveCount(4);

  // The draft is kept as you go, and the published month stays as it was.
  await expect(page.getByTestId('rot-saved')).toHaveText('Draft saved');
  await page.reload();
  await tab(page, 'schedule');
  await expect(page.getByRole('button', { name: new RegExp(`^${spare}, .*: VAC`) })).toHaveCount(0);
  await expect(page.getByTestId('rot-draft-count')).toContainText('4');
  await page.getByTestId('rot-build').click();
  await expect(has(spare, 'VAC')).toHaveCount(4);
  await expect(page.getByTestId('rot-edit-count')).toContainText('4 days changed');

  // Double-click a rotation: all 13 days are picked up. Move it two days later.
  await cell(mover, 10).dblclick();
  await expect(page.getByTestId('rot-sel-what')).toContainText('13 days');
  await page.getByRole('button', { name: 'Move a day later' }).click();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(has(mover, 'JR3')).toHaveCount(13);
  await expect(cell(mover, 6)).toHaveAccessibleName(/: nothing, changed/);
  await expect(cell(mover, 20)).toHaveAccessibleName(/: JR3, changed/);
  await expect(page.getByTestId('rot-effects')).toContainText(`Flight no longer fits: ${mover}`);
  await page.getByTestId('rot-effects-open').click();
  await expect(page.getByTestId('rot-effects-detail')).toContainText('AC 263');
  await page.getByTestId('rot-effects-open').click();
  // Two days longer is 15 days in a row: a rest problem, said before anything is published.
  await page.getByRole('button', { name: 'End a day later' }).click();
  await page.getByRole('button', { name: 'End a day later' }).click();
  await expect(has(mover, 'JR3')).toHaveCount(15);
  await expect(page.getByTestId('rot-effects')).toContainText(`Rest problem: ${mover}`);
  await page.getByRole('button', { name: 'End a day earlier' }).click();
  await page.getByRole('button', { name: 'End a day earlier' }).click();
  await expect(has(mover, 'JR3')).toHaveCount(13);
  await expect(page.getByTestId('rot-effects')).not.toContainText('Rest problem');

  // Give the other captain's days to the spare one from the list of people.
  await cell(other, 12).dblclick();
  await page.getByTestId('rot-swap').click();
  const row = page.getByTestId('rot-who-row').filter({ hasText: spare });
  await expect(row).toContainText('free');
  await row.getByRole('button', { name: 'Give' }).click();
  await expect(has(spare, 'YTH')).toHaveCount(5);
  await expect(has(other, 'YTH')).toHaveCount(0);
  // Drag them back by the handle (free days: it just moves). Onto days that are taken, it asks: swap.
  await dragTo(editor.locator('.rot-grab.move'), cell(other, 10));
  await expect(has(other, 'YTH')).toHaveCount(5);
  await dragTo(editor.locator('.rot-grab.move'), cell(mover, 10));
  await page.getByTestId('rot-ask-swap').click();
  await expect(has(mover, 'YTH')).toHaveCount(5);
  await expect(has(other, 'JR3')).toHaveCount(5);

  // Paste from Excel: the codes land from the picked cell on, and one that isn't on the list is said.
  await cell(spare, 25).click();
  await page.evaluate(() => { const dt = new DataTransfer(); dt.setData('text/plain', 'TRN\tNOPE\r\n'); document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); });
  await expect(cell(spare, 25)).toHaveAccessibleName(/: TRN, changed/);
  await expect(page.getByTestId('rot-note')).toContainText('NOPE');
  // Pull the small square at the corner to repeat it.
  await cell(spare, 24).click();
  await page.keyboard.press('ArrowRight');
  await dragTo(editor.locator('.rot-grab.fill'), cell(spare, 27));
  await expect(has(spare, 'TRN')).toHaveCount(4); // the 2nd, and the 25th to the 27th
  // How many are on each rotation each day.
  await expect(page.getByTestId('rot-cover')).toContainText('JR3');

  // Nothing has changed for anyone until it is published.
  expect((await api.get(`/rotations?month=${month}`)).rotations.find((r: any) => r.name === mover)).toMatchObject({ start: `${month}-06`, end: `${month}-18` });
  await page.getByTestId('rot-edit-save').click();
  await page.getByTestId('rot-publish').click();
  await expect(page.getByText(/published: \d+ days changed for 3 people/)).toBeVisible();
  await expect(page.getByTestId('rot-editor')).toHaveCount(0);
  await expect(page.getByRole('button', { name: new RegExp(`^${mover}, .*: YTH`) })).toHaveCount(5);
  expect((await api.get(`/rotations?month=${month}`)).rotations.find((r: any) => r.name === mover)).toMatchObject({ start: `${month}-08` });
  await expect(page.getByTestId('rot-strays')).toContainText(mover);

  // Discard asks first, and leaves the month as it was published.
  await page.getByTestId('rot-build').click();
  await cell(mover, 16).dblclick();
  await page.getByTestId('rot-clear').click();
  await expect(has(mover, 'JR3')).toHaveCount(0);
  await page.getByTestId('rot-edit-cancel').click();
  await page.getByTestId('rot-discard').click();
  await expect(page.getByText(/draft discarded/)).toBeVisible();
  await expect(page.getByRole('button', { name: new RegExp(`^${mover}, .*: JR3`) })).toHaveCount(8);
  expect(errors).toEqual([]);
});

test('add the schedule\'s people to PTR as pilots: a name and a position only', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  const month = today(330).slice(0, 7);
  const captain = uniq('Onboard Captain');
  const buf = await schedule(month, ['CAPTAINS (B-200 Medevac)', [captain, 6, 18, 'JR3']]);
  await page.goto('/rotations');
  await more(page, 'rot-import');
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: buf });
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 1 person/)).toBeVisible();
  await more(page, 'rot-onboard');
  const row = page.getByTestId('rot-onboard-row').filter({ hasText: captain });
  await expect(row.getByRole('combobox')).toHaveValue('BE20 Captain');
  await expect(row.getByRole('checkbox', { name: `${captain}: medevac` })).toBeChecked();
  await page.getByTestId('rot-onboard-save').click();
  await expect(page.getByText(/Added 1 pilot to PTR/)).toBeVisible();
  await page.getByTestId('rot-more').click();
  await expect(page.getByTestId('rot-onboard')).toHaveCount(0);
  await page.goto('/library');
  await expect(page.getByText(captain)).toBeVisible();
  expect(errors).toEqual([]);
});

test('who sees it: the chief pilot has the crew schedule, a training captain does not, a pilot sees only the published schedule', async ({ browser }) => {
  const { page, api } = await pageAs(browser, CHIEF);
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Crew schedule' }).click();
  await expect(page.getByRole('heading', { name: 'Crew schedule' })).toBeVisible();
  expect((await api.call('GET', '/rotations')).status).toBe(200);
  expect((await (await signIn(TC)).call('GET', '/rotations')).status).toBe(403);

  // A month with a demo pilot on it, a flight booked, and a draft that is not published.
  const admin = await signIn(ADMIN);
  const month = today(700).slice(0, 7);
  const X = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const a = await pageAs(browser, ADMIN);
  await a.page.goto('/rotations');
  await more(a.page, 'rot-import');
  await a.page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: X, buffer: await schedule(month, ['CAPTAINS (B-200 Medevac)', ['Casey Nakamura', 6, 18, 'JR3']]) });
  await a.page.getByTestId('rot-apply').click();
  await expect(a.page.getByText(/Imported .*: 1 person/)).toBeVisible();
  const me = (await admin.get(`/rotations?month=${month}`)).people.find((p: any) => p.name === 'Casey Nakamura');
  await admin.patch(`/rotations/people/${me.id}`, { homeAirport: 'YYZ' });
  await admin.put('/rotations/bookings', { personId: me.id, kind: 'in', day: `${month}-06`, status: 'booked', legs: [{ flight: 'AC 263', from: 'YYZ', to: 'YWG', date: `${month}-05`, departs: '08:00', arrives: '09:45' }] });
  await admin.put('/rotations/draft', { month, changes: [{ personId: me.id, day: `${month}-25`, code: 'VAC' }] });

  const pilot = await signIn(pilotEmail(6));
  expect((await pilot.call('GET', '/rotations')).status).toBe(403);
  const mine = await pilot.get(`/my/schedule?month=${month}`);
  expect(mine.groups[0].people).toEqual([{ id: me.id, name: 'Casey Nakamura', me: true }]);
  expect(mine.days).toHaveLength(13);
  expect(JSON.stringify(mine)).not.toMatch(/AC 263|YYZ|VAC/);

  // In the phone app: the schedule, their own days, nothing about flights.
  const p = await pageAs(browser, pilotEmail(6));
  await p.page.goto(`/pilot/schedule?month=${month}`);
  await expect(p.page.getByTestId('schedule')).toBeVisible();
  await expect(p.page.getByTestId('schedule-mine')).toContainText('JR3');
  await expect(p.page.getByRole('cell', { name: /^Casey Nakamura, \w+ 6: JR3$/ })).toBeVisible();
  await expect(p.page.getByTestId('schedule')).not.toContainText(/flight|✈/i);
  expect(p.errors).toEqual([]);
});

test('what is changed is never lost: leaving at once, publishing while it saves, Undo after Add person, and Print', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const month = today(760).slice(0, 7);
  const captain = uniq('Quick Captain');
  const fo = uniq('Quick First');
  await page.goto('/rotations');
  await more(page, 'rot-import');
  await page.getByTestId('rot-file').setInputFiles({ name: 'schedule.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: await schedule(month, ['CAPTAINS (B-200 Medevac)', [captain, 6, 12, 'JR3'], 'FIRST OFFICERS (B-200 Medevac)', [fo, 1, 3, 'YTH']]) });
  await page.getByTestId('rot-apply').click();
  await expect(page.getByText(/Imported .*: 2 people/)).toBeVisible();
  const editor = page.getByTestId('rot-editor');
  const cell = (who: string, day: number) => editor.getByRole('button', { name: new RegExp(`^${who}, \\w+ \\w+ ${day}: `) });
  const put = async (who: string, day: number, code: string) => { await cell(who, day).click(); await page.keyboard.type(code); await page.keyboard.press('Enter'); };

  // Someone added to the group above: the picked day stays with its person, and Undo still goes all the way back.
  await page.getByTestId('rot-build').click();
  await put(fo, 20, 'VAC');
  await expect(page.getByTestId('rot-saved')).toHaveText('Draft saved');
  await cell(fo, 25).click();
  await page.getByTestId('rot-plan-add').click();
  await page.getByTestId('rot-add-name').fill(uniq('Quick Added'));
  await page.getByTestId('rot-add-group').fill('CAPTAINS (B-200 Medevac)');
  await page.getByTestId('rot-add-save').click();
  await expect(editor.getByText('Quick Added')).toBeVisible();
  await expect(page.getByTestId('rot-sel-what')).toContainText(fo);
  await page.getByTestId('rot-undo').click();
  await expect(page.getByTestId('rot-edit-count')).toHaveText('No changes');

  // Published while the draft is still on its way to the server: all of it is published, and no draft is left behind.
  await page.route('**/api/rotations/draft', async (r) => { if (r.request().method() === 'PUT') await new Promise((ok) => setTimeout(ok, 1200)); await r.continue(); });
  await put(captain, 20, 'VAC');
  await expect(page.getByTestId('rot-saved')).toHaveText('Saving…');
  await page.getByTestId('rot-edit-save').click();
  await page.getByTestId('rot-publish').click();
  await expect(page.getByText(/published: 1 day changed for 1 person/)).toBeVisible();
  await page.unroute('**/api/rotations/draft');
  await expect.poll(async () => (await api.get(`/rotations?month=${month}`)).draft).toBeNull();

  // The sheet Print prints is there at once: an arrival fade would print a blank page.
  await page.evaluate(() => { window.print = () => {}; });
  await more(page, 'rot-print');
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByTestId('rot-print-sheet')).toBeVisible();
  expect(await page.getByTestId('rot-print-sheet').evaluate((e) => getComputedStyle(e).animationName)).toBe('none');
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await expect(page.locator('body')).not.toHaveClass(/print-rot/);
  await page.emulateMedia({ media: 'screen' });

  // Off to another screen right after a change: it is in the draft.
  await page.getByTestId('rot-build').click();
  await put(captain, 22, 'VAC');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Dashboard' }).click();
  await expect.poll(async () => (await api.get(`/rotations?month=${month}`)).draft?.changes.map((c: any) => c.day)).toEqual([`${month}-22`]);
  expect(errors).toEqual([]);
});

test('on an iPad: a double tap picks up the whole rotation', async ({ browser }) => {
  const api = await signIn(ADMIN);
  const month = today(800).slice(0, 7);
  await api.post('/rotations/months', { month });
  const who = uniq('Tablet Captain');
  const p = await api.post(`/rotations/months/${month}/people`, { name: who, group: 'CAPTAINS (B-200 Medevac)' });
  await api.put('/rotations/days', { personId: p.id, day: `${month}-04`, to: `${month}-12`, code: 'JR3' });
  const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true, storageState: await api.ctx.storageState(), extraHTTPHeaders: { 'x-forwarded-for': api.ip } });
  try {
    const page = await ctx.newPage();
    await page.route(/\/api\/rotations$/, (r) => r.continue({ url: `${r.request().url()}?month=${month}` }));
    await page.goto('/rotations');
    await page.getByTestId('rot-build').tap();
    const day = page.getByTestId('rot-editor').getByRole('button', { name: new RegExp(`^${who}, \\w+ \\w+ 7: `) });
    const box = (await day.boundingBox())!;
    // Twice on the same spot, as a finger does: the page must not move under it.
    await page.touchscreen.tap(box.x + 8, box.y + 8);
    await page.touchscreen.tap(box.x + 8, box.y + 8);
    await expect(page.getByTestId('rot-sel-what')).toContainText('9 days');
  } finally { await ctx.close(); }
});

test('a big crew: days are drawn as their row is scrolled to, on the page and in the planner', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const month = today(870).slice(0, 7);
  await api.post('/rotations/months', { month });
  const tag = uniq('Crew');
  const names = Array.from({ length: 60 }, (_, i) => `${tag} ${String(i).padStart(2, '0')}`);
  let last = 0;
  for (const name of names) last = (await api.post(`/rotations/months/${month}/people`, { name, group: 'SKED' })).id;
  await api.put('/rotations/days', { personId: last, day: `${month}-04`, to: `${month}-09`, code: 'Sched' });
  await page.route(/\/api\/rotations$/, (r) => r.continue({ url: `${r.request().url()}?month=${month}` }));
  await page.goto('/rotations');
  const day = (root: string, who: string, n: number) => page.locator(root).getByRole('button', { name: new RegExp(`^${who}, \\w+ \\w+ ${n}: `) });
  await expect(day('.rot-grid', names[0], 4)).toBeVisible();
  await expect(day('.rot-grid', names[59], 4)).toHaveCount(0);
  await expect(page.locator('.rot-grid').getByRole('button', { name: names[59], exact: true })).toHaveCount(1);   // everyone is listed from the start
  const height = await page.locator('.rot-grid-wrap').evaluate((w) => w.scrollHeight);
  await page.locator('.rot-grid-wrap').evaluate((w) => { w.scrollTop = w.scrollHeight; });
  await expect(day('.rot-grid', names[59], 4)).toHaveAccessibleName(/: Sched$/);
  expect(await page.locator('.rot-grid-wrap').evaluate((w) => w.scrollHeight)).toBe(height);   // nothing moved under the pointer

  await page.getByTestId('rot-build').click();
  await expect(day('.rot-edit', names[59], 4)).toHaveCount(0);
  await page.locator('.rot-edit .rot-grid-wrap').evaluate((w) => { w.scrollTop = w.scrollHeight; });
  await day('.rot-edit', names[59], 12).click();
  await page.keyboard.type('sched'); await page.keyboard.press('Enter');
  await expect(day('.rot-edit', names[59], 12)).toHaveAccessibleName(/: Sched, changed$/);
  // Up through the whole crew with the keys: the active day is always there to see.
  for (let i = 0; i < 59; i++) await page.keyboard.press('ArrowUp');
  await expect(day('.rot-edit', names[0], 12)).toBeInViewport();
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('rot-edit-count')).toHaveText(/1 day changed/);
  expect(errors).toEqual([]);
});

test('an infected schedule or itinerary is refused before it is opened', async () => {
  const api = await signIn(ADMIN);
  for (const url of ['/rotations/import/preview', '/rotations/itinerary']) {
    const r = await api.ctx.fetch(`/api${url}`, { method: 'POST', failOnStatusCode: false, multipart: { file: { name: 'trip.eml', mimeType: 'message/rfc822', buffer: Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*') } } });
    expect(r.status(), url).toBe(400);
    expect((await r.json()).error).toMatch(/virus scan flagged/);
  }
});
