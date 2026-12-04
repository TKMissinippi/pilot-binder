// Backups: make one with the command the nightly job uses, verify it with a trial restore, then restore it
// into an empty folder and check the data and documents came back.
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, ADMIN, STATE, serverEnv, signIn, tinyPdf } from '../lib';

const dist = path.resolve(STATE, '..', '..', 'server', 'dist', 'scripts');
const run = (script: string, args: string[], env: Record<string, string>) =>
  execFileSync(process.execPath, [path.join(dist, script), ...args], { env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('backup, verify, restore into a fresh folder', async () => {
  test.setTimeout(120_000);
  const env = serverEnv();
  // Make sure there is at least one document to carry through the backup.
  const pre = await signIn(ADMIN);
  const someone = (await pre.get<any[]>('/pilots'))[0];
  const firstItem = (await pre.get(`/pilots/${someone.id}`)).sections[0].items[0];
  expect((await pre.upload(`/pilots/${someone.id}/documents`, { itemId: String(firstItem.itemId) }, { name: 'b.pdf', mimeType: 'application/pdf', buffer: tinyPdf('Backup me') })).status).toBe(200);
  const out = run('backup.js', [], env);
  expect(out).toMatch(/verified|GOOD|OK|ok/i);
  const verify = run('verify-backup.js', [], env);
  expect(verify).toMatch(/GOOD/);
  expect(verify).not.toMatch(/FAIL/);

  // The dashboard shows the backup as done.
  const admin = await signIn(ADMIN);
  const d = await admin.get('/dashboard');
  expect(d.lastBackup).toMatchObject({ ok: true });

  // Restore into an empty folder (the live server keeps running on its own copy).
  const stamp = run('restore.js', ['--list'], env).trim().split('\n').at(-1)!.trim();
  const target = path.join(STATE, 'restore-test');
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const restored = run('restore.js', ['--stamp', stamp, '--yes'], { ...env, PB_DATA_DIR: target });
  expect(restored).toMatch(/Restored/);
  const live = new Database(path.join(env.PB_DATA_DIR, 'binder.db'), { readonly: true });
  const copy = new Database(path.join(target, 'binder.db'), { readonly: true });
  try {
    for (const t of ['pilots', 'users', 'training_items', 'documents'])
      expect((copy.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as any).n, t).toBeGreaterThan(0);
    const livePilots = (live.prepare('SELECT COUNT(*) n FROM pilots').get() as any).n;
    expect((copy.prepare('SELECT COUNT(*) n FROM pilots').get() as any).n).toBeLessThanOrEqual(livePilots);
    // Personal details stay encrypted in the copy.
    const enc = copy.prepare("SELECT profile_enc FROM pilots WHERE profile_enc IS NOT NULL LIMIT 1").get() as any;
    if (enc) expect(String(enc.profile_enc)).not.toMatch(/Winnipeg|Thompson|204-555/);
  } finally { live.close(); copy.close(); }
  // A tampered backup is refused.
  const victim = path.join(env.PB_BACKUP_DIR, 'snapshots', stamp, 'binder.db.pbe');
  const orig = fs.readFileSync(victim);
  const bad = Buffer.from(orig); bad[Math.floor(bad.length / 2)] ^= 0xff;
  fs.writeFileSync(victim, bad);
  try {
    let failed = false;
    try { run('verify-backup.js', ['--stamp', stamp], env); } catch { failed = true; }
    expect(failed).toBe(true);
  } finally { fs.writeFileSync(victim, orig); }
});
