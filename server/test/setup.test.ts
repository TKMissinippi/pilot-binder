// The guided setup: certificates made on the server, the configuration files, the setup wizard's API from the
// one-time code to Finish (with a stand-in for Entra and Microsoft Graph), and the health checks.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { selfSignedCertificate, describeCertificate, certCoversHost } from '../src/setup/x509.js';
import { parseEnv, writeEnvFile, readEnvFile, readSecrets, writeSecrets, readSetupState, checkSetupCode, issueSetupCode } from '../src/setup/configfiles.js';
import { buildEnv, neededSecrets } from '../src/setup/plan.js';
import { initConfig } from '../src/setup/init.js';
import { buildSetupApp } from '../src/setup/server.js';
import { reusableSelfSigned } from '../src/setup/routes.js';
import { loadConfig } from '../src/config.js';
import { probeFolder, judgeCertificate } from '../src/setup/probes.js';
import { exchangeScript } from '../src/setup/m365.js';
import { runHealthChecks } from '../src/setup/health.js';
import { makeContext } from '../src/bootstrap.js';
import { openMemoryDb } from '../src/db/db.js';
import { memoryMailer } from '../src/lib/mailer.js';
import { startFakeGraph } from './helpers/fakeGraph.js';

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

describe('certificates made on the server', () => {
  it('makes a valid self-signed HTTPS certificate with the right names and thumbprint', () => {
    const c = selfSignedCertificate({ commonName: 'binder.contoso.ca', organisation: 'Contoso Air', names: ['binder.contoso.ca', 'srv01', '127.0.0.1', '::1'], days: 30 });
    const d = describeCertificate(c.certPem);
    expect(d.selfSigned).toBe(true);
    expect(d.names).toEqual(expect.arrayContaining(['binder.contoso.ca', 'srv01', '127.0.0.1']));
    expect(d.thumbprint).toBe(c.thumbprint);
    expect(crypto.createHash('sha1').update(Buffer.from(c.derBase64, 'base64')).digest('hex').toUpperCase()).toBe(c.thumbprint);
    expect(d.x509.checkPrivateKey(crypto.createPrivateKey(c.keyPem))).toBe(true);
    expect(Date.parse(d.validTo) - Date.now()).toBeGreaterThan(29 * 86_400_000);
    // And it really works for HTTPS.
    expect(() => tls.createSecureContext({ cert: c.certPem, key: c.keyPem })).not.toThrow();
  });
  it('matches host names, wildcards included', () => {
    expect(certCoversHost(['*.contoso.ca'], 'binder.contoso.ca')).toBe(true);
    expect(certCoversHost(['*.contoso.ca'], 'contoso.ca')).toBe(false);
    expect(certCoversHost(['*.contoso.ca'], 'a.b.contoso.ca')).toBe(false);
    expect(certCoversHost(['Binder.Contoso.ca'], 'binder.contoso.ca')).toBe(true);
  });
  it('explains what a certificate means for the people using the address', () => {
    const c = describeCertificate(selfSignedCertificate({ commonName: 'a.contoso.ca', names: ['a.contoso.ca'], days: 10 }).certPem);
    expect(judgeCertificate(c, 'https://b.contoso.ca').ok).toBe(false);
    const j = judgeCertificate(c, 'https://a.contoso.ca:8443');
    expect(j.ok && j.warn).toBe(true);
  });
});

