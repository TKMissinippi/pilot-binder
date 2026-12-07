// Security review checks: upload screening, one-time codes, proxy addresses, redirects, headers, alerts.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { testApp, pdfBytes, PW } from './helpers/app.js';
import { totpAt } from '../src/security/totp.js';
import { pdfActiveContent } from '../src/lib/scan.js';
import { safeReturnTo } from '../src/security/entra.js';
import { parseTrustProxy, masterKeyFromText } from '../src/config.js';
import { redactUrl, ownLoopbackOrigin, servesTemporaryCertificate } from '../src/app.js';
import { selfSignedCertificate } from '../src/setup/x509.js';
import { collectSecurityAlerts } from '../src/lib/securityAlerts.js';
import { audit } from '../src/security/audit.js';
import { updateSettings } from '../src/lib/settings.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T | null = null;
afterEach(async () => { await t?.close(); t = null; });

const assign = (t: T, pid: number, item: number) => t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(pid, item);
const pdfWith = (body: string) => Buffer.from(`%PDF-1.7\n1 0 obj\n${body}\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');

describe('PDF active content', () => {
  it('passes ordinary PDFs, including the ones this app makes', async () => {
    const doc = await PDFDocument.create();
    doc.addPage().drawText('Medical certificate');
    expect(pdfActiveContent(Buffer.from(await doc.save()))).toEqual([]);
    expect(pdfActiveContent(pdfWith('<< /Type /Catalog /Pages 2 0 R >>'))).toEqual([]);
  });
  it('does not refuse a scan because its picture data happens to contain "/JS"', () => {
    // Picture data inside a scanned PDF is close to random bytes, so short names appear in it by chance.
    const picture = Buffer.concat([Buffer.from([0xff, 0xd8, 0x11]), Buffer.from('/JS '), Buffer.from([0x00, 0x9c, 0xff, 0xd9])]);
    const scan = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode >>\nstream\n'), picture, Buffer.from('\nendstream\nendobj\n%%EOF\n')]);
    expect(pdfActiveContent(scan)).toEqual([]);
  });
  it('finds scripts, launch actions and attachments, even escaped or compressed', () => {
    expect(pdfActiveContent(pdfWith('<< /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>'))).toEqual(['JavaScript']);
    expect(pdfActiveContent(pdfWith('<< /S /Launch /F (cmd.exe) >>'))).toEqual(['Launch']);
    expect(pdfActiveContent(pdfWith('<< /Names << /EmbeddedFiles 3 0 R >> >>'))).toEqual(['EmbeddedFiles']);
    expect(pdfActiveContent(pdfWith('<< /S /J#61vaScript >>'))).toEqual(['JavaScript']);
    const hidden = zlib.deflateSync(Buffer.from('<< /S /JavaScript /JS (x) >>'));
    const objStm = Buffer.concat([Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter /FlateDecode >>\nstream\n'), hidden, Buffer.from('\nendstream\nendobj\n%%EOF\n')]);
    expect(pdfActiveContent(objStm)).toEqual(['JavaScript']);
  });
  it('refuses such a PDF at upload, with a message a pilot can act on', async () => {
    t = await testApp();
    const { pid, email } = t.addPilot('Jordan Smith', ['BE20 Captain']);
    const item = t.addItem('PPC', { any: ['BE20'] });
    assign(t, pid, item);
    const p = await t.login(email);
    const r = await p.upload('/api/my/submit', pdfWith('<< /S /JavaScript /JS (x) >>'), 'ppc.pdf', { itemId: String(item) });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/Print it to PDF/);
    expect((t.db.prepare('SELECT COUNT(*) n FROM documents WHERE pilot_id = ?').get(pid) as any).n).toBe(0);
  });
});

describe('uploads', () => {
  it('refuses an upload from someone not signed in before reading the file', async () => {
    t = await testApp();
    const { pid } = t.addPilot('Jordan Smith', ['BE20 Captain']);
    const r = await t.app.inject({ method: 'POST', url: `/api/pilots/${pid}/documents`, headers: { 'x-pb-request': '1', 'content-type': 'multipart/form-data; boundary=x' }, payload: '--x--' });
    expect(r.statusCode).toBe(401);
  });

  it('a pilot sends documents only through the phone app, so each goes to the approval queue', async () => {
    t = await testApp();
    const { pid, email } = t.addPilot('Jordan Smith', ['BE20 Captain']);
    t.addUser('chief@x.ca', 'chief_pilot');
    const pilot = await t.login(email);
    for (const on of [false, true]) {
      updateSettings(t.db, { pilotsCanUpload: on });
      const r = await pilot.upload(`/api/pilots/${pid}/documents`, pdfBytes(), 'a.pdf');
      expect(r.status).toBe(403);
      expect(r.body.error).toMatch(/phone app/);
    }
    expect((t.db.prepare('SELECT COUNT(*) n FROM documents WHERE pilot_id = ?').get(pid) as any).n).toBe(0);
    // The office still files documents in that binder.
    expect((await (await t.login('chief@x.ca')).upload(`/api/pilots/${pid}/documents`, pdfBytes(), 'b.pdf')).status).toBe(200);
  });

  it('runs the virus scanner and blocks, accepts or fails closed on its answer', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-av-'));
    const scanner = path.join(dir, 'fake-av.mjs');
    // Exit 1 (infected) for files containing EICAR-ish marker, 3 (broken) for BROKEN, else 0 (clean).
    fs.writeFileSync(scanner, `import fs from 'node:fs'; const d = fs.readFileSync(process.argv[2], 'latin1');
      if (d.includes('EICAR')) { console.log('FOUND Eicar-Test-Signature'); process.exit(1); } if (d.includes('BROKEN')) process.exit(3); process.exit(0);`);
    t = await testApp({ avScan: { mode: 'command', command: `"${process.execPath}" "${scanner}" {file}` } });
    const { pid, email } = t.addPilot('Jordan Smith', ['BE20 Captain']);
    const item = t.addItem('PPC', { any: ['BE20'] });
    assign(t, pid, item);
    const p = await t.login(email);
    const send = (marker: string) => p.upload('/api/my/submit', Buffer.concat([pdfBytes(200), Buffer.from(marker)]), 'ppc.pdf', { itemId: String(item), completedOn: '2026-11-20' });
    expect((await send('clean')).status).toBe(200);
    const bad = await send('EICAR');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/virus scan flagged/);
    expect((await send('BROKEN')).status).toBe(503);
    const actions = (t.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'security.%' ORDER BY id").all() as any[]).map((r) => r.action);
    expect(actions).toEqual(['security.malware_blocked', 'security.scan_failed']);
    expect(fs.readdirSync(path.join(t.dir, 'scan'))).toEqual([]); // plain copies are removed
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('sign-in hardening', () => {
  it('accepts each authenticator code only once', async () => {
    t = await testApp();
    updateSettings(t.db, { twoStepStaff: true });
    t.addUser('boss@x.ca', 'admin');
    const start = async () => {
      const r = await t!.app.inject({ method: 'POST', url: '/api/auth/signin', headers: { 'x-pb-request': '1' }, payload: { email: 'boss@x.ca', password: PW } });
      return `${r.cookies[0].name}=${r.cookies[0].value}`;
    };
    const c1 = await start();
    const { secret } = (await t.app.inject({ method: 'GET', url: '/api/auth/enrol', headers: { cookie: c1 } })).json();
    const code = totpAt(secret, Date.now());
    const sendCode = (cookie: string) => t!.app.inject({ method: 'POST', url: '/api/auth/code', headers: { cookie, 'x-pb-request': '1' }, payload: { code } });
    expect((await sendCode(c1)).statusCode).toBe(200);
    expect((await sendCode(await start())).statusCode).toBe(401); // same code, second time
  });

  it('only returns to a page on this site after Microsoft sign-in', () => {
    expect(safeReturnTo('/pilots/3')).toBe('/pilots/3');
    for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', '/x\nSet-Cookie:', undefined]) expect(safeReturnTo(bad)).toBe('/');
  });

  it('reads the proxy setting as a hop count, never "trust everyone"', () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('true')).toBe(1);
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('127.0.0.1')).toBe('127.0.0.1');
  });

  it('ignores a forged visitor address when one proxy is trusted', async () => {
    t = await testApp({ trustProxy: 1 });
    // 6.6.6.6 was typed by the visitor; 203.0.113.9 was added by the proxy (the socket peer, 127.0.0.1).
    await t.app.inject({ method: 'POST', url: '/api/auth/signin', remoteAddress: '127.0.0.1', headers: { 'x-pb-request': '1', 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }, payload: { email: 'x@x.ca', password: 'nope' } });
    expect((t.db.prepare("SELECT ip FROM audit_log WHERE action = 'auth.signin_failed'").get() as any).ip).toBe('203.0.113.9');
  });

  it('records the visitor, not the outer proxy, when two proxies are trusted (the Render beta)', async () => {
    t = await testApp({ trustProxy: 2 });
    // Visitor 203.0.113.7 -> Cloudflare 104.23.243.1 (adds the visitor) -> Render's router (adds Cloudflare; the socket peer).
    await t.app.inject({ method: 'POST', url: '/api/auth/signin', remoteAddress: '10.0.0.5', headers: { 'x-pb-request': '1', 'x-forwarded-for': '6.6.6.6, 203.0.113.7, 104.23.243.1' }, payload: { email: 'x@x.ca', password: 'nope' } });
    expect((t.db.prepare("SELECT ip FROM audit_log WHERE action = 'auth.signin_failed'").get() as any).ip).toBe('203.0.113.7');
  });

  it('keeps sign-in codes out of logged addresses', () => {
    expect(redactUrl('/api/auth/entra/callback?code=abc&state=def&x=1')).toBe('/api/auth/entra/callback?code=[redacted]&state=[redacted]&x=1');
  });
});

describe('headers', () => {
  it('sends the security headers, allowing only the camera', async () => {
    t = await testApp();
    const r = await t.app.inject({ method: 'GET', url: '/api/auth/config' });
    expect(r.headers['permissions-policy']).toMatch(/camera=\(self\)/);
    expect(r.headers['content-security-policy']).toMatch(/frame-ancestors 'none'/);
    expect(r.headers['strict-transport-security']).toMatch(/max-age=31536000/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cache-control']).toBe('no-store');
  });
});

describe('stored copies of the master key', () => {
  it('reads the bare key and the file setup downloads, as they are', () => {
    const key = Buffer.alloc(32, 7), b64 = key.toString('base64');
    expect(masterKeyFromText(`${b64}\n`)?.equals(key)).toBe(true);
    const downloaded = `Pilot Binder master key for breadloaf (2026-12-06)\r\nKeep this in the company password vault, and a sealed copy offline. Never email it.\r\nWithout it, the database, the server copy of documents and every backup are unreadable.\r\n\r\n${b64}\r\n`;
    expect(masterKeyFromText(downloaded)?.equals(key)).toBe(true);
    expect(masterKeyFromText('not a key')).toBeNull();
    expect(masterKeyFromText(Buffer.alloc(16).toString('base64'))).toBeNull();
    expect(masterKeyFromText(`${b64}\n${Buffer.alloc(32, 8).toString('base64')}`)).toBeNull(); // two different keys: which one?
  });
});

describe('the server\'s own machine and temporary certificates', () => {
  it('accepts its own loopback address only from the same machine and port', () => {
    expect(ownLoopbackOrigin('https://localhost:8443', 8443, '127.0.0.1')).toBe(true);
    expect(ownLoopbackOrigin('https://127.0.0.1:8443', 8443, '::1')).toBe(true);
    expect(ownLoopbackOrigin('https://[::1]:8443', 8443, '::ffff:127.0.0.1')).toBe(true);
    expect(ownLoopbackOrigin('https://localhost:8443', 8443, '10.0.0.5')).toBe(false); // another computer
    expect(ownLoopbackOrigin('https://localhost:9000', 8443, '127.0.0.1')).toBe(false); // another program on the server
    expect(ownLoopbackOrigin('http://localhost:8443', 8443, '127.0.0.1')).toBe(false);
    expect(ownLoopbackOrigin('https://evil.example:8443', 8443, '127.0.0.1')).toBe(false);
    expect(ownLoopbackOrigin('https://localhost.evil.example:8443', 8443, '127.0.0.1')).toBe(false);
    expect(ownLoopbackOrigin('null', 8443, '127.0.0.1')).toBe(false);
  });

  it('knows a self-signed certificate from a real one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-hsts-'));
    const crt = path.join(dir, 'c.crt');
    fs.writeFileSync(crt, selfSignedCertificate({ commonName: 'breadloaf', names: ['breadloaf'], days: 90 }).certPem);
    expect(servesTemporaryCertificate({ tlsCert: crt })).toBe(true);
    expect(servesTemporaryCertificate({ tlsPfx: 'company.pfx' })).toBe(false);
    expect(servesTemporaryCertificate({})).toBe(false);
  });
});

describe('security alerts', () => {
  it('starts quiet, then reports lockouts, password guessing, bulk document views and new admins', async () => {
    t = await testApp();
    const db = t.db;
    audit(db, { actorLabel: 'old@x.ca', action: 'auth.locked' });
    expect(collectSecurityAlerts(db).alerts).toEqual([]); // history before the first check is not reported
    audit(db, { actorLabel: 'p@x.ca', action: 'auth.locked', ip: '203.0.113.9' });
    for (let i = 0; i < 5; i++) audit(db, { actorLabel: 'p@x.ca', action: 'auth.signin_failed', ip: '203.0.113.9' });
    for (let i = 0; i < 40; i++) audit(db, { actorId: 2, actorLabel: 'Sam', action: 'document.viewed', entity: 'document', entityId: i });
    audit(db, { actorId: 1, actorLabel: 'Taiyo', action: 'user.updated', entity: 'user', entityId: 7, detail: { role: 'admin' } });
    audit(db, { actorId: 1, actorLabel: 'Taiyo', action: 'settings.updated', detail: { idleMinutes: { from: 30, to: 240 }, renewalWindowDays: { from: 90, to: 60 } } });
    const { alerts } = collectSecurityAlerts(db);
    expect(alerts.join('\n')).toMatch(/Account locked .* p@x\.ca/);
    expect(alerts.join('\n')).toMatch(/5 failed sign-ins for p@x\.ca from 203\.0\.113\.9/);
    expect(alerts.join('\n')).toMatch(/Sam opened 40 documents/);
    expect(alerts.join('\n')).toMatch(/gave admin rights to user #7/);
    expect(alerts.join('\n')).toMatch(/idleMinutes 30 -> 240/);
    expect(alerts.join('\n')).not.toMatch(/renewalWindowDays/);
    expect(collectSecurityAlerts(db).alerts).toEqual([]); // each event is reported once
  });
});
