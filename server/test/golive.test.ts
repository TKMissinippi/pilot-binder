// The go-live checklist: live checks, things recorded by the person who did them, and the master key copies
// checked by two different people.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp({ signDoor: { port: 9444, url: 'https://sign.binder.test' } }); });
afterEach(async () => { await t.close(); });

const item = (body: any, id: string) => body.items.find((i: any) => i.id === id);

describe('go-live checklist', () => {
  it('shows what is missing, in plain words, and turning two-step sign-in on ticks it', async () => {
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    const r = (await admin.get('/api/go-live')).body;
    expect(r.items.map((i: any) => i.id)).toEqual(['two-step', 'offsite', 'virus-scan', 'key-copies', 'drill', 'pentest', 'signing-address',
      'stage-sharepoint', 'stage-microsoft', 'stage-guest', 'stage-signing', 'stage-email', 'stage-camera', 'stage-push', 'stage-installer']);
    expect(item(r, 'two-step')).toMatchObject({ status: 'todo', detail: 'Off' });
    expect(item(r, 'offsite')).toMatchObject({ status: 'todo', who: 'it' });
    expect(item(r, 'offsite').askIt).toMatch(/PTR setup/);
    expect(item(r, 'virus-scan').status).toBe('todo');
    expect(item(r, 'signing-address')).toMatchObject({ status: 'done' });
    expect(r.summary).toMatchObject({ done: 1, total: 15, readyForRealRecords: false });
    expect((await admin.get('/api/admin-tools/status')).body['/go-live']).toEqual({ text: '1 of 15 done', tone: 'warn' });

    expect((await admin.patch('/api/settings', { twoStepStaff: true })).status).toBe(200);
    expect(item((await admin.get('/api/go-live')).body, 'two-step').status).toBe('done');
  });

  it('does not ask for a public signing address: without one, emailed links are off and not counted', async () => {
    await t.close();
    t = await testApp();
    t.addUser('admin@x.ca', 'admin');
    const r = (await (await t.login('admin@x.ca')).get('/api/go-live')).body;
    expect(item(r, 'signing-address')).toMatchObject({ status: 'na', detail: expect.stringMatching(/^Off: .*in person.*on paper or a PDF/) });
    expect(item(r, 'signing-address').askIt).toBeUndefined();
    expect(item(r, 'stage-signing')).toMatchObject({ status: 'na' });
    expect(r.summary.total).toBe(13);
  });

  it('records a restore drill, the outside security test and the staging tests, and can undo them', async () => {
    t.addUser('admin@x.ca', 'admin');
    const admin = await t.login('admin@x.ca');
    expect((await admin.post('/api/go-live/drill', { date: '2999-01-01' })).status).toBe(400);
    expect((await admin.post('/api/go-live/not-a-thing', {})).status).toBe(400);
    expect((await admin.post('/api/go-live/drill', { date: '2026-11-20', hours: 5.5, note: 'Snapshot 20261119-020000, all good' })).status).toBe(200);
    const drill = item((await admin.get('/api/go-live')).body, 'drill');
    expect(drill.status).toBe('done');
    expect(drill.detail).toMatch(/^Done Nov 20, 2026 by admin, in 5.5 hours: Snapshot/);

    expect((await admin.post('/api/go-live/pentest', { date: '2026-11-25' })).body.error).toMatch(/Name the company/);
    expect((await admin.post('/api/go-live/pentest', { date: '2026-11-25', company: 'Acme Security', fixed: false })).status).toBe(200);
    expect(item((await admin.get('/api/go-live')).body, 'pentest').status).toBe('due');
    expect((await admin.post('/api/go-live/pentest', { date: '2026-11-30', company: 'Acme Security', fixed: true })).status).toBe(200);
    expect(item((await admin.get('/api/go-live')).body, 'pentest').status).toBe('done');

    expect((await admin.post('/api/go-live/stage-camera', { note: 'iPhone 15 and Pixel 8' })).status).toBe(200);
    expect(item((await admin.get('/api/go-live')).body, 'stage-camera')).toMatchObject({ status: 'done' });
    expect((await admin.del('/api/go-live/stage-camera')).status).toBe(200);
    expect(item((await admin.get('/api/go-live')).body, 'stage-camera')).toMatchObject({ status: 'todo', record: null });
    const log = t.db.prepare("SELECT action, entity_id FROM audit_log WHERE action LIKE 'golive.%' ORDER BY id").all();
    expect(log).toContainEqual({ action: 'golive.recorded', entity_id: 'drill' });
    expect(log).toContainEqual({ action: 'golive.cleared', entity_id: 'stage-camera' });
  });

  it('the scope document for the testers names the addresses in scope', async () => {
    t.addUser('admin@x.ca', 'admin');
    const r = await (await t.login('admin@x.ca')).get('/api/go-live/pentest-scope');
    expect(r.status).toBe(200);
    const text = r.body.toString();
    expect(text).toContain('https://binder.test');
    expect(text).toContain('https://sign.binder.test');
    expect(text).not.toContain('{{');
  });

  it('master key copies need a second, different person', async () => {
    t.addUser('admin@x.ca', 'admin'); t.addUser('chief@x.ca', 'chief_pilot'); t.addUser('tc@x.ca', 'training_captain', 'BE20');
    const admin = await t.login('admin@x.ca'), chief = await t.login('chief@x.ca'), tc = await t.login('tc@x.ca');
    expect((await tc.get('/api/go-live')).status).toBe(403);
    expect((await chief.get('/api/go-live')).body.canRecord).toBe(false);
    expect((await chief.post('/api/go-live/drill', {})).status).toBe(403);
    expect((await chief.post('/api/key-copies/second')).body.error).toMatch(/Nobody has confirmed/);

    expect((await admin.post('/api/key-copies', { where: 'Vault entry; sealed envelope in the safe', people: 'DFO, IT manager' })).status).toBe(200);
    expect(item((await admin.get('/api/go-live')).body, 'key-copies')).toMatchObject({ status: 'todo', detail: expect.stringMatching(/A second person still has to check them/) });
    expect((await admin.get('/api/dashboard')).body.keyCopies).toMatch(/A second person .* still has to check them/);
    expect((await admin.get('/api/go-live')).body.key.canBeSecond).toBe(false);
    expect((await admin.post('/api/key-copies/second')).body.error).toMatch(/someone else/);

    expect((await chief.get('/api/go-live')).body.key.canBeSecond).toBe(true);
    expect((await chief.post('/api/key-copies/second')).status).toBe(200);
    expect(item((await admin.get('/api/go-live')).body, 'key-copies')).toMatchObject({ status: 'done', detail: expect.stringMatching(/checked them on/) });
    expect((await admin.get('/api/dashboard')).body.keyCopies).toBeNull();
    expect((await chief.post('/api/key-copies/second')).status).toBe(400);

    // Confirming again (a new place, a new key) needs a new second check.
    expect((await admin.post('/api/key-copies', { where: 'New vault entry', people: 'DFO, IT manager' })).status).toBe(200);
    expect(item((await admin.get('/api/go-live')).body, 'key-copies').status).toBe('todo');
  });
});
