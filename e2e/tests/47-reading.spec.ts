// The document reader: a page counts as seen while it is still on screen, so the only page of a memo (and the last
// page of any document) unlocks signing without having to leave it (found on the beta, 14 December 2026).
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('a one-page memo can be read and signed', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const memo = await api.post('/reading/memo', { title: 'One-page memo (e2e)', rev: 'Rev 1', to: 'Everyone', from: 'E2E', body: 'Read this one page, then sign.' });
  const doc = await api.post('/reading', {
    title: 'One-page memo (e2e)', kind: 'sign', category: 'Memo', audience: { kind: 'roles', roles: ['admin'], tags: [] },
    dueDays: 14, remindBefore: [], remindEvery: null, tellChief: false, notCurrent: false,
    revision: { file: memo.file, rev: 'Rev 1', note: null, memo: { to: 'Everyone', from: 'E2E', body: 'Read this one page, then sign.' } }, publish: true,
  });
  expect(doc.id).toBeTruthy();
  await page.goto('/my-reading');
  await page.getByRole('button', { name: /One-page memo \(e2e\)/ }).click();
  await expect(page.locator('.rd-sheet img:not(.rd-loading)')).toBeVisible();
  // Stays on the only page; signing unlocks once it has been on screen a moment.
  await expect(page.getByText('1 of 1 page seen')).toBeVisible({ timeout: 8000 });
  const sign = page.getByRole('button', { name: /I have read and understood/ });
  await expect(sign).toBeEnabled();
  expect(errors).toEqual([]);
});

test('a memo left open while PTR restarts is fetched again by itself and can still be signed', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const title = uniq('Restart memo');
  const memo = await api.post('/reading/memo', { title, rev: 'Rev 1', to: 'Everyone', from: 'E2E', body: 'One page.' });
  const doc = await api.post('/reading', {
    title, kind: 'sign', category: 'Memo', audience: { kind: 'roles', roles: ['admin'], tags: [] },
    dueDays: 14, remindBefore: [], remindEvery: null, tellChief: false, notCurrent: false, revision: { file: memo.file, rev: 'Rev 1', note: null }, publish: true,
  });
  // A restarted server has forgotten which pages it sent, and answers so until the page is fetched again.
  let refused = 0;
  let fetched = 0;
  page.on('request', (r) => { if (/\/reading\/rev\/\d+\/page\/1/.test(r.url())) fetched++; });
  await page.route('**/api/reading/rev/*/view', (r) => (fetched < 2 ? (refused++, r.fulfill({ status: 409, json: { error: 'Open this page again, so the time on it can be counted.' } })) : r.continue()));
  await page.goto('/my-reading');
  await page.getByRole('button', { name: new RegExp(title) }).click();
  await expect(page.getByText('1 of 1 page seen')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: /I have read and understood/ })).toBeEnabled();
  expect(refused).toBe(1);
  await api.post(`/reading/${doc.id}/archive`, { archived: true });
});

test('a memo is written and sent in two steps, and only the late person is reminded', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const title = uniq('Winter parking');
  await page.goto('/reading');
  await page.getByRole('button', { name: 'Add document' }).click();
  await page.getByRole('button', { name: 'Write a memo' }).click();
  const next = page.getByRole('button', { name: 'Continue' });
  await expect(next).toBeDisabled();
  await page.getByLabel('Subject').fill(title);
  const text = page.getByLabel('Memo', { exact: true });
  await text.fill('Park in the south lot');
  await page.getByRole('button', { name: 'Bullets' }).click();
  await expect(text).toHaveValue('- Park in the south lot');
  await next.click();
  await page.getByRole('group', { name: 'For', exact: true }).getByRole('button', { name: 'Role' }).click();
  // Nobody picked yet: it cannot be sent.
  await expect(page.getByRole('button', { name: /^Publish/ })).toBeDisabled();
  await page.getByRole('group', { name: 'Roles' }).getByRole('button', { name: 'Pilots' }).click();
  await page.getByRole('button', { name: /^Publish to \d+ people$/ }).click();
  await expect(page.getByText(/^Published\. \d+ people notified\.$/)).toBeVisible();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();

  // Its settings are changed from the document, the title too.
  await page.getByRole('button', { name: 'Change', exact: true }).click();
  await page.getByLabel('Title').fill(`${title} (south lot)`);
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: `${title} (south lot)` })).toBeVisible();

  // One person reminded: the audit log and the other people's lines say nobody else was.
  const id = Number(new URL(page.url()).pathname.split('/')[2]);
  const before = (await api.get(`/reading/${id}`)).people as { userId: number; name: string; remindedAt: string | null }[];
  const row = page.locator('.dl-person', { hasText: before[0].name });
  await row.getByRole('button', { name: 'Remind' }).click();
  await expect(row.getByRole('button', { name: '✓ Reminded' })).toBeDisabled();
  const after = (await api.get(`/reading/${id}`)).people as typeof before;
  expect(after.filter((p) => p.remindedAt).map((p) => p.name)).toEqual([before[0].name]);
  await api.post(`/reading/${id}/archive`, { archived: true });
  expect(errors).toEqual([]);
});

