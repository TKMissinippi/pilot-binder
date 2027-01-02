import fs from 'node:fs';
import path from 'node:path';
import { setTimeZone } from './rules/dates.js';
import { readSecrets } from './setup/configfiles.js';
import { isLockedText, unlockText } from './security/keyLock.js';

// All settings come from environment variables (or a .env-style file the service manager loads).
// Nothing secret has a default: the server refuses to start without a master key.
export interface Config {
  dataDir: string;          // database, encrypted documents, logs
  backupDir: string;        // nightly backups land here (ideally another disk)
  offsite: OffsiteConfig[]; // second copies of every backup, away from this server (lib/offsite.ts)
  binderExportDir?: string; // monthly readable PDF of every binder, for when the app is down (lib/binderExport.ts)
  recordsFolder?: string;   // SharePoint folder for the nightly readable records copy (lib/recordsCopy.ts); SharePoint storage only
  port: number;
  host: string;
  publicUrl: string;        // https://binder.example.local, used in emails and cookies
  // The signing door: a second port that serves only the outside-signing page (an examiner's emailed link), for
  // publishing without Microsoft sign-in in front (INSTALL.md, D2). Nothing else of the app answers there.
  signDoor?: { port: number; url: string };
  masterKey: Buffer;        // 32 bytes, AES-256-GCM key for documents and sensitive fields
  trustProxy: boolean | number | string; // behind a reverse proxy: number of proxy hops, or the proxy's IP/CIDR list (see parseTrustProxy)
  tlsCert?: string;         // optional: serve HTTPS directly
  tlsKey?: string;
  tlsPfx?: string;          // or a PKCS#12 (.pfx) file from the company CA, with PB_TLS_PFX_PASSPHRASE in secrets.pbe
  tlsPfxPassphrase?: string;
  smtp?: { host: string; port: number; secure: boolean; user?: string; pass?: string; from: string };
  graphMail?: { from: string; graph: GraphCredentials }; // email through Microsoft Graph sendMail (recommended on Microsoft 365)
  timezone: string;
  devInsecureCookies: boolean; // only for local testing over http
  storage: StorageConfig;
  entra?: EntraConfig;      // optional: sign in with the company's Microsoft 365 accounts (their MFA applies)
  authModes: ('local' | 'entra')[];
  avScan: { mode: 'off' | 'defender' | 'command'; command?: string }; // virus scan of uploads (lib/scan.ts)
  ocr: boolean;             // read the text in uploads on this server (lib/doctext.ts); PB_OCR=off turns it off
  // PB_BETA=true: the hosted demo (made-up data, access code, banner, reset, nothing real connected). See demo/beta.ts.
  beta?: { accessCode: string };
}

// Where documents go. SharePoint is the primary store in production; 'local' keeps encrypted files on the
// server and is meant for development, testing and as a fallback if Microsoft 365 is not approved.
export type StorageConfig =
  | { kind: 'local' }
  | { kind: 'sharepoint'; graph: GraphCredentials; siteId: string; driveId: string; rootFolder: string; encryptFiles: boolean };

// Where the off-site copies go. keepDays 0 = never remove anything there (append-only).
export type OffsiteConfig = { keepDays: number; keepMonths: number } & (
  | { kind: 'folder'; dir: string }
  | { kind: 'sharepoint'; graph: GraphCredentials; siteId: string; driveId: string; folder: string });

export interface GraphCredentials {
  tenantId: string;
  clientId: string;
  clientSecret?: string;       // simplest; rotate before it expires
  certPath?: string;           // preferred: PEM private key of the certificate uploaded to the app registration
  certThumbprint?: string;     // SHA-1 thumbprint of that certificate (hex, as shown in Entra)
  authorityHost: string;       // https://login.microsoftonline.com
  graphBase: string;           // https://graph.microsoft.com/v1.0
}

export interface EntraConfig {
  tenantId: string;
  clientId: string;
  clientSecret?: string;
  certPath?: string;
  certThumbprint?: string;
  authorityHost: string;
  redirectUri: string;         // <publicUrl>/api/auth/entra/callback
}

// Passwords and client secrets the setup wizard saved, encrypted, in secrets.pbe (setup/configfiles.ts). Read at
// each loadConfig; an environment variable of the same name wins.
let secrets: Record<string, string> = {};
function env(name: string): string | undefined {
  const v = process.env[name] ?? secrets[name];
  return v === undefined || v === '' ? undefined : v;
}
/** A setting from the environment, or else from secrets.pbe (read by the last loadConfig). */
export const settingOrSecret = (name: string) => env(name);
function required(name: string): string {
  const v = env(name);
  if (!v) throw new Error(`${name} must be set.`);
  return v;
}

