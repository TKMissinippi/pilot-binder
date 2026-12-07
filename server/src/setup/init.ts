// Prepares the configuration folder for the guided setup (see scripts/setup-init.ts for the command line).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { selfSignedCertificate } from './x509.js';
import { readEnvFile, writeEnvFile, readSetupState, writeSetupState, issueSetupCode, writeFileAtomic, ENV_FILE } from './configfiles.js';

export interface InitOptions { configDir: string; dataDir?: string; backupDir?: string; port?: number; fqdn?: string; newCode?: boolean; reopen?: boolean; log?: (s: string) => void }
/** Returns the new setup code, or null when setup is complete (nothing to open). Throws if asked for a code while setup is closed. */
export function initConfig(o: InitOptions): string | null {
  const log = o.log ?? (() => {});
  const configDir = path.resolve(o.configDir);
  const root = path.dirname(configDir);
  const dataDir = path.resolve(o.dataDir ?? path.join(root, 'data'));
  const backupDir = path.resolve(o.backupDir ?? path.join(root, 'backups'));
  const port = o.port ?? 8443;
  const fqdn = (o.fqdn || os.hostname()).toLowerCase();
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  if (o.newCode || o.reopen) {
    const s = readSetupState(configDir);
    if (o.newCode && !o.reopen && !s?.pending) throw new Error('Setup is not open. To change settings, run: .\\pb.cmd reconfigure');
    const code = issueSetupCode(configDir, { reopen: o.reopen });
    if (o.reopen) { const st = readSetupState(configDir)!; st.lastStartError = undefined; writeSetupState(configDir, st); }
    return code;
  }

  // 1. The master key. Never replaced: replacing it would make all data unreadable.
  const keyFile = path.join(configDir, 'master.key');
  if (!fs.existsSync(keyFile)) {
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
    log(`Created the master key: ${keyFile}`);
  }

  // 2. A temporary HTTPS certificate, so the setup page is HTTPS from the first minute.
  const envExists = fs.existsSync(path.join(configDir, ENV_FILE));
  const tlsDir = path.join(configDir, 'tls');
  const crt = path.join(tlsDir, 'selfsigned.crt'), key = path.join(tlsDir, 'selfsigned.key');
  if (!envExists && !fs.existsSync(crt)) {
    const names = [...new Set([fqdn, os.hostname().toLowerCase(), 'localhost', '127.0.0.1'])];
    const c = selfSignedCertificate({ commonName: fqdn, organisation: 'Pilot Binder (temporary)', names, days: 825 });
    writeFileAtomic(crt, c.certPem);
    writeFileAtomic(key, c.keyPem);
    log(`Created a temporary HTTPS certificate for ${names.join(', ')}.`);
  }

  // 3. pilot-binder.env: only on a first install. An existing file (an upgrade, or a hand-made install) is kept;
  //    it only gets PB_CONFIG_DIR if it lacks it.
  if (!envExists) {
    const defender = process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Windows Defender\\MpCmdRun.exe');
    writeEnvFile(configDir, new Map(Object.entries({
      PB_ENV: 'production',
      PB_CONFIG_DIR: configDir,
      PB_DATA_DIR: dataDir,
      PB_BACKUP_DIR: backupDir,
      PB_MASTER_KEY_FILE: keyFile,
      PB_TIMEZONE: 'America/Winnipeg',
      PB_PUBLIC_URL: `https://${fqdn}${port === 443 ? '' : `:${port}`}`,
      PB_HOST: '0.0.0.0',
      PB_PORT: String(port),
      PB_TLS_CERT: crt,
      PB_TLS_KEY: key,
      PB_AUTH_MODES: 'local',
      PB_STORAGE: 'local',
      PB_AV_SCAN: defender ? 'defender' : 'off',
    })));
    log(`Created ${path.join(configDir, ENV_FILE)}.`);
  } else {
    const env = readEnvFile(configDir);
    if (!env.get('PB_CONFIG_DIR')) { env.set('PB_CONFIG_DIR', configDir); writeEnvFile(configDir, env); }
  }

  // 4. The setup wizard: open on a first install, with a new one-time code.
  let s = readSetupState(configDir);
  if (!s && !envExists) {
    writeSetupState(configDir, { pending: true, answers: {}, installedAt: new Date().toISOString(), fqdn });
    s = readSetupState(configDir);
  }
  if (s && s.fqdn !== fqdn) { s.fqdn = fqdn; writeSetupState(configDir, s); }
  return s?.pending ? issueSetupCode(configDir) : null;
}