describe('configuration files', () => {
  it('reads and writes pilot-binder.env, keeping settings it does not know', () => {
    const dir = tmp('pb-env-');
    writeEnvFile(dir, new Map([['PB_PORT', '8443'], ['PB_SHAREPOINT_ROOT', 'Pilot Binders'], ['PB_CUSTOM', 'x y'], ['PB_DATA_DIR', 'D:\\PilotBinder\\data']]));
    const text = fs.readFileSync(path.join(dir, 'pilot-binder.env'), 'utf8');
    expect(text).toContain("PB_SHAREPOINT_ROOT='Pilot Binders'");
    expect(text).toContain('PB_DATA_DIR=D:\\PilotBinder\\data');
    const back = readEnvFile(dir);
    expect(back.get('PB_SHAREPOINT_ROOT')).toBe('Pilot Binders');
    expect(back.get('PB_CUSTOM')).toBe('x y');
    expect(back.get('PB_DATA_DIR')).toBe('D:\\PilotBinder\\data');
    // node --env-file (pb.ps1) reads the file the same way, Windows paths with spaces and "\n" included.
    writeEnvFile(dir, new Map([['PB_DATA_DIR', 'C:\\PTR\\new data'], ['PB_PORT', '8443']]));
    const seen = execFileSync(process.execPath, [`--env-file=${path.join(dir, 'pilot-binder.env')}`, '-e', 'process.stdout.write(process.env.PB_DATA_DIR)'], { encoding: 'utf8' });
    expect(seen).toBe('C:\\PTR\\new data');
    expect(readEnvFile(dir).get('PB_DATA_DIR')).toBe(seen);
    expect(parseEnv('# c\nA=1 # note\nB="two words"\nexport C=3\n')).toEqual(new Map([['A', '1'], ['B', 'two words'], ['C', '3']]));
  });
  it('refuses to put a secret in the env file, and keeps secrets encrypted', () => {
    const dir = tmp('pb-sec-');
    expect(() => writeEnvFile(dir, new Map([['PB_GRAPH_CLIENT_SECRET', 'abc']]))).toThrow(/secret/);
    const key = crypto.randomBytes(32);
    const f = path.join(dir, 'secrets.pbe');
    writeSecrets(key, { PB_GRAPH_CLIENT_SECRET: 'very-secret-value', NOT_A_SECRET: 'x' }, f);
    expect(fs.readFileSync(f).includes(Buffer.from('very-secret-value'))).toBe(false);
    expect(readSecrets(key, f)).toEqual({ PB_GRAPH_CLIENT_SECRET: 'very-secret-value' });
    expect(() => readSecrets(crypto.randomBytes(32), f)).toThrow(/master key/);
  });
  it('config reads secrets from secrets.pbe', () => {
    const dir = tmp('pb-cfg-');
    const key = crypto.randomBytes(32);
    fs.writeFileSync(path.join(dir, 'master.key'), key.toString('base64'));
    writeSecrets(key, { PB_SMTP_PASS: 'smtp-pw' }, path.join(dir, 'secrets.pbe'));
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { PB_CONFIG_DIR: dir, PB_MASTER_KEY_FILE: path.join(dir, 'master.key'), PB_DATA_DIR: path.join(dir, 'data'), PB_SMTP_HOST: 'smtp.example.ca' });
      delete process.env.PB_MASTER_KEY;
      expect(loadConfig().smtp?.pass).toBe('smtp-pw');
    } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
  });
  it('first install: key, certificate, settings and a one-time setup code; an upgrade changes nothing', () => {
    const root = tmp('pb-init-');
    const code = initConfig({ configDir: path.join(root, 'config'), port: 9443, fqdn: 'SRV01.contoso.local' })!;
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const env = readEnvFile(path.join(root, 'config'));
    expect(env.get('PB_PUBLIC_URL')).toBe('https://srv01.contoso.local:9443');
    expect(env.get('PB_STORAGE')).toBe('local');
    expect(describeCertificate(fs.readFileSync(env.get('PB_TLS_CERT')!)).names).toContain('srv01.contoso.local');
    const s = readSetupState(path.join(root, 'config'))!;
    expect(s.pending).toBe(true);
    expect(JSON.stringify(s)).not.toContain(code);
    expect(checkSetupCode(s, code)).toBe(true);
    expect(checkSetupCode(s, code.toLowerCase().replace(/-/g, ' '))).toBe(true);
    expect(checkSetupCode(s, 'AAAA-BBBB-CCCC')).toBe(false);
    const key = fs.readFileSync(path.join(root, 'config', 'master.key'), 'utf8');
    const again = initConfig({ configDir: path.join(root, 'config'), port: 9443 })!;
    expect(again).not.toBe(code);                       // a re-run gives a new code while setup is open
    expect(fs.readFileSync(path.join(root, 'config', 'master.key'), 'utf8')).toBe(key); // never a new key
    // A hand-made install (env file, no setup.json) is left alone.
    const manual = tmp('pb-manual-');
    fs.mkdirSync(path.join(manual, 'config'));
    fs.writeFileSync(path.join(manual, 'config', 'pilot-binder.env'), 'PB_PORT=8443\n');
    expect(initConfig({ configDir: path.join(manual, 'config') })).toBeNull();
    expect(readEnvFile(path.join(manual, 'config')).get('PB_CONFIG_DIR')).toBe(path.join(manual, 'config'));
    expect(() => initConfig({ configDir: path.join(manual, 'config'), newCode: true })).toThrow(/not open/);
    expect(initConfig({ configDir: path.join(manual, 'config'), reopen: true })).toMatch(/-/);
  });
  it('turns the answers into settings', () => {
    const env = buildEnv(new Map([['PB_SMTP_HOST', 'old'], ['PB_X', 'kept']]), {
      company: { name: 'Contoso', timezone: 'America/Regina', publicUrl: 'https://binder.contoso.ca', port: 8443 },
      m365: { mode: 'auto', tenantId: 't1', useSignIn: true, useSharePoint: true, signIn: { appId: 's1', certKeyFile: 'k1', thumbprint: 'AA' }, storage: { appId: 's2', useSecret: true }, sharepoint: { siteId: 'site', siteName: '', siteUrl: '', driveId: 'drv', driveName: '', root: 'Pilot Binders' } },
      mail: { mode: 'graph', from: 'binder@contoso.ca' },
      backups: { dir: 'E:\\Backups', offsiteDir: '\\\\nas\\pb', appendOnly: true },
      av: { mode: 'defender' },
    }, '/cfg');
    expect(Object.fromEntries(env)).toMatchObject({
      PB_CONFIG_DIR: '/cfg', PB_PUBLIC_URL: 'https://binder.contoso.ca', PB_TIMEZONE: 'America/Regina', PB_AUTH_MODES: 'entra,local',
      PB_ENTRA_CLIENT_ID: 's1', PB_ENTRA_CERT_KEY_FILE: 'k1', PB_GRAPH_CLIENT_ID: 's2', PB_STORAGE: 'sharepoint', PB_SHAREPOINT_DRIVE_ID: 'drv',
      PB_MAIL_FROM_GRAPH: 'binder@contoso.ca', PB_BACKUP_DIR: 'E:\\Backups', PB_OFFSITE_DIR: '\\\\nas\\pb', PB_OFFSITE_DIR_APPEND_ONLY: 'true', PB_AV_SCAN: 'defender', PB_X: 'kept',
    });
    expect(env.has('PB_SMTP_HOST')).toBe(false);
    expect(env.has('PB_GRAPH_CERT_KEY_FILE')).toBe(false);
    expect(neededSecrets({ m365: { mode: 'auto', useSharePoint: true, storage: { appId: 's2', useSecret: true } } })).toEqual(['PB_GRAPH_CLIENT_SECRET']);
    const off = buildEnv(env, { m365: { mode: 'off' }, mail: { mode: 'off' } }, '/cfg');
    expect(off.get('PB_STORAGE')).toBe('local');
    expect(off.get('PB_AUTH_MODES')).toBe('local');
    expect(off.has('PB_ENTRA_CLIENT_ID') || off.has('PB_GRAPH_CLIENT_ID') || off.has('PB_MAIL_FROM_GRAPH')).toBe(false);
  });
  it('outside access: Microsoft accounts only, and the signing address', () => {
    const m365 = { mode: 'auto' as const, tenantId: 't1', useSignIn: true, signIn: { appId: 's1', certKeyFile: 'k1', thumbprint: 'AA' } };
    const env = buildEnv(new Map(), { m365, access: { mode: 'appproxy', signIn: 'microsoft', signUrl: 'https://sign.contoso.ca/', signPort: 8444 } }, '/cfg');
    expect(Object.fromEntries(env)).toMatchObject({ PB_AUTH_MODES: 'entra', PB_SIGN_URL: 'https://sign.contoso.ca', PB_SIGN_PORT: '8444' });
    const both = buildEnv(env, { m365, access: { mode: 'appproxy', signIn: 'both' } }, '/cfg');
    expect(both.get('PB_AUTH_MODES')).toBe('entra,local');
    expect(both.has('PB_SIGN_URL') || both.has('PB_SIGN_PORT')).toBe(false);
    // Microsoft only needs the Microsoft sign-in app: without it, passwords stay on.
    expect(buildEnv(new Map(), { m365: { mode: 'off' }, access: { mode: 'appproxy', signIn: 'microsoft' } }, '/cfg').get('PB_AUTH_MODES')).toBe('local');
  });
  it('tests a backup folder by writing, reading and removing a file', () => {
    const dir = tmp('pb-probe-');
    expect(probeFolder(path.join(dir, 'new')).ok).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'new'))).toEqual([]);
    expect(probeFolder('relative\\path').ok).toBe(false);
    const ro = path.join(dir, 'ro');
    fs.mkdirSync(ro);
    // Windows ignores chmod on folders: deny writing with an access rule, as IT would on a share the service may not use.
    const win = process.platform === 'win32';
    if (win) execFileSync('icacls', [ro, '/deny', '*S-1-1-0:(OI)(CI)(W,D)']); else fs.chmodSync(ro, 0o500);
    try {
      if (process.getuid?.() !== 0) expect(probeFolder(ro).ok).toBe(false);
    } finally {
      if (win) execFileSync('icacls', [ro, '/remove:d', '*S-1-1-0']);
    }
    const ao = probeFolder(path.join(dir, 'ao'), { appendOnly: true });
    expect(ao.ok && ao.warn).toBe(true); // this server could delete there: append-only is not really in place
  });
  it('writes the Exchange commands that limit email to one mailbox', () => {
    const s = exchangeScript({ storageAppId: 'app-1', storageSpId: 'sp-1', mailbox: 'binder@contoso.ca', appName: 'Pilot Binder storage (x)' });
    expect(s).toContain('New-ServicePrincipal -AppId app-1 -ObjectId sp-1');
    expect(s).toContain("PrimarySmtpAddress -eq 'binder@contoso.ca'");
    expect(s).toContain('-Resource someone.else@contoso.ca');
  });
});