/** The app registration the server uses for Microsoft Graph (SharePoint storage and email). */
function loadGraphCreds(what: string): GraphCredentials {
  const graph: GraphCredentials = {
    tenantId: required('PB_GRAPH_TENANT_ID'),
    clientId: required('PB_GRAPH_CLIENT_ID'),
    clientSecret: env('PB_GRAPH_CLIENT_SECRET'),
    certPath: env('PB_GRAPH_CERT_KEY_FILE'),
    certThumbprint: env('PB_GRAPH_CERT_THUMBPRINT'),
    authorityHost: env('PB_GRAPH_AUTHORITY') ?? 'https://login.microsoftonline.com',
    graphBase: env('PB_GRAPH_BASE') ?? 'https://graph.microsoft.com/v1.0',
  };
  if (!graph.clientSecret && !(graph.certPath && graph.certThumbprint))
    throw new Error(`${what} needs PB_GRAPH_CERT_KEY_FILE + PB_GRAPH_CERT_THUMBPRINT (preferred) or PB_GRAPH_CLIENT_SECRET.`);
  return graph;
}

/** The SMTP sender when PB_SMTP_FROM is not set: "PTR <the sign-in mailbox>", or a placeholder without one. */
export const defaultSmtpFrom = (user?: string) => (user && /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(user.trim()) ? `Missinippi Airways Portal <${user.trim()}>` : 'Missinippi Airways Portal <no-reply@localhost>');

/** PB_MAIL_FROM_GRAPH: the mailbox reminders are sent from, through Graph sendMail (no SMTP password). */
function loadGraphMail(): Config['graphMail'] {
  const from = env('PB_MAIL_FROM_GRAPH');
  if (!from) return undefined;
  if (env('PB_SMTP_HOST')) throw new Error('Choose one way to send email: PB_MAIL_FROM_GRAPH (Microsoft Graph) or PB_SMTP_HOST (SMTP), not both.');
  if (!/^[^@\s]+@[^@\s]+$/.test(from)) throw new Error('PB_MAIL_FROM_GRAPH must be the sending mailbox, for example pilotbinder@example.ca.');
  return { from, graph: loadGraphCreds('Email through Microsoft Graph') };
}

function loadStorage(): StorageConfig {
  const kind = env('PB_STORAGE') ?? 'local';
  if (kind === 'local') return { kind };
  if (kind !== 'sharepoint') throw new Error('PB_STORAGE must be "sharepoint" or "local".');
  const graph = loadGraphCreds('SharePoint storage');
  return {
    kind,
    graph,
    siteId: required('PB_SHAREPOINT_SITE_ID'),
    driveId: required('PB_SHAREPOINT_DRIVE_ID'),
    rootFolder: (env('PB_SHAREPOINT_ROOT') ?? 'Pilot Binders').replace(/^\/+|\/+$/g, ''),
    encryptFiles: env('PB_SHAREPOINT_ENCRYPT') === 'true',
  };
}

