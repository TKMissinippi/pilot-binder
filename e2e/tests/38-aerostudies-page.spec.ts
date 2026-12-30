// The AeroStudies training page, in sections like Admin settings. AeroStudies cannot be reached from the test
// server, so the page's data is a made-up connected account, and the calls the page makes are caught and checked.
import { test, expect, ADMIN, pageAs } from '../lib';
import type { Page } from '@playwright/test';

const C = (id: string, name: string, items: number[], o: { waiting?: number; active?: number } = {}) =>
  ({ module_id: id, name, status: 'Published', number: null, created_on: '2026-01-12', active: o.active ?? 1, item_ids: items, filed: 0, waiting: o.waiting ?? 0 });
const K = (moduleId: string, name: string, first: boolean, next: string | null, given = true) => ({ moduleId, name, active: true, createdOn: '2026-01-12', first, next, given });

function data(items: { id: number; name: string; section: string; rule: string; months: number | null }[]) {
  const [crm, cfit, dg] = items;
  return {
    setup: { apiIdSet: true, clientPreset: false, baseUrl: 'https://api.aerostudies.example', redirectUri: 'https://ptr.example/api/integrations/aerostudies/callback', found: {}, shapes: {}, syncMinutes: 5 },
    connection: { id: 1, status: 'connected', autoApprove: false, autoAssign: true, created_at: '2026-12-01T12:00:00Z', connected_at: '2026-12-01T12:00:00Z', last_sync_at: '2026-12-11T20:02:00Z', last_sync_ok: 1, last_error: null, tokens: [{ kind: 'Student', total: 40, used: 14, available: 26 }] },
    renewalWindowDays: 90,
    courses: [C('901', 'CRM Initial', [crm.id]), C('902', 'CRM 1st Year', [crm.id]), C('903', 'CRM 2nd Year', [crm.id]), C('910', 'CFIT Recurrent', [cfit.id]),
      C('920', 'Dangerous Goods 2026', [dg.id]), C('930', 'High Altitude Indoctrination', [], { waiting: 1 }), C('931', 'Cold Weather Operations', []), C('940', 'BE20 MEL 2026', [dg.id, cfit.id], { waiting: 1 })],
    plans: [
      { itemId: crm.id, noFirst: false, after: '902', courses: [K('901', 'CRM Initial', true, '902'), K('902', 'CRM 1st Year', false, '903'), K('903', 'CRM 2nd Year', false, '902')] },
      { itemId: cfit.id, noFirst: true, after: null, courses: [K('910', 'CFIT Recurrent', false, null, false)] },
      { itemId: dg.id, noFirst: false, after: null, courses: [K('920', 'Dangerous Goods 2026', true, null)] },
    ],
    suggestions: [],
    people: [
      { lms_user_id: '77', email: 'avery@x.example', name: 'Avery Matched', pilot_id: 1, pilot: 'Avery Matched', matched_by: 'email', waiting: 0 },
      { lms_user_id: '78', email: 'other@x.example', name: 'Taylor Different', pilot_id: null, pilot: null, matched_by: null, waiting: 2 },
    ],
    completions: [
      { id: 1, module_id: '930', course: 'High Altitude Indoctrination', person: 'Avery Matched', email: null, pilot_id: 1, pilot: 'Avery Matched', percent: 100, completed_at: '2026-12-10T12:00:00Z', state: 'waiting_course', note: null, record_id: null, updated_at: '2026-12-10T12:00:00Z' },
      { id: 2, module_id: '920', course: 'Dangerous Goods 2026', person: 'Avery Matched', email: null, pilot_id: 1, pilot: 'Avery Matched', percent: 100, completed_at: '2026-12-09T12:00:00Z', state: 'filed', note: null, record_id: 5, record_status: 'approved', updated_at: '2026-12-09T12:00:00Z' },
      { id: 3, module_id: '901', course: 'CRM Initial', person: 'Avery Matched', email: null, pilot_id: 1, pilot: 'Avery Matched', percent: 100, completed_at: '2026-12-09T12:00:00Z', state: 'filed', note: 'In the approval queue, expires Dec 9, 2027.', record_id: 6, record_status: 'pending', updated_at: '2026-12-09T12:00:00Z' },
      { id: 4, module_id: '902', course: 'CRM 1st Year', person: 'Avery Matched', email: null, pilot_id: 1, pilot: 'Avery Matched', percent: 100, completed_at: '2026-12-09T12:00:00Z', state: 'filed', note: 'In the approval queue, expires Dec 9, 2027.', record_id: 7, record_status: 'rejected', updated_at: '2026-12-09T12:00:00Z' },
      { id: 5, module_id: '940', course: 'BE20 MEL 2026', person: 'Avery Matched', email: null, pilot_id: 1, pilot: 'Avery Matched', percent: 100, completed_at: '2026-12-08T12:00:00Z', state: 'waiting_course', note: null, record_id: null, updated_at: '2026-12-08T12:00:00Z' },
    ],
    items, pilots: [{ id: 1, name: 'Avery Matched' }],
  };
}

