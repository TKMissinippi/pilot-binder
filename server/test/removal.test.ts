// Removing a person: archive, or permanently delete with the admin's password (lib/removal.ts).
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp, pdfBytes, PW } from './helpers/app.js';
import { verifyAuditChain } from '../src/security/audit.js';
import { reconcile } from '../src/lib/reconcile.js';
import { readingNotices, sync } from '../src/lib/reading.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

const yearsAgo = (n: number) => { const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() - n); return d.toISOString(); };

async function pilotWithApprovedRecord(approver = 'admin@x.ca') {
  const item = t.addItem('BE20 PPC', { section: '17', any: ['BE20 Captain'] });
  const p = t.addPilot('Pat One', ['BE20 Captain']);
  t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, item);
  const pilot = await t.login(p.email);
  const sub = await pilot.upload('/api/my/submit', pdfBytes(), 'Pat One PPC.pdf', { itemId: String(item), completedOn: '2026-11-20' });
  expect(sub.status).toBe(200);
  await t.ctx.docs.flushPending();
  const who = await t.login(approver);
  expect((await who.post(`/api/records/${sub.body.recordId}/decide`, { approve: true })).body.status).toBe('approved');
  const docId = (t.db.prepare('SELECT document_id FROM records WHERE id = ?').get(sub.body.recordId) as { document_id: number }).document_id;
  return { ...p, item, recordId: sub.body.recordId as number, docId };
}

