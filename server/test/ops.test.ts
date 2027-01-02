import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { openDb, openMemoryDb } from '../src/db/db.js';
import { seedDefaults } from '../src/bootstrap.js';
import { createBackup, verifyBackup, restoreBackup, listSnapshots } from '../src/lib/backup.js';
import { makeDocuments } from '../src/lib/documents.js';
import { LocalStore } from '../src/storage/local.js';
import { parseWorkbook, previewImport, applyImport } from '../src/lib/importMaster.js';
import { planReminders, runReminders, seedDefaultReminders, retryFailedEmails, undeliveredEmails, staleApprovals, EMAIL_MAX_ATTEMPTS } from '../src/lib/reminders.js';
import { memoryMailer } from '../src/lib/mailer.js';
import { seedDemo } from '../src/lib/demo.js';
import { makeEntra, linkUser } from '../src/security/entra.js';
import { verifyAuditChain } from '../src/security/audit.js';
import { makePolicy } from '../src/security/permissions.js';

const key = crypto.randomBytes(32);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ops-'));

describe('backups', () => {
  it('backs up, passes a trial restore, catches tampering, and restores', async () => {
    const dir = tmp(); const data = path.join(dir, 'data'); const backups = path.join(dir, 'backups');
    const db = openDb(data, key); seedDefaults(db);
    db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (1, 'a@x', 'A', 'admin', 'active')").run();
    db.prepare("INSERT INTO pilots (id, name, folder) VALUES (1, 'P', 'P')").run();
    const docs = makeDocuments({ db, dataDir: data, key, store: new LocalStore(data) });
    const file = Buffer.concat([Buffer.from('%PDF-1.4\n'), crypto.randomBytes(3000)]);
    const { id } = docs.stage({ pilotId: 1, sectionId: null, filename: 'a.pdf', data: file, uploadedBy: 1 });
    await docs.flush(id);
    const b = await createBackup(db, { dataDir: data, backupDir: backups, key, storage: 'local', keepDays: 35 });
    expect(b.docs).toBe(1);
    const v = verifyBackup({ backupDir: backups, key, scratchDir: path.join(data, 'tmp'), stamp: b.stamp });
    expect(v.ok, JSON.stringify(v.checks)).toBe(true);
    // Wrong key: refused.
    expect(verifyBackup({ backupDir: backups, key: crypto.randomBytes(32), scratchDir: path.join(data, 'tmp'), stamp: b.stamp }).ok).toBe(false);
    // A document copy changed on the backup disk: caught.
    const docFile = path.join(backups, 'docs', `${id}.pbe`);
    const orig = fs.readFileSync(docFile);
    const bad = Buffer.from(orig); bad[bad.length - 1] ^= 1; fs.writeFileSync(docFile, bad);
    expect(verifyBackup({ backupDir: backups, key, scratchDir: path.join(data, 'tmp'), stamp: b.stamp }).ok).toBe(false);
    fs.writeFileSync(docFile, orig);
    // Disaster: data folder lost. Restore and read the document back.
    db.close();
    fs.rmSync(path.join(data, 'binder.db')); fs.rmSync(path.join(data, 'files'), { recursive: true });
    for (const f of ['binder.db-wal', 'binder.db-shm']) fs.rmSync(path.join(data, f), { force: true });
    const r = restoreBackup({ backupDir: backups, dataDir: data, key, stamp: listSnapshots(backups)[0] });
    expect(r.documentsRestored).toBe(1);
    const db2 = openDb(data, key);
    const docs2 = makeDocuments({ db: db2, dataDir: data, key, store: new LocalStore(data) });
    expect((await docs2.read(id))!.data.equals(file)).toBe(true);
    expect(verifyAuditChain(db2).ok).toBe(true);
    db2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('spreadsheet import', () => {
  it('reads Role requirements and Pilot roles, previews, then applies', async () => {
    const wb = new ExcelJS.Workbook();
    const rr = wb.addWorksheet('Role requirements');
    rr.addRow(['Role requirements']);
    rr.addRow(['PTR section', 'Licence', 'Validity', 'Months', 'Rule', 'BE20 Captain', 'BE20 F/O', 'C550 Garmin Captain', 'C550 Garmin F/O', 'C550 Proline Captain', 'C550 Proline F/O', 'C208B Captain', 'C208B F/O', 'Strict']);
    rr.addRow(['03  Aeromedical', 'Medical certificate', 'Per document', 0, 'Per document', 1, 1, 1, 1, 1, 1, 1, 1, 'No']);
    rr.addRow(['15  BE20 Flight Training', 'BE20 Recurrent Training and PPC/PCC', '12 months', 12, 'Recurrent', 1, 1, 0, 0, 0, 0, 0, 0, 'No']);
    rr.addRow(['03  Aeromedical', 'Respirator', '24 months', 24, 'Recurrent', 'MED', 'MED', 0, 0, 0, 0, 0, 0, 'Yes']);
    rr.addRow(['25  Miscellaneous', 'Not used anywhere', '12 months', 12, 'Recurrent', 0, 0, 0, 0, 0, 0, 0, 0, 'No']);
    const pr = wb.addWorksheet('Pilot roles');
    pr.addRow(['Pilot', 'Department', 'Crew status', 'BE20 Captain', 'BE20 F/O', 'C550 Garmin Captain', 'C550 Garmin F/O', 'C550 Proline Captain', 'C550 Proline F/O', 'C208B Captain', 'C208B F/O', 'Right seat']);
    pr.addRow(['Test Pilot', 'Medevac', 'Active', '✓', '', '', '', '', '', '', '', '']);
    // The old split Citation columns: one C550 position, with the avionics as an add-on.
    pr.addRow(['Jet Pilot', '', 'Active', '', '', '', '', '', '✓', '', '', '']);
    const rs = wb.addWorksheet('Records');
    rs.addRow(['Pilot', 'Item', 'Completed on', 'Document expiry']);
    rs.addRow(['Test Pilot', 'BE20 Recurrent Training and PPC/PCC', new Date('2026-06-15T00:00:00Z'), null]);
    rs.addRow(['Ghost', 'BE20 Recurrent Training and PPC/PCC', '2026-06-15', null]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const parsed = await parseWorkbook(buf);
    expect(parsed.items.map((i) => i.name)).toEqual(['Medical certificate', 'BE20 Recurrent Training and PPC/PCC', 'Respirator']);
    expect(parsed.items[0]).toMatchObject({ rule: 'medical', personal: true });
    expect(parsed.items[2]).toMatchObject({ rule: 'recurrent', months: 24, strict: true, all: ['Medevac'] });
    const db = openMemoryDb(); seedDefaults(db);
    db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (1, 'a@x', 'A', 'admin', 'active')").run();
    const p = previewImport(db, parsed);
    expect(p.items.add).toHaveLength(3);
    expect(p.pilots.add[0]).toMatchObject({ name: 'Test Pilot', tags: ['BE20 Captain', 'Medevac'] });
    expect(p.pilots.add[1]).toMatchObject({ name: 'Jet Pilot', tags: ['C550 F/O', 'Pro Line'] });
    expect(p.records).toMatchObject({ add: 1, problems: ['Row 3: unknown pilot "Ghost"'] });
    expect(db.prepare('SELECT COUNT(*) n FROM training_items').get()).toEqual({ n: 0 }); // preview writes nothing
    const r = applyImport(db, key, parsed, 1, { items: true, pilots: true, records: true });
    expect(r).toMatchObject({ itemsAdded: 3, pilotsAdded: 2, recordsAdded: 1 });
    const assigned = db.prepare("SELECT i.name FROM assignments a JOIN training_items i ON i.id = a.item_id JOIN pilots p ON p.id = a.pilot_id WHERE a.status = 'active' AND p.name = 'Test Pilot' ORDER BY i.name").all().map((x: any) => x.name);
    expect(assigned).toEqual(['BE20 Recurrent Training and PPC/PCC', 'Medical certificate', 'Respirator']);
    expect((db.prepare('SELECT status, expires_on FROM records').get() as any)).toEqual({ status: 'approved', expires_on: '2027-07-01' });
    expect(previewImport(db, parsed).items.unchanged).toBe(3);
  });

  it('takes manual references from the Skyline tracker row the workbook links, not only from an exact name', async () => {
    // As in the Training Master: the tracker calls it "Towing training" (one row per fleet), the binder "BE20 towing training".
    const wb = new ExcelJS.Workbook();
    const rr = wb.addWorksheet('Role requirements');
    rr.addRow(['PTR section', 'Licence', 'Validity', 'Months', 'Rule', 'BE20 Captain', 'BE20 F/O', 'C550 Garmin Captain', 'C550 Garmin F/O', 'C550 Proline Captain', 'C550 Proline F/O', 'C208B Captain', 'C208B F/O', 'Strict', 'Tracker course', 'Tracker aircraft', 'Tracker row']);
    rr.addRow(['09  Aircraft Service and Ground Handling', 'BE20 towing training', 'Initial only', 0, 'Initial only', 1, 1, 0, 0, 0, 0, 0, 0, 'No']);
    rr.addRow(['09  Aircraft Service and Ground Handling', 'C208B towing training', 'Initial only', 0, 'Initial only', 0, 0, 0, 0, 0, 0, 1, 1, 'No']);
    rr.addRow(['21  Right Seat', 'BE20 Right Seat Conversion', '12 months', 12, 'Recurrent', 'RS', 0, 0, 0, 0, 0, 0, 0, 'Yes', 'Right seat currency / conversion training record', 'BE20', 3]);
    rr.addRow(['23  CRM', 'CFIT course certificate', '24 months', 24, 'Recurrent', 1, 1, 1, 1, 1, 1, 1, 1, 'No']);
    const tb = wb.addWorksheet('Template build');
    tb.addRow(['Licence in template', 'Validity', 'Note', 'BE20 Captain', 'BE20 F/O', 'C550 Garmin Captain', 'C550 Garmin F/O', 'C550 Proline Captain', 'C550 Proline F/O', 'C208B Captain', 'C208B F/O', 'Tracker course', 'Tracker aircraft', 'Tracker row', 'Strict expire']);
    tb.addRow(['BE20 towing training', 'Initial only', '', '✓', '✓', '', '', '', '', '', '', 'Towing training', 'BE20', 1, 'No']);
    tb.addRow(['C208B towing training', 'Initial only', '', '', '', '', '', '', '', '✓', '✓', 'Towing training', 'C208B', 2, 'No']);
    const st = wb.addWorksheet('Skyline tracker');
    st.addRow(['PTR section', 'Course or document', 'Aircraft', 'Validity rule', 'Months', 'Skyline status', 'STRICT EXPIRE', 'Manual ref', 'Notes']);
    st.addRow(['09  Aircraft Service and Ground Handling', 'Towing training', 'BE20', 'Initial only', null, 'Verified', null, 'p78-20', 'BE20 towing']);
    st.addRow(['09  Aircraft Service and Ground Handling', 'Towing training', 'C208B', 'Initial only', null, 'Verified', null, 'p80-16', null]);
    st.addRow(['21  Right Seat', 'Right seat currency / conversion training record', 'BE20', 'Recurrent', 12, 'Verified', 'Yes', 'p78-22', 'Captains only']);
    st.addRow(['23  CRM', 'CFIT course certificate', 'General', 'Recurrent', 24, 'Verified', null, 'p77-06', null]);
    const p = await parseWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    const ref = Object.fromEntries(p.items.map((i) => [i.name, [i.manualRef, i.notes]]));
    expect(ref).toEqual({
      'BE20 towing training': ['p78-20', 'BE20 towing'],
      'C208B towing training': ['p80-16', undefined],
      'BE20 Right Seat Conversion': ['p78-22', 'Captains only'],
      'CFIT course certificate': ['p77-06', undefined],   // no tracker row given: matched by section and name
    });
  });

  it('files imported records oldest first, so a renewal keeps its anniversary whatever order the sheet is in', async () => {
    const wb = new ExcelJS.Workbook();
    const rr = wb.addWorksheet('Role requirements');
    rr.addRow(['PTR section', 'Licence', 'Validity', 'Months', 'Rule', 'BE20 Captain', 'BE20 F/O', 'C550 Garmin Captain', 'C550 Garmin F/O', 'C550 Proline Captain', 'C550 Proline F/O', 'C208B Captain', 'C208B F/O', 'Strict']);
    rr.addRow(['15  BE20 Flight Training', 'BE20 Recurrent Training and PPC/PCC', '12 months', 12, 'Recurrent', 1, 1, 0, 0, 0, 0, 0, 0, 'No']);
    const pr = wb.addWorksheet('Pilot roles');
    pr.addRow(['Pilot', 'Department', 'Crew status', 'BE20 Captain']);
    pr.addRow(['Test Pilot', 'Sked/Charter', 'Active', '✓']);
    const rs = wb.addWorksheet('Records');
    rs.addRow(['Pilot', 'Item', 'Completed on']);
    // Newest first. Sept 20, 2025 is valid to Oct 1, 2026; Aug 15, 2026 is 47 days before that, so it keeps Oct 1.
    rs.addRow(['Test Pilot', 'BE20 Recurrent Training and PPC/PCC', '2026-08-15']);
    rs.addRow(['Test Pilot', 'BE20 Recurrent Training and PPC/PCC', '2025-09-20']);
    const parsed = await parseWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    const db = openMemoryDb(); seedDefaults(db);
    db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (1, 'a@x', 'A', 'admin', 'active')").run();
    expect(applyImport(db, key, parsed, 1, { items: true, pilots: true, records: true })).toMatchObject({ recordsAdded: 2, recordProblems: [] });
    expect(db.prepare('SELECT completed_on, expires_on, status FROM records ORDER BY completed_on').all()).toEqual([
      { completed_on: '2025-09-20', expires_on: '2026-10-01', status: 'superseded' },
      { completed_on: '2026-08-15', expires_on: '2027-10-01', status: 'approved' },
    ]);
  });
});

describe('reminders and demo data', () => {
  it('plans reminders on the configured days, sends each once, and skips items waiting for approval', async () => {
    const db = openMemoryDb(); seedDefaults(db);
    const today = '2026-12-04';
    await seedDemo(db, key, { today });
    const plan = planReminders(db, today);
    expect(plan.every((n) => n.body.includes('{') === false)).toBe(true);
    const mailer = memoryMailer();
    const first = await runReminders(db, mailer, today);
    const second = await runReminders(db, mailer, today);
    expect(second.new).toBe(0);
    expect(mailer.sent.length).toBe(first.emailed);
    // Each notice's item is due on a configured day, or overdue on a 7-day beat, or newly assigned.
    for (const n of plan) expect(['Coming due', 'Overdue', 'New requirement']).toContain(n.ruleName);
    // One summary email per person, not one per item: the chief pilot gets a single roll-up.
    const to = mailer.sent.map((m) => m.to);
    expect(new Set(to).size).toBe(to.length);
    const chief = mailer.sent.find((m) => m.subject.startsWith('Missinippi Airways Portal daily summary'))!;
    expect(chief.text).toMatch(/Coming due \(\d+\):/);
    expect(plan.filter((n) => n.channel === 'email' && n.to === chief.to).length).toBeGreaterThan(1);
    // Office-filed items never tell the pilot to upload anything.
    for (const n of plan.filter((x) => x.by === 'office')) expect(n.body).not.toMatch(/upload|send it through/i);
    const pilotMail = mailer.sent.find((m) => m.text.includes('The office books and files these'))!;
    expect(pilotMail.text.split('The office books and files these')[1]).not.toMatch(/upload|send/i);
    // Training captains never get reminders about medical or identity documents.
    const personal = new Set((db.prepare('SELECT id FROM training_items WHERE personal = 1').all() as any[]).map((x) => x.id));
    expect(plan.filter((n) => n.recipientRole === 'training_captain' && personal.has(n.itemId))).toHaveLength(0);
    // A pilot's own reminders talk to them, not about them; staff copies still name the pilot.
    const own = plan.filter((n) => n.recipientRole === 'pilot' && n.kind !== 'new');
    expect(own.length).toBeGreaterThan(0);
    for (const n of own) { expect(n.subject).not.toContain(n.pilot); expect(n.body).not.toContain(n.pilot); }
    const chiefCopy = plan.find((n) => n.recipientRole === 'chief_pilot' && n.channel === 'app' && n.kind === 'due')!;
    expect(chiefCopy.subject).toContain(`(${chiefCopy.pilot})`);
    expect(chiefCopy.body).toContain(`for ${chiefCopy.pilot}`);
    // ...nor about anything else their role does not let them open: only items record.view allows (their fleet's
    // pilots, their fleet's and general items), the same rule as the binder and the dashboard.
    const policy = makePolicy(db);
    const captains = new Map((db.prepare("SELECT id, name, fleet FROM users WHERE role = 'training_captain'").all() as any[])
      .map((u) => [u.id, { id: u.id, role: 'training_captain' as const, roles: ['training_captain' as const], fleets: [u.fleet], pilotId: null, name: u.name }]));
    db.prepare(`UPDATE reminder_rules SET recipients = '["pilot","training_captain"]'`).run();
    const tcNotices = planReminders(db, today).filter((n) => n.recipientRole === 'training_captain');
    expect(tcNotices.length).toBeGreaterThan(0);
    expect(tcNotices.filter((n) => !policy.can(captains.get(n.userId)!, 'record.view', { pilotId: n.pilotId, itemId: n.itemId }))).toEqual([]);
    expect(verifyAuditChain(db).ok).toBe(true);
  });

  it('rewords the old default messages that told pilots to upload office-filed checks', () => {
    const db = openMemoryDb(); seedDefaults(db);
    db.prepare("UPDATE reminder_rules SET message = '{item} for {pilot} expires on {date} ({days}). Book the renewal and upload the new record through PTR.' WHERE name = 'Coming due'").run();
    db.prepare("UPDATE reminder_rules SET message = 'My own words' WHERE name = 'Overdue'").run();
    seedDefaultReminders(db);
    const msg = (n: string) => (db.prepare('SELECT message FROM reminder_rules WHERE name = ?').get(n) as { message: string }).message;
    expect(msg('Coming due')).toContain('{todo}');
    expect(msg('Overdue')).toBe('My own words');
  });

  it('retries failed reminder emails, then reports the ones that never went', async () => {
    const db = openMemoryDb(); seedDefaults(db);
    const today = '2026-12-04';
    await seedDemo(db, key, { today });
    let down = true;
    const sent: string[] = [];
    const flaky = { enabled: true, async send(to: string) { if (down) throw new Error('535 Authentication unsuccessful'); sent.push(to); } };
    const first = await runReminders(db, flaky, today);
    expect(first.failed).toBeGreaterThan(0);
    expect(first.emailed).toBe(0);
    // Server still down for two more hourly retries, then back.
    for (let i = 0; i < 2; i++) expect((await retryFailedEmails(db, flaky)).sent).toBe(0);
    down = false;
    const back = await retryFailedEmails(db, flaky);
    expect(back.sent).toBe(first.failed);
    expect(undeliveredEmails(db).n).toBe(0);
    // A notice that used up its tries is not retried again and is reported to admins.
    db.prepare("UPDATE notifications SET status = 'failed', attempts = ?, error = 'mailbox full' WHERE id = (SELECT MIN(id) FROM notifications WHERE channel = 'email')").run(EMAIL_MAX_ATTEMPTS);
    expect((await retryFailedEmails(db, flaky)).retried).toBe(0);
    expect(undeliveredEmails(db)).toMatchObject({ n: 1, error: 'mailbox full' });
    expect(verifyAuditChain(db).ok).toBe(true);
  });

  it('finds uploads waiting in the approval queue for more than 3 days', async () => {
    const db = openMemoryDb(); seedDefaults(db);
    await seedDemo(db, key, { today: '2026-12-04' });
    const pending = (db.prepare("SELECT COUNT(*) AS n FROM records WHERE status = 'pending'").get() as { n: number }).n;
    expect(pending).toBeGreaterThan(0);
    db.prepare("UPDATE records SET created_at = ? WHERE status = 'pending'").run(new Date().toISOString());
    expect(staleApprovals(db).records).toBe(0);
    db.prepare("UPDATE records SET created_at = ? WHERE status = 'pending'").run(new Date(Date.now() - 5 * 86_400_000).toISOString());
    expect(staleApprovals(db).records).toBe(pending);
  });
});

describe('Microsoft sign-in', () => {
  it('accepts only a correctly signed token from the right tenant, for this app, with the right nonce', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' } as any;
    const http = await import('node:http');
    const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ keys: [jwk] })); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const e = makeEntra({ tenantId: 'tid1', clientId: 'app1', clientSecret: 's', authorityHost: base, redirectUri: 'https://binder.test/api/auth/entra/callback' }, key);
    const now = Math.floor(Date.now() / 1000);
    const sign = (claims: any, k = privateKey) => {
      const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
      const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
      return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), k).toString('base64url')}`;
    };
    const good = { iss: `${base}/tid1/v2.0`, tid: 'tid1', aud: 'app1', exp: now + 600, nbf: now - 10, nonce: 'n1', oid: 'oid-1', preferred_username: 'Pilot@X.ca', name: 'Pilot' };
    expect(await e.verifyIdToken(sign(good), 'n1')).toMatchObject({ oid: 'oid-1', email: 'pilot@x.ca' });
    // The optional email claim is never used to find the account: it can be set to someone else's address.
    expect(await e.verifyIdToken(sign({ ...good, email: 'chief@x.ca' }), 'n1')).toMatchObject({ email: 'pilot@x.ca' });
    expect(await e.verifyIdToken(sign({ ...good, preferred_username: undefined, email: 'chief@x.ca' }), 'n1')).toMatchObject({ email: '' });
    await expect(e.verifyIdToken(sign({ ...good, tid: 'other' }), 'n1')).rejects.toThrow(/another organisation/);
    await expect(e.verifyIdToken(sign({ ...good, aud: 'other-app' }), 'n1')).rejects.toThrow(/not meant for this app/);
    await expect(e.verifyIdToken(sign({ ...good, exp: now - 3600 }), 'n1')).rejects.toThrow(/expired/);
    await expect(e.verifyIdToken(sign(good), 'n2')).rejects.toThrow(/did not match/);
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    await expect(e.verifyIdToken(sign(good, other), 'n1')).rejects.toThrow(/signature/);
    // Links to an existing binder account by email; never creates one.
    const db = openMemoryDb();
    db.prepare("INSERT INTO users (email, name, role, status) VALUES ('pilot@x.ca', 'P', 'pilot', 'invited')").run();
    expect(linkUser(db, { oid: 'oid-1', tid: 'tid1', email: 'pilot@x.ca', name: 'P' })).toBe(1);
    expect(linkUser(db, { oid: 'oid-1', tid: 'tid1', email: 'changed@x.ca', name: 'P' })).toBe(1); // by object id from now on
    expect(() => linkUser(db, { oid: 'oid-2', tid: 'tid1', email: 'stranger@x.ca', name: 'S' })).toThrow(/do not have a binder account/);
    server.close();
  });
});
