// The readable records copy in SharePoint (lib/recordsCopy.ts): expiry dates, training history, bookings and the audit
// log as Excel files in their own folder, replaced each night, and a warning when that folder is shared too widely.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import ExcelJS from 'exceljs';
import { testApp } from './helpers/app.js';
import { startFakeGraph } from './helpers/fakeGraph.js';
import { SharePointStore } from '../src/storage/sharepoint.js';
import { copyRecords, lastRecordsCopy } from '../src/lib/recordsCopy.js';
import { createRecord, decideRecord } from '../src/lib/records.js';
import { saveEvent } from '../src/lib/calendar.js';
import { syncAllPilots } from '../src/lib/assignment.js';
import { audit } from '../src/security/audit.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let g: Awaited<ReturnType<typeof startFakeGraph>>;
let store: SharePointStore;

async function rows(path: string) {
  const it = g.byPath(path);
  expect(it, path).toBeTruthy();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(it!.data! as any);
  const out: string[][] = [];
  wb.worksheets.forEach((ws) => ws.eachRow((r) => out.push([ws.name, ...(r.values as unknown[]).slice(1).map((v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? '')))])));
  return out;
}

beforeAll(async () => {
  g = await startFakeGraph();
  store = new SharePointStore({ ...g.options(), rootFolder: 'PTR Records' }, async () => {});
  t = await testApp();
  const adminId = t.addUser('admin@x.ca', 'admin');
  const admin2 = t.addUser('admin2@x.ca', 'admin');
  const crm = t.addItem('CRM recurrent', { any: ['BE20 Captain'] });
  const sam = t.addPilot('Sam Okafor', ['BE20 Captain']);
  t.addPilot('Morgan Lavallee', ['BE20 Captain']);
  syncAllPilots(t.db, 'test');
  const rec = createRecord(t.db, t.ctx.key, { pilotId: sam.pid, itemId: crm, completedOn: '2026-03-01', documentId: null, note: 'classroom' }, adminId);
  decideRecord(t.db, rec.id, admin2, true, 'looks right');
  saveEvent(t.db, adminId, { title: 'CRM day', startsOn: '2026-11-04', endsOn: null, startTime: '09:00', endTime: '16:00', place: 'Hangar 2', notes: null, trainerId: null, traineeIds: [sam.pid], itemIds: [crm], remindDays: [7] });
  audit(t.db, { actorLabel: 'admin@x.ca', action: 'storage.reconcile_run' });
});
afterAll(async () => { await g.close(); });

describe('records copy in SharePoint', () => {
  it('writes readable spreadsheets of expiry dates, history, bookings and the audit log in its own folder', async () => {
    const r = await copyRecords(t.db, store, { tz: 'America/Winnipeg', on: '2026-12-17' });
    expect(r.ok, r.error).toBe(true);
    expect(r.files).toEqual(expect.arrayContaining(['Expiry dates.xlsx', 'Training history.xlsx', 'Training bookings.xlsx', 'README.txt']));
    expect(r.files.some((f) => /^Audit log\/Audit log \d{4}-\d{2}\.xlsx$/.test(f))).toBe(true);
    const files = [...g.items.values()].filter((x) => !x.folder).map((x) => g.pathOf(x));
    expect(files.every((f) => f.startsWith('PTR Records/'))).toBe(true);

    const exp = await rows('PTR Records/Expiry dates.xlsx');
    const samCrm = exp.find((x) => x[1] === 'Sam Okafor' && x[3] === 'CRM recurrent')!;
    expect(samCrm[0]).toBe('Active pilots');
    expect(samCrm[4]).toBe('2026-03-01');
    expect(exp.some((x) => x[1] === 'Morgan Lavallee' && x[7] === 'Missing')).toBe(true);

    const hist = await rows('PTR Records/Training history.xlsx');
    expect(hist[0].slice(1, 4)).toEqual(['Pilot', 'Pilot is', 'Section']);
    expect(hist.find((x) => x[1] === 'Sam Okafor')).toEqual(expect.arrayContaining(['Approved', 'classroom', 'looks right']));

    const book = await rows('PTR Records/Training bookings.xlsx');
    expect(book.find((x) => x[4] === 'CRM day')).toEqual(expect.arrayContaining(['2026-11-04', '09:00 to 16:00', 'Sam Okafor', 'Hangar 2', 'Booked']));

    const logFile = r.files.find((f) => f.startsWith('Audit log/'))!;
    const log = await rows(`PTR Records/${logFile}`);
    expect(log.some((x) => x[3] === 'admin@x.ca checked document storage.' || (x[2] === 'admin@x.ca' && /checked document storage/.test(x[3])))).toBe(true);
    expect(lastRecordsCopy(t.db)?.ok).toBe(true);
  });

  it('replaces the files the next night (SharePoint keeps the old one as a version), and never rewrites a finished month', async () => {
    const before = g.byPath('PTR Records/Expiry dates.xlsx')!.versions;
    t.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('recordsCopy.auditMonths', ?)").run(JSON.stringify(['2026-01']));
    const r = await copyRecords(t.db, store, { tz: 'America/Winnipeg' });
    expect(r.ok, r.error).toBe(true);
    expect(g.byPath('PTR Records/Expiry dates.xlsx')!.versions).toBe(before + 1);
    expect(r.files).not.toContain('Audit log/Audit log 2026-01.xlsx');
  });

  it('reports who the folder is shared with, and flags sharing with everyone or a company-wide link', async () => {
    g.state.permissions = [
      { roles: ['owner'], grantedToV2: { siteGroup: { displayName: 'PTR Owners', loginName: 'PTR Owners' } } },
      { roles: ['read'], grantedToV2: { siteUser: { displayName: 'Everyone except external users', loginName: 'c:0-.f|rolemanager|spo-grid-all-users/abc' } } },
      { roles: ['read'], link: { scope: 'organization' } },
    ];
    const r = await copyRecords(t.db, store, { tz: 'America/Winnipeg' });
    expect(r.sharing?.who).toEqual(expect.arrayContaining(['PTR Owners (owner)']));
    expect(r.sharing?.wide).toEqual(['Everyone except external users', 'a link everyone in the company can open']);
    g.state.permissions = [{ roles: ['owner'], grantedToV2: { siteGroup: { displayName: 'PTR Owners' } } }];
    expect((await store.sharing())?.wide).toEqual([]);
    g.state.permissions = 403;
    expect(await store.sharing()).toBeNull();
    g.state.permissions = null;
  });

  it('a failure is reported and kept for Admin settings, not thrown', async () => {
    g.state.down = true;
    const r = await copyRecords(t.db, new SharePointStore({ ...g.options(), rootFolder: 'PTR Records' }, async () => {}), { tz: 'America/Winnipeg' });
    g.state.down = false;
    expect(r.ok).toBe(false);
    expect(lastRecordsCopy(t.db)?.error).toMatch(/503|unavailable/i);
  });
});
