// Staff, not just pilots: Onboard staff starts with the job, and the Library filters by it.
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('onboard flight ops staff: no licence or aircraft asked, their 16 items, and the Flight Ops Staff chip finds them', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('Robin Desk');
  await page.goto('/library');
  const jobs = page.getByRole('navigation', { name: 'Browse' });
  // Jobs with someone in them, and Pilots; a job nobody holds yet is not offered.
  // Flight operations only (Taiyo, 18 Dec 2026): the other jobs are gone.
  for (const j of ['Pilots', 'Ramp Attendants', 'Flight Followers', 'Flight Ops Staff']) await expect(jobs.getByRole('button', { name: new RegExp(`^${j} \\(`) })).toBeVisible();
  for (const j of ['Medics', 'Mechanics', 'Safety']) await expect(jobs.getByRole('button', { name: new RegExp(`^${j} \\(`) })).toHaveCount(0);
  const before = Number((await jobs.getByRole('button', { name: /^Flight Ops Staff \(/ }).getAttribute('aria-label'))!.match(/\((\d+)/)![1]);

  await page.getByRole('button', { name: 'Onboard staff' }).click();
  const dlg = page.getByRole('dialog', { name: 'Onboard staff' });
  await dlg.getByLabel('Full name').fill(name);
  await dlg.getByLabel('Email', { exact: true }).fill(`${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`);
  // A job is needed before saving.
  await expect(dlg.getByRole('button', { name: 'Create and invite' })).toBeDisabled();
  await dlg.getByRole('group', { name: 'Job' }).getByRole('button', { name: 'Flight Ops Staff', exact: true }).click();
  await expect(dlg.getByLabel('Licence')).toHaveCount(0);
  await expect(dlg.getByRole('button', { name: 'BE20', exact: true })).toHaveCount(0);
  // Picking Pilot as well brings the pilot's boxes back.
  await dlg.getByRole('group', { name: 'Job' }).getByRole('button', { name: 'Pilot', exact: true }).click();
  await expect(dlg.getByLabel('Licence')).toBeVisible();
  await dlg.getByRole('group', { name: 'Job' }).getByRole('button', { name: 'Pilot', exact: true }).click();
  // Flight ops staff get the 16 items of their licence report, not the pilots' items.
  await expect(dlg.getByText('16 items to assign')).toBeVisible();
  await dlg.getByRole('button', { name: 'Create and invite' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  const id = Number(page.url().match(/pilots\/(\d+)/)![1]);

  await page.goto('/library');
  await page.getByRole('navigation', { name: 'Browse' }).getByRole('button', { name: new RegExp(`^Flight Ops Staff \\(${before + 1}`) }).click();
  await expect(page).toHaveURL(/job=Flight/);
  await expect(page.locator('.pilot-row')).toHaveCount(before + 1);
  await expect(page.locator('.pilot-row', { hasText: name })).toContainText('Flight Ops Staff');
  await page.getByRole('navigation', { name: 'Browse' }).getByRole('button', { name: /^Pilots \(/ }).click();
  await expect(page.locator('.pilot-row', { hasText: name })).toHaveCount(0);

  await api.post(`/pilots/${id}/offboard`, { reason: 'test over' });
  expect(errors).toEqual([]);
});
