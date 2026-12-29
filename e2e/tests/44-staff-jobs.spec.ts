// Staff, not just pilots: Onboard staff starts with the job, and the Library filters by it.
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('onboard a mechanic: no licence or aircraft asked, and the Mechanics list finds them', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('Robin Wrench');
  await page.goto('/library');
  const jobs = page.getByRole('navigation', { name: 'Browse' });
  // Jobs with someone in them, and Pilots; a job nobody holds yet is not offered.
  for (const j of ['Pilots', 'Ramp Attendants', 'Flight Followers']) await expect(jobs.getByRole('button', { name: new RegExp(`^${j} \\(`) })).toBeVisible();
  for (const j of ['Medics', 'Mechanics', 'Safety']) await expect(jobs.getByRole('button', { name: new RegExp(`^${j} \\(`) })).toHaveCount(0);

  await page.getByRole('button', { name: 'Onboard staff' }).click();
  const dlg = page.getByRole('dialog', { name: 'Onboard staff' });
  await dlg.getByLabel('Full name').fill(name);
  await dlg.getByLabel('Email', { exact: true }).fill(`${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`);
  // A job is needed before saving.
  await expect(dlg.getByRole('button', { name: 'Create and invite' })).toBeDisabled();
  await dlg.getByRole('group', { name: 'Job' }).getByRole('button', { name: 'Mechanic', exact: true }).click();
  await expect(dlg.getByLabel('Licence')).toHaveCount(0);
  await expect(dlg.getByRole('button', { name: 'BE20', exact: true })).toHaveCount(0);
  // Picking Pilot as well brings the pilot's boxes back.
  await dlg.getByRole('group', { name: 'Job' }).getByRole('button', { name: 'Pilot', exact: true }).click();
  await expect(dlg.getByLabel('Licence')).toBeVisible();
  await dlg.getByRole('group', { name: 'Job' }).getByRole('button', { name: 'Pilot', exact: true }).click();
  // A mechanic gets none of the pilots' items.
  await expect(dlg.getByText('0 items to assign')).toBeVisible();
  await dlg.getByRole('button', { name: 'Create and invite' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  const id = Number(page.url().match(/pilots\/(\d+)/)![1]);

  await page.goto('/library');
  // Now in Maintenance, which shows up beside Flight Operations.
  await expect(page.getByRole('navigation', { name: 'Browse' }).getByRole('button', { name: 'Maintenance (1)' })).toBeVisible();
  await page.getByRole('navigation', { name: 'Browse' }).getByRole('button', { name: /^Mechanics \(1\)/ }).click();
  await expect(page).toHaveURL(/job=Mechanic/);
  await expect(page.locator('.pilot-row')).toHaveCount(1);
  await expect(page.locator('.pilot-row')).toContainText(name);
  await expect(page.locator('.pilot-row')).toContainText('Mechanic');
  await page.getByRole('navigation', { name: 'Browse' }).getByRole('button', { name: /^Pilots \(/ }).click();
  await expect(page.locator('.pilot-row', { hasText: name })).toHaveCount(0);

  await api.post(`/pilots/${id}/offboard`, { reason: 'test over' });
  expect(errors).toEqual([]);
});
