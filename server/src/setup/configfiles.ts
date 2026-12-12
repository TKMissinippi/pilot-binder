// The files in the configuration folder (PB_CONFIG_DIR, for example D:\PilotBinder\config) that the installer and
// the setup wizard manage:
//
//   pilot-binder.env   the settings, one KEY=value per line, read by the service at start. Nothing secret.
//   secrets.pbe        passwords and client secrets, encrypted with the master key (AES-256-GCM). The wizard
//                      writes them here and never shows them again; no API returns them.
//   master.key         the master key (made by the installer; a copy belongs in the company password vault).
//   setup.json         where the setup wizard is up to (no secrets: the one-time setup code is kept as a hash).
//   tls\, entra\, graph\  certificates and their private keys.
//
// The folder is locked to Administrators, SYSTEM and the service's own account by the installer.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { encryptBuffer, decryptBuffer } from '../security/crypto.js';

export const ENV_FILE = 'pilot-binder.env';
export const SECRETS_FILE = 'secrets.pbe';
export const SETUP_FILE = 'setup.json';

/** The values that are secrets: kept in secrets.pbe, never in pilot-binder.env, never sent to a browser. */
// PB_AEROSTUDIES_API_ID: AeroStudies' API Access ID, stored by `pb.cmd aerostudies-key` (scripts/aerostudies-key.ts).
export const SECRET_KEYS = ['PB_GRAPH_CLIENT_SECRET', 'PB_ENTRA_CLIENT_SECRET', 'PB_SMTP_PASS', 'PB_TLS_PFX_PASSPHRASE', 'PB_AEROSTUDIES_API_ID'] as const;
export type SecretKey = (typeof SECRET_KEYS)[number];
export const isSecretKey = (k: string): k is SecretKey => (SECRET_KEYS as readonly string[]).includes(k);

/** Writes a file so a crash part-way never leaves half a file: a temporary file, then a rename. */
export function writeFileAtomic(file: string, data: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// --- pilot-binder.env ---------------------------------------------------------------------------------------

/** Reads KEY=value lines the way `node --env-file` does for what we write (no multi-line values). */
export function parseEnv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2];
    const q = v[0];
    if ((q === '"' || q === "'") && v.endsWith(q) && v.length >= 2) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '').trim();
    out.set(m[1], v);
  }
  return out;
}

export function readEnvFile(configDir: string): Map<string, string> {
  const f = path.join(configDir, ENV_FILE);
  return fs.existsSync(f) ? parseEnv(fs.readFileSync(f, 'utf8')) : new Map();
}