function loadOffsite(storage: StorageConfig, dataDir: string, backupDir: string): OffsiteConfig[] {
  const out: OffsiteConfig[] = [];
  const num = (name: string, def: number, min: number) => {
    const v = Number(env(name) ?? def);
    if (!Number.isInteger(v) || v < min) throw new Error(`${name} must be a whole number, ${min} or more.`);
    return v;
  };
  const keepDays = num('PB_OFFSITE_KEEP_DAYS', 90, 7);
  const keepMonths = num('PB_OFFSITE_KEEP_MONTHS', 84, 36);
  const dir = env('PB_OFFSITE_DIR');
  if (dir) {
    const abs = path.resolve(dir);
    const inside = (a: string, b: string) => { const r = path.relative(b, a); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
    if (inside(abs, dataDir) || inside(abs, backupDir) || inside(backupDir, abs)) throw new Error('PB_OFFSITE_DIR must be a separate place (another machine or disk), not inside the data or backup folder.');
    out.push({ kind: 'folder', dir: abs, keepDays: env('PB_OFFSITE_DIR_APPEND_ONLY') === 'true' ? 0 : keepDays, keepMonths });
  }
  const spFolder = env('PB_OFFSITE_SHAREPOINT_FOLDER');
  if (spFolder) {
    if (storage.kind !== 'sharepoint') throw new Error('PB_OFFSITE_SHAREPOINT_FOLDER uses the SharePoint storage connection: set PB_STORAGE=sharepoint, or use PB_OFFSITE_DIR.');
    const folder = spFolder.replace(/^\/+|\/+$/g, '');
    const driveId = env('PB_OFFSITE_SHAREPOINT_DRIVE_ID') ?? storage.driveId;
    if (driveId === storage.driveId && (folder === storage.rootFolder || folder.startsWith(`${storage.rootFolder}/`))) throw new Error('PB_OFFSITE_SHAREPOINT_FOLDER must not be inside the binder folder (PB_SHAREPOINT_ROOT).');
    out.push({ kind: 'sharepoint', graph: storage.graph, siteId: storage.siteId, driveId, folder, keepDays, keepMonths });
  }
  return out;
}

/** PB_SHAREPOINT_RECORDS_FOLDER: the readable records copy in SharePoint (lib/recordsCopy.ts). On by default with
 *  SharePoint storage ("PTR Records", in the same library); "off" turns it off. */
function loadRecordsFolder(cfg: Config): string | undefined {
  const v = env('PB_SHAREPOINT_RECORDS_FOLDER')?.replace(/^\/+|\/+$/g, '');
  if (v?.toLowerCase() === 'off') return undefined;
  if (cfg.storage.kind !== 'sharepoint') {
    if (v) throw new Error('PB_SHAREPOINT_RECORDS_FOLDER uses the SharePoint storage connection: set PB_STORAGE=sharepoint, or remove it.');
    return undefined;
  }
  const folder = v || 'PTR Records';
  const under = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  if (under(folder, cfg.storage.rootFolder)) throw new Error('PB_SHAREPOINT_RECORDS_FOLDER must be its own folder, not inside the binder folder (PB_SHAREPOINT_ROOT) or around it.');
  for (const o of cfg.offsite) if (o.kind === 'sharepoint' && o.driveId === cfg.storage.driveId && under(folder, o.folder)) throw new Error('PB_SHAREPOINT_RECORDS_FOLDER must be its own folder, not the off-site backup folder (PB_OFFSITE_SHAREPOINT_FOLDER).');
  return folder;
}

function loadEntra(publicUrl: string): EntraConfig | undefined {
  const clientId = env('PB_ENTRA_CLIENT_ID');
  if (!clientId) return undefined;
  const e: EntraConfig = {
    tenantId: required('PB_ENTRA_TENANT_ID'),
    clientId,
    clientSecret: env('PB_ENTRA_CLIENT_SECRET'),
    certPath: env('PB_ENTRA_CERT_KEY_FILE'),
    certThumbprint: env('PB_ENTRA_CERT_THUMBPRINT'),
    authorityHost: env('PB_ENTRA_AUTHORITY') ?? 'https://login.microsoftonline.com',
    redirectUri: env('PB_ENTRA_REDIRECT_URI') ?? `${publicUrl.replace(/\/$/, '')}/api/auth/entra/callback`,
  };
  if (!e.clientSecret && !(e.certPath && e.certThumbprint))
    throw new Error('Entra sign-in needs PB_ENTRA_CERT_KEY_FILE + PB_ENTRA_CERT_THUMBPRINT or PB_ENTRA_CLIENT_SECRET.');
  return e;
}

function loadAvScan(): Config['avScan'] {
  const mode = (env('PB_AV_SCAN') ?? 'off').toLowerCase();
  if (mode !== 'off' && mode !== 'defender' && mode !== 'command') throw new Error('PB_AV_SCAN must be off, defender or command.');
  if (mode === 'command' && !env('PB_AV_COMMAND')) throw new Error('PB_AV_SCAN=command needs PB_AV_COMMAND, for example: "C:\\ClamAV\\clamdscan.exe" --no-summary {file}');
  return { mode, command: env('PB_AV_COMMAND') };
}

/**
 * The master key from a stored copy's text: the bare key (base64, as in master.key), or the file setup downloads,
 * which has a few lines of explanation above the key. Returns null when no line holds a 32-byte key, or when
 * different lines hold different keys.
 */
export function masterKeyFromText(text: string): Buffer | null {
  const keys = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!/^[A-Za-z0-9+/]{42,44}={0,2}$/.test(t)) continue;
    const k = Buffer.from(t, 'base64');
    if (k.length === 32) keys.add(k.toString('base64'));
  }
  return keys.size === 1 ? Buffer.from([...keys][0], 'base64') : null;
}

