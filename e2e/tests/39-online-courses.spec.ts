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
    row(5, 'Eden Gone', 'WHMIS 2026', 'WHMIS', 10, 9, 'withdrawn', { note: 'Closed by an admin. AeroStudies did not withdraw it (busy), so check it there.' }),
    row(6, 'Frankie Refused', 'WHMIS 2026', 'WHMIS', 100, 3, 'finished', { finishedOn: iso(-2), rejected: true }),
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

test('Online courses: grouped by when each is due, a reminder in one press, and only real courses are listed', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  const sent = await stub(page);
  await page.goto('/courses');
  await expect(page.getByRole('heading', { name: 'Online courses', exact: true })).toBeVisible();
  const list = page.getByTestId('assigned-courses');
  await expect(list.getByRole('listitem')).toHaveCount(3);
  const late = list.getByRole('region', { name: 'Late', exact: true }), soon = list.getByRole('region', { name: 'Due within 14 days' });
  await expect(late).toContainText('Alex Late');
  await expect(late).toContainText('6 days late');
  await expect(late).toContainText('Not started');
  await expect(soon).toContainText('5 days left');
  await expect(soon).toContainText('60%');
  await expect(list.getByRole('region', { name: 'Due later' })).toContainText('Casey Fine');

  await late.getByRole('button', { name: 'Remind Alex Late about WHMIS 2026' }).click();
  await expect.poll(() => sent.some((s) => s.method === 'POST' && s.url === '/enrolments/1/remind')).toBe(true);
  await expect(late.getByRole('button', { name: 'Reminded' })).toBeDisabled();

  await page.getByRole('searchbox', { name: 'Search', exact: true }).fill('blair');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('searchbox', { name: 'Search', exact: true }).fill('');

  // A row opens the course: its deadline and reminders, and withdrawing, which asks first.
  await list.getByRole('button', { name: 'Blair Soon', exact: true }).click();
  const one = page.getByRole('dialog', { name: 'WHMIS 2026' });
  await one.getByLabel('Deadline', { exact: true }).fill(iso(-400));
  await expect(one.getByText('Choose today or later')).toBeVisible();
  await expect(one.getByRole('button', { name: 'Save' })).toBeDisabled();
  await one.getByLabel('Deadline', { exact: true }).fill(iso(9));
  await one.getByLabel('Days before the deadline').fill('soon');
  await expect(one.getByRole('button', { name: 'Save' })).toBeDisabled();
  await one.getByLabel('Days before the deadline').fill('14, 7, 1');
  await one.getByRole('switch', { name: 'Remind when late' }).click();
  await one.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'PATCH', url: '/enrolments/2', body: { dueOn: iso(9), remindDays: [14, 7, 1], lateEvery: null } });
  await list.getByRole('button', { name: 'Casey Fine', exact: true }).click();
  const other = page.getByRole('dialog', { name: 'CRM Recurrent' });
  await other.getByRole('button', { name: 'Withdraw' }).click();
  expect(sent.some((s) => s.method === 'DELETE')).toBe(false);
  await other.getByRole('button', { name: 'Yes, withdraw' }).click();
  await expect.poll(() => sent.at(-1)).toMatchObject({ method: 'DELETE', url: '/enrolments/3' });

  // Finished: where each certificate is, and what was withdrawn.
  const tabs = page.getByRole('navigation', { name: 'Online courses' });
  await tabs.getByRole('button', { name: /^Finished/ }).click();
  const done = page.getByTestId('finished-courses');
  await expect(done).toContainText('Drew Done');
  await expect(done.getByRole('button', { name: 'Waiting for approval' })).toBeVisible();
  await expect(done.getByRole('listitem').filter({ hasText: 'Frankie Refused' })).toContainText('Not approved');
  await expect(done.getByText('In binder')).toHaveCount(0);
  await expect(done.getByRole('region', { name: 'Withdrawn' })).toContainText('Eden Gone');
  await expect(done.getByRole('region', { name: 'Withdrawn' })).toContainText('check it there');

  // Courses lists only the items that have one.
  await tabs.getByRole('button', { name: /^Courses/ }).click();
  const map = page.getByTestId('course-map');
  await expect(map.getByRole('listitem')).toHaveCount(2);
  await expect(map).not.toContainText('Pilot licence');

  // Assigning: who is due is ticked already, and the usual deadline and reminders are set.
  await map.getByRole('button', { name: 'Assign CRM' }).click();
  const dlg = page.getByRole('dialog', { name: 'Assign a course' });
  await expect(dlg.getByLabel('Course')).toHaveValue('2');
  const who = dlg.getByTestId('assign-who');
  await expect(who.getByRole('checkbox', { name: 'Alex Late' })).toBeChecked();
  await expect(who.getByRole('checkbox', { name: 'Blair Soon' })).not.toBeChecked();
  await who.getByRole('checkbox', { name: 'All: Current' }).check();
  await expect(dlg.getByRole('button', { name: 'Assign to 2 pilots' })).toBeEnabled();
  await who.getByRole('checkbox', { name: 'All: Current' }).uncheck();
  // A number that can't be right is said beside the box, before anything is sent.
  await dlg.getByRole('button', { name: 'In days' }).click();
  await dlg.getByLabel('Days from today').fill('9999');
  await expect(dlg.getByText('1 to 730 days')).toBeVisible();
  await expect(dlg.getByRole('button', { name: 'Assign to 1 pilot' })).toBeDisabled();
  await dlg.getByRole('button', { name: 'At expiry' }).click();
  await dlg.getByRole('button', { name: 'Assign to 1 pilot' }).click();
  await expect.poll(() => sent.find((s) => s.method === 'POST' && s.url === '/assignments')?.body).toMatchObject({ itemId: 2, pilotIds: [11], due: { kind: 'expiry' }, tellNow: true, remindDays: [14, 7, 1], lateEvery: 3 });
  await expect(page.getByText('Assigned to 1 pilot.')).toBeVisible();
  expect(errors).toEqual([]);
});
