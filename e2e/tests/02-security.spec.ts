// Permissions enforced on the server for every role, request forgery checks, headers, upload screening,
// pilots not seeing documents, and the tamper-evident audit log.
import Database from 'better-sqlite3';
import path from 'node:path';
import { test, expect, ADMIN, AUDITOR, BASE, CHIEF, TC, anon, pilotEmail, pilotId, serverEnv, signIn, tinyPdf, tinyPng, today } from '../lib';

test.describe('requests', () => {
  test('nothing in the API answers without a session', async () => {
    const a = await anon();
    for (const u of ['/pilots', '/dashboard', '/settings', '/users', '/audit', '/my/binder', '/approvals', '/documents/1', '/pilots/1/audit-pack.pdf'])
      expect((await a.call('GET', u)).status, u).toBe(401);
  });

  test('changes need the app header and a same-site origin (request forgery)', async () => {
    const admin = await signIn(ADMIN);
    const noHeader = await admin.ctx.fetch('/api/settings', { method: 'PATCH', data: { idleMinutes: 31 }, headers: { 'x-pb-request': '' }, failOnStatusCode: false });
    expect(noHeader.status()).toBe(403);
    const foreign = await admin.ctx.fetch('/api/settings', { method: 'PATCH', data: { idleMinutes: 31 }, headers: { origin: 'https://evil.example' }, failOnStatusCode: false });
    expect(foreign.status()).toBe(403);
    expect((await admin.get('/settings')).idleMinutes).toBe(30);
  });

  test('pages carry strict security headers', async ({ request }) => {
    const r = await request.get(`${BASE}/`);
    const h = r.headers();
    // This test server uses a self-signed certificate: no HSTS until a real one is in (server/src/app.ts).
    expect(h['strict-transport-security']).toBeUndefined();
    expect(h['content-security-policy']).toMatch(/default-src 'self'/);
    expect(h['content-security-policy']).toMatch(/frame-ancestors 'self'|frame-ancestors 'none'/);
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['referrer-policy']).toBeTruthy();
    expect(h['x-powered-by']).toBeUndefined();
  });
});

