// The setup wizard's API (/api/setup/...), served only while setup is pending (setup/server.ts). Every call but
// /status and /unlock needs the one-time setup code the installer showed, exchanged for a setup session cookie.
// Answers are saved as they are given (setup.json, nothing secret; secrets go straight into secrets.pbe), and
// pilot-binder.env is written once, at Finish, after the whole configuration has been checked.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DB } from '../db/db.js';
import { hashPassword, passwordProblems } from '../security/auth.js';
import { audit } from '../security/audit.js';
import { canLock, isLockedFile, keyCopyText, lockKeyFile } from '../security/keyLock.js';
import { getSettings } from '../lib/settings.js';
import { graphMailer, makeMailer } from '../lib/mailer.js';
import { SharePointStore } from '../storage/sharepoint.js';
import { writeAndReadBack } from '../storage/writeTest.js';
import { appTokenSource, type ClientCreds } from '../security/oauth.js';
import { loadConfig, type Config, type GraphCredentials } from '../config.js';
import {
  readSetupState, writeSetupState, checkSetupCode, readEnvFile, writeEnvFile, readSecrets, writeSecrets, secretsFile,
  writeFileAtomic, ENV_FILE, type SetupState, type SecretKey,
} from './configfiles.js';
import { buildEnv, neededSecrets, type Answers, type AppCredential } from './plan.js';
import { selfSignedCertificate, describeCertificate, certCoversHost } from './x509.js';
import { probeFolder, probeAppCredential, probePublicUrl, judgeCertificate, servedCertificate, sameDisk, type ProbeResult } from './probes.js';
import {
  AdminGraph, startDeviceCode, pollDeviceCode, defaultEndpoints, signInAppDefinition, storageAppDefinition, exchangeScript,
  GraphCallError, type DeviceCode, type M365Endpoints,
} from './m365.js';
import { sendTestEmail, getMailTest } from './mailtest.js';
import { makeScanner } from '../lib/scan.js';
import { VERSION } from '../version.js';
import { brandForEmail } from '../lib/branding.js';

export interface SetupDeps {
  configDir: string;
  dataDir: string;
  db: DB;
  key: Buffer;
  port: number;
  /** Called after Finish has written the configuration and the reply has gone out. */
  onFinish: () => void;
  endpoints?: M365Endpoints;
  /** Waits for Entra to catch up with new apps and grants. Tests make it instant. */
  propagationMs?: number;
}

const COOKIE = 'pb_setup';
const SESSION_HOURS = 8;

class SetupHttpError extends Error { constructor(public statusCode: number, message: string) { super(message); } }
const bad = (msg: string) => new SetupHttpError(400, msg);

interface Session { until: number; graph?: AdminGraph; device?: DeviceCode; lastPoll?: number; who?: Awaited<ReturnType<AdminGraph['whoAmI']>> }

