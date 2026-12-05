// Disaster drill: the server and its backup disk are lost. On a new machine, with only the master key and the
// off-site copy, pull the newest snapshot, restore it, start the app, sign in, and open a document uploaded
// before the loss: it must be byte-for-byte the same.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { request } from '@playwright/test';
import { test, expect, ADMIN, PW, STATE, serverEnv, signIn, freshIp, tinyPdf, BASE } from '../lib';

const dist = path.resolve(STATE, '..', '..', 'server', 'dist');
const run = (script: string, args: string[], env: Record<string, string>) =>
  execFileSync(process.execPath, [path.join(dist, 'scripts', script), ...args], { env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('server lost: restore from the off-site copy alone onto a new server', async () => {
  test.setTimeout(240_000);
  const env = serverEnv();
  const admin = await signIn(ADMIN);
  const someone = (await admin.get<any[]>('/pilots'))[0];
  const firstItem = (await admin.get(`/pilots/${someone.id}`)).sections[0].items[0];
  const pdf = tinyPdf(`Disaster drill ${Date.now()}`);
  const up = await admin.upload(`/pilots/${someone.id}/documents`, { itemId: String(firstItem.itemId) }, { name: 'drill.pdf', mimeType: 'application/pdf', buffer: pdf });
  expect(up.status).toBe(200);
  const docId = up.body.id as number;
  const pilots = (await admin.get<any[]>('/pilots')).length;

  // Take a backup now: it is checked, then copied off-site and checked there.
  const out = run('backup.js', [], env);
  expect(out).toMatch(/Off-site, .*: GOOD/);
  expect(out).not.toMatch(/FAIL/);

  // Monitoring outside the server sees healthy backups (and nothing about the data).
  const anon = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
  const h = await anon.get('/healthz/backup');
  const hb = await h.json();
  expect(h.status(), JSON.stringify(hb)).toBe(200);
  expect(hb).toMatchObject({ ok: true, offsite: 'ok', problems: [] });
  expect(Object.keys(hb).sort()).toEqual(['lastBackup', 'lastFullCheck', 'offsite', 'ok', 'problems']);
  await anon.dispose();

  // The new machine: nothing but the master key and access to the off-site copy.
  const site = path.join(STATE, 'disaster');
  fs.rmSync(site, { recursive: true, force: true });
  const port = Number(new URL(BASE).port) + 1;
  const base2 = `https://127.0.0.1:${port}`;
  const env2: Record<string, string> = {
    ...env,
    PB_DATA_DIR: path.join(site, 'data'), PB_BACKUP_DIR: path.join(site, 'backups'),
    PB_OFFSITE_DIR: env.PB_OFFSITE_DIR, PB_PORT: String(port), PB_PUBLIC_URL: base2,
  };
  const pulledDir = path.join(site, 'pulled');
  const pulled = run('offsite.js', ['--pull', pulledDir], env2);
  expect(pulled).toMatch(/downloaded and checked/);
  expect(pulled).not.toMatch(/FAIL/);
  const stamp = pulled.match(/Snapshot (\d{8}-\d{6}) downloaded/)![1];
  const restored = run('restore.js', ['--from', pulledDir, '--stamp', stamp, '--yes'], env2);
  expect(restored).toMatch(/Restored/);
  expect(restored).toMatch(/server's settings at backup time/);

  // Start the app on the restored data. Its own off-site copy goes to a fresh place, not over the drill's source.
  fs.mkdirSync(path.join(site, 'offsite2'), { recursive: true });
  const child = spawn(process.execPath, [path.join(dist, 'index.js')], { env: { ...process.env, ...env2, PB_OFFSITE_DIR: path.join(site, 'offsite2') }, stdio: 'ignore' });
  try {
    const probe = await request.newContext({ baseURL: base2, ignoreHTTPSErrors: true });
    await expect.poll(async () => (await probe.get('/healthz').catch(() => null))?.status() ?? 0, { timeout: 60_000 }).toBe(200);
    await probe.dispose();
    const a2 = await signIn(ADMIN, PW, freshIp(), base2);
    expect((await a2.get<any[]>('/pilots')).length).toBe(pilots);
    const r = await a2.ctx.get(`/api/documents/${docId}?original=1`);
    expect(r.status()).toBe(200);
    expect(Buffer.from(await r.body()).equals(pdf)).toBe(true);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
  }
});