export function readKey(): Buffer {
  const fromEnv = process.env.PB_MASTER_KEY;
  const file = process.env.PB_MASTER_KEY_FILE;
  const raw = fromEnv ?? (file ? fs.readFileSync(file, 'utf8').trim() : undefined);
  if (!raw) throw new Error('PB_MASTER_KEY or PB_MASTER_KEY_FILE must be set (32 random bytes, base64). Run `npm run setup` to create one.');
  const key = isLockedText(raw) ? unlockText(raw) : masterKeyFromText(raw);
  if (!key) throw new Error('The master key must be exactly 32 bytes (base64-encoded).');
  return key;
}

/**
 * Which proxy addresses may tell us the visitor's real IP (X-Forwarded-For). Trusting every hop would let anyone
 * type a fake address into that header and slip past the sign-in rate limits and the audit log's IP column.
 *   unset / "false"         -> no proxy; the socket address is the visitor
 *   "true" or "1"           -> exactly one proxy in front (the App Proxy connector or a local reverse proxy)
 *   "2", "3"                -> that many proxies in a chain
 *   "127.0.0.1,10.0.0.5/32" -> only these proxy addresses are trusted
 */
export function parseTrustProxy(v: string | undefined): boolean | number | string {
  const t = (v ?? '').trim().toLowerCase();
  if (t === '' || t === 'false' || t === '0') return false;
  if (t === 'true') return 1;
  if (/^\d+$/.test(t)) return Number(t);
  return t;
}

/** PB_SIGN_URL + PB_SIGN_PORT: the outside-signing address and the port behind it. Both or neither. */
export function loadSignDoor(cfg: Pick<Config, 'port' | 'publicUrl'>): Config['signDoor'] {
  const url = env('PB_SIGN_URL')?.replace(/\/+$/, ''), port = env('PB_SIGN_PORT');
  if (!url && !port) return undefined;
  if (!url || !port) throw new Error('The signing address needs both PB_SIGN_URL (its public address) and PB_SIGN_PORT (the port on this server behind it).');
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`PB_SIGN_PORT=${port} is not a port number.`);
  if (n === cfg.port) throw new Error('PB_SIGN_PORT must differ from PB_PORT: the signing address is a separate door that serves only signing links.');
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`PB_SIGN_URL=${url} is not a web address.`); }
  if (u.protocol !== 'https:' && process.env.PB_DEV_INSECURE_COOKIES !== 'true') throw new Error('PB_SIGN_URL must start with https://.');
  if (u.origin === new URL(cfg.publicUrl).origin) throw new Error('PB_SIGN_URL must be a different address from PB_PUBLIC_URL (for example https://sign.example.ca).');
  return { port: n, url: u.origin };
}

// What would connect the beta to anything real: Microsoft sign-in, SharePoint, a mailbox, AeroStudies, and the switches
// that once allowed them (IT security review, Dec 2026: the beta has none of these).
const NEVER_ON_BETA = /^PB_(ENTRA_|GRAPH_|SHAREPOINT_|OFFSITE_SHAREPOINT_|SMTP_|MAIL_FROM_GRAPH$|AEROSTUDIES_|BETA_ALLOW_|BETA_M365_)/;
/** Settings like these left on the beta's host are taken out before anything reads them, so there is no way to switch
 *  one on, and an old one does not stop the beta from starting. Returns their names, never their values. */
export function dropRealConnections(e: NodeJS.ProcessEnv = process.env): string[] {
  const out = Object.keys(e).filter((k) => NEVER_ON_BETA.test(k) && e[k]);
  if (e.PB_STORAGE && e.PB_STORAGE !== 'local') out.push('PB_STORAGE');
  if (e.PB_AUTH_MODES && e.PB_AUTH_MODES.trim() !== 'local') out.push('PB_AUTH_MODES');
  for (const k of out) delete e[k];
  return out.sort();
}

