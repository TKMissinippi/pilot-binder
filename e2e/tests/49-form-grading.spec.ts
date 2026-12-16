// Grading on the page made easy. On a form with grade boxes (here a 1 to 4 box on each row), the Grade button opens
// one list of every graded item with large buttons: one tap a grade, tapping it again clears it, and "Fill the rest"
// grades every item left in one tap. Each grade lands in its box on the form at once; the rest of the form is
// filled in on the page as before.
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, ADMIN, TC, pageAs, pilotId, signIn, uniq, STATE, watchErrors } from '../lib';

// PB_SHOTS=1: screenshots for the review, in .state/grading-shots.
const shot = (page: import('@playwright/test').Page, n: string) => (process.env.PB_SHOTS ? page.screenshot({ path: path.join(STATE, 'grading-shots', `${n}.png`) }) : Promise.resolve());
import { officialPdf } from '../../server/test/helpers/official';

test('the Grade button grades every item with large buttons and fills the boxes on the form', async ({ browser }) => {
  test.setTimeout(90_000);
  const name = uniq('E2E Graded Check');
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const up = await admin.upload('/forms/templates/upload', { name }, { name: 'graded.pdf', mimeType: 'application/pdf', buffer: await officialPdf(name) });
  expect(up.status).toBe(200);
  const tpl = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  const by = Object.fromEntries(tpl.fields.map((f: any) => [f.pdfName, f]));
  const rows = ['Flight planning', 'Take-off', 'Steep turns', 'Abnormals', 'Landings'];
  rows.forEach((r, i) => Object.assign(by[`row${i + 1}_mark`], { label: r, format: 'grade4', required: true }));
  // The last row's mark box has no rule yet (a plain box): it is in the Mark column (row5_mark), so it is graded too.
  Object.assign(by.row5_mark, { format: undefined, required: false });
  await admin.put(`/forms/templates/${up.body.id}`, { name, fields: tpl.fields });
  await admin.post(`/forms/templates/${up.body.id}/publish`);

  const { page, errors } = await pageAs(browser, TC);
  await page.setViewportSize({ width: 820, height: 1180 });   // an iPad upright
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await expect(page.getByRole('img', { name: 'Form, page 1' })).toBeVisible();
  await shot(page, '1-grade-button');
  await page.getByRole('button', { name: 'Grade: 0 of 5 graded' }).click();

  const sheet = page.getByRole('dialog', { name: 'Grades' });
  await expect(sheet.getByTestId('grade-count')).toHaveText('0 of 5 graded');
  // The company's words for each grade under its number.
  const take = sheet.getByRole('radiogroup', { name: 'Take-off' });
  await expect(take.getByRole('radio', { name: '3 – Standard' })).toBeVisible();
  await take.getByRole('radio', { name: /^4/ }).click();
  await expect(take.getByRole('radio', { name: /^4/ })).toHaveAttribute('aria-checked', 'true');
  // Tapping it again clears it; then 2.
  await take.getByRole('radio', { name: /^4/ }).click();
  await expect(take.getByRole('radio', { checked: true })).toHaveCount(0);
  await take.getByRole('radio', { name: /^2/ }).click();
  await sheet.getByRole('radiogroup', { name: 'Steep turns' }).getByRole('radio', { name: /^4/ }).click();
  await expect(sheet.getByTestId('grade-count')).toHaveText('2 of 5 graded');
  await shot(page, '2-grades');
  // Every item left, in one tap.
  await sheet.getByLabel('Fill the rest').getByRole('button', { name: '3', exact: true }).click();
  await expect(sheet.getByTestId('grade-count')).toHaveText('5 of 5 graded');
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toHaveCount(0);

  // On the form, in their boxes.
  await expect(page.getByLabel('Flight planning', { exact: true })).toHaveValue('3');
  await expect(page.getByLabel('Take-off', { exact: true })).toHaveValue('2');
  await expect(page.getByLabel('Steep turns', { exact: true })).toHaveValue('4');
  await expect(page.getByLabel('Landings', { exact: true })).toHaveValue('3');
  await expect(page.getByRole('button', { name: 'Grade: 5 of 5 graded' })).toBeVisible();
  await shot(page, '3-on-the-form');
  // A box changed on the page shows in the list too.
  await page.getByLabel('Abnormals', { exact: true }).fill('1');
  await page.getByRole('button', { name: /^Grade:/ }).click();
  await expect(sheet.getByRole('radiogroup', { name: 'Abnormals' }).getByRole('radio', { name: /^1/ })).toHaveAttribute('aria-checked', 'true');
  expect(errors).toEqual([]);
});