describe('permanent delete', () => {
  it('deletes at once someone with nothing on file, only with the admin password', async () => {
    t.addUser('admin@x.ca', 'admin');
    const id = Number(t.db.prepare("INSERT INTO users (email, name, role, status) VALUES ('typo@x.ca', 'Wrong Invite', 'chief_pilot', 'invited')").run().lastInsertRowid);
    const admin = await t.login('admin@x.ca');

    const check = await admin.get(`/api/users/${id}/removal`);
    expect(check.body).toMatchObject({ mode: 'delete', confirmWith: 'password', onFile: { records: 0, documents: 0, other: 0 } });

    const wrong = await admin.post(`/api/users/${id}/delete`, { password: 'not it' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error).toMatch(/Nothing was deleted/);
    expect(t.db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)).toBeTruthy();
    expect((await admin.post(`/api/users/${id}/delete`, {})).status).toBe(403);

    const ok = await admin.post(`/api/users/${id}/delete`, { password: PW });
    expect(ok.body).toMatchObject({ ok: true, mode: 'delete' });
    expect(t.db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)).toBeUndefined();
    const entry = t.db.prepare("SELECT * FROM audit_log WHERE action = 'person.deleted'").get() as { detail: string };
    expect(JSON.parse(entry.detail)).toMatchObject({ name: 'Wrong Invite', how: 'nothing on file' });
    expect(t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'person.delete_not_confirmed'").get()).toEqual({ n: 2 });
    expect(verifyAuditChain(t.db).ok).toBe(true);
    // The audit log reads in words, the name kept.
    const log = await admin.get('/api/audit?limit=5');
    if (log.status === 200) expect(JSON.stringify(log.body)).toContain('permanently deleted the account of Wrong Invite');
  });

  it('deletes a pilot whose binder holds nothing yet, with their account and working lists', async () => {
    t.addUser('admin@x.ca', 'admin');
    const item = t.addItem('Medical', { section: '07' });
    const p = t.addPilot('New Hire', ['BE20 Captain']);
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, item);
    await t.login(p.email); // a session to clear
    const admin = await t.login('admin@x.ca');
    expect((await admin.get(`/api/pilots/${p.pid}/removal`)).body.mode).toBe('delete');
    expect((await admin.post(`/api/pilots/${p.pid}/delete`, { password: PW })).body.mode).toBe('delete');
    expect(t.db.prepare('SELECT 1 FROM pilots WHERE id = ?').get(p.pid)).toBeUndefined();
    expect(t.db.prepare('SELECT 1 FROM users WHERE id = ?').get(p.uid)).toBeUndefined();
    expect(t.db.prepare('SELECT COUNT(*) n FROM assignments WHERE pilot_id = ?').get(p.pid)).toEqual({ n: 0 });
  });

  /** A published memo for everyone, asked of whoever is there. */
  function publishMemo() {
    const at = new Date().toISOString();
    t.db.prepare("INSERT INTO reading_files (sha256, data_enc, size, pages, filename, created_at) VALUES ('f1', 'x', 1, 2, 'memo.pdf', ?)").run(at);
    const doc = Number(t.db.prepare("INSERT INTO reading_docs (title, audience, status, category, created_at, updated_at) VALUES ('Winter ops', '{\"kind\":\"everyone\"}', 'published', 'Memo', ?, ?)").run(at, at).lastInsertRowid);
    const rev = Number(t.db.prepare("INSERT INTO reading_revisions (doc_id, rev, file_sha256, pages, published_at, created_at) VALUES (?, 'Rev 1', 'f1', 2, ?, ?)").run(doc, at, at).lastInsertRowid);
    readingNotices(t.db, { newly: sync(t.db) });
    return { doc, rev };
  }
  const asked = (uid: number) => (t.db.prepare('SELECT COUNT(*) n FROM reading_assignments WHERE user_id = ?').get(uid) as { n: number }).n;

  it('deletes someone onboarded by mistake who was only sent a memo, and leaves everyone else\'s', async () => {
    const adminId = t.addUser('admin@x.ca', 'admin');
    const p = t.addPilot('Wrong Hire', ['BE20 Captain']);
    publishMemo();
    expect([asked(p.uid), asked(adminId)]).toEqual([1, 1]);
    const admin = await t.login('admin@x.ca');
    const c = (await admin.get(`/api/pilots/${p.pid}/removal`)).body;
    expect(c).toMatchObject({ mode: 'delete', onFile: { records: 0, documents: 0, reading: 0, other: 0 } });
    expect(c.why).toContain('The memo or manual waiting for them, never opened, goes with it.');
    expect((await admin.post(`/api/pilots/${p.pid}/delete`, { password: PW })).body).toMatchObject({ ok: true, mode: 'delete' });
    expect(t.db.prepare('SELECT 1 FROM users WHERE id = ?').get(p.uid)).toBeUndefined();
    expect([asked(p.uid), asked(adminId)]).toEqual([0, 1]);
    expect(t.db.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps someone who opened or signed a memo', async () => {
    t.addUser('admin@x.ca', 'admin');
    const opened = t.addPilot('Opened It', ['BE20 Captain']);
    const signed = t.addPilot('Signed It', ['BE20 Captain']);
    const { rev } = publishMemo();
    const o = await t.login(opened.email);
    expect((await o.post(`/api/reading/rev/${rev}/view`, { page: 1, seconds: 0 })).status).toBe(200);
    t.db.prepare("UPDATE reading_assignments SET signed_at = 'x', statement = 'x' WHERE user_id = ?").run(signed.uid);
    const admin = await t.login('admin@x.ca');
    for (const p of [opened, signed]) {
      const c = (await admin.get(`/api/pilots/${p.pid}/removal`)).body;
      expect(c).toMatchObject({ mode: 'wait', onFile: { reading: 1, other: 0 } });
      expect(c.why).toContain('They have 1 memo or manual they opened or signed on file');
      expect((await admin.post(`/api/pilots/${p.pid}/delete`, { password: PW })).status).toBe(409);
      expect(asked(p.uid)).toBe(1);
    }
  });

  it('keeps someone with a training record, even when their memo is unopened', async () => {
    t.addUser('admin@x.ca', 'admin');
    const p = await pilotWithApprovedRecord();
    publishMemo();
    const admin = await t.login('admin@x.ca');
    expect((await admin.get(`/api/pilots/${p.pid}/removal`)).body).toMatchObject({ mode: 'wait', onFile: { records: 1, documents: 1, reading: 0 } });
    expect((await admin.post(`/api/pilots/${p.pid}/delete`, { password: PW })).status).toBe(409);
    expect(asked(p.uid)).toBe(1);
  });

  it('keeps anyone with records until they have been archived for the keeping period, then erases them', async () => {
    t.addUser('admin@x.ca', 'admin');
    const p = await pilotWithApprovedRecord();
    t.db.prepare('UPDATE pilots SET profile_enc = ? WHERE id = ?').run('secret', p.pid);
    const admin = await t.login('admin@x.ca');

    // Not archived: wait, with no date yet.
    let c = (await admin.get(`/api/users/${p.uid}/removal`)).body;
    expect(c).toMatchObject({ mode: 'wait', availableOn: null, onFile: { records: 1, documents: 1 } });
    expect(c.why).toMatch(/Archive them first/);
    expect((await admin.post(`/api/users/${p.uid}/delete`, { password: PW })).status).toBe(409);

    // Archived with a back-dated offboarding date: the three years still count from today.
    expect((await admin.post(`/api/pilots/${p.pid}/offboard`, { reason: 'Left', date: '2020-01-01' })).status).toBe(200);
    c = (await admin.get(`/api/pilots/${p.pid}/removal`)).body;
    expect(c.mode).toBe('wait');
    expect(c.availableOn.slice(0, 4)).toBe(String(new Date().getUTCFullYear() + 3));

    // Three years on.
    t.db.prepare('UPDATE pilots SET archived_at = ?, offboarded_at = ? WHERE id = ?').run(yearsAgo(3), yearsAgo(3).slice(0, 10), p.pid);
    c = (await admin.get(`/api/pilots/${p.pid}/removal`)).body;
    expect(c.mode).toBe('erase');
    const file = (t.db.prepare('SELECT storage_ref FROM documents WHERE id = ?').get(p.docId) as { storage_ref: string }).storage_ref;
    expect(fs.existsSync(path.join(t.dir, 'files', file))).toBe(true);

    const r = await admin.post(`/api/pilots/${p.pid}/delete`, { password: PW });
    expect(r.body).toMatchObject({ ok: true, mode: 'erase', filesRemoved: 1, filesLeft: 0 });

    // The person is gone; the record stays, under a stand-in name.
    const pilot = t.db.prepare('SELECT * FROM pilots WHERE id = ?').get(p.pid) as any;
    expect(pilot).toMatchObject({ name: `Former pilot ${p.pid}`, profile_enc: null, folder: `Deleted_${p.pid}` });
    const user = t.db.prepare('SELECT * FROM users WHERE id = ?').get(p.uid) as any;
    expect(user).toMatchObject({ email: `deleted-${p.uid}@deleted.invalid`, name: `Former pilot ${p.pid}`, password_hash: null, status: 'disabled' });
    expect(t.db.prepare('SELECT status FROM records WHERE id = ?').get(p.recordId)).toEqual({ status: 'approved' });
    expect(fs.existsSync(path.join(t.dir, 'files', file))).toBe(false);
    expect(fs.existsSync(path.join(t.dir, 'files', '_Offboarded', 'Pat_One'))).toBe(false);
    expect((await admin.get(`/api/documents/${p.docId}`)).status).toBe(410);
    const signin = await t.app.inject({ method: 'POST', url: '/api/auth/signin', headers: { 'x-pb-request': '1' }, payload: { email: p.email, password: PW } });
    expect(signin.statusCode).toBe(401);

    // Storage check: nothing reported missing.
    await reconcile(t.db, t.ctx.docs, t.ctx.key);
    expect(t.db.prepare("SELECT COUNT(*) n FROM storage_issues WHERE resolved_at IS NULL").get()).toEqual({ n: 0 });
    expect(verifyAuditChain(t.db).ok).toBe(true);
    expect((await admin.get(`/api/pilots/${p.pid}/removal`)).body.mode).toBe('refused');
  });

  it('keeps the name of staff who approved other people\'s records', async () => {
    t.addUser('admin@x.ca', 'admin');
    const capt = t.addUser('capt@x.ca', 'admin');
    await pilotWithApprovedRecord('capt@x.ca');
    const admin = await t.login('admin@x.ca');
    expect((await admin.patch(`/api/users/${capt}`, { status: 'disabled' })).status).toBe(200);
    expect((await admin.get(`/api/users/${capt}/removal`)).body).toMatchObject({ mode: 'wait', keepsName: true });
    t.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(yearsAgo(4), capt);
    expect((await admin.post(`/api/users/${capt}/delete`, { password: PW })).body.mode).toBe('erase');
    expect(t.db.prepare('SELECT name, email, password_hash FROM users WHERE id = ?').get(capt)).toEqual({ name: 'capt', email: `deleted-${capt}@deleted.invalid`, password_hash: null });
  });

  it('is for admins only, never for themselves or the last admin', async () => {
    const me = t.addUser('admin@x.ca', 'admin');
    const chief = t.addUser('chief@x.ca', 'chief_pilot');
    const other = t.addUser('other@x.ca', 'pilot');
    const c = await t.login('chief@x.ca');
    expect((await c.get(`/api/users/${other}/removal`)).status).toBe(403);
    expect((await c.post(`/api/users/${other}/delete`, { password: PW })).status).toBe(403);
    const admin = await t.login('admin@x.ca');
    expect((await admin.get(`/api/users/${me}/removal`)).body).toMatchObject({ mode: 'refused', why: 'You cannot delete your own account.' });
    expect((await admin.post(`/api/users/${me}/delete`, { password: PW })).status).toBe(409);
    expect((await admin.get(`/api/users/${chief}/removal`)).body.mode).toBe('delete');
  });

  it('starts the keeping period when the account is turned off, and stops it when turned back on', async () => {
    t.addUser('admin@x.ca', 'admin');
    const id = t.addUser('staff@x.ca', 'chief_pilot');
    const admin = await t.login('admin@x.ca');
    await admin.patch(`/api/users/${id}`, { status: 'disabled' });
    expect((t.db.prepare('SELECT disabled_at FROM users WHERE id = ?').get(id) as any).disabled_at).toBeTruthy();
    await admin.patch(`/api/users/${id}`, { status: 'active' });
    expect(t.db.prepare('SELECT disabled_at FROM users WHERE id = ?').get(id)).toEqual({ disabled_at: null });
  });
});
