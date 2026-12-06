// A full restore (npm run restore) puts every account back to the backup. On the next start the server signs everyone
// out, cancels unused links, logs the restore, and lists for the admins what was undone (lib/afterRestore.ts).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { makeContext } from '../src/bootstrap.js';
import { buildApp } from '../src/app.js';
import { memoryMailer } from '../src/lib/mailer.js';
import { hashPassword } from '../src/security/auth.js';
import { updateSettings } from '../src/lib/settings.js';
import { createBackup, restoreBackup } from '../src/lib/backup.js';
import { auditIntegrity } from '../src/lib/auditCheck.js';
import { auditSentence } from '../src/lib/auditText.js';
import { PW, pdfBytes } from './helpers/app.js';

async function boot(dir: string, key: Buffer) {
  const cfg = loadConfig({ dataDir: dir, backupDir: path.join(dir, '..', 'backups'), masterKey: key, publicUrl: 'https://binder.test', storage: { kind: 'local' }, authModes: ['local'], entra: undefined });
  const mailer = memoryMailer();
  const ctx = makeContext(cfg, { mailer });
  updateSettings(ctx.db, { twoStepStaff: false });
  const app = await buildApp(ctx, { logger: false, webDir: path.join(dir, 'no-web') });
  const call = async (cookie: string | null, method: string, url: string, payload?: any, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method: method as any, url, headers: { 'x-pb-request': '1', ...(cookie ? { cookie } : {}), ...headers }, payload });
    return { status: r.statusCode, body: r.headers['content-type']?.toString().includes('json') ? r.json() : r.body };
  };
  const login = async (email: string, password = PW) => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/signin', headers: { 'x-pb-request': '1' }, payload: { email, password } });
    if (r.statusCode !== 200) return null;
    const c = r.cookies.find((x) => x.name.endsWith('pb_session'))!;
    return `${c.name}=${c.value}`;
  };
  const upload = (cookie: string, url: string, file: Buffer, fields: Record<string, string>) => {
    const b = `----pb${crypto.randomBytes(8).toString('hex')}`;
    const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="x.pdf"\r\nContent-Type: application/octet-stream\r\n\r\n`), file, Buffer.from(`\r\n--${b}--\r\n`));
    return call(cookie, 'POST', url, Buffer.concat(parts), { 'content-type': `multipart/form-data; boundary=${b}` });
  };
  const redeem = (token: string, password: string) => app.inject({ method: 'POST', url: '/api/auth/redeem', headers: { 'x-pb-request': '1' }, payload: { token, password } }).then((r) => r.statusCode);
  return { cfg, ctx, db: ctx.db, app, mailer, call, login, upload, redeem, close: async () => { await app.close(); ctx.db.close(); } };
}

describe('after a full restore', () => {
  it('signs everyone out, cancels unused links, logs the restore and lists what was undone', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-restore-'));
    const data = path.join(root, 'data');
    const key = crypto.randomBytes(32);
    let s = await boot(data, key);
    const hash = await hashPassword(PW);
    const addUser = (email: string, role: string) => Number(s.db.prepare("INSERT INTO users (email, name, role, status, password_hash) VALUES (?,?,?, 'active', ?)").run(email, email.split('@')[0], role, hash).lastInsertRowid);
    const section = (s.db.prepare("SELECT id FROM sections WHERE num = '15'").get() as any).id;
    const ppc = Number(s.db.prepare("INSERT INTO training_items (name, section_id, rule, months) VALUES ('PPC', ?, 'recurrent', 12)").run(section).lastInsertRowid);
    const addPilot = (name: string) => {
      const uid = addUser(`${name.toLowerCase()}@x.ca`, 'pilot');
      const pid = Number(s.db.prepare('INSERT INTO pilots (user_id, name, folder) VALUES (?,?,?)').run(uid, name, name).lastInsertRowid);
      s.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', '2026-01-01')").run(pid, ppc);
      return { uid, pid, email: `${name.toLowerCase()}@x.ca` };
    };
    addUser('admin@x.ca', 'admin');
    const ben = addPilot('Ben'), cal = addPilot('Cal'), dee = addPilot('Dee');
    const admin = (await s.login('admin@x.ca'))!;
    const calPhone = (await s.login(cal.email))!;
    await s.call(admin, 'POST', `/api/users/${dee.uid}/reset-password`, {});
    const resetToken = s.mailer.sent.at(-1)!.text.match(/#([\w-]{20,})/)![1];

    const b = await createBackup(s.db, { dataDir: data, backupDir: s.cfg.backupDir, key, storage: 'local', keepDays: 35 });

    // After the backup: an approval, an offboarding, a password reset used, an invite sent.
    const benSess = (await s.login(ben.email))!;
    const sub = await s.upload(benSess, '/api/my/submit', pdfBytes(), { itemId: String(ppc), completedOn: '2026-11-01' });
    expect((await s.call(admin, 'POST', `/api/records/${sub.body.recordId}/decide`, { approve: true })).body.status).toBe('approved');
    expect((await s.call(admin, 'POST', `/api/pilots/${cal.pid}/offboard`, { reason: 'Left' })).status).toBe(200);
    expect(await s.redeem(resetToken, 'dee new pass phrase 1')).toBe(200);
    await s.call(admin, 'PATCH', '/api/settings', { pilotsCanSeeDocs: false });

    await s.close();
    restoreBackup({ backupDir: s.cfg.backupDir, dataDir: data, key, stamp: b.stamp });
    s = await boot(data, key);

    // Everyone is signed out, even sessions from before the backup, and the session Cal lost by being offboarded.
    expect((await s.call(admin, 'GET', '/api/me')).status).toBe(401);
    expect((await s.call(calPhone, 'GET', '/api/me')).status).toBe(401);
    // The reset link Dee already used does not work a second time.
    expect(await s.redeem(resetToken, 'someone else pass 22')).toBe(401);
    expect((s.db.prepare('SELECT COUNT(*) n FROM users WHERE reset_token_hash IS NOT NULL OR invite_token_hash IS NOT NULL').get() as any).n).toBe(0);

    // The restore is in the audit log, and the tamper check still passes.
    const entry = s.db.prepare("SELECT * FROM audit_log WHERE action = 'system.restored'").get() as any;
    expect(entry).toBeTruthy();
    expect(JSON.parse(entry.detail)).toMatchObject({ stamp: b.stamp, linksCancelled: 1, afterBackup: { security: expect.any(Number), records: expect.any(Number) } });
    expect(auditSentence(s.db, entry)).toMatch(/restored the whole system from the backup of \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(everyone signed out, 1 unused link cancelled, \d+ later entries undone/);
    expect(auditIntegrity(s.db, { backupDir: s.cfg.backupDir, dataDir: data, key }).ok).toBe(true);

    // The dashboard lists what was undone for the admins.
    const admin2 = (await s.login('admin@x.ca'))!;
    const dash = (await s.call(admin2, 'GET', '/api/dashboard')).body;
    expect(dash.restore.stamp).toBe(b.stamp);
    const texts = (k: string) => dash.restore.afterBackup[k].map((i: any) => i.text).join('\n');
    expect(texts('security')).toMatch(/offboarded Cal/);
    expect(texts('security')).toMatch(/set a new password/);
    expect(texts('records')).toMatch(/approved PPC for Ben/);
    expect(texts('settings')).toMatch(/changed the settings/);
    // Pilots do not see it.
    const benAgain = (await s.login(ben.email))!;
    expect((await s.call(benAgain, 'GET', '/api/dashboard')).body.restore).toBeUndefined();
    expect((await s.call(benAgain, 'POST', '/api/restore-report/dismiss')).status).toBe(403);

    // Marked done: gone from the dashboard, and logged.
    expect((await s.call(admin2, 'POST', '/api/restore-report/dismiss')).status).toBe(200);
    expect((await s.call(admin2, 'GET', '/api/dashboard')).body.restore).toBeNull();
    expect((s.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'restore.report_done'").get() as any).n).toBe(1);

    // Runs once: a later restart signs nobody out.
    await s.close();
    s = await boot(data, key);
    expect((await s.call(admin2, 'GET', '/api/me')).status).toBe(200);
    expect((s.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'system.restored'").get() as any).n).toBe(1);
    await s.close();
    fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);
});