// The company's own 11.9 training form (from deploy/training-setup.json): 535 boxes graded 1, 2, 3, 4 or B (briefed),
// e.g. B3, or N/A, in five session columns. With no signal: the Grade list shows one session at a time, B and N/A
// beside the grades, and the grades are kept when the app is closed and opened again.
test('the training forms grade by session with B and N/A, with no signal, and the grades are kept when the app is closed', async ({ browser }) => {
  test.setTimeout(150_000);
  const setup = JSON.parse(fs.readFileSync(new URL('../../deploy/training-setup.json', import.meta.url), 'utf8'));
  const src = setup.forms.find((f: any) => f.name.startsWith('11.9 '));
  const name = uniq('E2E 11.9 graded');
  const admin = await signIn(ADMIN);
  const up = await admin.upload('/forms/templates/upload', { name }, { name: '11.9.pdf', mimeType: 'application/pdf', buffer: Buffer.from(src.pdf.base64, 'base64') });
  expect(up.status).toBe(200);
  const read = (await admin.get<any[]>('/forms/templates/manage')).find((t) => t.id === up.body.id);
  // The boxes as the company set them up: each box's label and rule, matched by its name in the PDF.
  const want = new Map<string, any>(src.fields.map((f: any) => [f.pdfName, f]));
  const fields = read.fields.map((f: any) => { const w = want.get(f.pdfName); return w ? { ...f, label: w.label, pattern: w.pattern, patternHint: w.patternHint, required: false } : f; });
  // The page-by-page check, settled as an admin does: boxes seen on the page that are not answer boxes are set aside,
  // and every page is confirmed.
  const seen = await admin.post<any>(`/forms/templates/${up.body.id}/detect`);
  const pages: Record<string, { ok: boolean; dismissed: number[][] }> = {};
  for (let i = 0; i < src.pdf.pages.length; i++) pages[String(i)] = { ok: true, dismissed: [] };
  for (const b of seen.fields) pages[String(b.place.page)].dismissed.push([b.place.x, b.place.y, b.place.w, b.place.h]);
  await admin.put(`/forms/templates/${up.body.id}`, { name, fields, review: { pages } });
  await admin.post(`/forms/templates/${up.body.id}/publish`);

  const { page: office } = await pageAs(browser, TC, undefined, { serviceWorkers: 'allow' });
  const ctx = office.context();
  await office.setViewportSize({ width: 1180, height: 820 });
  await office.goto('/offline');
  await expect(office.getByRole('checkbox', { name: new RegExp(name) })).toBeVisible();
  for (const c of await office.locator('fieldset', { hasText: 'Forms' }).first().getByRole('checkbox').all()) if (await c.isChecked()) await c.uncheck();
  await office.getByRole('checkbox', { name: new RegExp(name) }).check();
  await office.getByLabel('Find a pilot').fill('Alex G');
  await office.getByRole('checkbox', { name: 'Alex Gauthier' }).check();
  await office.getByLabel('Offline PIN', { exact: true }).fill('246810');
  await office.getByLabel('Offline PIN again').fill('246810');
  await office.getByRole('button', { name: 'Save 1 form for 1 pilot' }).click();
  await expect(office.getByTestId('kit-saved')).toContainText('Saved', { timeout: 40_000 });
  await expect(office.getByTestId('app-stored')).toHaveText('iPad ready');
  await office.close();

  await ctx.setOffline(true);
  let page = await ctx.newPage();
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto('/');
  await page.getByLabel('Offline PIN').fill('246810');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.getByRole('button', { name: /Alex Gauthier/ }).click();
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: name });
  await expect(page.getByRole('img', { name: 'Form, page 1' })).toBeVisible();
  const gradeBtn = page.getByRole('button', { name: /^Grade: 0 of \d+ graded$/ });
  const total = Number((await gradeBtn.getAttribute('aria-label'))!.match(/of (\d+)/)![1]);
  expect(total).toBeGreaterThan(500); // every 1 to 4 / B / N/A box of the form (a box repeated elsewhere counts once)
  await gradeBtn.click();
  let sheet = page.getByRole('dialog', { name: 'Grades' });
  let sessions = sheet.getByRole('tablist', { name: 'Sessions' });
  await expect(sessions.getByRole('tab')).toHaveText([/Session 1/, /Session 2/, /Session 3/, /Session 4/, /Session 5/]);
  await expect(sessions.getByRole('tab', { selected: true })).toContainText('Session 1');
  const item = (n: string) => sheet.locator('.grade-row', { hasText: n }).first();
  // A grade; B then a grade is B3; tapping B again leaves the 3; N/A.
  await item('Use of checklists').getByRole('radio', { name: /^3/ }).click();
  await item('Data calculations').getByRole('button', { name: /briefed$/ }).click();
  await item('Data calculations').getByRole('radio', { name: /^3/ }).click();
  await item('Crosswind').getByRole('button', { name: /N\/A$/ }).click();
  await shot(page, '4-training-form-sessions');
  // Session 2: the first item only, then the rest of session 1 at once.
  await sessions.getByRole('tab', { name: /Session 2/ }).click();
  await item('Use of checklists').getByRole('radio', { name: /^4/ }).click();
  await sessions.getByRole('tab', { name: /Session 1/ }).click();
  await sheet.getByLabel('Fill the rest').getByRole('button', { name: '3', exact: true }).click();
  const perSession = Number((await sessions.getByRole('tab', { name: /Session 1/ }).textContent())!.match(/\/(\d+)/)![1]);
  await expect(sessions.getByRole('tab', { name: /Session 1/ })).toContainText(`${perSession}/${perSession}`);
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('button', { name: `Grade: ${perSession + 1} of ${total} graded` })).toBeVisible();
  await page.waitForTimeout(1000);
  await page.close();

  // Closed and opened again, still with no signal: every grade is still there.
  page = await ctx.newPage();
  await page.setViewportSize({ width: 1180, height: 820 });
  const errors = watchErrors(page);
  await page.goto('/');
  await page.getByLabel('Offline PIN').fill('246810');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.getByTestId('draft-banner').getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: `Grade: ${perSession + 1} of ${total} graded` }).click();
  sheet = page.getByRole('dialog', { name: 'Grades' });
  sessions = sheet.getByRole('tablist', { name: 'Sessions' });
  // It opens on the first session with something left to grade.
  await expect(sessions.getByRole('tab', { selected: true })).toContainText('Session 2');
  await expect(item('Use of checklists').getByRole('radio', { name: /^4/ })).toHaveAttribute('aria-checked', 'true');
  await sessions.getByRole('tab', { name: /Session 1/ }).click();
  await expect(item('Data calculations').getByRole('button', { name: /briefed$/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(item('Data calculations').getByRole('radio', { name: /^3/ })).toHaveAttribute('aria-checked', 'true');
  await expect(item('Crosswind').getByRole('button', { name: /N\/A$/ })).toHaveAttribute('aria-pressed', 'true');
  await sheet.getByRole('button', { name: 'Done' }).click();
  // On the page, in its box, as the form prints it.
  await expect(page.getByLabel('Data calculations (take-off and landing), session 1', { exact: true })).toHaveValue('B3');
  await expect(page.getByLabel('Crosswind, session 1', { exact: true })).toHaveValue('N/A');
  await expect(page.getByLabel('Use of checklists including interior and exterior pre-flight checks, session 2', { exact: true })).toHaveValue('4');
  await shot(page, '5-training-form-on-the-page');
  expect(errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|Failed to load resource|net::/.test(e))).toEqual([]);
  await ctx.setOffline(false);
});

// A form filled in as a list (the Line check, with its grade questions): the same Grade button, same big buttons.
test('the Grade button on a form filled in as a list', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, TC);
  const pid = await pilotId(api, 'Alex Gauthier');
  await page.goto(`/pilots/${pid}/check`);
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: 'Line check' });
  const btn = page.getByRole('button', { name: /^Grade: 0 of \d+ graded$/ });
  await btn.click();
  const sheet = page.getByRole('dialog', { name: 'Grades' });
  await sheet.getByLabel('Fill the rest').getByRole('button', { name: '3', exact: true }).click();
  await sheet.getByRole('button', { name: 'Done' }).click();
  for (const g of await page.getByRole('radiogroup', { name: /\*$/ }).all()) await expect(g.getByRole('radio', { name: '3 – Standard' })).toHaveAttribute('aria-checked', 'true');
  expect(errors).toEqual([]);
});
