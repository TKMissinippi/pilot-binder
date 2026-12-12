// AeroStudies > Keep in step: the preview of what would change between PTR and AeroStudies, ticked and applied, and
// which AeroStudies document each licence is. AeroStudies cannot be reached from the test server, so the page's data
// is a made-up connected account, and the calls the page makes are caught and checked. SHOT_DIR saves screenshots.
import { test, expect, ADMIN, pageAs } from '../lib';
import type { Page } from '@playwright/test';

const shot = (name: string) => (process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/${name}.png` : test.info().outputPath(`${name}.png`));

function main() {
  return {
    setup: { apiIdSet: true, clientPreset: false, baseUrl: 'https://api.aerostudies.example', redirectUri: 'https://ptr.example/api/integrations/aerostudies/callback', found: {}, shapes: {}, syncMinutes: 2 },
    connection: { id: 1, status: 'connected', autoApprove: false, autoAssign: false, keepInStep: false, created_at: '2026-12-01T12:00:00Z', connected_at: '2026-12-01T12:00:00Z', last_sync_at: '2026-12-11T20:02:00Z', last_sync_ok: 1, last_error: null, tokens: null },
    renewalWindowDays: 90, courses: [], plans: [], suggestions: [], people: [], completions: [], items: [], pilots: [],
  };
}

function step(o: { linked?: boolean; applied?: boolean } = {}) {
  const docTypes = [{ id: '4', name: 'Medical Certificate - Class 1' }, { id: '468', name: 'Passport' }, { id: '1638', name: 'Pilot Licence (All pilots)' }];
  return {
    checkedAt: '2026-12-12T15:04:00Z', keepInStep: false, stepAt: null, stepNote: null, docTypes,
    items: [
      { id: 11, name: 'Commercial Pilot Licence', kind: 'licence', documentId: o.linked ? '1638' : null, documentName: o.linked ? 'Pilot Licence (All pilots)' : null, suggested: o.linked ? null : { id: '1638', name: 'Pilot Licence (All pilots)' } },
      { id: 12, name: 'Medical Certificate Cat 1', kind: 'medical', documentId: '4', documentName: 'Medical Certificate - Class 1', suggested: null },
      { id: 13, name: 'Passport', kind: 'identity', documentId: '468', documentName: 'Passport', suggested: null },
      { id: 14, name: 'Restricted Operator Certificate', kind: 'licence', documentId: null, documentName: null, suggested: null },
    ],
    changes: [
      { id: 'create:5', kind: 'create', pilotId: 5, pilot: 'Jordan Reyes', what: 'Create their AeroStudies account', to: 'Jordan Reyes, jordan.reyes@missinippiair.ca', ticked: true, why: 'If AeroStudies already has someone with this e-mail, that account is linked instead.' },
      { id: 'suspend:7', kind: 'suspend', pilotId: 7, pilot: 'Casey Lund', what: 'Suspend their AeroStudies account', from: 'casey.lund@gmail.example', ticked: true, why: 'Offboarded in PTR. Suspended, not archived or deleted: it can be undone, and their training history stays.' },
      { id: 'email:3', kind: 'email', pilotId: 3, pilot: 'Avery Matched', what: 'Change the e-mail on their AeroStudies account', from: 'avery.m@hotmail.example', to: 'avery.matched@missinippiair.ca', ticked: false, why: 'They sign in to AeroStudies with it, so it changes how they sign in there.' },
      { id: 'doc_add:3:12', kind: 'doc_add', pilotId: 3, pilot: 'Avery Matched', itemId: 12, item: 'Medical Certificate Cat 1', what: 'Put their Medical Certificate Cat 1 on AeroStudies', to: 'issued Oct 3, 2026, expires Oct 31, 2027', ticked: true },
      { id: 'doc_update:3:13', kind: 'doc_update', pilotId: 3, pilot: 'Avery Matched', itemId: 13, item: 'Passport', what: 'Correct their Passport in AeroStudies to match PTR', from: 'issued May 2, 2016, expires May 2, 2026', to: 'issued Jun 1, 2026, expires Jun 1, 2036', ticked: true, why: "PTR's approved record wins." },
      { id: 'doc_in:9:12', kind: 'doc_in', pilotId: 9, pilot: 'Sam Okafor', itemId: 12, item: 'Medical Certificate Cat 1', what: "Newer Medical Certificate Cat 1 in AeroStudies: put it in PTR's approval queue", from: 'PTR: issued Nov 20, 2025, expires Nov 30, 2026', to: 'AeroStudies: issued Nov 28, 2026, expires Nov 30, 2027', ticked: true, why: "Nothing in the binder changes until someone approves it. It has no file: AeroStudies' API does not send one." },
    ].filter((x) => !o.applied || ['email:3', 'doc_add:3:12'].includes(x.id)),
    notes: [{ pilotId: 8, pilot: 'Riley Chen', text: 'No e-mail in PTR, so no AeroStudies account can be made. Add one on their profile.' }],
  };
}

async function stub(page: Page) {
  const sent: { method: string; url: string; body: unknown }[] = [];
  let linked = false, applied = false;
  await page.route(/\/api\/integrations\/aerostudies(\/.*)?$/, (r) => {
    const req = r.request();
    const url = new URL(req.url()).pathname.replace('/api/integrations/aerostudies', '');
    if (req.method() === 'GET' && url === '') return r.fulfill({ json: main() });
    if (req.method() === 'GET' && url === '/step') return r.fulfill({ json: step({ linked, applied }) });
    if (req.method() === 'GET') return r.continue();
    const body = req.postDataJSON();
    sent.push({ method: req.method(), url, body });
    if (url === '/step/items/11') linked = true;
    if (url === '/step/apply') applied = true;
    if (url === '/step/apply') return r.fulfill({ json: { left: 0, results: [
      { id: 'create:5', ok: true, text: 'Account made for jordan.reyes@missinippiair.ca.' },
      { id: 'suspend:7', ok: true, text: 'Suspended in AeroStudies.' },
      { id: 'doc_add:3:12', ok: false, text: 'AeroStudies said yes, but does not show those dates (it shows: no such document). Look at Technical details on the Connection section.' },
      { id: 'doc_update:3:13', ok: true, text: 'AeroStudies now shows Passport issued Jun 1, 2026, expires Jun 1, 2036.' },
      { id: 'doc_in:9:12', ok: true, text: 'In the approval queue, would expire Nov 30, 2027.' },
    ] } });
    return r.fulfill({ json: { ok: true } });
  });
  return sent;
}

test('Keep in step: a preview first, only the ticked changes are sent, and each item is linked to its AeroStudies document', async ({ browser }) => {
  const { page, errors } = await pageAs(browser, ADMIN);
  const sent = await stub(page);
  await page.goto('/integrations/step');
  const preview = page.getByTestId('step-preview');
  await expect(preview).toContainText('Create their AeroStudies account');
  await expect(preview).toContainText('Nothing is sent to AeroStudies until you press Apply');
  // The e-mail change is the admin's choice: not ticked.
  await expect(page.getByRole('checkbox', { name: 'Avery Matched: Change the e-mail on their AeroStudies account' })).not.toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Jordan Reyes: Create their AeroStudies account' })).toBeChecked();
  await expect(page.getByTestId('step-apply')).toHaveText('Apply 5 ticked changes');
  expect(sent).toEqual([]);
  await page.screenshot({ path: shot('2-keep-in-step-preview'), fullPage: true });

  // Linking an item to its AeroStudies document: the suggestion in one press.
  await page.getByRole('button', { name: 'Use “Pilot Licence (All pilots)”' }).click();
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'PUT', url: '/step/items/11', body: { documentId: '1638' } });
  await expect(page.getByRole('combobox', { name: 'AeroStudies document for Commercial Pilot Licence' })).toHaveValue('1638');
  await page.getByRole('button', { name: 'Create “Restricted Operator Certificate” in AeroStudies' }).click();
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'POST', url: '/step/items/14/create', body: {} });

  await page.getByTestId('step-apply').click();
  await expect.poll(() => sent.find((s) => s.url === '/step/apply')?.body).toEqual({ ids: ['create:5', 'suspend:7', 'doc_add:3:12', 'doc_update:3:13', 'doc_in:9:12'] });
  const results = page.getByTestId('step-results');
  await expect(results).toContainText('4 of 5 changes made');
  await expect(results).toContainText('AeroStudies said yes, but does not show those dates');
  await expect(page.getByTestId('step-apply')).toHaveText('Apply 1 ticked change');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: shot('3-keep-in-step-applied'), fullPage: true });

  // The switch, on Automatic actions.
  await page.goto('/integrations/automatic');
  await expect(page.getByRole('switch', { name: 'Keep in step by itself' })).not.toBeChecked();
  await page.screenshot({ path: shot('4-automatic-keep-in-step'), fullPage: true });
  await page.getByRole('switch', { name: 'Keep in step by itself' }).click();
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'PATCH', url: '/settings', body: { keepInStep: true } });
  expect(errors).toEqual([]);
});
