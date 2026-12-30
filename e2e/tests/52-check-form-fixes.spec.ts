// Faults found by using every check form screen (29 December): a form sent back keeps its check date; going from one
// person's form straight to another's never mixes the two; an error stays with the form it was about; boxes follow
// their sign-off step when steps move; the template editor asks before dropping changes; the page for signing without
// a login opens the right link pasted over a broken one, shows its errors where the person is looking, and keeps what
// was typed when the code has to be confirmed again.
import { test, expect, ADMIN, CHIEF, TC, BASE, freshIp, pageAs, pilotId, signIn, today, uniq, pickForm, formTab } from '../lib';
import { fillablePdf } from '../../server/test/helpers/fillable';
import type { Page } from '@playwright/test';

async function sign(page: Page, label: string) {
  const pad = page.getByLabel(label);
  await pad.scrollIntoViewIfNeeded();
  const b = (await pad.boundingBox())!;
  await page.mouse.move(b.x + 20, b.y + b.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(b.x + 20 + i * 14, b.y + b.height / 2 + (i % 2 ? 12 : -12));
  await page.mouse.up();
}
const who = (roles: string[]) => ({ roles, tags: [], users: [], candidate: false, outside: false });

/** A published two-step form: the examiner, then the Chief Pilot, who has the comments box. */
async function twoStep(name: string) {
  const admin = await signIn(ADMIN);
  const pid = await pilotId(admin, 'Alex Gauthier');
  const item = (await admin.get(`/pilots/${pid}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active')!;
  const id = (await admin.upload('/forms/templates/upload', { name }, { name: 'ppc.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await fillablePdf({ title: name })) })).body.id as number;
  const fields = (await admin.get(`/forms/templates/${id}`)).fields.map((f: any) => (/comments/i.test(f.label) ? { ...f, step: 1 } : f));
  await admin.put(`/forms/templates/${id}`, { name, itemId: item.itemId, fields, workflow: {
    steps: [{ name: 'Examiner', who: who(['admin', 'chief_pilot', 'training_captain']) }, { name: 'Chief Pilot countersign', who: who(['chief_pilot']) }],
    view: who(['admin', 'training_captain']), rules: { notAboutSelf: true, differentPeople: true } } });
  await admin.post(`/forms/templates/${id}/publish`);
  return { id, pid, admin };
}

test('a form sent back keeps the date of the check, not today', async ({ browser }) => {
  const name = uniq('E2E sent back date');
  const { pid } = await twoStep(name);
  const tc = (await pageAs(browser, TC)).page;
  await tc.goto(`/pilots/${pid}/check`);
  await pickForm(tc, name);
  await tc.getByRole('button', { name: 'Fill in as a list' }).click();
  await expect(tc.getByLabel(/^Date of check/)).toHaveValue(today());
  await tc.getByLabel(/^Date of check/).fill(today(-5));
  await tc.getByLabel(/Aircraft type and registration/).fill('BE20 C-DEMO');
  await tc.getByLabel('Seat').selectOption('Left (PIC)');
  await tc.getByRole('checkbox', { name: 'Overall result: Pass' }).check();
  await sign(tc, 'Examiner signature');
  await sign(tc, 'Candidate signature');
  await tc.getByRole('button', { name: /^Sign and send to/ }).click();
  await expect(tc.getByTestId('check-done')).toBeVisible();

  const chief = await signIn(CHIEF);
  const sub = (await chief.get<any>('/forms/inbox')).toSign.find((r: any) => r.template === name);
  await chief.post(`/forms/submissions/${sub.id}/send-back`, { reason: 'Registration is wrong' });
  await tc.goto(`/signing/${sub.id}`);
  await expect(tc.getByText('Registration is wrong').first()).toBeVisible();
  await expect(tc.getByLabel(/^Date of check/)).toHaveValue(today(-5));
});

test("going straight to another person's form shows that person, and an error stays with its own form", async ({ browser }) => {
  const { page, api } = await pageAs(browser, TC);
  const a = await pilotId(api, 'Jordan Beaulieu'), b = await pilotId(api, 'Morgan Lavallee');
  const h1 = page.getByRole('heading', { level: 1 });
  await page.goto(`/pilots/${a}/check`);
  await pickForm(page, 'Line check');
  await page.getByLabel(/^Route/).fill('CYWG-CYTH');
  await page.waitForTimeout(600); // kept a moment after each change
  await page.goto(`/pilots/${b}/check`);
  await pickForm(page, 'Line check');
  await page.getByLabel(/^Route/).fill('CYTH-CYWG');
  await page.waitForTimeout(600);
  await page.getByTestId('draft-banner').getByRole('button', { name: 'Continue' }).click();
  await expect(h1).toHaveText('Check form: Jordan Beaulieu');
  await expect(page.getByLabel(/^Route/)).toHaveValue('CYWG-CYTH');

  // Refused with nothing signed; then another form: the message does not follow.
  await page.getByRole('radio', { name: 'Not passed' }).click();
  await sign(page, 'Examiner signature');
  await page.getByRole('button', { name: 'Sign and file' }).click();
  await expect(page.getByRole('alert')).toContainText('is required');
  await page.getByRole('button', { name: 'Change form' }).click();
  await page.getByRole('button', { name: 'Clear and change' }).click();
  await pickForm(page, 'Ground training sign-off');
  await expect(page.getByRole('button', { name: 'Sign and file' })).toBeVisible();
  await expect(page.getByText(/is required/)).toHaveCount(0);

  // A PDF that is someone else's, imported here, opens on that person.
  const tpl = (await api.get<any>('/forms/templates')).templates.find((t: any) => t.name === 'Line check');
  const pdf = await api.call('GET', `/forms/templates/${tpl.id}/fillable?pilotId=${b}`);
  await page.getByLabel('Import a filled-in PDF').setInputFiles({ name: 'line check.pdf', mimeType: 'application/pdf', buffer: pdf.body });
  await expect(h1).toHaveText('Check form: Morgan Lavallee');
  await expect(page.getByTestId('imported')).toContainText('line check.pdf');
});

test('boxes follow their sign-off step, and the editor asks before dropping changes', async ({ browser }) => {
  const name = uniq('E2E moved steps');
  const { id, admin } = await twoStep(name);
  const { page } = await pageAs(browser, ADMIN);
  const stepOf = async () => (await admin.get(`/forms/templates/${id}`)).fields.find((f: any) => /comments/i.test(f.label)).step ?? 0;
  await page.goto(`/forms/${id}`);
  await formTab(page, 'Details and signing');
  await page.getByRole('button', { name: 'Add a step' }).click();
  await page.getByRole('group', { name: 'Step 3' }).getByLabel('Training Captain').check();
  await page.getByRole('group', { name: 'Step 2' }).getByRole('button', { name: 'Move step down' }).click();

  await page.getByRole('button', { name: '‹ Check form templates' }).click();
  const ask = page.getByRole('dialog', { name: 'Leave without saving?' });
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  expect(await stepOf()).toBe(2); // still the Chief Pilot's
  await page.getByRole('group', { name: 'Step 2' }).getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(stepOf).toBe(1);

  // The More menu closes on a press elsewhere.
  await page.getByRole('button', { name: 'More' }).click();
  await expect(page.getByRole('menuitem', { name: 'Retire' })).toBeVisible();
  await page.getByRole('heading', { level: 1 }).click();
  await expect(page.getByRole('menuitem', { name: 'Retire' })).toBeHidden();
  await page.getByRole('button', { name: '‹ Check form templates' }).click();
  await expect(page.getByRole('heading', { name: 'Check form templates' })).toBeVisible();
});

// The emailed link needs email, which this server does not have, so the server's answers are made up here
// (server/test/formflow.test.ts covers the real ones).
test('signing without a login: a pasted link opens, errors show by the button, answers are kept', async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 }, extraHTTPHeaders: { 'x-forwarded-for': freshIp() } });
  const page = await ctx.newPage();
  const good = 'g'.repeat(43);
  let verified = false, signs = 0;
  const head = { name: 'Jo Inspector', email: 'j••@inspect.example', template: 'BE20 PPC', pilot: 'Alex Gauthier', stepName: 'Inspector', codeSent: false };
  await page.route('**/api/outside/**', async (r) => {
    const what = r.request().url().split('/').pop(), token = r.request().postDataJSON().token;
    if (token !== good) return r.fulfill({ status: 400, json: { error: 'Some fields are not valid.' } });
    if (what === 'code') return r.fulfill({ json: { sent: true } });
    if (what === 'verify') { verified = true; return r.fulfill({ json: { ok: true } }); }
    if (what === 'sign') { if (signs++) return r.fulfill({ json: { final: true, waitingFor: null } }); verified = false; return r.fulfill({ status: 401, json: { error: 'Confirm the code from your email first.' } }); }
    return r.fulfill({ json: verified ? { ...head, verified, step: 1, steps: [{ name: 'Examiner' }, { name: 'Inspector' }], data: {}, fromPdf: false, grades: [], signatures: [],
      fields: [...Array.from({ length: 12 }, (_, i) => ({ key: `q${i}`, label: `Question ${i}`, type: 'text' })), { key: 'note', label: 'Inspector comments', type: 'textarea', step: 1 }] } : { ...head, verified } });
  });
  await page.goto('/outside-sign#cutshort');
  await expect(page.getByRole('heading', { name: 'Link not working' })).toBeVisible();
  await page.goto(`/outside-sign#${good}`);
  const confirm = async () => {
    await page.getByRole('button', { name: 'Email me the code' }).click();
    await page.getByLabel('Code from your email').fill('123456');
    await page.getByRole('button', { name: 'Continue' }).click();
  };
  await confirm();
  await page.getByLabel('Inspector comments').fill('Seen and agreed');
  await page.getByRole('button', { name: 'Sign', exact: true }).click();
  await expect(page.getByRole('alert')).toBeInViewport();
  await sign(page, 'Your signature');
  await page.getByRole('button', { name: 'Sign', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Confirm the code');
  await confirm();
  await expect(page.getByLabel('Inspector comments')).toHaveValue('Seen and agreed');
  await sign(page, 'Your signature');
  await page.getByRole('button', { name: 'Sign', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Signed' })).toBeVisible();
});