/** The hosted beta only ever runs on made-up data: it refuses anything that could reach real records or accounts. */
function loadBeta(cfg: Config): NonNullable<Config['beta']> {
  const accessCode = (process.env.PB_BETA_ACCESS_CODE ?? '').trim();
  if (accessCode.length < 8) throw new Error('PB_BETA=true needs PB_BETA_ACCESS_CODE (8 characters or more): the code people type to open the beta.');
  if (process.env.PB_ENV === 'production') throw new Error('PB_BETA=true is refused when PB_ENV=production.');
  if (cfg.signDoor) throw new Error('The beta has no separate signing address: remove PB_SIGN_URL and PB_SIGN_PORT.');
  // dropRealConnections has already taken these settings out; this is the second lock.
  if (cfg.smtp || cfg.graphMail || cfg.entra || cfg.authModes.includes('entra') || cfg.storage.kind !== 'local' || cfg.offsite.some((o) => o.kind === 'sharepoint'))
    throw new Error('The beta connects to nothing real: no Microsoft sign-in, SharePoint or email.');
  return { accessCode };
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const isBeta = process.env.PB_BETA === 'true';
  const dropped = isBeta ? dropRealConnections() : [];
  if (dropped.length) console.warn(`Beta: these settings are not used and can be deleted from the host: ${dropped.join(', ')}.`);
  const dataDir = path.resolve(process.env.PB_DATA_DIR ?? './data');
  const masterKey = overrides.masterKey ?? readKey();
  secrets = overrides.masterKey || isBeta ? {} : readSecrets(masterKey);
  const cfg: Config = {
    dataDir,
    backupDir: path.resolve(process.env.PB_BACKUP_DIR ?? path.join(dataDir, '..', 'backups')),
    offsite: [],
    binderExportDir: env('PB_BINDER_EXPORT_DIR') ? path.resolve(env('PB_BINDER_EXPORT_DIR')!) : undefined,
    port: Number(process.env.PB_PORT ?? process.env.PORT ?? 8443),
    host: process.env.PB_HOST ?? '127.0.0.1',
    publicUrl: process.env.PB_PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? 'https://localhost:8443',
    masterKey,
    trustProxy: parseTrustProxy(process.env.PB_TRUST_PROXY),
    tlsCert: process.env.PB_TLS_CERT,
    tlsKey: process.env.PB_TLS_KEY,
    tlsPfx: env('PB_TLS_PFX'),
    tlsPfxPassphrase: env('PB_TLS_PFX_PASSPHRASE'),
    smtp: process.env.PB_SMTP_HOST ? {
      host: process.env.PB_SMTP_HOST,
      port: Number(process.env.PB_SMTP_PORT ?? 587),
      secure: process.env.PB_SMTP_SECURE === 'true',
      user: process.env.PB_SMTP_USER,
      pass: env('PB_SMTP_PASS'),
      // Without PB_SMTP_FROM, send as the mailbox that signs in: a made-up sender (no-reply@localhost) is junked.
      from: process.env.PB_SMTP_FROM ?? defaultSmtpFrom(process.env.PB_SMTP_USER),
    } : undefined,
    graphMail: 'graphMail' in overrides ? overrides.graphMail : loadGraphMail(),
    timezone: process.env.PB_TIMEZONE ?? 'America/Winnipeg',
    devInsecureCookies: process.env.PB_DEV_INSECURE_COOKIES === 'true',
    storage: overrides.storage ?? loadStorage(),
    entra: undefined,
    authModes: ['local'],
    avScan: overrides.avScan ?? loadAvScan(),
    ocr: (env('PB_OCR') ?? 'on').toLowerCase() !== 'off',
    ...overrides,
  };
  if (!('entra' in overrides)) cfg.entra = loadEntra(cfg.publicUrl);
  if (!overrides.offsite) cfg.offsite = loadOffsite(cfg.storage, cfg.dataDir, cfg.backupDir);
  if (!('recordsFolder' in overrides)) cfg.recordsFolder = loadRecordsFolder(cfg);
  if (!overrides.authModes) {
    const modes = (env('PB_AUTH_MODES') ?? (cfg.entra ? 'entra,local' : 'local')).split(',').map((m) => m.trim());
    cfg.authModes = modes.filter((m): m is 'local' | 'entra' => m === 'local' || m === 'entra');
    if (cfg.authModes.includes('entra') && !cfg.entra) throw new Error('PB_AUTH_MODES includes entra but PB_ENTRA_CLIENT_ID is not set.');
    if (cfg.authModes.length === 0) throw new Error('PB_AUTH_MODES must include local and/or entra.');
  }
  if (!('signDoor' in overrides)) cfg.signDoor = loadSignDoor(cfg);
  if (!('beta' in overrides) && isBeta) cfg.beta = loadBeta(cfg);
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  setTimeZone(cfg.timezone);
  return cfg;
}
