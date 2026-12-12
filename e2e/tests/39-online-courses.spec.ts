// Online courses: who has a course, the courses that can be assigned, and assigning one. AeroStudies cannot be
// reached from the test server, so the page's data is made up and the calls the page makes are caught and checked.
import { test, expect, ADMIN, pageAs } from '../lib';
import type { Page } from '@playwright/test';

const iso = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const row = (id: number, pilot: string, course: string, item: string, percent: number, daysLeft: number | null, status: string, o: object = {}) => ({
  id, pilotId: id, pilot, itemId: 1, item, course, percent, assignedOn: iso(-20), byOffice: true, dueOn: daysLeft == null ? null : iso(daysLeft), daysLeft, status,
  finishedOn: null, inQueue: false, remindDays: [14, 7, 1], lateEvery: 3, remindersSent: 0, remindedOn: null, nextReminder: null, note: null, ...o,
});
const item = (id: number, name: string, courses: string[]) => ({ id, name, section: '02 · AOSH', renewed: 'Every 24 months', pilots: 3, courses: courses.map((c, n) => ({ moduleId: `${id}${n}`, name: c })), then: courses.length > 1 ? 'repeat' : courses.length ? 'same' : null, noFirst: false, alsoFor: [], open: 0, late: 0 });

const DATA = {
  connected: true, status: 'connected', tokens: [{ kind: 'Student', total: 40, available: 26 }],
  defaults: { remindDays: [14, 7, 1], lateEvery: 3, noExpiryDays: 30, soonDays: 14, renewalWindowDays: 90 },
  assigned: [
    row(1, 'Alex Late', 'WHMIS 2026', 'WHMIS', 0, -6, 'late', { remindersSent: 2, remindedOn: iso(-1) }),
    row(2, 'Blair Soon', 'WHMIS 2026', 'WHMIS', 60, 5, 'soon'),
    row(3, 'Casey Fine', 'CRM Recurrent', 'CRM', 0, 40, 'ontime'),
    row(4, 'Drew Done', 'WHMIS 2026', 'WHMIS', 100, 3, 'finished', { finishedOn: iso(-2), inQueue: true }),
    row(5, 'Eden Gone', 'WHMIS 2026', 'WHMIS', 10, 9, 'withdrawn'),
  ],
  items: [item(1, 'WHMIS', ['WHMIS 2026']), item(2, 'CRM', ['CRM Initial', 'CRM Recurrent']), item(3, 'Pilot licence', []), item(4, 'Medical certificate', [])],
};
const WHO = [
  { id: 11, name: 'Alex Late', held: true, expiresOn: iso(20), daysLeft: 20, need: 'recurrent', course: 'CRM Recurrent', blocked: null, status: 'Expires in 20 days', dueIfExpiry: iso(20) },
  { id: 12, name: 'Blair Soon', held: true, expiresOn: iso(300), daysLeft: 300, need: 'recurrent', course: 'CRM Recurrent', blocked: null, status: 'Valid', dueIfExpiry: iso(300) },
];

async function stub(page: Page) {
  const sent: { method: string; url: string; body: any }[] = [];
  await page.route(/\/api\/integrations\/aerostudies\/(assignments|enrolments)(\/.*)?$/, (r) => {
    const req = r.request();
    const url = new URL(req.url()).pathname.replace('/api/integrations/aerostudies', '');
    if (req.method() === 'GET' && url === '/assignments') return r.fulfill({ json: DATA });
    if (req.method() === 'GET' && url === '/assignments/late') return r.fulfill({ json: { late: 1 } });
    if (req.method() === 'GET' && url.startsWith('/assignments/candidates/')) return r.fulfill({ json: { pilots: WHO } });
    sent.push({ method: req.method(), url, body: req.postDataJSON() });
    return r.fulfill({ json: url === '/assignments' ? { results: [{ pilotId: 11, pilot: 'Alex Late', ok: true, course: 'CRM Recurrent' }] } : { ok: true } });
  });
  return sent;
}

test('Online courses: number boxes filter the list, each row says how long is left, and only real courses are listed', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  const sent = await stub(page);
  await page.goto('/courses');
  await expect(page.getByRole('heading', { name: 'Online courses', exact: true })).toBeVisible();
  const list = page.getByTestId('assigned-courses');
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await expect(list.getByRole('listitem').nth(0)).toContainText('6 days late');
  await expect(list.getByRole('listitem').nth(0)).toContainText('Not started');
  await expect(list.getByRole('listitem').nth(1)).toContainText('5 days left');
  await expect(list.getByRole('listitem').nth(1)).toContainText('60% done');

  // The boxes are the filters.
  const boxes = page.getByRole('group', { name: 'Show' });
  await boxes.getByRole('button', { name: /Late/ }).click();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('Alex Late');
  await boxes.getByRole('button', { name: /Finished/ }).click();
  await expect(list).toContainText('Drew Done');
  await expect(list).toContainText('waiting in the approval queue');
  await page.getByRole('button', { name: '1 withdrawn or not filed' }).click();
  await expect(list).toContainText('Eden Gone');
  await page.getByRole('button', { name: 'Back to courses to do' }).click();

  await list.getByRole('listitem').nth(0).getByRole('button', { name: 'Remind now' }).click();
  await expect.poll(() => sent.some((s) => s.method === 'POST' && s.url === '/enrolments/1/remind')).toBe(true);

  // The second tab lists only the items that have a course.
  await page.getByRole('button', { name: 'Courses you can assign (2)' }).click();
  const map = page.getByTestId('course-map');
  await expect(map.locator('tbody tr')).toHaveCount(2);
  await expect(map).not.toContainText('Pilot licence');
  await expect(page.getByText('2 other binder items have no online course.')).toBeVisible();

  // Assigning: the course, who, and the reminders as one sentence with the usual choices.
  await map.locator('tbody tr').nth(1).getByRole('button', { name: 'Assign' }).click();
  const dlg = page.getByRole('dialog', { name: 'Assign a course' });
  await expect(dlg.getByLabel('Course')).toHaveValue('2');
  await expect(dlg.getByTestId('assign-who').getByRole('checkbox').nth(0)).toBeChecked();
  await expect(dlg.getByTestId('assign-who').getByRole('checkbox').nth(1)).not.toBeChecked();
  await expect(dlg.getByTestId('remind-summary')).toContainText('The pilot is told now, reminded 14, 7 and 1 days before, then every 3 days if it goes late');
  await dlg.getByRole('button', { name: 'Assign to 1 pilot' }).click();
  await expect.poll(() => sent.find((s) => s.method === 'POST' && s.url === '/assignments')?.body).toMatchObject({ itemId: 2, pilotIds: [11], due: { kind: 'expiry' }, tellNow: true, remindDays: [14, 7, 1], lateEvery: 3 });
  await expect(page.getByText('1 course assigned.')).toBeVisible();
  expect(errors).toEqual([]);
});
