// Foundations hardening (CHANGELOG, "Hardened foundations"): the audit log's seals and backup check, the database's own
// guard on decided records and stored documents, and two processes writing at once.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { openDb, openMemoryDb } from '../src/db/db.js';
import { seedDefaults } from '../src/bootstrap.js';
import { audit, verifyAuditChain, useAuditKey, auditHead } from '../src/security/audit.js';
import { auditIntegrity } from '../src/lib/auditCheck.js';
import { createBackup, listSnapshots, restoreBackup } from '../src/lib/backup.js';
import { createRecord, decideRecord } from '../src/lib/records.js';
import { sha256 } from '../src/security/crypto.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pb-hard-'));
const GENESIS = '0'.repeat(64);

/** What someone who can edit the database file, but has no master key, can do: rebuild every hash after a change. */
function rebuildChain(db: Database.Database, from = 1) {
  db.exec('DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete;');
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id').all() as any[];
  let prev = GENESIS;
  for (const r of rows) {
    if (r.id >= from) {
      const hash = sha256([prev, r.at, r.actor_id ?? '', r.actor_label, r.action, r.entity ?? '', r.entity_id ?? '', r.detail ?? '', r.ip ?? ''].join('\u001f'));
      db.prepare('UPDATE audit_log SET prev_hash = ?, hash = ? WHERE id = ?').run(prev, hash, r.id);
      prev = hash;
    } else prev = r.hash;
  }
}

describe('audit log seals', () => {
  it('seals every new entry and finds a rebuilt chain', () => {
    const key = crypto.randomBytes(32);
    const db = useAuditKey(openMemoryDb(), key);
    for (let i = 0; i < 5; i++) audit(db, { actorLabel: 'admin', action: 'record.approved', entityId: i, detail: { expiresOn: '2027-01-31' } });
    const ok = verifyAuditChain(db);
    expect(ok).toMatchObject({ ok: true, checked: 5, sealsChecked: true, unsealed: 0 });
    // The audit key is kept encrypted, never in the clear.
    const stored = (db.prepare("SELECT value FROM settings WHERE key = 'audit.mac_key'").get() as { value: string }).value;
    expect(JSON.parse(stored).enc).toBeTruthy();

    // Change an expiry date in entry 3 and rebuild every hash after it: the plain chain passes, the seals do not.
    db.exec('DROP TRIGGER audit_no_update;');
    db.prepare("UPDATE audit_log SET detail = ? WHERE id = 3").run(JSON.stringify({ expiresOn: '2029-01-31' }));
    db.exec("CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'x'); END;");
    rebuildChain(db, 3);
    const r = verifyAuditChain(db);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(3);
    expect(r.reason).toMatch(/seal/);
  });

  it('refuses an unsealed entry after sealed ones, and a wrong master key', () => {
    const key = crypto.randomBytes(32);
    const db = useAuditKey(openMemoryDb(), key);
    audit(db, { actorLabel: 'a', action: 'x' });
    audit(db, { actorLabel: 'a', action: 'y' });
    // Someone strips the seal from the newest entry.
    db.exec('DROP TRIGGER audit_no_update;');
    db.prepare('UPDATE audit_log SET mac = NULL WHERE id = 2').run();
    expect(verifyAuditChain(db)).toMatchObject({ ok: false, brokenAt: 2 });
    db.prepare('UPDATE audit_log SET mac = NULL').run();
    // All stripped: alone it reads like a log from before seals... (the backup check below catches it).
    expect(verifyAuditChain(db)).toMatchObject({ ok: true, unsealed: 2 });

    const db2 = useAuditKey(openMemoryDb(), key);
    audit(db2, { actorLabel: 'a', action: 'x' });
    useAuditKey(db2, crypto.randomBytes(32));
    expect(verifyAuditChain(db2)).toMatchObject({ ok: false, reason: expect.stringMatching(/master key/) });
  });

  it('keeps old entries without seals valid, and seals what comes after', () => {
    const db = openMemoryDb();
    audit(db, { actorLabel: 'a', action: 'before the upgrade' }); // no key: as written by the old version
    useAuditKey(db, crypto.randomBytes(32));
    audit(db, { actorLabel: 'a', action: 'after' });
    expect(verifyAuditChain(db)).toMatchObject({ ok: true, checked: 2, unsealed: 1 });
  });
});

