// Staff, not just pilots: Onboard staff starts with the job (Pilot, Ramp Attendant, Flight Follower or Flight Ops Staff),
// and the Library filters by it.
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('onboard office staff: no licence or aircraft asked, and the Flight Ops Staff chip finds them', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('Robin Desk');
  await page.goto('/library');
  const jobs = page.getByRole('group', { name: 'Job' });
  // Jobs with someone in them, and Pilots; a job nobody holds yet is not offered.
  for (const j of ['Pilots', 'Ramp Attendants', 'Flight Followers']) await expect(jobs.getByRole('button', { name: new RegExp(`^${j} \\(`) })).toBeVisible();
  for (const j of ['Flight Ops Staff', 'Medics', 'Mechanics']) await expect(jobs.getByRole('button', { name: new RegExp(`^${j} \\(`) })).toHaveCount(0);

  await page.getByRole('button', { name: 'Onboard staff' }).click();
  const dlg = page.getByRole('dialog', { name: 'Onboard staff' });
  await dlg.getByLabel('Full name').fill(name);
  await dlg.getByLabel('Email', { exact: true }).fill(`${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`);
  // A job is needed before saving.
  await expect(dlg.getByRole('button', { name: 'Create and invite' })).toBeDisabled();
  // Flight Operations' four jobs, and no others.
  await expect(dlg.getByRole('group', { name: 'Job' }).getByRole('button')).toHaveText(['Pilot', 'Flight Follower', 'Flight Ops Staff', 'Ramp Attendant']);
  await dlg.getByRole('group', { name: 'Job' }).getByRole('button', { name: 'Flight Ops Staff', exact: true }).click();
  await expect(dlg.getByLabel('Licence')).toHaveCount(0);
  await expect(dlg.getByRole('button', { name: 'BE20', exact: true })).toHaveCount(0);
  // Picking Pilot as well brings the pilot's boxes back.
  await dlg.getByRole('group', { name: 'Job' }).getByRole('button', { name: 'Pilot', exact: true }).click();
  await expect(dlg.getByLabel('Licence')).toBeVisible();
  await dlg.getByRole('group', { name: 'Job' }).getByRole('button', { name: 'Pilot', exact: true }).click();
  // Office staff get none of the pilots' items.
  await expect(dlg.getByText('0 items to assign')).toBeVisible();
  await dlg.getByRole('button', { name: 'Create and invite' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  const id = Number(page.url().match(/pilots\/(\d+)/)![1]);

  await page.goto('/library');
  await page.getByRole('group', { name: 'Job' }).getByRole('button', { name: /^Flight Ops Staff \(1\)/ }).click();
  await expect(page).toHaveURL(/job=Flight\+Ops\+Staff/);
  await expect(page.locator('.pilot-row')).toHaveCount(1);
  await expect(page.locator('.pilot-row')).toContainText(name);
  await expect(page.locator('.pilot-row')).toContainText('Flight Ops Staff');
  await page.getByRole('group', { name: 'Job' }).getByRole('button', { name: /^Pilots/ }).click();
  await expect(page.locator('.pilot-row', { hasText: name })).toHaveCount(0);

  await api.post(`/pilots/${id}/offboard`, { reason: 'test over' });
  expect(errors).toEqual([]);
});
