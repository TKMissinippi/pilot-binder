// The audit key must never live only in memory: every seal has to be checkable after a restart and in a backup.
// (On the beta, a reset wiped the stored key while the server kept sealing with its copy in memory. After the next
// restart, and in every backup made since, the tamper check failed at entry 1 and the backups failed with it.)
import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { testApp, PW } from './helpers/app.js';
import { openMemoryDb } from '../src/db/db.js';
import { prepareBeta, resetBeta } from '../src/demo/beta.js';
import { audit, useAuditKey, verifyAuditChain, lostSealRange, signOffLostSeals } from '../src/security/audit.js';
import { runBackup, backupHealth } from '../src/lib/backupRun.js';

let t: Awaited<ReturnType<typeof testApp>> | null = null;
afterEach(async () => { await t?.close(); t = null; });

const keyRow = (db: ReturnType<typeof openMemoryDb>) => db.prepare("SELECT value FROM settings WHERE key = 'audit.mac_key'").get() as { value: string } | undefined;
const actions = (db: ReturnType<typeof openMemoryDb>) => (db.prepare('SELECT action FROM audit_log ORDER BY id').all() as { action: string }[]).map((r) => r.action);

describe('the audit key', () => {
  it('a beta reset leaves a log that still checks after a restart and in a backup', async () => {
    t = await testApp({ beta: { accessCode: 'beta-code' } });
    await prepareBeta(t.ctx);
    audit(t.db, { actorLabel: 'someone', action: 'before.reset' });
    await resetBeta(t.ctx, 'test');
    expect(keyRow(t.db)).toBeTruthy();
    useAuditKey(t.db, t.ctx.cfg.masterKey); // what a restart does: the key in memory is gone
    expect(verifyAuditChain(t.db)).toMatchObject({ ok: true, sealsChecked: true });
    audit(t.db, { actorLabel: 'someone', action: 'after.restart' });
    expect(verifyAuditChain(t.db).ok).toBe(true);
    const r = await runBackup(t.db, { dataDir: t.ctx.cfg.dataDir, backupDir: t.ctx.cfg.backupDir, offsite: [], storage: { kind: 'local' } }, t.ctx.cfg.masterKey, 'nightly');
    expect(r.problems).toEqual([]);
  });

  it('writes the key back, and says so in the log, when its stored copy goes missing while the server runs', () => {
    const master = crypto.randomBytes(32);
    const db = useAuditKey(openMemoryDb(), master);
    audit(db, { actorLabel: 'a', action: 'one' });
    db.prepare("DELETE FROM settings WHERE key = 'audit.mac_key'").run();
    audit(db, { actorLabel: 'a', action: 'two' });
    expect(actions(db)).toEqual(['one', 'audit.key_restored', 'two']);
    useAuditKey(db, master);
    expect(verifyAuditChain(db)).toMatchObject({ ok: true, checked: 3 });
  });

  it('when the key is truly lost, records the new key and explains the failed check, without rewriting anything', () => {
    const master = crypto.randomBytes(32);
    const db = useAuditKey(openMemoryDb(), master);
    audit(db, { actorLabel: 'a', action: 'one' });
    db.prepare("DELETE FROM settings WHERE key = 'audit.mac_key'").run();
    useAuditKey(db, master); // a restart: no copy in memory either
    let v = verifyAuditChain(db);
    expect(v).toMatchObject({ ok: false, brokenAt: 1 });
    expect(v.reason).toMatch(/audit key is missing/);
    audit(db, { actorLabel: 'a', action: 'two' });
    expect(actions(db)).toEqual(['one', 'audit.key_replaced', 'two']);
    const replaced = db.prepare("SELECT detail FROM audit_log WHERE action = 'audit.key_replaced'").get() as { detail: string };
    expect(JSON.parse(replaced.detail)).toMatchObject({ firstNewEntry: 2 });
    v = verifyAuditChain(db);
    expect(v).toMatchObject({ ok: false, brokenAt: 1 });
    expect(v.reason).toMatch(/earlier audit key .* from 2 on/);
  });

  it('a backup that fails says why on the dashboard, not just which check', () => {
    const db = openMemoryDb();
    const at = new Date().toISOString();
    const rec = { at, ok: false, quick: false, checks: [{ name: 'audit log', ok: false, detail: "Broken at entry 1: The entry's seal is not valid." }] };
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('backup.lastFull', ?), ('backup.last', ?)").run(JSON.stringify(rec), JSON.stringify({ ...rec, quick: true }));
    const msgs = backupHealth(db, { offsite: [], beta: undefined }).problems.map((p) => p.message);
    expect(msgs.find((m) => m.startsWith('The last nightly'))).toMatch(/failed: audit log \(Broken at entry 1: The entry's seal is not valid\)\.$/);
    expect(msgs.find((m) => m.startsWith('The last hourly'))).toMatch(/failed: audit log \(Broken at entry 1/);
  });
});

describe('signing off a lost audit key', () => {
  // The beta's state: entries sealed with a key that is gone, then newer entries sealed with a new key.
  function lostKeyLog() {
    const master = crypto.randomBytes(32);
    const db = useAuditKey(openMemoryDb(), master);
    for (const a of ['one', 'two', 'three']) audit(db, { actorLabel: 'a', action: a });
    db.prepare("DELETE FROM settings WHERE key = 'audit.mac_key'").run();
    useAuditKey(db, master);
    audit(db, { actorLabel: 'a', action: 'four' }); // audit.key_replaced, then four
    return { db, master };
  }

  it('records the sign-off as a sealed entry; the check then passes, still checking every hash and newer seal', () => {
    const { db, master } = lostKeyLog();
    expect(lostSealRange(db)).toEqual({ upTo: 3, count: 3 });
    expect(signOffLostSeals(db, { actorId: 1, actorLabel: 'Admin' }, 'A reset deleted the stored key.')).toEqual({ upTo: 3, count: 3 });
    const v = verifyAuditChain(db);
    expect(v).toMatchObject({ ok: true, sealsLost: { upTo: 3, count: 3, signedOffAt: 6 } });
    expect(actions(db)).toEqual(['one', 'two', 'three', 'audit.key_replaced', 'four', 'audit.seals_lost']);
    // Signing off twice is refused.
    expect(signOffLostSeals(db, { actorId: 1, actorLabel: 'Admin' }, 'again, the same key')).toMatchObject({ why: /already signed off/ });
    // After a restart, and in a copy of the database (what a backup checks), it still holds.
    useAuditKey(db, master);
    expect(verifyAuditChain(db).ok).toBe(true);
    const copy = useAuditKey(openMemoryDb(), master);
    copy.exec('DROP TRIGGER IF EXISTS audit_no_update; DROP TRIGGER IF EXISTS audit_no_delete; DELETE FROM audit_log; DELETE FROM settings;');
    for (const r of db.prepare('SELECT * FROM audit_log ORDER BY id').all() as any[]) copy.prepare('INSERT INTO audit_log (id, at, actor_id, actor_label, action, entity, entity_id, detail, ip, prev_hash, hash, mac) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(r.id, r.at, r.actor_id, r.actor_label, r.action, r.entity, r.entity_id, r.detail, r.ip, r.prev_hash, r.hash, r.mac);
    const row = db.prepare("SELECT value FROM settings WHERE key = 'audit.mac_key'").get() as { value: string };
    copy.prepare("INSERT INTO settings (key, value) VALUES ('audit.mac_key', ?)").run(row.value);
    expect(verifyAuditChain(copy).ok).toBe(true);
    // Without the sign-off it would fail, as before.
    expect(verifyAuditChain(db, { ignoreSignOffs: true })).toMatchObject({ ok: false, brokenAt: 1 });
  });

  it('a sign-off covers only what it names: a seal broken after it still fails', () => {
    const { db } = lostKeyLog();
    signOffLostSeals(db, { actorId: 1, actorLabel: 'Admin' }, 'A reset deleted the stored key.');
    audit(db, { actorLabel: 'a', action: 'five' });
    db.exec('DROP TRIGGER audit_no_update');
    db.prepare("UPDATE audit_log SET mac = ? WHERE action = 'five'").run('0'.repeat(64));
    expect(verifyAuditChain(db)).toMatchObject({ ok: false, brokenAt: 7 });
  });

  it('is refused when the log was edited, not just the key lost', () => {
    const { db } = lostKeyLog();
    db.exec('DROP TRIGGER audit_no_update');
    db.prepare("UPDATE audit_log SET actor_label = 'someone else' WHERE id = 2").run();
    expect(lostSealRange(db)).toMatchObject({ why: /Entry 2 does not match its hash/ });
    expect(signOffLostSeals(db, { actorId: 1, actorLabel: 'Admin' }, 'trying to hide an edit')).toMatchObject({ why: /does not match its hash/ });
    expect(actions(db)).not.toContain('audit.seals_lost');
  });

  it('is refused for a rebuilt log, whose bad seals run to the end', () => {
    const master = crypto.randomBytes(32);
    const db = useAuditKey(openMemoryDb(), master);
    for (const a of ['one', 'two']) audit(db, { actorLabel: 'a', action: a });
    db.exec('DROP TRIGGER audit_no_update');
    db.prepare("UPDATE audit_log SET mac = ? WHERE id = 2").run('f'.repeat(64));
    expect(lostSealRange(db)).toMatchObject({ why: /after entries sealed with the current key/ });
    const all = useAuditKey(openMemoryDb(), master);
    for (const a of ['one', 'two']) audit(all, { actorLabel: 'a', action: a });
    all.exec('DROP TRIGGER audit_no_update');
    all.prepare('UPDATE audit_log SET mac = ?').run('f'.repeat(64));
    expect(lostSealRange(all)).toMatchObject({ why: /No entry is sealed with the current key/ });
  });

  it('a sign-off entry written without the master key does not count', () => {
    const { db } = lostKeyLog();
    // Someone with the database but not the master key appends a sign-off with a made-up seal, chained correctly.
    const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as { hash: string };
    const at = new Date().toISOString(); const detail = JSON.stringify({ upTo: 3 });
    const hash = crypto.createHash('sha256').update([last.hash, at, '', 'x', 'audit.seals_lost', 'audit_log', '', detail, ''].join('\u001f')).digest('hex');
    db.prepare('INSERT INTO audit_log (at, actor_id, actor_label, action, entity, entity_id, detail, ip, prev_hash, hash, mac) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(at, null, 'x', 'audit.seals_lost', 'audit_log', null, detail, null, last.hash, hash, 'a'.repeat(64));
    expect(verifyAuditChain(db)).toMatchObject({ ok: false, brokenAt: 1 });
  });

  it('the admin signs it off on the Audit log page, with their password', async () => {
    t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    t.addUser('chief@x.ca', 'chief_pilot');
    const admin = await t.login('admin@x.ca');
    const master = t.ctx.cfg.masterKey;
    t.db.prepare("DELETE FROM settings WHERE key = 'audit.mac_key'").run();
    useAuditKey(t.db, master);
    audit(t.db, { actorLabel: 'a', action: 'after' });
    const last = (t.db.prepare('SELECT MAX(id) n FROM audit_log').get() as { n: number }).n;
    let v = await admin.get('/api/audit/verify');
    expect(v.body).toMatchObject({ ok: false, brokenAt: 1, lostKey: { confirmWith: 'password' } });
    const upTo = v.body.lostKey.upTo;
    expect(upTo).toBeLessThan(last);
    const chief = await t.login('chief@x.ca');
    expect((await chief.get('/api/audit/verify')).body.lostKey).toBeUndefined();
    expect((await chief.post('/api/audit/seals-lost', { why: 'A reset deleted the key.', password: 'x' })).status).toBe(403);
    const wrong = await admin.post('/api/audit/seals-lost', { why: 'A reset deleted the key.', password: 'not it' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error).toMatch(/Nothing was signed off/);
    expect((await admin.post('/api/audit/seals-lost', { why: 'short', password: PW })).status).toBe(400);
    const ok = await admin.post('/api/audit/seals-lost', { why: 'A reset deleted the stored audit key.', password: PW });
    expect(ok.body).toMatchObject({ ok: true, upTo });
    v = await admin.get('/api/audit/verify');
    expect(v.body).toMatchObject({ ok: true, sealsLost: { upTo } });
    const entry = t.db.prepare("SELECT actor_label, detail FROM audit_log WHERE action = 'audit.seals_lost'").get() as { actor_label: string; detail: string };
    expect(JSON.parse(entry.detail)).toMatchObject({ upTo, why: 'A reset deleted the stored audit key.' });
    expect((await admin.post('/api/audit/seals-lost', { why: 'A reset deleted the stored audit key.', password: PW })).status).toBe(409);
  });
});

describe('audit entry details in plain words', () => {
  it('shows a failed backup check as words, not JSON', async () => {
    const { detailLines } = await import('../src/lib/auditText.js');
    expect(detailLines(JSON.stringify({ stamp: '20261208-015730', docs: 140, quick: true, checks: [{ name: 'audit log', ok: false, detail: "Broken at entry 1: The entry's seal is not valid." }] }))).toEqual([
      'Backup: 2026-12-08 01:57 UTC', 'Documents: 140', 'Quick check: yes', "Failed checks: audit log failed (Broken at entry 1: The entry's seal is not valid.)",
    ]);
    expect(detailLines(JSON.stringify({ upTo: 3, firstNewEntry: 4, pilotId: 7, after: { name: 'BE20', months: 12 } }))).toEqual([
      'Up to entry: 3', 'First entry with the new key: 4', 'Pilot id: 7', 'After: name BE20, months 12',
    ]);
    expect(detailLines(null)).toEqual([]);
    expect(detailLines('not json')).toEqual(['not json']);
    expect(detailLines('{}')).toEqual([]);
  });
});