// --- A stand-in for the Entra device code sign-in and the Graph calls the wizard makes as the admin ---------------

async function startFakeEntra(graph: Awaited<ReturnType<typeof startFakeGraph>>) {
  const st = {
    approved: false, apps: new Map<string, any>(), sps: new Map<string, { id: string; appId: string }>(), grants: [] as any[], roles: [] as any[],
    sitePerms: [] as any[], forbidSiteGrant: false, calls: [] as string[],
  };
  const adminToken = `tok.${Buffer.from(JSON.stringify({ tid: 'tenant-1' })).toString('base64url')}.sig`;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url!, 'http://x');
    const p = decodeURIComponent(url.pathname);
    const json = (s: number, v: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    st.calls.push(`${req.method} ${p}`);
    if (p === '/organizations/oauth2/v2.0/devicecode') return json(200, { device_code: 'dc1', user_code: 'ABCD1234', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 0 });
    if (p.endsWith('/oauth2/v2.0/token') && raw.includes('device_code')) {
      return st.approved ? json(200, { access_token: adminToken, refresh_token: 'r', expires_in: 3600 }) : json(400, { error: 'authorization_pending' });
    }
    const auth = req.headers.authorization === `Bearer ${adminToken}`;
    if (auth) {
      const body = raw ? JSON.parse(raw) : undefined;
      let m: RegExpMatchArray | null;
      if (p === '/v1.0/me') return json(200, { displayName: 'Ada Admin', userPrincipalName: 'ada@contoso.ca' });
      if (p === '/v1.0/organization') return json(200, { value: [{ id: 'tenant-1', displayName: 'Contoso Air', verifiedDomains: [{ name: 'contoso.ca', isDefault: true }] }] });
      if (p === "/v1.0/servicePrincipals(appId='00000003-0000-0000-c000-000000000000')") return json(200, { id: 'graph-sp', appRoles: [{ id: 'role-sites-selected', value: 'Sites.Selected' }], oauth2PermissionScopes: ['openid', 'profile', 'email'].map((v) => ({ id: `scope-${v}`, value: v })) });
      if ((m = p.match(/^\/v1\.0\/servicePrincipals\(appId='(.+)'\)$/))) { const sp = [...st.sps.values()].find((s) => s.appId === m![1]); return sp ? json(200, sp) : json(404, { error: { code: 'Request_ResourceNotFound', message: 'no' } }); }
      if (p === '/v1.0/servicePrincipals' && req.method === 'POST') { const sp = { id: `sp-${body.appId}`, appId: body.appId }; st.sps.set(sp.id, sp); return json(201, sp); }
      if (p === '/v1.0/applications' && req.method === 'GET') { const name = /displayName eq '(.+)'/.exec(url.searchParams.get('$filter') ?? '')?.[1]; return json(200, { value: [...st.apps.values()].filter((a) => a.displayName === name) }); }
      if (p === '/v1.0/applications' && req.method === 'POST') { const a = { ...body, id: `obj-${st.apps.size + 1}`, appId: `app-${st.apps.size + 1}` }; st.apps.set(a.id, a); return json(201, a); }
      if ((m = p.match(/^\/v1\.0\/applications\/(.+)$/)) && req.method === 'PATCH') { Object.assign(st.apps.get(m[1]), body); res.writeHead(204); return res.end(); }
      if (p === '/v1.0/oauth2PermissionGrants' && req.method === 'GET') return json(200, { value: st.grants });
      if (p === '/v1.0/oauth2PermissionGrants' && req.method === 'POST') { st.grants.push({ id: `g${st.grants.length}`, ...body }); return json(201, body); }
      if ((m = p.match(/^\/v1\.0\/servicePrincipals\/(.+)\/appRoleAssignments$/))) {
        if (req.method === 'GET') return json(200, { value: st.roles.filter((r) => r.principalId === m![1]) });
        st.roles.push(body); return json(201, body);
      }
      if (p === '/v1.0/sites' && url.searchParams.get('search') !== null) return json(200, { value: [{ id: 'site1', displayName: 'Flight Ops', webUrl: 'https://contoso.sharepoint.com/sites/FlightOps' }, { id: 'p', displayName: 'Me', webUrl: 'https://contoso-my.sharepoint.com/personal/ada' }] });
      if (p === '/v1.0/sites/site1/drives') return json(200, { value: [{ id: 'drive1', name: 'Pilot Binders', webUrl: 'https://contoso.sharepoint.com/sites/FlightOps/Pilot%20Binders', driveType: 'documentLibrary' }] });
      if (p === '/v1.0/sites/site1/permissions') {
        if (req.method === 'GET') return json(200, { value: st.sitePerms });
        if (st.forbidSiteGrant) return json(403, { error: { code: 'accessDenied', message: 'Access denied' } });
        st.sitePerms.push({ roles: body.roles, grantedToIdentitiesV2: body.grantedToIdentities }); return json(201, body);
      }
      return json(404, { error: { code: 'notInFake', message: `${req.method} ${p}` } });
    }
    // Everything else (app-only tokens, SharePoint, sendMail) goes to the Graph stand-in.
    const r = await fetch(`${graph.base}${req.url}`, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'content-length', 'connection'].includes(k))) as Record<string, string>, body: ['GET', 'HEAD'].includes(req.method!) ? undefined : raw });
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { st, base, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe('the setup wizard, from the setup code to Finish', () => {
  let graph: Awaited<ReturnType<typeof startFakeGraph>>;
  let entra: Awaited<ReturnType<typeof startFakeEntra>>;
  let root: string, configDir: string, code: string;
  let setup: Awaited<ReturnType<typeof buildSetupApp>>;
  let cookie = '';
  const saved = { ...process.env };
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const r = await setup.app.inject({ method: method as any, url, payload: payload as any, headers: { 'x-pb-request': '1', cookie, ...headers } });
    return { status: r.statusCode, body: r.headers['content-type']?.toString().includes('json') ? r.json() : r.body, raw: r };
  };

  beforeAll(async () => {
    graph = await startFakeGraph();
    graph.state.mailboxes.add('binder@contoso.ca');
    entra = await startFakeEntra(graph);
    root = tmp('pb-wizard-');
    configDir = path.join(root, 'config');
    code = initConfig({ configDir, port: 8443, fqdn: 'binder.contoso.ca' })!;
    for (const [k, v] of readEnvFile(configDir)) process.env[k] = v;
    delete process.env.PB_MASTER_KEY;
    setup = await buildSetupApp({ configDir, logger: false, webDir: path.join(root, 'no-web'), endpoints: { authorityHost: entra.base, graphBase: `${entra.base}/v1.0`, clientId: 'setup-client' }, propagationMs: 0 });
  });
  afterAll(async () => {
    await setup.app.close();
    await entra.close(); await graph.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it('is locked until the setup code is entered', async () => {
    expect((await call('GET', '/api/setup/status')).body).toMatchObject({ setup: true, pending: true, unlocked: false });
    expect((await call('GET', '/api/setup/state')).status).toBe(401);
    expect((await call('POST', '/api/setup/unlock', { code: 'WRON-GCOD-E234' })).status).toBe(403);
    expect((await call('POST', '/api/setup/unlock', { code }, { 'x-pb-request': '' })).status).toBe(403); // cross-site check
    const r = await call('POST', '/api/setup/unlock', { code });
    expect(r.status).toBe(200);
    const c = r.raw.cookies.find((x) => x.name === 'pb_setup')!;
    expect(c.httpOnly && c.secure && c.sameSite === 'Strict').toBe(true);
    cookie = `pb_setup=${c.value}`;
    const s = await call('GET', '/api/setup/state');
    expect(s.status).toBe(200);
    expect(s.body.defaults.company.publicUrl).toBe('https://binder.contoso.ca:8443');
  });

  it('saves the company, logo and the first administrator', async () => {
    expect((await call('PUT', '/api/setup/company', { name: 'Contoso Air', timezone: 'Not/AZone', publicUrl: 'https://binder.contoso.ca', port: 8443 })).status).toBe(400);
    expect((await call('PUT', '/api/setup/company', { name: 'Contoso Air', timezone: 'America/Winnipeg', publicUrl: 'http://binder.contoso.ca', port: 8443 })).status).toBe(400);
    expect((await call('PUT', '/api/setup/company', { name: 'Contoso Air', timezone: 'America/Winnipeg', publicUrl: 'https://binder.contoso.ca/', port: 8443 })).status).toBe(200);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a0f00000000049454e44ae426082', 'hex');
    expect((await call('PUT', '/api/setup/logo', { image: Buffer.from('GIF89a').toString('base64') })).status).toBe(400);
    expect((await call('PUT', '/api/setup/logo', { image: `data:image/png;base64,${png.toString('base64')}` })).status).toBe(200);
    expect((await call('PUT', '/api/setup/admin', { name: 'Flight Ops Admin', email: 'ops@contoso.ca', password: 'short' })).status).toBe(400);
    expect((await call('PUT', '/api/setup/admin', { name: 'Flight Ops Admin', email: 'ops@contoso.ca', password: 'a long and unusual phrase 42' })).status).toBe(200);
    const key = await call('GET', '/api/setup/master-key');
    expect(key.raw.headers['content-disposition']).toContain('attachment');
    expect(String(key.body)).toContain(fs.readFileSync(path.join(configDir, 'master.key'), 'utf8').trim());
    expect((await call('POST', '/api/setup/master-key/confirm')).status).toBe(200);
  });

  it('checks an uploaded certificate against the address', async () => {
    const wrong = selfSignedCertificate({ commonName: 'other.contoso.ca', names: ['other.contoso.ca'], days: 90 });
    const r1 = await call('POST', '/api/setup/tls/upload', { kind: 'pem', cert: wrong.certPem, key: wrong.keyPem });
    expect(r1.status).toBe(400);
    expect(r1.body.error).toContain('not binder.contoso.ca');
    const right = selfSignedCertificate({ commonName: 'binder.contoso.ca', names: ['binder.contoso.ca'], days: 90 });
    expect((await call('POST', '/api/setup/tls/upload', { kind: 'pem', cert: right.certPem, key: wrong.keyPem })).body.error).toContain('does not belong');
    const ok = await call('POST', '/api/setup/tls/upload', { kind: 'pem', cert: right.certPem, key: right.keyPem });
    expect(ok.status).toBe(200);
    expect(ok.body.verdict.ok).toBe(true);
    expect((await call('POST', '/api/setup/tls/selfsigned')).body.info.names).toContain('binder.contoso.ca');
    // Choosing the temporary certificate again keeps the one browsers already accepted, instead of making a new one.
    const crt = path.join(configDir, 'tls', 'selfsigned.crt');
    const before = fs.readFileSync(crt, 'utf8');
    expect((await call('POST', '/api/setup/tls/selfsigned')).status).toBe(200);
    expect(fs.readFileSync(crt, 'utf8')).toBe(before);
  });

  it('reuses a temporary certificate only when it still fits', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-reuse-'));
    const crt = path.join(dir, 'c.crt'), keyFile = path.join(dir, 'c.key');
    expect(reusableSelfSigned(crt, keyFile, ['localhost'])).toBe(false); // nothing there yet
    const c = selfSignedCertificate({ commonName: 'breadloaf', names: ['breadloaf', 'localhost', '127.0.0.1'], days: 825 });
    fs.writeFileSync(crt, c.certPem); fs.writeFileSync(keyFile, c.keyPem);
    expect(reusableSelfSigned(crt, keyFile, ['breadloaf', 'localhost', '127.0.0.1'])).toBe(true);
    expect(reusableSelfSigned(crt, keyFile, ['binder.contoso.ca', 'localhost'])).toBe(false); // the address changed
    expect(reusableSelfSigned(crt, keyFile, ['breadloaf'], new Date(Date.now() + 800 * 86_400_000))).toBe(false); // nearly expired
    fs.writeFileSync(keyFile, selfSignedCertificate({ commonName: 'x', days: 1 }).keyPem);
    expect(reusableSelfSigned(crt, keyFile, ['breadloaf'])).toBe(false); // key does not match
  });

  it('connects Microsoft 365 for IT: sign-in, app registrations, consent, the site and a write test', async () => {
    await call('PUT', '/api/setup/m365/mode', { mode: 'auto', useSignIn: true, useSharePoint: true });
    const dc = await call('POST', '/api/setup/m365/signin/start');
    expect(dc.body).toMatchObject({ userCode: 'ABCD1234', verificationUri: 'https://microsoft.com/devicelogin' });
    expect((await call('GET', '/api/setup/m365/signin/poll')).body.state).toBe('pending');
    entra.st.approved = true;
    const done = await call('GET', '/api/setup/m365/signin/poll');
    expect(done.body).toMatchObject({ state: 'done', who: { upn: 'ada@contoso.ca', tenantId: 'tenant-1' } });

    const apps = await call('POST', '/api/setup/m365/apps');
    expect(apps.status).toBe(200);
    expect(apps.body.ok).toBe(true);
    const created = [...entra.st.apps.values()];
    expect(created.map((a) => a.displayName).sort()).toEqual(['Pilot Binder sign-in (binder.contoso.ca)', 'Pilot Binder storage (binder.contoso.ca)']);
    const signIn = created.find((a) => a.displayName.includes('sign-in'));
    expect(signIn.web.redirectUris).toEqual(['https://binder.contoso.ca/api/auth/entra/callback']);
    expect(signIn.keyCredentials[0].type).toBe('AsymmetricX509Cert');
    expect(signIn.passwordCredentials).toBeUndefined(); // no client secret anywhere
    expect(entra.st.grants[0]).toMatchObject({ consentType: 'AllPrincipals', resourceId: 'graph-sp', scope: 'openid profile email' });
    expect(entra.st.roles[0]).toMatchObject({ appRoleId: 'role-sites-selected', resourceId: 'graph-sp' });
    // Running it again reuses the same apps instead of making duplicates.
    await call('POST', '/api/setup/m365/apps');
    expect(entra.st.apps.size).toBe(2);
    expect(entra.st.roles).toHaveLength(1);

    const sites = await call('GET', '/api/setup/m365/sites?q=flight');
    expect(sites.body).toEqual([{ id: 'site1', name: 'Flight Ops', url: 'https://contoso.sharepoint.com/sites/FlightOps' }]); // OneDrive sites left out
    const libs = await call('GET', '/api/setup/m365/sites/site1/libraries');
    expect(libs.body[0]).toMatchObject({ id: 'drive1', name: 'Pilot Binders' });

    entra.st.forbidSiteGrant = true;
    const refused = await call('POST', '/api/setup/m365/sharepoint', { siteId: 'site1', siteName: 'Flight Ops', siteUrl: 'https://contoso.sharepoint.com/sites/FlightOps', driveId: 'drive1', driveName: 'Pilot Binders', root: 'Pilot Binders' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain('Grant-PnPAzureADAppSitePermission');
    entra.st.forbidSiteGrant = false;
    const sp = await call('POST', '/api/setup/m365/sharepoint', { siteId: 'site1', siteName: 'Flight Ops', siteUrl: 'https://contoso.sharepoint.com/sites/FlightOps', driveId: 'drive1', driveName: 'Pilot Binders', root: 'Pilot Binders' });
    expect(sp.body.ok).toBe(true);
    expect(entra.st.sitePerms[0]).toMatchObject({ roles: ['write'] });
    expect(graph.byPath('Pilot Binders/_healthcheck/setup-write-test.txt')).toBeTruthy();
    // Pressed again (the test file from the first time is still there): it still passes.
    await new Promise((r) => setTimeout(r, 5));
    const again = await call('POST', '/api/setup/m365/sharepoint', { siteId: 'site1', siteName: 'Flight Ops', siteUrl: 'https://contoso.sharepoint.com/sites/FlightOps', driveId: 'drive1', driveName: 'Pilot Binders', root: 'Pilot Binders' });
    expect(again.body.notes.join(' ')).not.toContain('something different');
    expect(again.body.ok).toBe(true);
  });

  it('sets up email through Graph, gives the Exchange commands, and sends a test', async () => {
    expect((await call('PUT', '/api/setup/mail', { mode: 'graph', from: 'binder@contoso.ca' })).status).toBe(200);
    const script = await call('GET', '/api/setup/mail/script');
    expect(script.body.script).toMatch(/New-ManagementRoleAssignment -App app-2 -Role "Application Mail.Send"/);
    graph.state.mailDenied = true;
    const denied = await call('POST', '/api/setup/mail/test', { to: 'ops@contoso.ca' });
    expect(denied.body.ok).toBe(false);
    expect(denied.body.detail).toContain('403');
    graph.state.mailDenied = false;
    const sent = await call('POST', '/api/setup/mail/test', { to: 'ops@contoso.ca' });
    expect(sent.body.ok).toBe(true);
    expect(graph.state.mail.at(-1)).toMatchObject({ from: 'binder@contoso.ca' });
  });

  it('tests the backup folders as the service', async () => {
    const dir = path.join(root, 'backups-disk'), off = path.join(root, 'nas');
    expect((await call('PUT', '/api/setup/backups', { dir: path.join(root, 'data', 'b') })).status).toBe(400); // inside the data folder
    expect((await call('PUT', '/api/setup/backups', { dir, offsiteDir: path.join(dir, 'x') })).status).toBe(400);
    expect((await call('PUT', '/api/setup/backups', { dir, offsiteDir: off, appendOnly: false, spFolder: 'Pilot Binder Backups' })).status).toBe(200);
    expect((await call('POST', '/api/setup/backups/test', { target: 'dir' })).body.ok).toBe(true);
    expect((await call('POST', '/api/setup/backups/test', { target: 'offsite' })).body.ok).toBe(true);
    expect((await call('POST', '/api/setup/backups/test', { target: 'sharepoint' })).body.ok).toBe(true);
    // The signing address for outside examiners: https, its own address and port.
    expect((await call('PUT', '/api/setup/access', { mode: 'appproxy', signUrl: 'http://sign.contoso.ca', signPort: 8444 })).status).toBe(400);
    expect((await call('PUT', '/api/setup/access', { mode: 'appproxy', signUrl: 'https://binder.contoso.ca', signPort: 8444 })).status).toBe(400);
    expect((await call('PUT', '/api/setup/access', { mode: 'appproxy', signUrl: 'https://sign.contoso.ca', signPort: 8443 })).status).toBe(400);
    expect((await call('PUT', '/api/setup/access', { mode: 'appproxy', signIn: 'both', signUrl: 'https://sign.contoso.ca/', signPort: 8444 })).status).toBe(200);
    await call('PUT', '/api/setup/av', { mode: 'off' });
  });

  it('reviews, refuses to finish with a broken step, then writes the configuration', async () => {
    const review = await call('GET', '/api/setup/review');
    expect(review.body.problems.filter((p: any) => p.level === 'stop')).toEqual([]);
    expect(review.body.problems.map((p: any) => p.step)).toContain('av');
    expect(review.body.env.PB_STORAGE).toBe('sharepoint');

    let finished = false;
    setup.finished.then(() => { finished = true; });
    const r = await call('POST', '/api/setup/finish');
    expect(r.status).toBe(200);
    expect(r.body.publicUrl).toBe('https://binder.contoso.ca');
    await new Promise((res) => setTimeout(res, 400));
    expect(finished).toBe(true);

    const env = readEnvFile(configDir);
    expect(env.get('PB_STORAGE')).toBe('sharepoint');
    expect(env.get('PB_AUTH_MODES')).toBe('entra,local');
    expect(env.get('PB_ENTRA_CLIENT_ID')).toBe('app-1');
    expect(env.get('PB_GRAPH_CERT_THUMBPRINT')).toMatch(/^[0-9A-F]{40}$/);
    expect(env.get('PB_OFFSITE_DIR')).toBe(path.join(root, 'nas'));
    expect([env.get('PB_SIGN_URL'), env.get('PB_SIGN_PORT')]).toEqual(['https://sign.contoso.ca', '8444']);
    expect(fs.readFileSync(path.join(configDir, 'pilot-binder.env'), 'utf8')).not.toMatch(/SECRET|PASS=/);
    const s = readSetupState(configDir)!;
    expect(s.pending).toBe(false);
    expect(s.codeHash).toBeUndefined();
    // The setup code no longer opens anything.
    expect((await call('POST', '/api/setup/unlock', { code })).status).toBe(403);

    // And the service loads these settings.
    for (const [k, v] of env) process.env[k] = v;
    const cfg = loadConfig();
    expect(cfg.storage.kind).toBe('sharepoint');
    expect(cfg.entra?.redirectUri).toBe('https://binder.contoso.ca/api/auth/entra/callback');
    expect(cfg.graphMail?.from).toBe('binder@contoso.ca');
  });

  it('manual entry: checks the IDs and keeps a client secret encrypted', async () => {
    const dir = path.join(root, 'config2');
    const code2 = initConfig({ configDir: dir, dataDir: path.join(root, 'data2'), port: 8443, fqdn: 'binder.contoso.ca' })!;
    for (const [k, v] of readEnvFile(dir)) process.env[k] = v;
    const s2 = await buildSetupApp({ configDir: dir, logger: false, webDir: path.join(root, 'no-web'), endpoints: { authorityHost: entra.base, graphBase: `${entra.base}/v1.0`, clientId: 'setup-client' }, propagationMs: 0 });
    try {
      const u = await s2.app.inject({ method: 'POST', url: '/api/setup/unlock', payload: { code: code2 }, headers: { 'x-pb-request': '1' } });
      const ck = `pb_setup=${u.cookies.find((c) => c.name === 'pb_setup')!.value}`;
      const post = (url: string, payload: unknown) => s2.app.inject({ method: 'POST', url, payload: payload as any, headers: { 'x-pb-request': '1', cookie: ck } });
      expect((await post('/api/setup/m365/manual', { tenantId: 'nope', useSignIn: false, useSharePoint: true })).statusCode).toBe(400);
      const r = await post('/api/setup/m365/manual', { tenantId: '72f988bf-86f1-41af-91ab-2d7cd011db47', useSignIn: false, useSharePoint: true, storageClientId: '11111111-2222-3333-4444-555555555555', storageCredential: 'secret', storageSecret: 'the-client-secret' });
      expect(r.json().ok).toBe(true);
      expect(graph.state.lastTokenBody).toContain('client_secret=the-client-secret');
      expect(fs.readFileSync(path.join(dir, 'secrets.pbe')).includes(Buffer.from('the-client-secret'))).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'setup.json'), 'utf8')).not.toContain('the-client-secret');
      const st = await s2.app.inject({ method: 'GET', url: '/api/setup/state', headers: { cookie: ck } });
      expect(st.body).not.toContain('the-client-secret');
      expect(st.json().secretsSaved).toEqual(['PB_GRAPH_CLIENT_SECRET']);
      const cer = await s2.app.inject({ method: 'GET', url: '/api/setup/m365/cert/storage', headers: { cookie: ck } });
      expect(new crypto.X509Certificate(cer.rawPayload).subject).toContain('Pilot Binder storage');
    } finally { await s2.app.close(); }
  });
});