describe('audit log compared with the last backup', () => {
  async function setup() {
    const dir = tmp(); const data = path.join(dir, 'data'); const backups = path.join(dir, 'backups');
    const key = crypto.randomBytes(32);
    const db = useAuditKey(openDb(data), key); seedDefaults(db);
    for (let i = 0; i < 4; i++) audit(db, { actorLabel: 'admin', action: 'record.approved', entityId: i });
    const b = await createBackup(db, { dataDir: data, backupDir: backups, key, storage: 'local', keepDays: 35 });
    const places = { backupDir: backups, dataDir: data, key };
    return { dir, data, backups, key, db, places, stamp: b.stamp };
  }

  it('passes when the log still holds what the backup recorded', async () => {
    const s = await setup();
    audit(s.db, { actorLabel: 'admin', action: 'later' });
    const r = auditIntegrity(s.db, s.places);
    expect(r.ok).toBe(true);
    expect(r.backup).toMatchObject({ ok: true, stamp: s.stamp, entry: 4 });
    s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true });
  });

  it('catches the newest entries cut off the end', async () => {
    const s = await setup();
    s.db.exec('DROP TRIGGER audit_no_delete;');
    s.db.prepare('DELETE FROM audit_log WHERE id >= 3').run();
    expect(verifyAuditChain(s.db).ok).toBe(true); // the chain alone cannot see it
    const r = auditIntegrity(s.db, s.places);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/removed/);
    s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true });
  });

  it('catches every seal stripped and the chain rebuilt', async () => {
    const s = await setup();
    rebuildChain(s.db, 2);
    s.db.prepare('UPDATE audit_log SET mac = NULL').run();
    expect(verifyAuditChain(s.db).ok).toBe(true);
    const r = auditIntegrity(s.db, s.places);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/rewritten/);
    s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true });
  });

  it('after a restore, compares with the restored backup, not later ones of the replaced data', async () => {
    const s = await setup();
    for (let i = 0; i < 3; i++) audit(s.db, { actorLabel: 'admin', action: 'more' });
    await new Promise((r) => setTimeout(r, 1100)); // a new stamp
    await createBackup(s.db, { dataDir: s.data, backupDir: s.backups, key: s.key, storage: 'local', keepDays: 35 });
    s.db.close();
    restoreBackup({ backupDir: s.backups, dataDir: s.data, key: s.key, stamp: s.stamp });
    const db2 = useAuditKey(openDb(s.data), s.key);
    const r = auditIntegrity(db2, s.places);
    expect(r.ok, r.reason).toBe(true);
    expect(r.backup?.stamp).toBe(s.stamp);
    expect(listSnapshots(s.backups)).toHaveLength(2);
    db2.close(); fs.rmSync(s.dir, { recursive: true, force: true });
  });

  it('a backup records the newest entry with its seal', async () => {
    const s = await setup();
    const m = JSON.parse(fs.readFileSync(path.join(s.backups, 'snapshots', s.stamp, 'manifest.json'), 'utf8'));
    expect(m.auditHead).toEqual(auditHead(s.db));
    expect(m.auditHead.mac).toMatch(/^[0-9a-f]{64}$/);
    s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true });
  });
});

