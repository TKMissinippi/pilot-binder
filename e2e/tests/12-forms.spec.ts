// Check forms signed on a tablet: pick a form, fill it, draw the signature, sign and file. A pass creates a
// record waiting for someone else's approval with the signed PDF attached; a fail is kept but renews nothing.
import { test, expect, ADMIN, CHIEF, TC, pageAs, pilotEmail, signIn } from '../lib';

test('a training captain signs a line check on the tablet; it files a PDF and waits for approval', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, TC);
  const pilots = await api.get<any[]>('/pilots');
  const p = pilots.find((x) => x.name === 'Alex Gauthier')!;
  const b = await api.get(`/pilots/${p.id}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;

  await page.goto(`/pilots/${p.id}`);
  await page.getByRole('button', { name: 'Sign a check form' }).click();
  await expect(page.getByRole('heading', { name: `Check form: ${p.name}` })).toBeVisible();
  await page.getByRole('combobox', { name: 'Form' }).selectOption({ label: 'Line check' });
  await page.getByRole('combobox', { name: 'Renews this binder item' }).selectOption(String(item.itemId));
  await page.getByLabel(/Aircraft type and registration/).fill('BE20 C-GXYZ');
  await page.getByLabel(/^Route/).fill('CYWG-CYTH');
  // Grades are four buttons each, one tap a question (a tablet). Grade every required question 3.
  const grades = page.getByRole('radiogroup', { name: /\*$/ });
  expect(await grades.count()).toBeGreaterThan(0);
  for (const g of await grades.all()) await g.getByRole('radio', { name: '3 – Standard' }).click();
  const first = grades.first();
  await expect(first.getByRole('radio', { name: '3 – Standard' })).toHaveAttribute('aria-checked', 'true');
  // Tapping the chosen grade again clears it; the arrow keys move between grades.
  await first.getByRole('radio', { name: '3 – Standard' }).click();
  await expect(first.getByRole('radio', { checked: true })).toHaveCount(0);
  await first.getByRole('radio', { name: '1 – Unsatisfactory' }).focus();
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
  await expect(first.getByRole('radio', { name: '3 – Standard' })).toHaveAttribute('aria-checked', 'true');
  await expect(first.getByRole('radio', { name: '3 – Standard' })).toBeFocused();
  await page.getByRole('radio', { name: 'Pass', exact: true }).click();
  // Sign with the mouse, as with a finger or pen on a tablet.
  const pad = page.getByLabel('Examiner signature');
  await pad.scrollIntoViewIfNeeded();
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 15, box.y + box.height / 2 + (i % 2 ? 12 : -12));
  await page.mouse.up();
  await page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(page.locator('.flash.ok')).toBeVisible();

  const q = await (await signIn(CHIEF)).get<any[]>('/approvals');
  const rec = q.find((r) => r.pilot_id === p.id && r.item_id === item.itemId && r.form_submission_id)!;
  expect(rec).toBeTruthy();
  expect(rec.document_id).toBeTruthy();
  const pdf = await (await signIn(CHIEF)).call('GET', `/documents/${rec.document_id}`);
  expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  // The same captain can't approve their own check.
  expect((await api.call('POST', `/records/${rec.id}/decide`, { approve: true })).status).toBe(403);
  await page.getByRole('button', { name: 'Back to binder' }).click();
  await page.getByRole('tab', { name: 'Check forms' }).click();
  await expect(page.locator('tr', { hasText: 'Line check' })).toContainText('Pass');
  expect(errors).toEqual([]);
});

test('a check needs the examiner signature; a pilot cannot sign their own; a fail renews nothing', async () => {
  const admin = await signIn(ADMIN);
  const t = await admin.get('/forms/templates');
  const ground = t.templates.find((x: any) => x.name === 'Ground training sign-off');
  const pilot = await signIn(pilotEmail(3));
  const me = await pilot.get('/me');
  const sig = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const body = { templateId: ground.id, pilotId: me.pilotId, completedOn: '2026-11-30', result: 'fail', data: { course: 'CRM', covered: true }, examinerSignature: sig };
  expect((await pilot.call('POST', '/forms/submissions', body)).status).toBe(403);
  const noSig = await admin.call('POST', '/forms/submissions', { ...body, examinerSignature: '' });
  expect(noSig.status).toBe(400);
  const fail = await admin.post('/forms/submissions', body);
  expect(fail.recordId).toBeNull();
});
