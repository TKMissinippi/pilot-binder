// Spreadsheet import: download the template, fill it in, preview (nothing changes), apply, and see the
// pilots and their past records arrive.
import ExcelJS from 'exceljs';
import { test, expect, ADMIN, pageAs, uniq } from '../lib';

test('template, preview, apply: new pilots with their positions and past records', async ({ browser }) => {
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const tpl = await api.call('GET', '/import/template.xlsx');
  expect(tpl.status).toBe(200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(tpl.body as any);
  const pilots = wb.getWorksheet('Pilots')!;
  const header = (pilots.getRow(1).values as any[]).slice(1) as string[];
  const name = uniq('Imported Pilot');
  const row = header.map((h) => (h === 'Pilot' ? name : h === 'Email' ? `${name.replace(/\W+/g, '.').toLowerCase()}@demo.local` : h === 'Crew status' ? 'Active' : h === 'C208B Captain' ? '✓' : h === 'Department' ? '' : ''));
  pilots.spliceRows(2, 1, row);
  const recs = wb.getWorksheet('Records')!;
  const items = await api.get<any[]>('/training');
  const med = items.find((i) => i.rule === 'medical')!;
  const riley = (await api.get<any[]>('/pilots')).find((x) => x.name === 'Riley Desjarlais')!;
  const known = (await api.get(`/pilots/${riley.id}`)).sections.flatMap((s: any) => s.items)
    .find((i: any) => i.rule === 'recurrent' && i.assignment === 'active' && /C208B/.test(i.why))!;
  recs.spliceRows(2, 1, [name, 'No such course', '2026-01-05', ''], [name, known.name, '2026-02-10', '']);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const before = (await api.get<any[]>('/pilots')).length;

  await page.goto('/import');
  await page.getByLabel('Workbook (.xlsx)').setInputFiles({ name: 'tracker.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: buf });
  await page.getByText(/^New pilots \(/).click();
  await expect(page.getByText(name)).toBeVisible();
  // Nothing has changed yet.
  expect((await api.get<any[]>('/pilots')).length).toBe(before);
  await expect(page.getByText(/1 rows with problems/)).toBeVisible();
  await page.getByLabel(/New pilots/).check();
  await page.getByLabel(/Past records/).check();
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByRole('status').or(page.getByText(/imported|added|done/i)).first()).toBeVisible();
  const after = await api.get<any[]>('/pilots');
  const p = after.find((x) => x.name === name)!;
  expect(p).toBeTruthy();
  expect(p.positions).toContain('C208B Captain');
  // The unknown course is reported, not silently dropped; the known one is on file as approved history.
  const b = await api.get(`/pilots/${p.id}`);
  const got = b.sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === known.itemId);
  expect(got?.record?.completedOn).toBe('2026-02-10');
  void med;
  expect(errors).toEqual([]);
});

test('a file that is not a workbook is refused, and only admins can import', async () => {
  const { signIn, CHIEF } = await import('../lib');
  const admin = await signIn(ADMIN);
  const r = await admin.upload('/import/preview', {}, { name: 'x.xlsx', mimeType: 'application/octet-stream', buffer: Buffer.from('not a workbook') });
  expect(r.status).toBe(400);
  const chief = await signIn(CHIEF);
  expect((await chief.call('GET', '/import/template.xlsx')).status).toBe(403);
});
