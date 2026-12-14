// Who can do what: one table of everyone and what their access lets them do. Opened from Admin tools, filtered,
// downloaded as CSV, and each row's Change opens that person on Users and access.
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, ADMIN, CHIEF, STATE, pageAs } from '../lib';

const shot = (name: string) => path.join(STATE, 'shots', 'who-can', `${name}.png`);

test('an admin sees who can do what, filters it, downloads it and jumps to a person', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/admin-tools');
  await page.getByRole('button', { name: /Who can do what/ }).click();
  await expect(page.getByRole('heading', { name: 'Who can do what' })).toBeVisible();
  const table = page.locator('table.who-can-table');
  await expect(table.getByRole('columnheader', { name: 'Records they entered themselves' })).toBeVisible();
  await page.screenshot({ path: shot('1-everyone'), fullPage: true });

  // The training captain's row says what they see, and the cell explains itself and which access gives it.
  await page.getByRole('group', { name: 'Access' }).getByRole('button', { name: /Training Captain/ }).click();
  const tcCell = table.locator('tbody tr').first().locator('[data-rule=whichPilots]');
  await expect(tcCell).toHaveText('Pilots on their aircraft');
  await expect(tcCell).toHaveAttribute('title', /from Training Captain/);
  await tcCell.click();
  await expect(page.getByTestId('cell-note')).toContainText('Which pilots: Pilots on their aircraft. Sees pilots who fly an aircraft they are a training captain on. Given by Training Captain access.');
  await page.screenshot({ path: shot('2-training-captains') });

  // One area at a time.
  await page.getByRole('group', { name: 'Access' }).getByRole('button', { name: 'Everyone' }).click();
  await page.getByRole('group', { name: 'Rules shown' }).getByRole('button', { name: 'Binders and documents' }).click();
  await page.getByRole('group', { name: 'Rules shown' }).getByRole('button', { name: 'Running the binder' }).click();
  await expect(table.getByRole('columnheader', { name: 'Audit packs' })).toHaveCount(0);
  await expect(table.getByRole('columnheader', { name: 'Records other people entered' })).toBeVisible();
  await page.screenshot({ path: shot('3-approving-only') });

  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download', exact: true }).click()]);
  const csv = fs.readFileSync((await dl.path())!, 'utf8');
  expect(csv.split('\r\n')[0]).toContain('Approving: Records other people entered');
  expect(csv).toContain(CHIEF);

  await page.getByRole('button', { name: 'Change Demo Chief Pilot' }).click();
  await expect(page).toHaveURL(/\/users\?person=\d+/);
  await expect(page.getByRole('dialog')).toContainText('Demo Chief Pilot');
  expect(errors).toEqual([]);
});

test('the chief pilot cannot open it', async ({ browser }) => {
  const { page } = await pageAs(browser, CHIEF);
  await page.goto('/who-can');
  await expect(page.getByText('This page is for admins only.')).toBeVisible();
});
