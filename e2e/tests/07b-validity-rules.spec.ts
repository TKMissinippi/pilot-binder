// Validity rules: fixed rules are shown and tested, company rules are made and tested on a date with the real
// engine, and changing a rule in use says approved records keep their dates.
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('make a company rule, test a date, use it on an item, change it with approved dates kept', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  await page.goto('/validity-rules');
  await expect(page.getByRole('heading', { name: 'Validity rules' })).toBeVisible();
  // A fixed rule: shown, tested, not editable.
  await page.getByTestId('rule-pick').filter({ hasText: 'Medical (CAR 404.04)' }).click();
  const panel = page.getByTestId('rule-panel');
  await expect(panel).toContainText('Fixed rule');
  await expect(panel.getByLabel('Name')).toHaveCount(0);
  await panel.getByLabel('Exam date').fill('2026-03-15');
  await panel.getByLabel('Date of birth').fill('1990-06-01');
  await expect(panel.getByTestId('tester-result')).toContainText('Expires Apr 1, 2027');

  const name = uniq('2 years to the day');
  await page.getByRole('button', { name: 'New company rule' }).click();
  await panel.getByLabel('Name').fill(name);
  await panel.getByLabel('Lasts').fill('2');
  await panel.getByLabel('Unit').selectOption('years');
  await panel.getByLabel('Ends').selectOption('same_day');
  await panel.getByLabel('Completion date', { exact: true }).fill('2026-03-15');
  await expect(panel.getByTestId('tester-result')).toContainText('Expires Mar 15, 2028');
  await expect(panel.getByTestId('tester-result')).toContainText('Strict: expires 2 years to the day');
  await panel.getByRole('button', { name: 'Make rule' }).click();
  await expect(page.getByText(`"${name}" made.`)).toBeVisible();
  const rule = (await api.get<any[]>('/validity-rules')).find((r) => r.name === name)!;
  expect(rule).toMatchObject({ n: 2, unit: 'years', ends: 'same_day', items: 0 });

  // Use it on a new item.
  const sections = await api.get<any[]>('/sections');
  const tags = await api.get<any[]>('/tags');
  const item = await api.post('/training', { name: uniq('Float rating'), sectionId: sections[0].id, rule: 'recurrent', months: 24, strict: true, validityRuleId: rule.id, anyTags: [tags.find((t) => t.name === 'C208B').id] });
  expect((await api.get<any[]>('/training')).find((i) => i.id === item.id)).toMatchObject({ validity_rule_id: rule.id, ruleLabel: name });

  // Change it in use: the confirmation says approved records keep their dates.
  await page.reload();
  await page.getByTestId('rule-pick').filter({ hasText: name }).click();
  await expect(panel).toContainText('Used by 1 item');
  await panel.getByLabel('Lasts').fill('3');
  await panel.getByRole('button', { name: 'Save rule' }).click();
  const dlg = page.getByRole('dialog', { name: 'Change a rule in use' });
  await expect(dlg).toContainText('Approved records keep their dates');
  await dlg.getByRole('button', { name: 'Save rule' }).click();
  await expect(page.getByText(`"${name}" saved. Approved records keep their dates.`)).toBeVisible();
  expect((await api.get<any[]>('/training')).find((i) => i.id === item.id)).toMatchObject({ months: 36, strict: true });
  expect(errors).toEqual([]);
});
