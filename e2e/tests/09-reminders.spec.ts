// Reminders: the default rules, making a new rule on the screen, the "what would go out" preview,
// editing and turning a rule off.
import { test, expect, ADMIN, pageAs, today, uniq } from '../lib';

test('make a reminder, see what would go out on a date, edit it, turn it off', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const rules = await api.get<any[]>('/reminders');
  expect(rules.map((r) => r.name)).toEqual(expect.arrayContaining(['Coming due', 'Overdue']));

  const name = uniq('BE20 two weeks');
  await page.goto('/reminders');
  await page.getByRole('button', { name: 'New reminder' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('combobox', { name: 'Applies to' }).selectOption('tag');
  await page.getByRole('combobox', { name: 'Tag', exact: true }).selectOption('BE20');
  
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.pilot-row', { hasText: name })).toBeVisible();
  const saved = (await api.get<any[]>('/reminders')).find((r) => r.name === name)!;
  expect(saved.scope_type).toBe('tag');
  expect(saved.scope_value).toBe('BE20');
  expect(saved.days_before.length).toBeGreaterThan(0);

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

  // Edit the message, then turn it off.
  await page.locator('.pilot-row', { hasText: name }).click();
  await page.getByLabel(/Message/).fill('{pilot}: {item} expires {expiry} ({days}).');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await api.get<any[]>('/reminders')).find((r) => r.name === name)!.message).toContain('({days})');
  await page.locator('.pilot-row', { hasText: name }).click();
  await page.getByRole('button', { name: 'Turn off' }).click();
  await expect(page.getByText('Reminder turned off.')).toBeVisible();
  expect((await api.get<any[]>('/reminders')).find((r) => r.name === name)!.active).toBe(false);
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
