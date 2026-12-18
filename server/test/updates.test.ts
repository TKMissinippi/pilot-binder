// Admin tools > Updates: the app shows what the updater on the server found and asks it to install; it never
// installs anything itself. The updater's side (deploy/windows/update.ps1) is tested on Windows in CI.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { isNewer } from '../src/lib/updates.js';
import { VERSION } from '../src/version.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let dir: string;
beforeEach(async () => { t = await testApp(); dir = path.join(t.cfg.dataDir, 'update'); });
afterEach(async () => { await t.close(); });

// What update.ps1 writes. PowerShell 5.1 puts a byte-order mark at the start.
const write = (name: string, v: unknown) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), '﻿' + JSON.stringify(v)); };
const next = '99.0.0';
const available = (latest: string | null = next) => write('available.json', {
  checkedAt: '2026-12-07T03:00:00Z', installed: VERSION, source: 'GitHub',
  latest: latest ? { version: latest, publishedAt: '2026-12-06T20:00:00Z', notes: '- Faster binder\n- Fixed a date' } : null,
});

describe('updates', () => {
  it('compares versions the way releases are named', () => {
    expect(isNewer('1.4.1', '1.4.0')).toBe(true);
    expect(isNewer('1.10.0', '1.9.9')).toBe(true);
    expect(isNewer('1.4.0', '1.4.0')).toBe(false);
    expect(isNewer('1.3.9', '1.4.0')).toBe(false);
    expect(isNewer('1.4.0', '1.4.0-test')).toBe(true);
    expect(isNewer('1.4.0-test', '1.4.0')).toBe(false);
    expect(isNewer('1.4.0-ci.3', '1.4.0-ci.2')).toBe(true);
  });

  it('says so when this server has no updater, and refuses to ask for an install', async () => {
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    const r = (await admin.get('/api/updates')).body;
    expect(r).toMatchObject({ installed: VERSION, present: false, newer: false, available: null });
    expect((await admin.post('/api/updates/install', { version: next, when: 'now' })).status).toBe(409);
    expect((await admin.get('/api/admin-tools/status')).body['/updates']).toEqual({ text: `Version ${VERSION}`, tone: null });
  });

  it('shows the newest version with what changed, and an admin asks for it now or tonight, or cancels', async () => {
    t.addUser('admin@x.ca', 'admin');
    t.addUser('chief@x.ca', 'chief_pilot');
    const admin = await t.login('admin@x.ca');
    const chief = await t.login('chief@x.ca');
    available();
    const r = (await admin.get('/api/updates')).body;
    expect(r).toMatchObject({ present: true, newer: true, request: null, available: { source: 'GitHub', latest: { version: next, notes: '- Faster binder\n- Fixed a date' } } });
    expect((await admin.get('/api/admin-tools/status')).body['/updates']).toEqual({ text: `${next} is ready to install`, tone: 'warn' });

    // Only an admin; only the version the updater found; only a real version string.
    expect((await chief.post('/api/updates/install', { version: next, when: 'now' })).status).toBe(403);
    expect((await admin.post('/api/updates/install', { version: '98.0.0', when: 'now' })).status).toBe(409);
    expect((await admin.post('/api/updates/install', { version: '..\\..\\evil', when: 'now' })).status).toBe(400);
    expect((await admin.post('/api/updates/install', { version: next, when: 'whenever' })).status).toBe(400);

    expect((await admin.post('/api/updates/install', { version: next, when: 'tonight' })).status).toBe(200);
    const req = JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'));
    expect(req).toMatchObject({ version: next, when: 'tonight', requestedBy: 'admin' });
    expect((await admin.get('/api/updates')).body.request).toMatchObject({ version: next, when: 'tonight' });
    expect((await admin.get('/api/admin-tools/status')).body['/updates']).toEqual({ text: `${next} tonight`, tone: 'warn' });

    expect((await admin.del('/api/updates/request')).status).toBe(200);
    expect(fs.existsSync(path.join(dir, 'request.json'))).toBe(false);

    // Once it is under way, it cannot be cancelled or asked for twice.
    expect((await admin.post('/api/updates/install', { version: next, when: 'now' })).status).toBe(200);
    write('status.json', { state: 'installing', version: next, from: VERSION, at: '2026-12-07T03:05:00Z' });
    expect((await admin.del('/api/updates/request')).status).toBe(409);
    expect((await admin.post('/api/updates/install', { version: next, when: 'now' })).status).toBe(409);

    const log = t.db.prepare("SELECT action, entity_id FROM audit_log WHERE action LIKE 'update.%' ORDER BY id").all();
    expect(log).toEqual([
      { action: 'update.requested', entity_id: next }, { action: 'update.cancelled', entity_id: next }, { action: 'update.requested', entity_id: next },
    ]);
  });

  it('shows why a version cannot be installed from the app when the updater will not install it (no pinned publisher)', async () => {
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    const why = 'Installing from the app is off on this server until IT pins the code-signing certificate.';
    write('available.json', { checkedAt: '2026-12-18T03:00:00Z', installed: VERSION, source: 'GitHub', latest: { version: next }, installBlocked: why });
    expect((await admin.get('/api/updates')).body).toMatchObject({ newer: true, available: { installBlocked: why } });
    const r = await admin.post('/api/updates/install', { version: next, when: 'now' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe(why);
    expect(fs.existsSync(path.join(dir, 'request.json'))).toBe(false);
  });

  it('puts the result in the audit log once, including a rollback', async () => {
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    available();
    write('status.json', { state: 'rolledback', version: next, from: VERSION, message: 'Version 99.0.0 did not start, so the previous version was put back.', at: '2026-12-07T03:10:00Z', finishedAt: '2026-12-07T03:10:00Z', requestedBy: 'admin' });
    expect((await admin.get('/api/updates')).body.status).toMatchObject({ state: 'rolledback' });
    await admin.get('/api/updates');
    expect((await admin.get('/api/admin-tools/status')).body['/updates']).toEqual({ text: 'Last update did not go in', tone: 'bad' });
    const rows = t.db.prepare("SELECT actor_label, action FROM audit_log WHERE action LIKE 'update.%'").all();
    expect(rows).toEqual([{ actor_label: 'The updater', action: 'update.rolledback' }]);

    write('status.json', { state: 'done', version: next, from: VERSION, at: '2026-12-07T04:10:00Z', finishedAt: '2026-12-07T04:10:00Z' });
    await admin.get('/api/updates');
    expect(t.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'update.installed'").get()).toEqual({ n: 1 });
  });

  it('asks the updater to check now', async () => {
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    available();
    expect((await admin.post('/api/updates/check', {})).status).toBe(200);
    expect((await admin.get('/api/updates')).body.checkAsked).toBe(true);
  });
});