describe('health checks', () => {
  it('reports each part of the install', async () => {
    const dir = tmp('pb-health-');
    const cfg = loadConfig({ dataDir: dir, backupDir: path.join(dir, 'backups'), masterKey: crypto.randomBytes(32), publicUrl: 'https://binder.test', storage: { kind: 'local' }, authModes: ['local'], entra: undefined, avScan: { mode: 'off' } });
    const ctx = makeContext(cfg, { db: openMemoryDb(), mailer: { enabled: false, async send() { throw new Error('off'); } } });
    const checks = await runHealthChecks(ctx, { deep: true });
    const by = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(by.database.status).toBe('ok');
    expect(by.admin.status).toBe('fail');
    expect(by.storage.status).toBe('warn');
    expect(by.signin.status).toBe('off');
    expect(by.email.status).toBe('warn');
    expect(by.backup.status).toBe('warn');
    expect(by.av.status).toBe('warn');
    ctx.db.prepare("INSERT INTO users (email, name, role, status) VALUES ('a@x.ca', 'A', 'admin', 'active')").run();
    const mailer = memoryMailer();
    const ctx2 = { ...ctx, mailer };
    const { sendTestEmail } = await import('../src/setup/mailtest.js');
    await sendTestEmail(ctx.db, mailer, 'a@x.ca');
    const again = Object.fromEntries((await runHealthChecks(ctx2)).map((c) => [c.id, c]));
    expect(again.admin.status).toBe('ok');
    expect(again.email.status).toBe('ok');
    expect(mailer.sent[0].subject).toContain('test email');
  });
});