export async function setupRoutes(app: FastifyInstance, deps: SetupDeps) {
  const { configDir, db, key } = deps;
  const ep = deps.endpoints ?? defaultEndpoints();
  const wait = deps.propagationMs ?? 180_000;
  const sessions = new Map<string, Session>();
  const state = (): SetupState => {
    const s = readSetupState(configDir);
    if (!s) throw new SetupHttpError(409, 'Setup is not open on this server.');
    return s;
  };
  const answers = () => state().answers as Answers;
  const save = (patch: Partial<Answers>) => {
    const s = state();
    s.answers = { ...s.answers, ...patch };
    writeSetupState(configDir, s);
    return s.answers as Answers;
  };
  const envNow = () => readEnvFile(configDir);
  const secretsPath = () => secretsFile() ?? path.join(configDir, 'secrets.pbe');
  const saveSecret = (k: SecretKey, v: string | undefined) => {
    const cur = readSecrets(key, secretsPath());
    if (v) cur[k] = v; else delete cur[k];
    writeSecrets(key, cur, secretsPath());
  };
  const hasSecret = (k: SecretKey) => !!readSecrets(key, secretsPath())[k];
  const log = (action: string, detail?: unknown) => audit(db, { actorLabel: 'setup wizard', action, detail });

  const session = (req: FastifyRequest): Session => {
    const t = req.cookies[COOKIE];
    const s = t ? sessions.get(t) : undefined;
    if (!s || s.until < Date.now()) throw new SetupHttpError(401, 'Enter the setup code first.');
    return s;
  };

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    reply.code(status).send({ error: err instanceof GraphCallError || status < 500 || err instanceof Error ? err.message : 'Something went wrong.' });
  });

  // --- Open the wizard -----------------------------------------------------------------------------------------

  app.get('/api/setup/status', async (req) => {
    const s = readSetupState(configDir);
    const t = req.cookies[COOKIE];
    return { setup: true, pending: !!s?.pending, unlocked: !!(t && sessions.get(t)?.until! > Date.now()), version: VERSION, lastStartError: s?.lastStartError ?? null };
  });

  app.post('/api/setup/unlock', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const { code } = z.object({ code: z.string().min(4).max(40) }).parse(req.body);
    const s = state();
    if (!checkSetupCode(s, code)) { log('setup.unlock_failed', { ip: req.ip }); throw new SetupHttpError(403, 'That setup code is not right. Get a new one on the server with: .\\pb.cmd setup-code'); }
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, { until: Date.now() + SESSION_HOURS * 3600_000 });
    reply.setCookie(COOKIE, token, { httpOnly: true, secure: true, sameSite: 'strict', path: '/api/setup' });
    log('setup.unlocked', { ip: req.ip });
    return { ok: true };
  });

  app.addHook('preHandler', async (req) => {
    if (!req.url.startsWith('/api/setup/') || req.url.startsWith('/api/setup/status') || req.url.startsWith('/api/setup/unlock')) return;
    session(req);
  });

  // --- Everything the wizard shows -----------------------------------------------------------------------------

  app.get('/api/setup/state', async () => {
    const s = state();
    const env = envNow();
    const a = s.answers as Answers;
    const fqdn = s.fqdn || os.hostname();
    const port = a.company?.port ?? Number(env.get('PB_PORT') ?? deps.port);
    const admins = db.prepare("SELECT id, email, name FROM users WHERE role = 'admin' ORDER BY id").all();
    const secrets = Object.keys(readSecrets(key, secretsPath()));
    const defender = process.platform === 'win32' && fs.existsSync(process.env.PB_DEFENDER_PATH ?? 'C:\\Program Files\\Windows Defender\\MpCmdRun.exe');
    return {
      answers: a,
      keyBackedUpAt: s.keyBackedUpAt ?? null,
      lastStartError: s.lastStartError ?? null,
      secretsSaved: secrets,
      admins,
      machine: { hostname: os.hostname(), fqdn, platform: process.platform, user: safeUser() },
      paths: { configDir, dataDir: deps.dataDir, masterKey: env.get('PB_MASTER_KEY_FILE') ?? path.join(configDir, 'master.key'), backupDir: env.get('PB_BACKUP_DIR') ?? path.join(path.dirname(deps.dataDir), 'backups') },
      defaults: {
        company: a.company ?? { name: getCompany(db) ?? '', timezone: env.get('PB_TIMEZONE') ?? 'America/Winnipeg', publicUrl: env.get('PB_PUBLIC_URL') ?? `https://${fqdn}:${port}`, port },
        backupDir: a.backups?.dir ?? env.get('PB_BACKUP_DIR') ?? '',
        av: a.av?.mode ?? (env.get('PB_AV_SCAN') === 'defender' || defender ? 'defender' : 'off'),
      },
      defenderAvailable: defender,
      env: Object.fromEntries(envNow()),
      setupClientId: ep.clientId,
    };
  });

  // --- 1. Company and address ----------------------------------------------------------------------------------

  app.put('/api/setup/company', async (req) => {
    const b = z.object({
      name: z.string().trim().min(2).max(120),
      timezone: z.string().refine((tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, 'Not a time zone, use for example America/Winnipeg'),
      publicUrl: z.string().trim().url().refine((u) => u.startsWith('https://'), 'The address must start with https://'),
      port: z.number().int().min(1).max(65535),
    }).parse(req.body);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('company', ?)").run(JSON.stringify({ name: b.name }));
    const a = save({ company: { ...b, publicUrl: new URL(b.publicUrl).origin, logo: answers().company?.logo } });
    log('setup.company', { name: b.name, publicUrl: a.company!.publicUrl });
    return { ok: true, answers: a };
  });

  app.put('/api/setup/logo', async (req) => {
    const { image } = z.object({ image: z.string().max(3_000_000) }).parse(req.body);
    const buf = Buffer.from(image.replace(/^data:[^,]*,/, ''), 'base64');
    const png = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const jpg = buf[0] === 0xff && buf[1] === 0xd8;
    if (!png && !jpg) throw bad('Use a PNG or JPEG image.');
    if (buf.length > 2_000_000) throw bad('Use an image under 2 MB.');
    const dir = path.join(deps.dataDir, 'branding');
    fs.rmSync(dir, { recursive: true, force: true });
    writeFileAtomic(path.join(dir, png ? 'logo.png' : 'logo.jpg'), buf);
    const a = answers();
    if (a.company) save({ company: { ...a.company, logo: true } });
    return { ok: true };
  });

  app.get('/api/setup/logo', async (_req, reply) => {
    const f = customLogo(deps.dataDir);
    if (!f) return reply.code(404).send({ error: 'No logo uploaded' });
    return reply.type(f.endsWith('.png') ? 'image/png' : 'image/jpeg').send(fs.readFileSync(f));
  });

  // --- 2. First administrator ------------------------------------------------------------------------------------

  app.put('/api/setup/admin', async (req) => {
    const b = z.object({ name: z.string().trim().min(2).max(120), email: z.string().trim().email().max(200), password: z.string().max(256) }).parse(req.body);
    const problem = passwordProblems(b.password, getSettings(db).minPasswordLength);
    if (problem) throw bad(problem);
    const hash = await hashPassword(b.password);
    let u = db.prepare('SELECT id FROM users WHERE email = ?').get(b.email) as { id: number } | undefined;
    const prev = answers().admin;
    if (!u && prev && db.prepare('SELECT id FROM users WHERE id = ?').get(prev.userId)) u = { id: prev.userId }; // changed their mind about the email
    if (u) db.prepare("UPDATE users SET email = ?, name = ?, role = 'admin', fleet = NULL, status = 'active', password_hash = ?, failed_attempts = 0 WHERE id = ?").run(b.email, b.name, hash, u.id);
    else u = { id: Number(db.prepare("INSERT INTO users (email, name, role, status, password_hash) VALUES (?, ?, 'admin', 'active', ?)").run(b.email, b.name, hash).lastInsertRowid) };
    audit(db, { actorLabel: 'setup wizard', action: 'user.admin_created', entity: 'user', entityId: u.id });
    return { ok: true, answers: save({ admin: { userId: u.id, email: b.email, name: b.name } }) };
  });

  // --- 3. Master key -----------------------------------------------------------------------------------------------

  // The one time the key can be downloaded from the web: during setup, by the person holding the setup code,
  // so it can go straight into the vault. Afterwards it is only on the server, readable by administrators.
  app.get('/api/setup/master-key', async (_req, reply) => {
    log('setup.master_key_downloaded');
    reply.header('content-disposition', `attachment; filename="pilot-binder-master-key-${os.hostname()}.txt"`);
    return reply.type('text/plain').send(keyCopyText(deps.key, os.hostname()));
  });

  app.post('/api/setup/master-key/confirm', async () => {
    const s = state();
    s.keyBackedUpAt = new Date().toISOString();
    writeSetupState(configDir, s);
    log('setup.master_key_confirmed');
    // A copy is stored, so the file on the server can be locked to it. If Windows refuses, the key keeps working as it
    // is and Server health says so.
    const file = envNow().get('PB_MASTER_KEY_FILE') ?? path.join(configDir, 'master.key');
    if (canLock() && fs.existsSync(file) && !isLockedFile(file)) {
      try { lockKeyFile(file, deps.key); log('security.master_key_locked'); } catch (e) { app.log.warn(e, 'The master key file could not be locked to this server.'); }
    }
    return { ok: true, keyBackedUpAt: s.keyBackedUpAt };
  });

  // --- 4. HTTPS certificate -------------------------------------------------------------------------------------------

  const currentCert = async () => {
    const a = answers();
    const env = envNow();
    const publicUrl = a.company?.publicUrl ?? env.get('PB_PUBLIC_URL') ?? `https://localhost:${deps.port}`;
    const chosen = a.tls ?? (env.get('PB_TLS_PFX') ? { kind: 'pfx' as const, pfx: env.get('PB_TLS_PFX') } : { kind: 'selfsigned' as const, cert: env.get('PB_TLS_CERT'), key: env.get('PB_TLS_KEY') });
    let info: ReturnType<typeof describeCertificate> | null = null;
    if (chosen.kind === 'pfx' && chosen.pfx) info = await pfxCertificate(fs.readFileSync(chosen.pfx), readSecrets(key, secretsPath()).PB_TLS_PFX_PASSPHRASE);
    else if (chosen.cert && fs.existsSync(chosen.cert)) info = describeCertificate(fs.readFileSync(chosen.cert));
    const verdict = info ? judgeCertificate(info, publicUrl) : { ok: false, detail: 'No certificate yet.' };
    return { kind: chosen.kind, publicUrl, info: info && { subject: info.subject, issuer: info.issuer, names: info.names, validTo: info.validTo, selfSigned: info.selfSigned }, verdict };
  };
  app.get('/api/setup/tls', async () => currentCert());

  app.post('/api/setup/tls/selfsigned', async () => {
    const a = answers();
    const s = state();
    const host = new URL(a.company?.publicUrl ?? `https://${s.fqdn ?? os.hostname()}`).hostname;
    const names = [...new Set([host, s.fqdn, os.hostname(), 'localhost', '127.0.0.1'].filter((n): n is string => !!n).map((n) => n.toLowerCase()))];
    const dir = path.join(configDir, 'tls');
    const crt = path.join(dir, 'selfsigned.crt'), keyFile = path.join(dir, 'selfsigned.key');
    // Keep the temporary certificate the browser already accepted when it still fits: a new one makes every browser
    // that opened setup warn again (and one that remembered the old one may refuse the page outright).
    const reused = reusableSelfSigned(crt, keyFile, names);
    if (!reused) {
      const c = selfSignedCertificate({ commonName: host, organisation: getCompany(db) ?? 'PTR', names, days: 825 });
      writeFileAtomic(crt, c.certPem);
      writeFileAtomic(keyFile, c.keyPem);
    }
    save({ tls: { kind: 'selfsigned', cert: crt, key: keyFile, summary: `Self-signed for ${names.join(', ')}` } });
    saveSecret('PB_TLS_PFX_PASSPHRASE', undefined);
    log('setup.tls', { kind: 'selfsigned', names, reused });
    return currentCert();
  });

  app.post('/api/setup/tls/upload', async (req) => {
    const b = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('pem'), cert: z.string().max(200_000), key: z.string().max(200_000) }),
      z.object({ kind: z.literal('pfx'), pfx: z.string().max(400_000), passphrase: z.string().max(500) }),
    ]).parse(req.body);
    const host = new URL(answers().company?.publicUrl ?? envNow().get('PB_PUBLIC_URL') ?? 'https://localhost').hostname;
    const dir = path.join(configDir, 'tls');
    if (b.kind === 'pem') {
      let info: ReturnType<typeof describeCertificate>;
      try { info = describeCertificate(b.cert); } catch { throw bad('The certificate is not a PEM certificate (it should start with -----BEGIN CERTIFICATE-----).'); }
      let pk: crypto.KeyObject;
      try { pk = crypto.createPrivateKey(b.key); } catch { throw bad('The private key is not a PEM private key, or it is protected with a password (use the .pfx option instead).'); }
      if (!info.x509.checkPrivateKey(pk)) throw bad('That private key does not belong to that certificate.');
      if (!certCoversHost(info.names, host)) throw bad(`This certificate is for ${info.names.join(', ') || info.subject}, not ${host}. Change the address in step 1 or use another certificate.`);
      writeFileAtomic(path.join(dir, 'company.crt'), b.cert.trim() + '\n');
      writeFileAtomic(path.join(dir, 'company.key'), pk.export({ type: 'pkcs8', format: 'pem' }) as string);
      save({ tls: { kind: 'pem', cert: path.join(dir, 'company.crt'), key: path.join(dir, 'company.key'), summary: `${info.subject}, issued by ${info.issuer}` } });
      saveSecret('PB_TLS_PFX_PASSPHRASE', undefined);
    } else {
      const buf = Buffer.from(b.pfx.replace(/^data:[^,]*,/, ''), 'base64');
      const info = await pfxCertificate(buf, b.passphrase);
      if (!info) throw bad('Could not open that .pfx file with that password.');
      if (!certCoversHost(info.names, host)) throw bad(`This certificate is for ${info.names.join(', ') || info.subject}, not ${host}.`);
      writeFileAtomic(path.join(dir, 'company.pfx'), buf);
      saveSecret('PB_TLS_PFX_PASSPHRASE', b.passphrase);
      save({ tls: { kind: 'pfx', pfx: path.join(dir, 'company.pfx'), summary: `${info.subject}, issued by ${info.issuer}` } });
    }
    log('setup.tls', { kind: b.kind });
    return currentCert();
  });

  // --- 5. Microsoft 365 -------------------------------------------------------------------------------------------------

  const m365 = () => answers().m365 ?? { mode: 'off' as const };
  const saveM365 = (patch: Partial<NonNullable<Answers['m365']>>) => save({ m365: { ...m365(), ...patch } });
  const publicUrl = () => answers().company?.publicUrl ?? envNow().get('PB_PUBLIC_URL') ?? `https://localhost:${deps.port}`;
  const creds = (tenantId: string, c: AppCredential, secret: SecretKey): ClientCreds & GraphCredentials => ({
    tenantId, clientId: c.appId, authorityHost: ep.authorityHost, graphBase: ep.graphBase,
    ...(c.useSecret ? { clientSecret: readSecrets(key, secretsPath())[secret] } : { certPath: c.certKeyFile, certThumbprint: c.thumbprint }),
  });
  /** A certificate credential made on this server for one of the two apps. */
  const makeAppCert = (which: 'signin' | 'storage') => {
    const host = new URL(publicUrl()).hostname;
    const c = selfSignedCertificate({ commonName: `Pilot Binder ${which === 'signin' ? 'sign-in' : 'storage'} (${host})`, days: 730 });
    const dir = path.join(configDir, which === 'signin' ? 'entra' : 'graph');
    const keyFile = path.join(dir, `${which}.key`);
    writeFileAtomic(keyFile, c.keyPem);
    writeFileAtomic(path.join(dir, `${which}.crt`), c.certPem);
    return { ...c, keyFile };
  };
  const appCert = (which: 'signin' | 'storage') => {
    const dir = path.join(configDir, which === 'signin' ? 'entra' : 'graph');
    const crt = path.join(dir, `${which}.crt`), keyFile = path.join(dir, `${which}.key`);
    if (fs.existsSync(crt) && fs.existsSync(keyFile)) {
      const x = new crypto.X509Certificate(fs.readFileSync(crt));
      if (Date.parse(x.validTo) > Date.now() + 30 * 86_400_000) return { keyFile, thumbprint: x.fingerprint.replace(/:/g, ''), derBase64: x.raw.toString('base64'), notAfter: new Date(x.validTo) };
    }
    return makeAppCert(which);
  };

  app.put('/api/setup/m365/mode', async (req) => {
    const b = z.object({ mode: z.enum(['auto', 'manual', 'off']), useSignIn: z.boolean().default(true), useSharePoint: z.boolean().default(true) }).parse(req.body);
    return { ok: true, answers: saveM365(b) };
  });

  app.post('/api/setup/m365/signin/start', async (req) => {
    const s = session(req);
    s.device = await startDeviceCode(ep);
    s.graph = undefined; s.who = undefined; s.lastPoll = 0;
    return { userCode: s.device.userCode, verificationUri: s.device.verificationUri, expiresAt: s.device.expiresAt, interval: s.device.interval };
  });

  app.get('/api/setup/m365/signin/poll', async (req) => {
    const s = session(req);
    if (s.graph && s.who) return { state: 'done', who: s.who };
    if (!s.device) return { state: 'idle' };
    if (Date.now() > s.device.expiresAt) { s.device = undefined; return { state: 'expired' }; }
    if (Date.now() - (s.lastPoll ?? 0) < s.device.interval * 1000) return { state: 'pending' };
    s.lastPoll = Date.now();
    const r = await pollDeviceCode(ep, s.device).catch((e) => { s.device = undefined; throw bad((e as Error).message); });
    if (r.state === 'pending') return { state: 'pending' };
    s.graph = new AdminGraph(ep, r.token);
    s.who = await s.graph.whoAmI();
    s.device = undefined;
    saveM365({ tenantId: s.who.tenantId, tenantName: s.who.tenantName, signedInAs: s.who.upn });
    log('setup.m365_signed_in', { upn: s.who.upn, tenant: s.who.tenantId });
    return { state: 'done', who: s.who };
  });

  const adminGraph = (req: FastifyRequest) => {
    const s = session(req);
    if (!s.graph) throw bad('Sign in to Microsoft 365 first.');
    return s.graph;
  };

  /** Creates (or updates) both app registrations with certificates made here, and grants admin consent. */
  app.post('/api/setup/m365/apps', async (req) => {
    const g = adminGraph(req);
    const m = m365();
    const steps: string[] = [];
    const host = new URL(publicUrl()).hostname;
    const gp = await g.graphPrincipal();
    const result: Partial<NonNullable<Answers['m365']>> = { mode: 'auto', tenantId: g.tenantId || m.tenantId };
    if (m.useSignIn !== false) {
      const cert = appCert('signin');
      const redirectUri = `${publicUrl()}/api/auth/entra/callback`;
      const a = await g.upsertApplication(signInAppDefinition({ name: `Pilot Binder sign-in (${host})`, redirectUri, cert, scopeIds: { openid: gp.scope('openid'), profile: gp.scope('profile'), email: gp.scope('email') } }));
      steps.push(`${a.created ? 'Created' : 'Updated'} the app registration "Pilot Binder sign-in (${host})", redirect address ${redirectUri}, with a certificate made on this server.`);
      const sp = await g.ensureServicePrincipal(a.appId);
      await g.grantDelegated(sp, gp.id, 'openid profile email');
      steps.push('Granted admin consent for sign-in (openid, profile, email).');
      result.signIn = { appId: a.appId, spId: sp, certKeyFile: cert.keyFile, thumbprint: cert.thumbprint };
    }
    {
      const cert = appCert('storage');
      const a = await g.upsertApplication(storageAppDefinition({ name: `Pilot Binder storage (${host})`, cert, sitesSelectedId: gp.role('Sites.Selected') }));
      steps.push(`${a.created ? 'Created' : 'Updated'} the app registration "Pilot Binder storage (${host})" with the Sites.Selected permission (no site until one is granted).`);
      const sp = await g.ensureServicePrincipal(a.appId);
      await g.grantAppRole(sp, gp.id, gp.role('Sites.Selected'));
      steps.push('Granted admin consent for Sites.Selected.');
      result.storage = { appId: a.appId, spId: sp, certKeyFile: cert.keyFile, thumbprint: cert.thumbprint };
    }
    // New apps take a minute or two to work everywhere in Entra: wait for both to be usable before saying so.
    for (const [label, c] of [['Sign-in', result.signIn], ['Storage', result.storage]] as const) {
      if (!c) continue;
      const p = await probeAppCredential(creds(result.tenantId!, c, 'PB_GRAPH_CLIENT_SECRET'), { waitMs: wait });
      c.ok = p.ok; c.detail = p.detail;
      steps.push(`${label} app: ${p.detail}`);
    }
    const a = saveM365(result);
    log('setup.m365_apps', { signIn: result.signIn?.appId, storage: result.storage?.appId });
    return { ok: !!(result.storage?.ok && (!result.signIn || result.signIn.ok)), steps, answers: a };
  });

  app.get('/api/setup/m365/sites', async (req) => {
    const { q, url } = z.object({ q: z.string().max(200).optional(), url: z.string().max(500).optional() }).parse(req.query);
    const s = session(req);
    if (s.graph) return url ? [await s.graph.siteByUrl(url)] : s.graph.searchSites(q ?? '');
    // Entered by hand: the storage app can only see a site already granted to it.
    if (!url) throw bad('Type the site address, for example https://contoso.sharepoint.com/sites/FlightOps.');
    const m = m365();
    if (!m.storage || !m.tenantId) throw bad('Enter and check the storage app first.');
    const g = appGraph(creds(m.tenantId, m.storage, 'PB_GRAPH_CLIENT_SECRET'));
    const u = new URL(url);
    const site = await g(`/sites/${u.hostname}:${u.pathname.replace(/\/$/, '') || '/'}?$select=id,displayName,webUrl`).catch((e) => {
      throw bad(`${(e as Error).message}${/403/.test((e as Error).message) ? ' The site has not been granted to the storage app yet (docs/INSTALL.md step 4).' : ''}`);
    });
    return [{ id: site.id, name: site.displayName, url: site.webUrl }];
  });

  app.get('/api/setup/m365/sites/:id/libraries', async (req) => {
    const { id } = req.params as { id: string };
    const s = session(req);
    if (s.graph) return s.graph.libraries(id);
    const m = m365();
    if (!m.storage || !m.tenantId) throw bad('Enter and check the storage app first.');
    const r = await appGraph(creds(m.tenantId, m.storage, 'PB_GRAPH_CLIENT_SECRET'))(`/sites/${encodeURIComponent(id)}/drives?$select=id,name,webUrl,driveType`);
    return (r.value as any[]).filter((d) => d.driveType === 'documentLibrary').map((d) => ({ id: d.id, name: d.name, url: d.webUrl }));
  });

  /** Chooses the library, grants the storage app write access to that site (automatic mode) and tests it. */
  app.post('/api/setup/m365/sharepoint', async (req) => {
    const b = z.object({ siteId: z.string().min(3), siteName: z.string(), siteUrl: z.string(), driveId: z.string().min(3), driveName: z.string(), root: z.string().trim().min(1).max(100).default('Pilot Binders') }).parse(req.body);
    const s = session(req);
    const m = m365();
    if (!m.storage || !m.tenantId) throw bad('Set up the storage app first.');
    const notes: string[] = [];
    if (s.graph && m.mode === 'auto') {
      try {
        const r = await s.graph.grantSite(b.siteId, m.storage.appId, `Pilot Binder storage (${new URL(publicUrl()).hostname})`);
        notes.push(r === 'already' ? 'The storage app already had write access to this site.' : 'Gave the storage app write access to this one site.');
      } catch (e) {
        if (e instanceof GraphCallError && e.status === 403) {
          throw bad(`Microsoft refused to grant the site (403). The person signed in must be a SharePoint Administrator (or Global Administrator) AND a member of the site "${b.siteName}". Add yourself to the site and try again, or have a SharePoint admin run:\n` +
            `Grant-PnPAzureADAppSitePermission -AppId ${m.storage.appId} -DisplayName "Pilot Binder storage" -Site ${b.siteUrl} -Permissions Write`);
        }
        throw e;
      }
    }
    const root = b.root.replace(/^\/+|\/+$/g, '');
    const store = new SharePointStore({ graph: creds(m.tenantId, m.storage, 'PB_GRAPH_CLIENT_SECRET'), siteId: b.siteId, driveId: b.driveId, rootFolder: root, encryptFiles: false });
    const t = await storageWriteTest(store, s.graph ? wait : 0);
    notes.push(t.detail);
    const a = saveM365({ sharepoint: { ...b, root, ok: t.ok, detail: t.detail }, useSharePoint: true });
    log('setup.sharepoint', { site: b.siteUrl, library: b.driveName, ok: t.ok });
    return { ok: t.ok, notes, answers: a };
  });

  // Entered by hand (or the company blocks the automatic sign-in).
  app.post('/api/setup/m365/manual', async (req) => {
    const b = z.object({
      tenantId: z.string().trim().regex(/^[0-9a-f-]{36}$/i, 'The tenant ID is a GUID, like 72f988bf-86f1-41af-91ab-2d7cd011db47'),
      useSignIn: z.boolean(), useSharePoint: z.boolean(),
      signInClientId: z.string().trim().optional(), signInSecret: z.string().optional(), signInCredential: z.enum(['cert', 'secret']).default('cert'),
      storageClientId: z.string().trim().optional(), storageSecret: z.string().optional(), storageCredential: z.enum(['cert', 'secret']).default('cert'),
    }).parse(req.body);
    const guid = /^[0-9a-f-]{36}$/i;
    const out: { signIn?: ProbeResult; storage?: ProbeResult } = {};
    const patch: Partial<NonNullable<Answers['m365']>> = { mode: 'manual', tenantId: b.tenantId, useSignIn: b.useSignIn, useSharePoint: b.useSharePoint };
    const one = async (which: 'signin' | 'storage', clientId: string | undefined, cred: 'cert' | 'secret', secret: string | undefined, secretKey: SecretKey) => {
      if (!clientId || !guid.test(clientId)) throw bad(`The ${which === 'signin' ? 'sign-in' : 'storage'} app's client ID is a GUID from its Overview page.`);
      if (cred === 'secret') {
        if (secret) saveSecret(secretKey, secret);
        else if (!hasSecret(secretKey)) throw bad(`Paste the ${which === 'signin' ? 'sign-in' : 'storage'} app's client secret (its Value, not its ID).`);
      }
      const c: AppCredential = cred === 'secret' ? { appId: clientId, useSecret: true } : (() => { const k = appCert(which); return { appId: clientId, certKeyFile: k.keyFile, thumbprint: k.thumbprint }; })();
      const p = await probeAppCredential(creds(b.tenantId, c, secretKey));
      c.ok = p.ok; c.detail = p.detail;
      return { c, p };
    };
    if (b.useSignIn) { const r = await one('signin', b.signInClientId, b.signInCredential, b.signInSecret, 'PB_ENTRA_CLIENT_SECRET'); patch.signIn = r.c; out.signIn = r.p; }
    if (b.useSharePoint || b.storageClientId) { const r = await one('storage', b.storageClientId, b.storageCredential, b.storageSecret, 'PB_GRAPH_CLIENT_SECRET'); patch.storage = r.c; out.storage = r.p; }
    const a = saveM365(patch);
    log('setup.m365_manual', { signIn: patch.signIn?.appId, storage: patch.storage?.appId, ok: [out.signIn?.ok, out.storage?.ok] });
    return { ok: Object.values(out).every((p) => p?.ok), results: out, answers: a };
  });

  /** The public half of a certificate made here, to upload in Entra under Certificates & secrets. */
  app.get('/api/setup/m365/cert/:which', async (req, reply) => {
    const which = (req.params as { which: string }).which === 'signin' ? 'signin' : 'storage';
    const c = appCert(which);
    reply.header('content-disposition', `attachment; filename="pilot-binder-${which}.cer"`);
    return reply.type('application/pkix-cert').send(Buffer.from(c.derBase64, 'base64'));
  });

  // --- 6. Email -------------------------------------------------------------------------------------------------------------

  app.put('/api/setup/mail', async (req) => {
    const b = z.object({
      mode: z.enum(['graph', 'smtp', 'off']),
      from: z.string().trim().email().optional(),
      smtpHost: z.string().trim().max(200).optional(), smtpPort: z.number().int().min(1).max(65535).optional(), smtpSecure: z.boolean().optional(),
      smtpUser: z.string().trim().max(200).optional(), smtpPass: z.string().max(500).optional(), smtpFrom: z.string().trim().max(200).optional(),
    }).parse(req.body);
    if (b.mode === 'graph' && !b.from) throw bad('Type the mailbox reminders are sent from, for example pilotbinder@company.ca.');
    if (b.mode === 'graph' && !m365().storage) throw bad('Email through Microsoft 365 uses the storage app: set up Microsoft 365 first, or use SMTP.');
    if (b.mode === 'smtp' && !b.smtpHost) throw bad('Type the SMTP server.');
    if (b.mode === 'smtp' && b.smtpPass) saveSecret('PB_SMTP_PASS', b.smtpPass);
    const { smtpPass: _drop, ...rest } = b;
    return { ok: true, answers: save({ mail: rest }) };
  });

  app.get('/api/setup/mail/script', async () => {
    const m = m365();
    const mail = answers().mail;
    if (!m.storage || !mail?.from) throw bad('Choose Microsoft 365 email and the mailbox first.');
    return { script: exchangeScript({ storageAppId: m.storage.appId, storageSpId: m.storage.spId ?? '<object ID from Enterprise applications > Pilot Binder storage>', mailbox: mail.from, appName: `Pilot Binder storage (${new URL(publicUrl()).hostname})` }) };
  });

  app.post('/api/setup/mail/test', async (req) => {
    const { to } = z.object({ to: z.string().trim().email() }).parse(req.body);
    const mail = answers().mail;
    const m = m365();
    const brand = () => brandForEmail(db, deps.dataDir);
    let mailer;
    if (mail?.mode === 'graph' && mail.from && m.storage && m.tenantId) mailer = graphMailer(mail.from, creds(m.tenantId, m.storage, 'PB_GRAPH_CLIENT_SECRET'), brand);
    else if (mail?.mode === 'smtp' && mail.smtpHost) mailer = makeMailer({ smtp: { host: mail.smtpHost, port: mail.smtpPort ?? 587, secure: !!mail.smtpSecure, user: mail.smtpUser, pass: readSecrets(key, secretsPath()).PB_SMTP_PASS, from: mail.smtpFrom || mail.smtpUser || 'PTR <no-reply@localhost>' } } as Config, brand);
    else throw bad('Save the email settings first.');
    const t = await sendTestEmail(db, mailer, to, getCompany(db) ?? 'PTR');
    return t;
  });
  app.get('/api/setup/mail/test', async () => getMailTest(db));

  // --- 7. Backups ---------------------------------------------------------------------------------------------------------

  app.put('/api/setup/backups', async (req) => {
    const b = z.object({ dir: z.string().trim().min(3).max(500), offsiteDir: z.string().trim().max(500).optional(), appendOnly: z.boolean().optional(), spFolder: z.string().trim().max(200).optional(), spDriveId: z.string().trim().max(200).optional() }).parse(req.body);
    const inside = (a: string, p: string) => { const r = path.relative(p, a); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
    if (inside(path.resolve(b.dir), deps.dataDir)) throw bad('The backup folder cannot be inside the data folder.');
    if (b.offsiteDir && (inside(path.resolve(b.offsiteDir), deps.dataDir) || inside(path.resolve(b.offsiteDir), path.resolve(b.dir)) || inside(path.resolve(b.dir), path.resolve(b.offsiteDir)))) throw bad('The off-site folder must be a separate place (another machine), not inside the data or backup folder.');
    if (b.spFolder && m365().sharepoint && b.spFolder.replace(/^\/+|\/+$/g, '') === m365().sharepoint!.root && !b.spDriveId) throw bad('The SharePoint backup folder cannot be the binder folder itself.');
    const prev = answers().backups;
    return { ok: true, answers: save({ backups: { ...b, offsiteDir: b.offsiteDir || undefined, spFolder: b.spFolder || undefined, tested: prev?.tested } }) };
  });

  app.post('/api/setup/backups/test', async (req) => {
    const { target } = z.object({ target: z.enum(['dir', 'offsite', 'sharepoint']) }).parse(req.body);
    const b = answers().backups;
    if (!b) throw bad('Save the backup settings first.');
    let r: ProbeResult;
    if (target === 'dir') {
      r = probeFolder(b.dir);
      if (r.ok && sameDisk(b.dir, deps.dataDir)) r = { ok: true, warn: true, detail: `${r.detail} But it is on the same disk as the data: if that disk fails, both are lost. Use another disk, and an off-site copy.` };
    } else if (target === 'offsite') {
      if (!b.offsiteDir) throw bad('Type the off-site folder first.');
      r = probeFolder(b.offsiteDir, { appendOnly: b.appendOnly });
    } else {
      const m = m365();
      if (!b.spFolder || !m.storage || !m.tenantId || !m.sharepoint) throw bad('Connect SharePoint and type the backup folder first.');
      r = await storageWriteTest(new SharePointStore({ graph: creds(m.tenantId, m.storage, 'PB_GRAPH_CLIENT_SECRET'), siteId: m.sharepoint.siteId, driveId: b.spDriveId || m.sharepoint.driveId, rootFolder: b.spFolder.replace(/^\/+|\/+$/g, ''), encryptFiles: false }), 0);
    }
    save({ backups: { ...b, tested: { ...(b.tested ?? {}), [target]: { ok: r.ok, detail: r.detail, at: new Date().toISOString() } } } });
    return r;
  });

  // --- 8. Outside access, virus scan ---------------------------------------------------------------------------------------

  app.put('/api/setup/access', async (req) => {
    const b = z.object({
      mode: z.enum(['appproxy', 'vpn', 'later']), signIn: z.enum(['microsoft', 'both']).optional(),
      signUrl: z.string().trim().max(200).optional().or(z.literal('')), signPort: z.number().int().min(1).max(65535).optional(),
    }).parse(req.body);
    const signUrl = b.signUrl ? b.signUrl.replace(/\/+$/, '') : undefined;
    if (signUrl) {
      let u: URL;
      try { u = new URL(signUrl); } catch { throw bad('The signing address is not a web address (for example https://sign.example.ca).'); }
      if (u.protocol !== 'https:') throw bad('The signing address must start with https://.');
      if (u.origin === new URL(publicUrl()).origin) throw bad('The signing address must be different from the main address in step 1.');
      if (!b.signPort) throw bad('Choose the port for the signing address.');
      if (b.signPort === (answers().company?.port ?? 8443)) throw bad('The signing port must be different from the main port.');
    }
    return { ok: true, answers: save({ access: { ...answers().access, mode: b.mode, signIn: b.signIn, signUrl, signPort: signUrl ? b.signPort : undefined } }) };
  });
  app.post('/api/setup/access/test', async () => {
    const r = await probePublicUrl(publicUrl());
    save({ access: { ...answers().access, mode: answers().access?.mode ?? 'later', test: { ok: r.ok, detail: r.detail, at: new Date().toISOString() } } });
    return r;
  });

  app.put('/api/setup/av', async (req) => {
    const b = z.object({ mode: z.enum(['defender', 'off']) }).parse(req.body);
    return { ok: true, answers: save({ av: b }) };
  });
  app.post('/api/setup/av/test', async () => {
    const mode = answers().av?.mode ?? 'off';
    if (mode === 'off') return { ok: false, detail: 'Scanning is off.' };
    try {
      const r = await makeScanner({ mode, workDir: path.join(deps.dataDir, 'scan') }).scan(Buffer.from('PTR scanner self-test'));
      return { ok: r.clean, detail: r.clean ? `Microsoft Defender scanned a test file as this service (${safeUser()}).` : 'Defender flagged a harmless test file.' };
    } catch (e) { return { ok: false, detail: (e as Error).message }; }
  });

  // --- 9. Review and finish --------------------------------------------------------------------------------------------------

  app.get('/api/setup/review', async () => {
    const a = answers();
    const env = buildEnv(envNow(), a, configDir);
    return { env: Object.fromEntries(env), secrets: neededSecrets(a), problems: await problems(a, env), cert: await currentCert() };
  });

  const problems = async (a: Answers, env: Map<string, string>) => {
    const p: { step: string; level: 'stop' | 'warn'; text: string }[] = [];
    if (!a.company) p.push({ step: 'company', level: 'stop', text: 'Enter the company details and the address people will use.' });
    if (!db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND password_hash IS NOT NULL").get()) p.push({ step: 'admin', level: 'stop', text: 'Create the first administrator.' });
    if (!state().keyBackedUpAt) p.push({ step: 'key', level: 'warn', text: 'Nobody has confirmed a copy of the master key is in the vault.' });
    const missing = neededSecrets(a).filter((k) => !hasSecret(k as SecretKey));
    if (missing.length) p.push({ step: 'm365', level: 'stop', text: `Missing ${missing.join(', ')}: enter it again.` });
    const m = a.m365;
    if (m && m.mode !== 'off') {
      if (m.useSignIn && !m.signIn?.ok) p.push({ step: 'm365', level: 'warn', text: 'The Microsoft sign-in app has not passed its check.' });
      if (m.useSharePoint && !m.sharepoint?.ok) p.push({ step: 'm365', level: m.sharepoint ? 'warn' : 'stop', text: m.sharepoint ? 'The SharePoint write test has not passed.' : 'Choose the SharePoint library, or turn SharePoint off for now.' });
    }
    if (env.get('PB_STORAGE') !== 'sharepoint') p.push({ step: 'm365', level: 'warn', text: 'Documents will be kept on this server only, not in SharePoint.' });
    if (!a.mail || a.mail.mode === 'off') p.push({ step: 'mail', level: 'warn', text: 'No email: reminders and invitations will not be sent.' });
    if (!a.backups) p.push({ step: 'backups', level: 'warn', text: 'Choose where backups go.' });
    else {
      if (!a.backups.tested?.dir?.ok) p.push({ step: 'backups', level: 'warn', text: 'The backup folder has not passed its write test.' });
      if (!a.backups.offsiteDir && !a.backups.spFolder) p.push({ step: 'backups', level: 'warn', text: 'No off-site copy of the backups.' });
    }
    if (env.get('PB_AUTH_MODES') === 'entra' && a.admin) p.push({ step: 'access', level: 'warn', text: `Microsoft accounts only: the administrator signs in with the Microsoft account for ${a.admin.email}. Check that account exists before finishing.` });
    if (a.mail && a.mail.mode !== 'off' && a.access?.mode !== 'vpn' && !env.get('PB_SIGN_URL')) p.push({ step: 'access', level: 'warn', text: 'No signing address: an outside examiner cannot open an emailed signing link (they can still sign in person on a staff tablet).' });
    if ((a.av?.mode ?? env.get('PB_AV_SCAN')) !== 'defender') p.push({ step: 'av', level: 'warn', text: 'Uploads will not be virus-scanned.' });
    const cert = await currentCert();
    if (!cert.verdict.ok) p.push({ step: 'tls', level: 'stop', text: cert.verdict.detail });
    else if ((cert.verdict as ProbeResult).warn) p.push({ step: 'tls', level: 'warn', text: cert.verdict.detail });
    return p;
  };

  app.post('/api/setup/finish', async (req, reply) => {
    const a = answers();
    const env = buildEnv(envNow(), a, configDir);
    const stops = (await problems(a, env)).filter((p) => p.level === 'stop');
    if (stops.length) throw bad(stops.map((s) => s.text).join(' '));
    // Prune secrets no longer used, then prove the whole configuration loads before switching to it.
    const keep = new Set(neededSecrets(a));
    const cur = readSecrets(key, secretsPath());
    writeSecrets(key, Object.fromEntries(Object.entries(cur).filter(([k]) => keep.has(k))), secretsPath());
    try { dryRunConfig(env); } catch (e) { throw bad(`These settings would not start: ${(e as Error).message}`); }
    writeEnvFile(configDir, env);
    const s = state();
    s.pending = false; s.completedAt = new Date().toISOString(); s.lastStartError = undefined; s.codeHash = undefined; s.codeSalt = undefined;
    writeSetupState(configDir, s);
    sessions.clear();
    log('setup.finished', { storage: env.get('PB_STORAGE'), auth: env.get('PB_AUTH_MODES'), mail: a.mail?.mode ?? 'off', publicUrl: env.get('PB_PUBLIC_URL') });
    reply.clearCookie(COOKIE, { path: '/api/setup' });
    reply.send({ ok: true, publicUrl: env.get('PB_PUBLIC_URL'), port: Number(env.get('PB_PORT') ?? deps.port) });
    setTimeout(deps.onFinish, 300);
    return reply;
  });

  /** Loads the configuration exactly as the service will, from a copy of the environment, without keeping it. */
  function dryRunConfig(env: Map<string, string>) {
    const saved = { ...process.env };
    try {
      for (const k of Object.keys(process.env)) if (k.startsWith('PB_') && k !== 'PB_CONFIG_DIR' && k !== 'PB_SECRETS_FILE' && !env.has(k)) delete process.env[k];
      for (const [k, v] of env) process.env[k] = v;
      const cfg = loadConfig();
      if (cfg.tlsCert && !fs.existsSync(cfg.tlsCert)) throw new Error(`${cfg.tlsCert} is missing.`);
      if (cfg.tlsPfx && !fs.existsSync(cfg.tlsPfx)) throw new Error(`${cfg.tlsPfx} is missing.`);
      if (!cfg.tlsCert && !cfg.tlsPfx && !cfg.trustProxy && cfg.host !== '127.0.0.1' && cfg.host !== 'localhost') throw new Error('No HTTPS certificate.');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  }
}

// --- Helpers ----------------------------------------------------------------------------------------------------------

function safeUser() { try { return os.userInfo().username; } catch { return 'the service account'; } }

export function getCompany(db: DB): string | null {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'company'").get() as { value: string } | undefined;
  return r ? (JSON.parse(r.value).name as string) : null;
}

export function customLogo(dataDir: string): string | null {
  for (const f of ['logo.png', 'logo.jpg']) { const p = path.join(dataDir, 'branding', f); if (fs.existsSync(p)) return p; }
  return null;
}

/** Opens a .pfx and reads its certificate, by serving it once on a private local port and looking at it. */
export async function pfxCertificate(pfx: Buffer, passphrase: string | undefined) {
  let ctx: tls.SecureContextOptions;
  try { tls.createSecureContext({ pfx, passphrase }); ctx = { pfx, passphrase }; } catch { return null; }
  const server = tls.createServer(ctx, (s) => s.end());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try { return await servedCertificate((server.address() as { port: number }).port, 'localhost'); }
  finally { server.close(); }
}

/** Graph GET as an app (client credentials). */
function appGraph(c: ClientCreds & GraphCredentials) {
  const tokens = appTokenSource(c, 'https://graph.microsoft.com/.default');
  return async (p: string) => {
    const r = await fetch(`${c.graphBase}${p}`, { headers: { authorization: `Bearer ${await tokens.get()}` }, signal: AbortSignal.timeout(30_000) });
    const body = (await r.json().catch(() => ({}))) as any;
    if (!r.ok) throw new Error(`${r.status} ${body?.error?.code ?? ''}: ${body?.error?.message ?? ''}`.trim());
    return body;
  };
}

/** Writes and reads back a small file through a store, retrying while a fresh site grant spreads (403). */
async function storageWriteTest(store: SharePointStore, waitMs: number): Promise<ProbeResult> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const c = await store.check();
      if (!c.ok) throw new Error(c.detail);
      const r = await writeAndReadBack(store, 'setup-write-test.txt', 'PTR write test');
      if (!r.ok) return { ok: false, detail: 'SharePoint accepted a test file but gave back something different.' };
      return { ok: true, detail: `Wrote and read back a test file in ${r.remotePath ?? 'the library'}.` };
    } catch (e) {
      const msg = (e as Error).message;
      if (/403|401|accessDenied/i.test(msg) && Date.now() < until) { await new Promise((r) => setTimeout(r, 10_000)); continue; }
      return { ok: false, detail: `${msg}${/403|accessDenied/i.test(msg) ? ' The site has not been granted to the storage app (or the grant has not spread yet: try again in a minute).' : ''}` };
    }
  }
}

export type { FastifyReply };

/**
 * Whether the temporary certificate already on disk can stay: self-signed, with its key, for every name needed, and
 * good for at least 90 more days.
 */
export function reusableSelfSigned(crt: string, keyFile: string, names: string[], now = new Date()): boolean {
  try {
    if (!fs.existsSync(crt) || !fs.existsSync(keyFile)) return false;
    const info = describeCertificate(fs.readFileSync(crt));
    if (!info.selfSigned) return false;
    if (!info.x509.checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(keyFile)))) return false;
    if (Date.parse(info.validTo) - now.getTime() < 90 * 86_400_000) return false;
    return names.every((n) => certCoversHost(info.names, n));
  } catch {
    return false;
  }
}