test.describe('roles', () => {
  test('a pilot sees only their own binder, and nothing admin', async () => {
    const pilot = await signIn(pilotEmail(1));
    const admin = await signIn(ADMIN);
    const me = await pilot.get('/me');
    const other = await pilotId(admin, 'Sam Okafor');
    expect(me.role).toBe('pilot');
    for (const [m, u, b] of [['GET', '/pilots'], ['GET', `/pilots/${other}`], ['GET', '/settings'], ['GET', '/users'], ['GET', '/audit'],
      ['GET', '/dashboard'], ['GET', `/pilots/${other}/audit-pack.pdf`], ['PATCH', '/settings', { autoSync: false }], ['POST', '/tags', { name: 'x', kind: 'independent' }],
      ['POST', `/pilots/${other}/offboard`, { reason: 'x' }]] as [string, string, unknown?][]) {
      const r = await pilot.call(m, u, b);
      expect(r.status, `${m} ${u}`).toBe(403);
    }
    const mine = await pilot.get('/my/binder');
    expect(mine.items.length).toBeGreaterThan(5);
  });

  test('a pilot sees expiry dates of office-filed records but not the documents, and their own personal documents only with currency only off', async () => {
    const admin = await signIn(ADMIN);
    const pilot = await signIn(pilotEmail(2));
    const me = await pilot.get('/me');
    // Put a document on file for this pilot, entered and approved by staff.
    const binder = await admin.get(`/pilots/${me.pilotId}`);
    const item = binder.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'recurrent' && i.assignment === 'active' && !i.personal && i.by === 'office');
    const up = await admin.upload(`/pilots/${me.pilotId}/documents`, { itemId: String(item.itemId) }, { name: 'cert.pdf', mimeType: 'application/pdf', buffer: tinyPdf() });
    expect(up.status).toBe(200);
    const rec = await admin.post('/records', { pilotId: me.pilotId, itemId: item.itemId, completedOn: today(-2), documentId: up.body.id });
    const chief = await signIn(CHIEF);
    await chief.post(`/records/${rec.id}/decide`, { approve: true });

    const view = await pilot.get('/my/binder');
    const row = view.items.find((i: any) => i.itemId === item.itemId);
    expect(row.expiresOn).toBeTruthy();
    expect(row.documentId ?? null).toBeNull();
    expect((await pilot.call('GET', `/documents/${up.body.id}`)).status).toBe(403);
    const subs = await pilot.call('GET', '/my/submissions');
    if (subs.status === 200) expect(JSON.stringify(subs.body)).not.toMatch(/document_?id"\s*:\s*\d/i);

    // The old "pilots can open documents" setting does not open an office-filed record either.
    await admin.patch('/settings', { pilotsCanSeeDocs: true });
    try {
      expect((await pilot.call('GET', `/documents/${up.body.id}`)).status).toBe(403);
    } finally {
      await admin.patch('/settings', { pilotsCanSeeDocs: false });
    }
    // Their own personal documents (here a medical the office filed for them): closed while pilots see only how
    // current they are (the default), open with that turned off.
    const med = binder.sections.flatMap((s: any) => s.items).find((i: any) => i.rule === 'medical' && i.assignment === 'active');
    if (med) {
      const mup = await admin.upload(`/pilots/${me.pilotId}/documents`, { itemId: String(med.itemId) }, { name: 'medical.pdf', mimeType: 'application/pdf', buffer: tinyPdf('Medical') });
      const mrec = await admin.post('/records', { pilotId: me.pilotId, itemId: med.itemId, completedOn: today(-3), documentId: mup.body.id });
      await chief.post(`/records/${mrec.id}/decide`, { approve: true });
      expect((await pilot.call('GET', `/documents/${mup.body.id}`)).status).toBe(403);
      expect((await pilot.get('/my/binder')).items.find((i: any) => i.itemId === med.itemId).documentId).toBeNull();
      await admin.patch('/settings', { pilotsCurrencyOnly: false });
      try {
        expect((await pilot.call('GET', `/documents/${mup.body.id}`)).status).toBe(200);
        expect((await pilot.get('/my/binder')).items.find((i: any) => i.itemId === med.itemId).documentId).toBe(mup.body.id);
      } finally {
        await admin.patch('/settings', { pilotsCurrencyOnly: true });
      }
    }
  });

  test('a training captain sees only their fleet, and never medicals', async () => {
    const tc = await signIn(TC);
    const admin = await signIn(ADMIN);
    const list = await tc.get<any[]>('/pilots');
    const everyone = await admin.get<any[]>('/pilots');
    expect(list.length).toBeGreaterThan(0);
    expect(list.length).toBeLessThan(everyone.length);
    for (const p of list) expect(p.effectiveTags.some((t: string) => t.startsWith('BE20'))).toBe(true);
    const outside = everyone.find((p) => !p.effectiveTags.some((t: string) => t.startsWith('BE20')));
    expect((await tc.call('GET', `/pilots/${outside.id}`)).status).toBe(403);
    const b = await tc.get(`/pilots/${list[0].id}`);
    const items = b.sections.flatMap((s: any) => s.items);
    expect(items.some((i: any) => i.rule === 'medical')).toBe(false);
    expect((await tc.call('GET', '/settings')).status).toBe(403);
    expect((await tc.call('GET', `/pilots/${list[0].id}/profile`)).status).toBe(403);
  });

  test('an auditor reads binders and exports audit packs, and changes nothing', async () => {
    const aud = await signIn(AUDITOR);
    const admin = await signIn(ADMIN);
    const id = await pilotId(admin, 'Avery Tremblay');
    expect((await aud.call('GET', `/pilots/${id}`)).status).toBe(200);
    const pack = await aud.call('GET', `/pilots/${id}/audit-pack.pdf`);
    expect(pack.status).toBe(200);
    expect((pack.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    const item = (await aud.get(`/pilots/${id}`)).sections[0].items[0];
    for (const [m, u, b] of [['POST', '/records', { pilotId: id, itemId: item.itemId, completedOn: today() }], ['GET', `/pilots/${id}/profile`], ['GET', '/settings'],
      ['POST', `/pilots/${id}/offboard`, { reason: 'x' }], ['PUT', `/pilots/${id}/tags`, { tagIds: [] }], ['GET', '/audit']] as [string, string, unknown?][]) {
      expect((await aud.call(m, u, b)).status, `${m} ${u}`).toBe(403);
    }
  });

  test('a chief pilot approves but cannot change settings, users or tags', async () => {
    const chief = await signIn(CHIEF);
    for (const [m, u, b] of [['PATCH', '/settings', { autoSync: false }], ['GET', '/users'], ['POST', '/tags', { name: 'x', kind: 'independent' }], ['POST', '/training', { name: 'x' }], ['GET', '/audit']] as [string, string, unknown?][])
      expect((await chief.call(m, u, b)).status, `${m} ${u}`).toBe(403);
    expect((await chief.call('GET', '/approvals')).status).toBe(200);
  });
});

test.describe('uploads', () => {
  test('only PDFs and photos are accepted; infected files and PDFs with scripts are refused', async () => {
    const admin = await signIn(ADMIN);
    const id = await pilotId(admin, 'Avery Tremblay');
    const item = (await admin.get(`/pilots/${id}`)).sections[0].items[0];
    const send = (name: string, mimeType: string, buffer: Buffer) => admin.upload(`/pilots/${id}/documents`, { itemId: String(item.itemId) }, { name, mimeType, buffer });
    expect((await send('ok.pdf', 'application/pdf', tinyPdf())).status).toBe(200);
    expect((await send('ok.png', 'image/png', tinyPng())).status).toBe(200);
    expect((await send('run.exe', 'application/octet-stream', Buffer.from('MZ\x90\x00 not a document'))).status).toBe(400);
    const html = await send('page.pdf', 'application/pdf', Buffer.from('<html><script>alert(1)</script></html>'));
    expect(html.status).toBe(400);
    const eicar = Buffer.concat([tinyPdf(), Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*')]);
    const infected = await send('eicar.pdf', 'application/pdf', eicar);
    expect(infected.status).toBe(400);
    expect(infected.body.error).toMatch(/virus/i);
    const js = Buffer.from(tinyPdf().toString('latin1').replace('/Type/Catalog', '/Type/Catalog/OpenAction<</S/JavaScript/JS(app.alert(1))>>'), 'latin1');
    const scripted = await send('script.pdf', 'application/pdf', js);
    expect(scripted.status).toBe(400);
    expect(scripted.body.error).toMatch(/print it to PDF/i);
  });

  test('documents are served so they cannot run script in the app', async () => {
    const admin = await signIn(ADMIN);
    const id = await pilotId(admin, 'Avery Tremblay');
    const item = (await admin.get(`/pilots/${id}`)).sections[0].items[0];
    const up = await admin.upload(`/pilots/${id}/documents`, { itemId: String(item.itemId) }, { name: 'p.png', mimeType: 'image/png', buffer: tinyPng() });
    const r = await admin.ctx.get(`/api/documents/${up.body.id}`);
    expect(r.status()).toBe(200);
    expect(r.headers()['content-security-policy']).toMatch(/default-src 'none'.*sandbox/);
    expect(r.headers()['x-content-type-options']).toBe('nosniff');
  });
});

test.describe('audit log', () => {
  test('the chain checks out, changes are blocked, and a forced edit is detected', async () => {
    const admin = await signIn(ADMIN);
    expect((await admin.get('/audit/verify')).ok).toBe(true);
    const db = new Database(path.join(serverEnv().PB_DATA_DIR, 'binder.db'));
    try {
      expect(() => db.prepare("UPDATE audit_log SET detail = 'x' WHERE id = 1").run()).toThrow(/append-only/);
      expect(() => db.prepare('DELETE FROM audit_log WHERE id = 1').run()).toThrow(/append-only/);
      // Someone with the database file removes the guard and edits a row: the check finds it.
      const row = db.prepare('SELECT id, detail FROM audit_log ORDER BY id LIMIT 1 OFFSET 3').get() as { id: number; detail: string | null };
      db.exec('DROP TRIGGER audit_no_update');
      db.prepare('UPDATE audit_log SET detail = ? WHERE id = ?').run('{"tampered":true}', row.id);
      const broken = await admin.get('/audit/verify');
      expect(broken).toMatchObject({ ok: false, brokenAt: row.id });
      db.prepare('UPDATE audit_log SET detail = ? WHERE id = ?').run(row.detail, row.id);
    } finally {
      db.exec("CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;");
      db.close();
    }
    expect((await admin.get('/audit/verify')).ok).toBe(true);
  });

  test('sign-ins, setting changes and document views are recorded', async () => {
    const admin = await signIn(ADMIN);
    await admin.patch('/settings', { renewalWindowDays: 91 });
    await admin.patch('/settings', { renewalWindowDays: 90 });
    const log = await admin.get<any[]>('/audit?limit=100');
    const actions = new Set(log.map((e) => e.action));
    for (const a of ['auth.signin', 'settings.updated', 'document.viewed', 'record.approved']) expect(actions, a).toContain(a);
  });
});