test('a draft is carried on with where it was left, days are typed freely, and it all works on a phone', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.setViewportSize({ width: 390, height: 844 });
  const title = uniq('Draft memo');
  await page.goto('/documents');
  await page.getByRole('button', { name: 'Add document' }).click();
  await page.getByRole('button', { name: 'Write a memo' }).click();
  await page.getByLabel('Subject').fill(title);
  await page.getByLabel('Memo', { exact: true }).fill('First words');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: /^Read and sign/ }).click();
  const days = page.getByLabel('Days to read it');
  await days.press('End');
  for (const k of ['Backspace', 'Backspace', '2', '1']) await days.press(k);
  await expect(days).toHaveValue('21');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
  // Read once by the office, then changed: the same revision, with its words still there.
  await page.getByRole('button', { name: 'Read', exact: true }).click();
  await expect(page.getByText('1 of 1 page seen')).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Edit draft' })).toBeVisible();
  await expect(page.getByLabel('Revision')).toHaveValue('Rev 1');
  await expect(page.getByLabel('Memo', { exact: true })).toHaveValue('First words');
  await page.getByLabel('Memo', { exact: true }).fill('Better words');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
  const id = Number(new URL(page.url()).pathname.split('/')[2]);
  expect((await api.get(`/reading/${id}`)).draft.memo.body).toBe('Better words');
  // The More menu opens on the screen.
  await page.locator('.dl-actions summary').click();
  const box = (await page.locator('.dl-actions .menu').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: 'Archive' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
  await expect(page.getByText('Archived. Signatures stay on file.')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a page passed over is asked for before signing, and a manual lights Memos and manuals in the menu', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const title = uniq('Two pages');
  const body = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}`).join('\n\n');
  const memo = await api.post('/reading/memo', { title, rev: 'Rev 1', to: '', from: '', body });
  expect(memo.pages).toBeGreaterThan(1);
  const make = { title, category: 'Memo', audience: { kind: 'roles', roles: ['admin'], tags: [] }, revision: { file: memo.file, rev: 'Rev 1', note: null, memo: { to: '', from: '', body } }, publish: true };
  const doc = await api.post('/reading', { ...make, kind: 'sign' });
  await page.goto('/my-reading');
  await page.getByRole('button', { name: new RegExp(title) }).click();
  await page.locator('.rd-pageno').click();
  await page.locator('.rd-picker').getByRole('button', { name: String(memo.pages), exact: true }).click();
  const back = page.getByRole('button', { name: /^Go to page \d+$/ });
  while (await back.isVisible({ timeout: 2000 }).catch(() => false)) {
    await back.click();
    await expect(page.locator('.rd-sheet img:not(.rd-loading)')).toBeVisible();
    await page.waitForTimeout(2200);
    await page.locator('.rd-pageno').click();
    await page.locator('.rd-picker').getByRole('button', { name: new RegExp(`^${memo.pages}`) }).click();
    await page.waitForTimeout(2200);
  }
  await page.getByRole('button', { name: 'I have read and understood' }).click();
  await page.getByRole('button', { name: 'Sign', exact: true }).click();
  await expect(page.getByText('Sign in the box first.')).toBeVisible();
  const pad = (await page.locator('.rd-pad').boundingBox())!;
  await page.mouse.move(pad.x + 40, pad.y + 60); await page.mouse.down(); await page.mouse.move(pad.x + 160, pad.y + 100, { steps: 5 }); await page.mouse.up();
  await expect(page.getByText('Sign in the box first.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Signed' })).toBeVisible();
  await api.post(`/reading/${doc.id}/archive`, { archived: true });

  const ref = await api.post('/reading', { ...make, kind: 'reference' });
  await page.goto('/documents');
  await page.getByRole('button', { name: title, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/documents/${ref.id}$`));
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  // An old link to it under Required reading ends up in the right place too.
  await page.goto(`/reading/${ref.id}`);
  await expect(page).toHaveURL(new RegExp(`/documents/${ref.id}$`));
  await api.post(`/reading/${ref.id}/archive`, { archived: true });
  expect(errors).toEqual([]);
});