async function stub(page: Page, d: unknown) {
  const sent: { method: string; url: string; body: unknown }[] = [];
  await page.route(/\/api\/integrations\/aerostudies(\/.*)?$/, (r) => {
    const req = r.request();
    const url = new URL(req.url()).pathname.replace('/api/integrations/aerostudies', '');
    if (req.method() === 'GET' && url === '') return r.fulfill({ json: d });
    if (req.method() === 'GET' && /\/items\/\d+\/check$/.test(url)) return r.fulfill({ json: { pilots: [{ id: 1, name: 'Avery Matched', need: 'recurrent', why: 'Valid until Mar 1, 2027', course: 'CRM 2nd Year' }] } });
    if (req.method() === 'GET') return r.continue();
    sent.push({ method: req.method(), url, body: req.postDataJSON() });
    return r.fulfill({ json: { ok: true, waiting: false } });
  });
  return sent;
}

test('the AeroStudies page: needs-you list, course plans saved in one go, people, switches and what came in', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const training = (await api.get('/training')) as any;
  const all = (Array.isArray(training) ? training : training.items) as any[];
  const items = all.slice(0, 3).map((i: any, n: number) => ({ id: i.id, name: ['CRM certificate', 'CFIT course certificate', 'Dangerous Goods course certificate'][n], section: String(10 + n), rule: 'recurrent', months: 12 }));
  const sent = await stub(page, data(items));

  // Overview: what needs doing, each with a button to the fix.
  await page.goto('/integrations');
  await expect(page.getByRole('heading', { name: 'AeroStudies training', exact: true })).toBeVisible();
  const needs = page.getByTestId('needs-you');
  await expect(needs.getByTestId('need-people')).toContainText('1 person not matched to a pilot');
  await expect(needs.getByTestId('need-courses')).toContainText('High Altitude Indoctrination');
  // A course that has its items is not sent to the course setup: the pilot needs none of them.
  await expect(needs.getByTestId('need-courses')).not.toContainText('BE20 MEL');
  await expect(needs.getByTestId('need-not-required')).toContainText('Avery Matched, BE20 MEL 2026');
  await expect(needs.getByTestId('need-first')).toContainText('CFIT course certificate');
  const nav = page.getByRole('navigation', { name: 'AeroStudies sections' });
  await expect(nav.getByRole('button', { name: /^Overview/ })).toHaveText('Overview4');

  // Courses: the item with no course for new pilots, with a one-press fix.
  await needs.getByTestId('need-first').getByRole('button', { name: 'Set course' }).click();
  await expect(page).toHaveURL(/\/integrations\/courses\?show=needs/);
  await page.getByRole('button', { name: 'Use CFIT Recurrent' }).click();
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'PUT', url: `/courses/910/items/${items[1].id}`, body: { first: true } });

  // The CRM loop reads as one line, and the editor saves the whole plan at once.
  await page.getByRole('button', { name: /^All/ }).click();
  await expect(page.getByTestId(`plan-${items[0].id}`)).toContainText('then CRM 1st Year again');
  await page.getByRole('button', { name: 'Edit CRM certificate' }).click();
  const crm = page.getByRole('dialog', { name: 'CRM certificate' });
  await expect(crm.getByRole('combobox', { name: 'After that' })).toHaveValue('902');
  await crm.getByRole('button', { name: 'Remove 2nd renewal' }).click();
  await expect(crm.getByRole('combobox', { name: 'After that' })).toHaveValue('');
  await crm.getByRole('button', { name: "See each pilot's next course" }).click();
  await expect(crm.getByTestId('course-check')).toContainText('Avery Matched');
  await crm.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'PUT', url: `/items/${items[0].id}/plan`, body: { steps: ['901', '902'], after: null, keep: [] } });
  await expect(crm).toBeHidden();

  // Removing every course from an item asks first.
  await page.getByRole('button', { name: 'Edit Dangerous Goods course certificate' }).click();
  const dg = page.getByRole('dialog', { name: 'Dangerous Goods course certificate' });
  const before = sent.length;
  await dg.getByRole('button', { name: 'Remove all' }).click();
  await dg.getByRole('button', { name: 'Keep them' }).click();
  expect(sent.length).toBe(before);
  await dg.getByRole('button', { name: 'Cancel' }).click();

  // A course nobody uses yet, given its item.
  await page.getByRole('button', { name: /^Unused courses/ }).click();
  await page.getByRole('combobox', { name: 'Binder item for High Altitude Indoctrination' }).selectOption(String(items[2].id));
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'PUT', url: '/courses/930', body: { itemIds: [items[2].id] } });

  // People: the unmatched person first.
  await nav.getByRole('button', { name: /^People/ }).click();
  await page.getByRole('combobox', { name: 'Pilot for Taylor Different' }).selectOption('1');
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'PUT', url: '/people/78', body: { pilotId: 1 } });

  // Certificates: the waiting one first, left out.
  await page.goto('/integrations/history');
  await expect(page.getByTestId('aero-history')).toContainText('High Altitude Indoctrination');
  const history = page.getByTestId('aero-history');
  await expect(history.locator('.oc-row').filter({ hasText: 'BE20 MEL 2026' })).toContainText('Not required');
  await expect(history.getByRole('button', { name: 'Open binder' })).toBeVisible();
  // A filed one follows its record: only an approved one is in the binder.
  await page.getByRole('button', { name: 'For approval 1' }).click();
  await expect(history).toContainText('Waiting for approval');
  await expect(history).toContainText('Expires Dec 9, 2027.');
  await page.getByRole('button', { name: 'In binder 1' }).click();
  await expect(history).toContainText('Dangerous Goods 2026');
  await page.getByRole('button', { name: 'Left out 1' }).click();
  await expect(history).toContainText('Not approved');
  await page.getByRole('button', { name: /^Waiting/ }).click();
  await page.getByRole('button', { name: 'Leave out' }).first().click();
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'POST', url: '/completions/1/skip', body: { skip: true } });

  // Settings (the old addresses still open it): the switches, tokens, and disconnecting asks first.
  await page.goto('/integrations/automatic');
  await page.getByRole('switch', { name: 'File certificates without approval' }).click();
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'PATCH', url: '/settings', body: { autoApprove: true } });
  await page.goto('/integrations/connection');
  await expect(page.getByTestId('aero-tokens')).toContainText('Student: 26 of 40');
  await page.getByText('Technical details').click();
  await expect(page.getByText('https://ptr.example/api/integrations/aerostudies/callback')).toBeVisible();
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByRole('button', { name: 'Yes, disconnect' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  expect(sent.some((s) => s.method === 'DELETE')).toBe(false);
  expect(errors).toEqual([]);
});

test('before AeroStudies is connected, the page is a short checklist and the other sections wait', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  await page.goto('/integrations');
  await expect(page.getByRole('region', { name: 'Connect AeroStudies' })).toContainText('Register PTR with AeroStudies');
  await expect(page.getByRole('navigation', { name: 'AeroStudies sections' }).getByRole('button', { name: /^Courses/ })).toBeDisabled();
  expect(errors).toEqual([]);
});