// Single quotes: `node --env-file` (used by pb.ps1) takes them literally, while in double quotes it would turn the
// "\n" of a Windows path such as C:\new into a line break.
const quote = (v: string) => (/[\s#"'=]/.test(v) || v === '' ? `'${v.replace(/'/g, '')}'` : v);

// The order and headings of the file the wizard writes. Keys not listed here (set by hand) are kept, at the end.
const LAYOUT: [string, string[]][] = [
  ['Environment and folders', ['PB_ENV', 'PB_CONFIG_DIR', 'PB_DATA_DIR', 'PB_BACKUP_DIR', 'PB_MASTER_KEY_FILE', 'PB_TIMEZONE']],
  ['Off-site backups (docs/DISASTER-RECOVERY.md)', ['PB_OFFSITE_DIR', 'PB_OFFSITE_DIR_APPEND_ONLY', 'PB_OFFSITE_SHAREPOINT_FOLDER', 'PB_OFFSITE_SHAREPOINT_DRIVE_ID']],
  ['Network and HTTPS', ['PB_PUBLIC_URL', 'PB_HOST', 'PB_PORT', 'PB_TLS_CERT', 'PB_TLS_KEY', 'PB_TLS_PFX', 'PB_TRUST_PROXY']],
  ['Sign-in', ['PB_AUTH_MODES', 'PB_ENTRA_TENANT_ID', 'PB_ENTRA_CLIENT_ID', 'PB_ENTRA_CERT_KEY_FILE', 'PB_ENTRA_CERT_THUMBPRINT']],
  ['Document storage', ['PB_STORAGE', 'PB_GRAPH_TENANT_ID', 'PB_GRAPH_CLIENT_ID', 'PB_GRAPH_CERT_KEY_FILE', 'PB_GRAPH_CERT_THUMBPRINT', 'PB_SHAREPOINT_SITE_ID', 'PB_SHAREPOINT_DRIVE_ID', 'PB_SHAREPOINT_ROOT', 'PB_SHAREPOINT_ENCRYPT']],
  ['Email', ['PB_MAIL_FROM_GRAPH', 'PB_SMTP_HOST', 'PB_SMTP_PORT', 'PB_SMTP_SECURE', 'PB_SMTP_USER', 'PB_SMTP_FROM']],
  ['Upload virus scan and text reading', ['PB_AV_SCAN', 'PB_AV_COMMAND', 'PB_DEFENDER_PATH', 'PB_OCR']],
];

/** Writes pilot-binder.env from a set of values. Secret keys are refused here: they belong in secrets.pbe. */
export function writeEnvFile(configDir: string, values: Map<string, string>) {
  for (const k of values.keys()) if (isSecretKey(k)) throw new Error(`${k} is a secret and is not written to ${ENV_FILE}.`);
  const lines = [
    '# PTR configuration, written by the setup wizard. Every setting is explained in deploy/pilot-binder.env.example.',
    '# To change it, run the setup again (Start menu: "PTR setup", or .\\pb.cmd reconfigure), or edit this file',
    '# and restart the PilotBinder service. Passwords and client secrets are not here: they are encrypted in secrets.pbe.',
  ];
  const done = new Set<string>();
  for (const [heading, keys] of LAYOUT) {
    const present = keys.filter((k) => values.get(k) !== undefined && values.get(k) !== '');
    if (!present.length) continue;
    lines.push('', `# --- ${heading}`);
    for (const k of present) { lines.push(`${k}=${quote(values.get(k)!)}`); done.add(k); }
  }
  const rest = [...values.keys()].filter((k) => !done.has(k) && values.get(k) !== '').sort();
  if (rest.length) { lines.push('', '# --- Other settings'); for (const k of rest) lines.push(`${k}=${quote(values.get(k)!)}`); }
  writeFileAtomic(path.join(configDir, ENV_FILE), lines.join('\n') + '\n');
}

// --- secrets.pbe ----------------------------------------------------------------------------------------------

export function secretsFile(): string | undefined {
  if (process.env.PB_SECRETS_FILE) return process.env.PB_SECRETS_FILE;
  return process.env.PB_CONFIG_DIR ? path.join(process.env.PB_CONFIG_DIR, SECRETS_FILE) : undefined;
}

export function readSecrets(key: Buffer, file = secretsFile()): Record<string, string> {
  if (!file || !fs.existsSync(file)) return {};
  let plain: Buffer;
  try { plain = decryptBuffer(key, fs.readFileSync(file)); }
  catch { throw new Error(`${file} cannot be decrypted with this master key. It was made with another key, or it is damaged.`); }
  const v = JSON.parse(plain.toString('utf8')) as Record<string, string>;
  return Object.fromEntries(Object.entries(v).filter(([k, s]) => isSecretKey(k) && typeof s === 'string' && s !== ''));
}

export function writeSecrets(key: Buffer, values: Record<string, string>, file: string) {
  const clean = Object.fromEntries(Object.entries(values).filter(([k, v]) => isSecretKey(k) && v));
  if (!Object.keys(clean).length) { fs.rmSync(file, { force: true }); return; }
  writeFileAtomic(file, encryptBuffer(key, Buffer.from(JSON.stringify(clean), 'utf8')));
}

// --- setup.json -------------------------------------------------------------------------------------------------

export interface SetupState {
  /** true from install until the wizard's Finish (and again after `pb.ps1 reconfigure`). */
  pending: boolean;
  /** scrypt hash of the one-time setup code the installer showed. */
  codeHash?: string;
  codeSalt?: string;
  codeIssuedAt?: string;
  installedAt?: string;
  completedAt?: string;
  /** Non-secret answers the wizard keeps between visits, so a closed browser does not lose them. */
  answers: Record<string, unknown>;
  /** When the person ticked "I have put a copy of the master key in the vault". */
  keyBackedUpAt?: string;
  /** The server's full DNS name, as the installer found it (for the suggested address and certificate). */
  fqdn?: string;
  /** Set when the service could not start with the settings the wizard saved: the wizard opens again to show it. */
  lastStartError?: string;
}

export function readSetupState(configDir: string): SetupState | null {
  const f = path.join(configDir, SETUP_FILE);
  if (!fs.existsSync(f)) return null;
  const s = JSON.parse(fs.readFileSync(f, 'utf8')) as SetupState;
  s.answers ??= {};
  return s;
}

export function writeSetupState(configDir: string, s: SetupState) {
  writeFileAtomic(path.join(configDir, SETUP_FILE), JSON.stringify(s, null, 2) + '\n');
}

const hashCode = (code: string, salt: string) => crypto.scryptSync(code.replace(/[\s-]/g, '').toUpperCase(), salt, 32).toString('hex');

/** A new one-time setup code (shown once by the installer). Returns the code; only its hash is stored. */
export function issueSetupCode(configDir: string, opts: { reopen?: boolean } = {}): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I: easy to read off a screen
  const bytes = crypto.randomBytes(12);
  const raw = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  const s = readSetupState(configDir) ?? { pending: true, answers: {}, installedAt: new Date().toISOString() };
  const salt = crypto.randomBytes(16).toString('hex');
  s.codeSalt = salt;
  s.codeHash = hashCode(code, salt);
  s.codeIssuedAt = new Date().toISOString();
  if (opts.reopen) s.pending = true;
  writeSetupState(configDir, s);
  return code;
}

export function checkSetupCode(s: SetupState, code: string): boolean {
  if (!s.codeHash || !s.codeSalt) return false;
  const a = Buffer.from(hashCode(code, s.codeSalt), 'hex');
  const b = Buffer.from(s.codeHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// --- Loading the env file into this process ---------------------------------------------------------------------

let loadedKeys: string[] = [];
/**
 * Puts pilot-binder.env into process.env, replacing what an earlier call loaded (so the wizard's Finish can
 * switch to the new settings without a restart). Variables set outside the file (the service definition) win.
 */
export function loadEnvIntoProcess(configDir: string, outside = new Set<string>()) {
  for (const k of loadedKeys) delete process.env[k];
  loadedKeys = [];
  for (const [k, v] of readEnvFile(configDir)) {
    if (outside.has(k)) continue;
    process.env[k] = v;
    loadedKeys.push(k);
  }
}
