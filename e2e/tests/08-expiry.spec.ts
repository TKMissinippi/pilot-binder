// Expiry rules as the admin sees them when entering a record: recurrent (valid to the 1st, strict, renewal
// window), medicals by age and type of flying, printed document dates, overrides, and the status colours.
import { test, expect, ADMIN, CHIEF, fmt, pageAs, signIn, today, uniq } from '../lib';

async function setup() {
  const admin = await signIn(ADMIN);
  const chief = await signIn(CHIEF);
  const items = await admin.get<any[]>('/training');
  const sections = await admin.get<any[]>('/sections');
  const tags = await admin.get<any[]>('/tags');
  const be20 = tags.find((t) => t.name === 'BE20')!.id;
  const mk = async (body: any) => (await admin.post('/training', { sectionId: sections[3].id, anyTags: [be20], ...body, name: uniq(body.name) })).id as number;
  const onboard = async (o: { dob?: string; licenceType?: string; singlePilotPax?: boolean } = {}) => {
    const name = uniq('Rule Test');
    return (await admin.post('/pilots', { name, email: `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local`, tagIds: [be20], ...o })).pilotId as number;
  };
  const medical = items.find((i) => i.rule === 'medical')!.id;
  return { admin, chief, mk, onboard, medical };
}
const exp = async (api: any, pilotId: number, itemId: number, completedOn?: string, documentExpiry?: string) =>
  (await api.post('/records/preview', { pilotId, itemId, completedOn: completedOn ?? null, documentExpiry: documentExpiry ?? null })).expiresOn;

test('recurrent items: valid to the 1st of the month after, strict to the day, renewal window keeps the anniversary', async () => {
  const { admin, chief, mk, onboard } = await setup();
  const pid = await onboard();
  const yearly = await mk({ name: 'Yearly ground', rule: 'recurrent', months: 12 });
  const strict = await mk({ name: 'Strict PPC', rule: 'recurrent', months: 12, strict: true });
  expect(await exp(admin, pid, yearly, '2026-03-15')).toBe('2027-04-01');
  expect(await exp(admin, pid, strict, '2026-03-15')).toBe('2027-03-15');
  expect(await exp(admin, pid, strict, '2028-02-29')).toBe('2029-02-28');

  // With an approved record expiring 2027-04-01, renewing 60 days before keeps the date; 120 days before restarts.
  const r = await admin.post('/records', { pilotId: pid, itemId: yearly, completedOn: '2026-03-15' });
  await chief.post(`/records/${r.id}/decide`, { approve: true });
  expect(await exp(admin, pid, yearly, '2027-01-31')).toBe('2028-04-01');
  expect(await exp(admin, pid, yearly, '2026-12-01')).toBe('2028-01-01');
  // A missing date is explained, not guessed.
  const bad = await admin.call('POST', '/records', { pilotId: pid, itemId: yearly });
  expect(bad.status).toBe(400);
  expect(bad.body.error).toMatch(/completion date/i);
});

test('medicals depend on age, licence and single-pilot passenger flying', async () => {
  const { admin, onboard, medical } = await setup();
  const young = await onboard({ dob: '1995-01-10', licenceType: 'CPL' });
  const forty5Spp = await onboard({ dob: '1981-01-10', licenceType: 'CPL', singlePilotPax: true });
  const forty5 = await onboard({ dob: '1981-01-10', licenceType: 'ATPL' });
  const sixty1 = await onboard({ dob: '1965-01-10', licenceType: 'ATPL' });
  const ppl = await onboard({ dob: '1995-01-10', licenceType: 'PPL' });
  const turning40 = await onboard({ dob: '1986-06-15', licenceType: 'CPL', singlePilotPax: true });
  const noDob = await onboard({});
  expect(await exp(admin, young, medical, '2026-03-10')).toBe('2027-04-01');
  expect(await exp(admin, forty5Spp, medical, '2026-03-10')).toBe('2026-10-01');
  expect(await exp(admin, forty5, medical, '2026-03-10')).toBe('2027-04-01');
  expect(await exp(admin, sixty1, medical, '2026-03-10')).toBe('2026-10-01');
  expect(await exp(admin, ppl, medical, '2026-03-10')).toBe('2031-04-01');
  expect(await exp(admin, turning40, medical, '2026-03-10')).toBe('2026-10-01');
  const r = await admin.call('POST', '/records/preview', { pilotId: noDob, itemId: medical, completedOn: '2026-03-10' });
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/date of birth/i);
});