describe('the database guards decided records and stored documents', () => {
  function setup() {
    const db = openMemoryDb(); seedDefaults(db);
    const key = crypto.randomBytes(32);
    db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (1, 'a@x', 'A', 'admin', 'active'), (2, 'b@x', 'B', 'chief_pilot', 'active')").run();
    db.prepare("INSERT INTO pilots (id, name, folder) VALUES (1, 'P', 'P')").run();
    const section = (db.prepare("SELECT id FROM sections LIMIT 1").get() as { id: number }).id;
    const item = Number(db.prepare("INSERT INTO training_items (name, section_id, rule, months) VALUES ('PPC', ?, 'recurrent', 12)").run(section).lastInsertRowid);
    db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (1, ?, 'active', '2026-01-01')").run(item);
    return { db, key, item };
  }

  it('lets a pending record change, then refuses any edit once decided', () => {
    const { db, key, item } = setup();
    const r = createRecord(db, key, { pilotId: 1, itemId: item, completedOn: '2026-03-01' }, 1);
    db.prepare("UPDATE records SET completed_on = '2026-03-02' WHERE id = ?").run(r.id); // pending: the approver may fix the date
    decideRecord(db, r.id, 2, true);
    expect(() => db.prepare("UPDATE records SET expires_on = '2030-01-31' WHERE id = ?").run(r.id)).toThrow(/never changed/);
    expect(() => db.prepare("UPDATE records SET status = 'pending' WHERE id = ?").run(r.id)).toThrow(/never changed/);
    expect(() => db.prepare("UPDATE records SET decided_by = 1 WHERE id = ?").run(r.id)).toThrow(/never changed/);
    expect(() => db.prepare('DELETE FROM records WHERE id = ?').run(r.id)).toThrow(/never deleted/);
    // What the app does to a decided record: a newer one supersedes it, and evidence can be attached where there was none.
    const r2 = createRecord(db, key, { pilotId: 1, itemId: item, completedOn: '2026-09-01' }, 1);
    decideRecord(db, r2.id, 2, true);
    expect((db.prepare('SELECT status FROM records WHERE id = ?').get(r.id) as any).status).toBe('superseded');
    expect(() => db.prepare("UPDATE records SET status = 'approved' WHERE id = ?").run(r.id)).toThrow(/never changed/);
  });

  it('refuses changing or deleting a stored document', () => {
    const { db } = setup();
    const id = Number(db.prepare("INSERT INTO documents (pilot_id, filename, mime, size, sha256, store, state, uploaded_by, created_at) VALUES (1, 'a.pdf', 'application/pdf', 10, 'abc', 'local', 'staged', 1, '2026-01-01')").run().lastInsertRowid);
    db.prepare("UPDATE documents SET state = 'stored', storage_ref = 'x' WHERE id = ?").run(id); // storage bookkeeping is fine
    expect(() => db.prepare("UPDATE documents SET sha256 = 'def' WHERE id = ?").run(id)).toThrow(/never changed/);
    expect(() => db.prepare('DELETE FROM documents WHERE id = ?').run(id)).toThrow(/never deleted/);
  });
});

