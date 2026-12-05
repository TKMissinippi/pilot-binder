// The Go-live checklist (Admin tools): live checks in plain words, a message to copy for IT, and work done outside
// the app recorded by name and date. Training captains and auditors cannot open it.
import fs from 'node:fs';
import { test, expect, ADMIN, TC, AUDITOR, pageAs, signIn } from '../lib';

test('the go-live checklist says what is missing and records what was done outside the app', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/go-live');
  await expect(page.getByRole('heading', { name: 'Go-live checklist' })).toBeVisible();
  const d = await api.get('/go-live');
  await expect(page.getByRole('status').first()).toContainText(`${d.summary.done} of ${d.summary.total} done`);
  // The test install has staff two-step off: it says so in plain words, with a button (not pressed here, as the
  // other tests sign staff in without an authenticator).
  const twoStep = page.locator('[data-item="two-step"]');
  await expect(twoStep).toContainText('Off. Staff sign in with a password only.');
  await expect(twoStep.getByRole('button', { name: 'Turn it on' })).toBeVisible();
  // IT items carry a message to send them.
  const scan = page.locator('[data-item="virus-scan"]');
  if ((await api.get('/go-live')).items.find((i: any) => i.id === 'virus-scan').status !== 'done') {
    await scan.getByText('Show it').click();
    await expect(scan).toContainText('Microsoft Defender');
  }
  // The restore drill has its steps, and is recorded with how long it took.
  const drill = page.locator('[data-item="drill"]');
  await drill.getByText('How to do it').click();
  await expect(drill).toContainText('spare PC');
  await drill.getByRole('button', { name: 'Record it' }).click();
  await drill.getByLabel('How long it took (hours)').fill('4');
  await drill.getByLabel(/What happened/).fill('Newest off-site snapshot, two binders and a document opened');
  await drill.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Recorded: Restore drill on a spare computer.')).toBeVisible();
  await expect(drill).toContainText(/Done .* in 4 hours: Newest off-site snapshot/);
  // A staging test ticked, then undone.
  const camera = page.locator('[data-item="stage-camera"]');
  await camera.getByRole('button', { name: 'It works' }).click();
  await camera.getByRole('button', { name: 'Save' }).click();
  await expect(camera).toContainText(/^.*Tried /);
  await camera.getByRole('button', { name: 'Undo' }).click();
  await expect(camera).toContainText('Not tried yet.');
  // The scope document for the outside security test downloads with this install's address in it.
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: /scope document/ }).click()]);
  const text = fs.readFileSync((await dl.path())!, 'utf8');
  expect(text).toMatch(/penetration test scope/);
  expect(text).not.toContain('{{');
  await api.call('DELETE', '/go-live/drill');
  expect(errors).toEqual([]);
});

test('only admins and the chief pilot open the go-live checklist', async () => {
  for (const email of [TC, AUDITOR]) {
    const api = await signIn(email);
    expect((await api.call('GET', '/go-live')).status, email).toBe(403);
    expect((await api.call('POST', '/key-copies/second', {})).status, email).toBe(403);
    await api.dispose();
  }
});
