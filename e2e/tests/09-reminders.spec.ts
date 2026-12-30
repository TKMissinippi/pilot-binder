// Reminders: the default rules, making a new rule on the screen, the "what would go out" preview,
// editing and turning a rule off.
import { test, expect, ADMIN, pageAs, today, uniq } from '../lib';

test('make a reminder, see what would go out on a date, edit it, turn it off', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const rules = await api.get<any[]>('/reminders');
  expect(rules.map((r) => r.name)).toEqual(expect.arrayContaining(['Coming due', 'Overdue']));

  const name = uniq('BE20 two weeks');
  await page.goto('/reminders');
  // One table: every reminder with when, to whom and how, each with its own switch.
  await expect(page.getByRole('row', { name: /Coming due/ })).toContainText('days before');
  await expect(page.getByRole('switch', { name: 'Waiting for approval on' })).toBeVisible();
  await page.getByRole('button', { name: 'New reminder' }).click();
  // Nothing is saved without a name.
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: 'New reminder' })).toBeVisible();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('combobox', { name: 'For' }).selectOption('tag');
  await page.getByRole('combobox', { name: 'Tag', exact: true }).selectOption('BE20');
  // The message is written with words, not codes, and the example reads as the pilot will see it.
  await expect(page.getByLabel('Message')).toHaveValue('[Item] for [Name] expires on [Date] ([Days left]). [What to do]');
  await expect(page.getByTestId('app-example')).not.toContainText('[');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row', { name: new RegExp(name) })).toBeVisible();
  const saved = (await api.get<any[]>('/reminders')).find((r) => r.name === name)!;
  expect(saved.scope_type).toBe('tag');
  expect(saved.scope_value).toBe('BE20');
  expect(saved.days_before.length).toBeGreaterThan(0);
  expect(saved.message).toBe('{item} for {pilot} expires on {date} ({days}). {todo}');

  // The preview for the day an approved BE20 item is that many days from expiry lists the pilot.
  const pilots = await api.get<any[]>('/pilots');
  const be20 = pilots.filter((p) => p.effectiveTags.includes('BE20'));
  const d = saved.days_before[0];
  let found = false;
  for (const p of be20) {
    const b = await api.get(`/pilots/${p.id}`);
    const it = b.sections.flatMap((s: any) => s.items).find((i: any) => i.assignment === 'active' && i.record?.expiresOn && i.record.expiresOn > today(d + 1));
    if (!it) continue;
    const on = new Date(Date.parse(`${it.record.expiresOn}T12:00:00Z`) - d * 86_400_000).toISOString().slice(0, 10);
    const plan = await api.get<any[]>(`/reminders/preview?date=${on}`);
    const notice = plan.find((n) => n.ruleName === name && n.pilotId === p.id && n.itemId === it.itemId);
    expect(notice, 'tag-scoped reminder planned').toBeTruthy();
    // Every placeholder in the message is filled in.
    expect(notice.body).not.toMatch(/\{\w+\}/);
    expect(notice.body).not.toMatch(/days days/);
    // Nothing from this rule goes to pilots outside BE20.
    const others = new Set(pilots.filter((x) => !x.effectiveTags.includes('BE20')).map((x) => x.id));
    expect(plan.filter((n) => n.ruleName === name && others.has(n.pilotId))).toEqual([]);
    found = true;
    break;
  }
  expect(found).toBe(true);

  // A threshold that was crossed on a day nothing ran (server down, record approved late) still goes out once.
  const sam = pilots.find((p) => p.name === 'Sam Okafor');
  const it2 = (await api.get(`/pilots/${sam.id}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.assignment === 'active' && i.record?.expiresOn && i.record.expiresOn > today(60));
  const dayAfter = new Date(Date.parse(`${it2.record.expiresOn}T12:00:00Z`) - 25 * 86_400_000).toISOString().slice(0, 10);
  const late = await api.get<any[]>(`/reminders/preview?date=${dayAfter}`);
  expect(late.some((n) => n.ruleName === 'Coming due' && n.pilotId === sam.id && n.itemId === it2.itemId)).toBe(true);

  // Edit the message with the word buttons and a tick-circle, then turn it off from the table.
  await page.getByRole('button', { name, exact: true }).click();
  await page.getByLabel('Message').fill('[Pilot]:');
  await page.getByRole('button', { name: '+ Item' }).click();
  await page.getByRole('group', { name: 'Days before expiry' }).getByRole('button', { name: '120' }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await api.get<any[]>('/reminders')).find((r) => r.name === name)!.message).toBe('{pilot}: {item}');
  expect((await api.get<any[]>('/reminders')).find((r) => r.name === name)!.days_before).toContain(120);
  await page.getByRole('switch', { name: `${name} on` }).uncheck();
  await expect.poll(async () => (await api.get<any[]>('/reminders')).find((r) => r.name === name)!.active).toBe(false);
  expect(errors).toEqual([]);
});

test('a reminder needs at least one recipient and one way to send', async () => {
  const { signIn } = await import('../lib');
  const api = await signIn(ADMIN);
  const r = await api.call('POST', '/reminders', { name: 'Empty', scopeType: 'all', daysBefore: [30], recipients: [], channels: ['app'], message: 'x' });
  expect(r.status).toBe(400);
  const r2 = await api.call('POST', '/reminders', { name: 'Empty', scopeType: 'all', daysBefore: [30], recipients: ['pilot'], channels: [], message: 'x' });
  expect(r2.status).toBe(400);
});

test("a pilot's own phone notice is short: the item, then when and who sends it", async () => {
  const { signIn } = await import('../lib');
  const api = await signIn(ADMIN);
  const plan = await api.get<any[]>(`/reminders/preview?date=${today(30)}`);
  const own = plan.filter((n) => n.channel === 'app' && n.recipientRole === 'pilot');
  expect(own.length).toBeGreaterThan(0);
  for (const n of own) {
    expect(n.subject).toBe(n.item);
    expect(n.body).toMatch(/^(New|Expires .+|Expired .+|Expired|Due soon) · (You send it|Office files it)$/);
  }
});

test('the change form: typing the days, new items, Back, and a switch that could not be saved', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const name = uniq('Every two weeks');
  await page.goto('/reminders');
  await page.getByRole('button', { name: 'New reminder' }).click();
  await expect(page).toHaveURL(/\/reminders\/new$/);
  // New items have no expiry date, so the message changes with it; words someone wrote are kept.
  const what = page.getByRole('combobox', { name: 'For' }), message = page.getByLabel('Message');
  await what.selectOption('assigned');
  await expect(message).toHaveValue('[Item] has been added to your requirements ([Section]). [What to do]');
  await what.selectOption('all');
  await expect(message).toHaveValue('[Item] for [Name] expires on [Date] ([Days left]). [What to do]');
  // The days are typed as they are meant: emptied, then 14. Out of range is said beside the box.
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Once expired, every').check();
  const every = page.getByLabel('Days between overdue reminders');
  await every.fill('200');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('days, from 1 to 90')).toBeVisible();
  await every.fill('');
  await every.pressSequentially('14');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row', { name: new RegExp(name) })).toContainText('every 14 days');
  // Back from a reminder is the list.
  await page.getByRole('button', { name, exact: true }).click();
  await expect(page).toHaveURL(/\/reminders\/\d+$/);
  await page.goBack();
  const onOff = page.getByRole('switch', { name: `${name} on` });
  await expect(onOff).toBeChecked();
  // The server says no: the switch goes back to what is really saved.
  await page.route('**/api/reminders/*', (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"Not saved"}' }) : r.continue()));
  await onOff.click();
  await expect(page.getByText('Not saved')).toBeVisible();
  await expect(onOff).toBeChecked();
  await page.unroute('**/api/reminders/*');
  await onOff.click();
  await expect.poll(async () => (await api.get<any[]>('/reminders')).find((r) => r.name === name)!.active).toBe(false);
  expect(errors).toEqual([]);
});
