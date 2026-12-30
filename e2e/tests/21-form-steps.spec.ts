// Sign-off steps in the browser: an admin adds a Chief Pilot countersign step to a PDF form and moves a field to it;
// a training captain fills and signs step 1; the Chief Pilot sends it back with a reason; the captain fixes and signs
// again; the Chief Pilot adds comments, sees the new expiry and countersigns, which files the form and approves the
// record. Completed forms are then seen only by the people the form allows (Admin and Training Captains here).
import { test, expect, ADMIN, CHIEF, TC, pageAs, pilotId, today, fmt, uniq, showBoxList, pickForm, uploadForm, formTab } from '../lib';
import { fillablePdf } from '../../server/test/helpers/fillable';
import type { Page } from '@playwright/test';

async function sign(page: Page, label: string) {
  const pad = page.getByLabel(label);
  await pad.scrollIntoViewIfNeeded();
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 15, box.y + box.height / 2 + (i % 2 ? 12 : -12));
  await page.mouse.up();
}

test('a two-step form: examiner signs, Chief Pilot sends back, examiner fixes, Chief Pilot countersigns and it files itself', async ({ browser }) => {
  test.setTimeout(150_000);
  const name = uniq('E2E two-step PPC');
  const admin = await pageAs(browser, ADMIN);
  await showBoxList(admin.page);
  const pid = await pilotId(admin.api, 'Alex Gauthier');
  const b = await admin.api.get(`/pilots/${pid}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;

  // Admin: upload, add a Chief Pilot countersign step, give it the comments box, publish.
  await admin.page.goto('/forms');
  await uploadForm(admin.page, { name: 'two step.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await fillablePdf({ title: name })) });
  await expect(admin.page.getByRole('heading', { name })).toBeVisible({ timeout: 20_000 });
  await formTab(admin.page, 'Details and signing');
  const steps = admin.page.getByRole('region', { name: 'Sign-off steps' });
  await steps.getByRole('button', { name: 'Add a step' }).click();
  const step2 = steps.getByRole('group', { name: 'Step 2' });
  await expect(step2.getByRole('textbox')).toHaveValue('Chief Pilot countersign');
  await step2.getByLabel('Chief Pilot').check();
  await formTab(admin.page, 'Layout');
  await admin.page.getByRole('group', { name: /Examiner comments/ }).getByLabel('Filled in by').selectOption({ label: '2. Chief Pilot countersign' });
  await formTab(admin.page, 'Details and signing');
  await admin.page.getByLabel('Renews when passed').selectOption(String(item.itemId));
  await formTab(admin.page, 'Layout');
  await admin.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(admin.page.getByText(/^Saved\./)).toBeVisible();
  await admin.page.getByRole('button', { name: 'Publish' }).click();
  await expect(admin.page.getByText(/Published as version 1/)).toBeVisible();

  // Training captain: step 1, then it waits for the Chief Pilot.
  const tc = await pageAs(browser, TC);
  await tc.page.goto(`/pilots/${pid}/check`);
  await pickForm(tc.page, name);
  // This test fills the form as a list; filling on the page itself is 27-form-on-page.
  await tc.page.getByRole('button', { name: 'Fill in as a list' }).click();
  await expect(tc.page.getByLabel('Sign-off steps')).toContainText('Chief Pilot countersign');
  await expect(tc.page.getByLabel('Examiner comments')).toHaveCount(0);   // that is the Chief Pilot's
  await tc.page.getByLabel(/Aircraft type and registration/).fill('BE20 C-DEMO');
  await tc.page.getByLabel('Seat').selectOption('Left (PIC)');
  // The Pass / Fail radio buttons of the PDF are a pair of tick boxes that clear each other.
  await tc.page.getByRole('checkbox', { name: 'Overall result: Pass' }).check();
  await sign(tc.page, 'Examiner signature');
  await sign(tc.page, 'Candidate signature');
  await tc.page.getByRole('button', { name: 'Sign and send to Chief Pilot countersign' }).click();
  await expect(tc.page.locator('.flash.ok')).toContainText('Now with Chief Pilot countersign');

  // Chief Pilot: it is in Forms to sign; send it back with a reason.
  const chief = await pageAs(browser, CHIEF);
  await chief.page.goto('/');
  await chief.page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: /^Check forms/ }).click();
  const forms = chief.page.getByRole('tablist', { name: 'Check forms' }).getByRole('tab', { name: /^Forms to sign/ });
  await expect(forms).toHaveText(/^Forms to sign\s*\d+/);
  await forms.click();
  await chief.page.getByRole('table', { name: 'Waiting for you' }).getByRole('link', { name }).click();
  await expect(chief.page.getByRole('heading', { name: `${name}: Alex Gauthier` })).toBeVisible();
  await expect(chief.page.getByLabel('Aircraft type and registration')).toHaveValue('BE20 C-DEMO');
  await chief.page.getByRole('button', { name: 'Send back to Examiner' }).click();
  await chief.page.getByLabel('What needs fixing').fill('Registration is C-GDEM');
  await chief.page.getByRole('button', { name: 'Send back', exact: true }).click();
  await expect(chief.page.locator('.flash.ok')).toContainText('Sent back to Examiner');

  // Training captain: fix and sign again.
  await tc.page.goto('/signing');
  const row = tc.page.getByRole('table', { name: 'Waiting for you' }).getByRole('row', { name: new RegExp(name) });
  await expect(row).toContainText('Sent back. Demo Chief Pilot: Registration is C-GDEM');
  await row.getByRole('link', { name }).click();
  await expect(tc.page.getByRole('status')).toContainText('Registration is C-GDEM');
  await tc.page.getByLabel(/Aircraft type and registration/).fill('BE20 C-GDEM');
  await sign(tc.page, 'Your signature');
  await sign(tc.page, 'Candidate signature');
  await tc.page.getByRole('button', { name: 'Sign and send to Chief Pilot countersign' }).click();
  await expect(tc.page.locator('.flash.ok')).toContainText('Now with Chief Pilot countersign');

  // Chief Pilot: comments, the expiry shown, countersign: filed and approved.
  const expected = (await admin.api.post('/records/preview', { pilotId: pid, itemId: item.itemId, completedOn: today() })).expiresOn as string;
  await chief.page.goto('/signing');
  await chief.page.getByRole('table', { name: 'Waiting for you' }).getByRole('link', { name }).click();
  await expect(chief.page.getByLabel(/Aircraft type and registration/)).toHaveValue('BE20 C-GDEM');
  await chief.page.getByLabel(/Examiner comments/).fill('Reviewed. Good check.');
  const filed = chief.page.getByRole('region', { name: 'What gets filed' });
  await expect(filed).toContainText(`New expiry${fmt(expected)}`);
  await expect(filed).toContainText('Approved when you sign');
  await sign(chief.page, 'Your signature');
  await chief.page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(chief.page.locator('.flash.ok')).toContainText(`Signed and approved. New expiry ${fmt(expected)}.`);

  // The binder has it, approved; the PDF is shown to Admin and Training Captains only.
  const sub = (await tc.api.get<any[]>(`/pilots/${pid}/forms`)).find((x) => x.template === name)!;
  expect(sub).toMatchObject({ result: 'pass', waitingFor: null, completedOn: today() });
  const rec = (await admin.api.get<any[]>(`/pilots/${pid}/items/${item.itemId}/history`)).find((r) => r.note?.startsWith(name))!;
  expect(rec).toMatchObject({ status: 'approved', expires_on: expected, completed_on: today() });
  expect(rec.decision_note).toMatch(/Countersigned on the form/);
  expect((await tc.api.call('GET', `/documents/${rec.document_id}`)).status).toBe(200);
  expect((await chief.api.call('GET', `/documents/${rec.document_id}`)).status).toBe(403);
  expect(admin.errors).toEqual([]);
  expect(tc.errors).toEqual([]);
  expect(chief.errors).toEqual([]);
});