describe('two processes writing at once', () => {
  it('waits for the other writer instead of failing, and keeps one chain', () => {
    const dir = tmp();
    const key = crypto.randomBytes(32);
    const a = useAuditKey(openDb(dir), key);
    const b = useAuditKey(openDb(dir), key); // a second connection, as a command-line tool would open
    audit(a, { actorLabel: 'service', action: 'one' });
    expect(b.pragma('busy_timeout', { simple: true })).toBe(5000);
    // b holds the write lock for a moment; a's entry waits for it, then chains onto b's.
    b.exec('BEGIN IMMEDIATE');
    b.prepare("INSERT INTO settings (key, value) VALUES ('t', '1')").run();
    const started = Date.now();
    a.pragma('busy_timeout = 300');
    expect(() => audit(a, { actorLabel: 'service', action: 'blocked' })).toThrow(/locked|busy/i);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    audit(b, { actorLabel: 'tool', action: 'two' });
    b.exec('COMMIT');
    audit(a, { actorLabel: 'service', action: 'three' });
    const r = verifyAuditChain(a);
    expect(r).toMatchObject({ ok: true, checked: 3 });
    a.close(); b.close(); fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('a change and its audit entry are saved together', () => {
  it('saves neither when the audit entry cannot be written', async () => {
    const { testApp } = await import('./helpers/app.js');
    const t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    const before = (await admin.get('/api/settings')).body.idleMinutes;
    t.db.exec("CREATE TEMP TRIGGER audit_fails BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    const r = await admin.patch('/api/settings', { idleMinutes: before + 5 });
    expect(r.status).toBe(500);
    t.db.exec('DROP TRIGGER audit_fails');
    expect((await admin.get('/api/settings')).body.idleMinutes).toBe(before); // not saved without its entry
    expect(t.db.inTransaction).toBe(false);
    const ok = await admin.patch('/api/settings', { idleMinutes: before + 5 });
    expect(ok.status).toBe(200);
    expect((await admin.get('/api/settings')).body.idleMinutes).toBe(before + 5);
    expect(verifyAuditChain(t.db).ok).toBe(true);
    await t.close();
  });

  it('still saves what a refused request counted (a wrong password)', async () => {
    const { testApp } = await import('./helpers/app.js');
    const t = await testApp();
    t.addUser('p@x.ca', 'pilot');
    const res = await t.app.inject({ method: 'POST', url: '/api/auth/signin', headers: { 'x-pb-request': '1' }, payload: { email: 'p@x.ca', password: 'wrong password here' } });
    expect(res.statusCode).toBe(401);
    expect((t.db.prepare("SELECT failed_attempts n FROM users WHERE email = 'p@x.ca'").get() as { n: number }).n).toBe(1);
    expect((t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'auth.signin_failed'").get() as { n: number }).n).toBe(1);
    await t.close();
  });
});

describe('edits record the old value as well as the new', () => {
  it('a training item, a tag, a reminder and an account', async () => {
    const { testApp } = await import('./helpers/app.js');
    const { auditSentence } = await import('../src/lib/auditText.js');
    const t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    const id = t.addItem('PPC', { months: 12 });
    const item = (await admin.get('/api/training')).body.find((i: any) => i.id === id);
    const put = await admin.put(`/api/training/${id}`, { name: item.name, sectionId: item.section_id, rule: 'recurrent', months: 6, anyTags: item.anyTags, allTags: item.allTags, alternates: [] });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const last = (action: string) => t.db.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 1').get(action) as any;
    const e = last('training.updated');
    expect(JSON.parse(e.detail).changes).toEqual(expect.arrayContaining([{ field: 'months', from: 12, to: 6 }]));
    expect(auditSentence(t.db, e)).toMatch(/months from 12 to 6/);

    const tagId = t.tagId('BE20');
    expect((await admin.patch(`/api/tags/${tagId}`, { color: '#112233' })).status).toBe(200);
    expect(JSON.parse(last('tag.updated').detail).changes).toEqual([expect.objectContaining({ field: 'color', to: '#112233' })]);

    const rem = (await admin.get('/api/reminders')).body[0];
    const body = { name: rem.name, scopeType: rem.scopeType ?? rem.scope_type, scopeValue: rem.scopeValue ?? rem.scope_value ?? null, daysBefore: rem.daysBefore ?? (typeof rem.days_before === 'string' ? JSON.parse(rem.days_before) : rem.days_before), overdueEveryDays: rem.overdueEveryDays ?? rem.overdue_every_days ?? null, recipients: typeof rem.recipients === 'string' ? JSON.parse(rem.recipients) : rem.recipients, channels: typeof rem.channels === 'string' ? JSON.parse(rem.channels) : rem.channels, message: 'New wording', active: true };
    expect((await admin.put(`/api/reminders/${rem.id}`, body)).status).toBe(200);
    expect(JSON.parse(last('reminder.updated').detail).changes).toEqual([expect.objectContaining({ field: 'message', to: 'New wording' })]);

    const uid = t.addUser('sam@x.ca', 'chief_pilot');
    expect((await admin.patch(`/api/users/${uid}`, { name: 'Sam Okafor' })).status).toBe(200);
    expect(JSON.parse(last('user.updated').detail).changes).toEqual([{ field: 'name', from: 'sam', to: 'Sam Okafor' }]);
    await t.close();
  });
});
