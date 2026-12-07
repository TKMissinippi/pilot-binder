// The audit key must never live only in memory: every seal has to be checkable after a restart and in a backup.
// (On the beta, a reset wiped the stored key while the server kept sealing with its copy in memory. After the next
// restart, and in every backup made since, the tamper check failed at entry 1 and the backups failed with it.)
import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { testApp } from './helpers/app.js';
import { openMemoryDb } from '../src/db/db.js';
import { prepareBeta, resetBeta } from '../src/demo/beta.js';
import { audit, useAuditKey, verifyAuditChain } from '../src/security/audit.js';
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
