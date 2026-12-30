// Departments (Admin tools): a department is a group of jobs, changed on the page with no update; a memo sent to a
// department is labelled and can be filtered by it, in the office's library and in the staff app.
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, ADMIN, pageAs, pilotEmail, uniq } from '../lib';

// PB_SHOTS=<folder> keeps pictures of each screen, for review.
const shot = async (page: Page, name: string) => {
  const dir = process.env.PB_SHOTS;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
};

test('departments: jobs added and moved on the page, and memos by department', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/admin-tools');
  await page.getByRole('button', { name: /^Departments/ }).click();
  await expect(page.getByRole('heading', { name: 'Departments', level: 1 })).toBeVisible();
  // Flight operations only (Taiyo, 18 Dec 2026): one department, made of the four flight ops jobs.
  await expect(page.getByTestId('dept-Flight Operations')).toBeVisible();
  for (const d of ['Medical', 'Maintenance', 'Administration']) await expect(page.getByTestId(`dept-${d}`)).toHaveCount(0);
  for (const j of ['Pilot', 'Ramp Attendant', 'Flight Follower', 'Flight Ops Staff']) await expect(page.getByTestId('dept-Flight Operations').getByTestId(`job-${j}`)).toBeVisible();
  await shot(page, '1-departments');

  // The office can add another department when it needs one.
  const mx = uniq('Maintenance');
  await page.getByRole('button', { name: 'Add department' }).click();
  await page.getByRole('dialog', { name: 'Add a department' }).getByLabel('Name').fill(mx);
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId(`dept-${mx}`)).toContainText('No jobs here yet.');

  // A new job, added to a department, then moved to another one.
  const job = uniq('Dispatcher');
  const ops = page.getByTestId('dept-Flight Operations');
  await ops.getByLabel('New job in Flight Operations').fill(job);
  await ops.getByRole('button', { name: 'Add job' }).click();
  await expect(page.getByText(`${job} added to Flight Operations.`)).toBeVisible();
  await page.getByLabel(`Department for ${job}`).selectOption({ label: mx });
  await expect(page.getByText(`${job} moved to ${mx}.`)).toBeVisible();
  await expect(page.getByTestId(`dept-${mx}`).getByTestId(`job-${job}`)).toBeVisible();
  await page.getByLabel(`Department for ${job}`).selectOption({ label: 'No department' });
  await expect(page.getByTestId('dept-none').getByTestId(`job-${job}`)).toBeVisible();
  // A name already used is refused in plain words.
  await ops.getByLabel('New job in Flight Operations').fill('Ramp Attendant');
  await ops.getByRole('button', { name: 'Add job' }).click();
  await expect(ops.getByText(/"Ramp Attendant" is already used/)).toBeVisible();

  // A new department: added, renamed, removed.
  const name = uniq('Sales');
  await page.getByRole('button', { name: 'Add department' }).click();
  await page.getByRole('dialog', { name: 'Add a department' }).getByLabel('Name').fill(name);
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId(`dept-${name}`)).toContainText('No jobs here yet.');
  await page.getByTestId(`dept-${name}`).getByRole('button', { name: 'Rename' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill(`${name} team`);
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await page.getByTestId(`dept-${name} team`).getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove department' }).click();
  await expect(page.getByTestId(`dept-${name} team`)).toHaveCount(0);

  // A memo for Flight Operations and one for the new department.
  const depts = (await api.get('/departments')).departments as { id: number; name: string }[];
  const id = (n: string) => depts.find((d) => d.name === n)!.id;
  const post = async (title: string, department: string) => {
    const memo = { to: department, from: 'E2E', body: 'For this department.' };
    const f = await api.post('/reading/memo', { title, rev: 'Rev 1', ...memo });
    await api.post('/reading', { title, kind: 'reference', category: 'Memo', audience: { kind: 'departments', departments: [id(department)], roles: [], tags: [] },
      dueDays: 14, remindBefore: [], remindEvery: null, tellChief: false, notCurrent: false, revision: { file: f.file, rev: 'Rev 1', note: null, memo }, publish: true });
  };
  const opsMemo = uniq('Ramp parking'); const mxMemo = uniq('Hangar door');
  await post(opsMemo, 'Flight Operations');
  await post(mxMemo, mx);

  // The office sees both, and narrows by department.
  await page.goto('/documents');
  await expect(page.locator('.dl-row', { hasText: opsMemo })).toContainText('Flight Operations');
  await page.getByLabel('Department', { exact: true }).selectOption({ label: mx });
  await expect(page.locator('.dl-row', { hasText: mxMemo })).toBeVisible();
  await expect(page.locator('.dl-row', { hasText: opsMemo })).toHaveCount(0);
  await shot(page, '2-library-by-department');

  // Adding a document: By department is one of the choices.
  await page.goto('/reading/new');
  await page.getByRole('button', { name: /Write a memo/ }).click();
  await page.getByLabel('Subject').fill('For the new department');
  await page.getByLabel('Memo', { exact: true }).fill('Only typed here, never published.');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('group', { name: 'For', exact: true }).getByRole('button', { name: 'Department' }).click();
  await page.getByRole('group', { name: 'Departments' }).getByRole('button', { name: new RegExp(`^${mx}`) }).click();
  await shot(page, '3-who-can-see-it');

  // A pilot is in Flight Operations: their memo board has that memo, labelled, and not the other department's.
  const p = await pageAs(browser, pilotEmail(3));
  await p.page.setViewportSize({ width: 390, height: 844 });
  await p.page.goto('/pilot/my-reading');
  const board = p.page.getByTestId('memo-board');
  await expect(board.getByRole('button', { name: new RegExp(opsMemo) })).toContainText('Flight Operations');
  await expect(board.getByText(mxMemo)).toHaveCount(0);
  await shot(p.page, '4-staff-app-memos');
  expect([...errors, ...p.errors]).toEqual([]);
});