test('documents use the printed date; an admin can override with a reason; statuses follow the date', async ({ browser }) => {
  const { admin, chief, mk, onboard } = await setup();
  const pid = await onboard();
  const passport = await mk({ name: 'Passport', rule: 'document' });
  expect(await exp(admin, pid, passport, '2020-05-01', '2030-05-01')).toBe('2030-05-01');
  const yearly = await mk({ name: 'Override me', rule: 'recurrent', months: 12 });
  const noReason = await admin.call('POST', '/records', { pilotId: pid, itemId: yearly, completedOn: '2026-01-10', overrideExpiry: '2026-12-31', overrideReason: '' });
  expect(noReason.status).toBe(400);
  expect((await chief.call('POST', '/records', { pilotId: pid, itemId: yearly, completedOn: '2026-01-10', overrideExpiry: '2026-12-31', overrideReason: 'TC exemption' })).status).toBe(403);

  // Dates 10 days ago, in 20, 50 and 80 days, and a year out give expired, due 30, due 60, due 90 and current.
  const statuses: [number, string][] = [[-10, 'expired'], [20, 'due30'], [50, 'due60'], [80, 'due90'], [365, 'current']];
  const ids: number[] = [];
  for (const [days] of statuses) {
    const item = await mk({ name: `Doc ${days}`, rule: 'document' });
    ids.push(item);
    const r = await admin.post('/records', { pilotId: pid, itemId: item, completedOn: today(-400), documentExpiry: today(days) });
    await chief.post(`/records/${r.id}/decide`, { approve: true });
  }
  const b = await admin.get(`/pilots/${pid}`);
  const all = b.sections.flatMap((s: any) => s.items);
  statuses.forEach(([, st], n) => expect(all.find((i: any) => i.itemId === ids[n]).status).toBe(st));

  // The binder shows the same thing, in words.
  const { page } = await pageAs(browser, ADMIN);
  await page.goto(`/pilots/${pid}`);
  await page.getByRole('navigation', { name: 'Binder sections' }).getByRole('button', { name: /^04/ }).click();
  await expect(page.locator(`#item-${ids[0]}`)).toContainText(/Expired/i);
  await expect(page.locator(`#item-${ids[0]}`)).toContainText(`expires ${fmt(today(-10))} (10 days ago)`);
  await expect(page.locator(`#item-${ids[1]}`)).toContainText('in 20 days');
});

test('the record screen explains the date step by step before saving', async ({ browser }) => {
  const { page, api } = await pageAs(browser, ADMIN);
  const avery = (await api.get<any[]>('/pilots')).find((p) => p.name === 'Avery Tremblay');
  const b = await api.get(`/pilots/${avery.id}`);
  const item = b.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'medical');
  const sec = b.sections.find((s: any) => s.items.some((i: any) => i.itemId === item.itemId));
  await page.goto(`/pilots/${avery.id}`);
  await page.getByRole('navigation', { name: 'Binder sections' }).getByRole('button', { name: new RegExp(`^${sec.num}`) }).click();
  await page.locator(`#item-${item.itemId}`).getByRole('button', { name: 'Add record' }).click();
  const dlg = page.getByRole('dialog', { name: `Add record: ${item.name}` });
  await dlg.getByLabel('Date completed').fill('2026-03-10');
  await expect(dlg.getByText('New expiry: Apr 1, 2027')).toBeVisible();
  await expect(dlg.locator('ol.steps li').first()).toContainText('first day of the next month');
  await dlg.getByRole('button', { name: 'Cancel' }).click();
});
