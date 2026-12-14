// What the setup wizard has been told (kept in setup.json between visits, nothing secret), and how that becomes
// pilot-binder.env at Finish. Settings the wizard does not ask about are left as they are in the file.
import path from 'node:path';
import { defaultSmtpFrom } from '../config.js';

export interface AppCredential {
  appId: string;
  spId?: string;              // the enterprise application (service principal) object id, for the Exchange step
  certKeyFile?: string;       // certificate credential made on this server (preferred)
  thumbprint?: string;
  useSecret?: boolean;        // or a client secret, kept in secrets.pbe
  ok?: boolean; detail?: string;
}

export interface Answers {
  company?: { name: string; timezone: string; publicUrl: string; port: number; logo?: boolean };
  admin?: { userId: number; email: string; name: string };
  tls?: { kind: 'selfsigned' | 'pem' | 'pfx'; cert?: string; key?: string; pfx?: string; summary?: string };
  m365?: {
    mode: 'auto' | 'manual' | 'off';
    tenantId?: string; tenantName?: string; signedInAs?: string;
    useSignIn?: boolean; useSharePoint?: boolean;
    signIn?: AppCredential; storage?: AppCredential;
    sharepoint?: { siteId: string; siteName: string; siteUrl: string; driveId: string; driveName: string; root: string; ok?: boolean; detail?: string };
  };
  mail?: { mode: 'graph' | 'smtp' | 'off'; from?: string; smtpHost?: string; smtpPort?: number; smtpSecure?: boolean; smtpUser?: string; smtpFrom?: string };
  backups?: { dir: string; offsiteDir?: string; appendOnly?: boolean; spFolder?: string; spDriveId?: string; tested?: Record<string, { ok: boolean; detail: string; at: string }> };
  access?: {
    mode: 'appproxy' | 'vpn' | 'later'; test?: { ok: boolean; detail: string; at: string };
    signIn?: 'microsoft' | 'both';           // Microsoft accounts only, or Microsoft or a binder password (when the sign-in app is set up)
    signUrl?: string; signPort?: number;     // the signing address for outside examiners (INSTALL.md, D2), and its port here
  };
  av?: { mode: 'defender' | 'off' };
}

const del = (m: Map<string, string>, ...keys: string[]) => keys.forEach((k) => m.delete(k));
const ENTRA_KEYS = ['PB_ENTRA_TENANT_ID', 'PB_ENTRA_CLIENT_ID', 'PB_ENTRA_CERT_KEY_FILE', 'PB_ENTRA_CERT_THUMBPRINT'];
const GRAPH_KEYS = ['PB_GRAPH_TENANT_ID', 'PB_GRAPH_CLIENT_ID', 'PB_GRAPH_CERT_KEY_FILE', 'PB_GRAPH_CERT_THUMBPRINT'];
const SP_KEYS = ['PB_SHAREPOINT_SITE_ID', 'PB_SHAREPOINT_DRIVE_ID', 'PB_SHAREPOINT_ROOT'];
const SMTP_KEYS = ['PB_SMTP_HOST', 'PB_SMTP_PORT', 'PB_SMTP_SECURE', 'PB_SMTP_USER', 'PB_SMTP_FROM'];

/** The secrets the answers still need (others are dropped from secrets.pbe at Finish). */
export function neededSecrets(a: Answers): string[] {
  const out: string[] = [];
  if (a.tls?.kind === 'pfx') out.push('PB_TLS_PFX_PASSPHRASE');
  const m = a.m365;
  if (m && m.mode !== 'off') {
    if (m.useSignIn && m.signIn?.useSecret) out.push('PB_ENTRA_CLIENT_SECRET');
    if (m.storage?.useSecret && (m.useSharePoint || a.mail?.mode === 'graph')) out.push('PB_GRAPH_CLIENT_SECRET');
  }
  if (a.mail?.mode === 'smtp' && a.mail.smtpUser) out.push('PB_SMTP_PASS');
  return out;
}

export function buildEnv(current: Map<string, string>, a: Answers, configDir: string): Map<string, string> {
  const env = new Map(current);
  env.set('PB_CONFIG_DIR', configDir);
  if (!env.get('PB_ENV')) env.set('PB_ENV', 'production');
  if (!env.get('PB_MASTER_KEY_FILE')) env.set('PB_MASTER_KEY_FILE', path.join(configDir, 'master.key'));

  if (a.company) {
    env.set('PB_PUBLIC_URL', a.company.publicUrl.replace(/\/+$/, ''));
    env.set('PB_PORT', String(a.company.port));
    env.set('PB_TIMEZONE', a.company.timezone);
  }

  if (a.tls) {
    if (a.tls.kind === 'pfx' && a.tls.pfx) { env.set('PB_TLS_PFX', a.tls.pfx); del(env, 'PB_TLS_CERT', 'PB_TLS_KEY'); }
    else if (a.tls.cert && a.tls.key) { env.set('PB_TLS_CERT', a.tls.cert); env.set('PB_TLS_KEY', a.tls.key); del(env, 'PB_TLS_PFX'); }
  }

  const m = a.m365;
  if (m) {
    const signIn = m.mode !== 'off' && m.useSignIn && m.signIn?.appId && m.tenantId ? m.signIn : null;
    if (signIn) {
      env.set('PB_ENTRA_TENANT_ID', m.tenantId!);
      env.set('PB_ENTRA_CLIENT_ID', signIn.appId);
      if (signIn.useSecret) del(env, 'PB_ENTRA_CERT_KEY_FILE', 'PB_ENTRA_CERT_THUMBPRINT');
      else { env.set('PB_ENTRA_CERT_KEY_FILE', signIn.certKeyFile!); env.set('PB_ENTRA_CERT_THUMBPRINT', signIn.thumbprint!); }
      env.set('PB_AUTH_MODES', 'entra,local');
    } else { del(env, ...ENTRA_KEYS); env.set('PB_AUTH_MODES', 'local'); }

    const storage = m.mode !== 'off' && m.storage?.appId && m.tenantId ? m.storage : null;
    const needGraph = !!storage && (!!m.useSharePoint || a.mail?.mode === 'graph');
    if (needGraph) {
      env.set('PB_GRAPH_TENANT_ID', m.tenantId!);
      env.set('PB_GRAPH_CLIENT_ID', storage!.appId);
      if (storage!.useSecret) del(env, 'PB_GRAPH_CERT_KEY_FILE', 'PB_GRAPH_CERT_THUMBPRINT');
      else { env.set('PB_GRAPH_CERT_KEY_FILE', storage!.certKeyFile!); env.set('PB_GRAPH_CERT_THUMBPRINT', storage!.thumbprint!); }
    } else del(env, ...GRAPH_KEYS);

    if (needGraph && m.useSharePoint && m.sharepoint) {
      env.set('PB_STORAGE', 'sharepoint');
      env.set('PB_SHAREPOINT_SITE_ID', m.sharepoint.siteId);
      env.set('PB_SHAREPOINT_DRIVE_ID', m.sharepoint.driveId);
      env.set('PB_SHAREPOINT_ROOT', m.sharepoint.root);
      if (!env.get('PB_SHAREPOINT_ENCRYPT')) env.set('PB_SHAREPOINT_ENCRYPT', 'false');
    } else { env.set('PB_STORAGE', 'local'); del(env, ...SP_KEYS, 'PB_SHAREPOINT_ENCRYPT', 'PB_OFFSITE_SHAREPOINT_FOLDER', 'PB_OFFSITE_SHAREPOINT_DRIVE_ID'); }
  }

  if (a.mail) {
    if (a.mail.mode === 'graph' && a.mail.from && env.get('PB_GRAPH_CLIENT_ID')) { env.set('PB_MAIL_FROM_GRAPH', a.mail.from); del(env, ...SMTP_KEYS); }
    else if (a.mail.mode === 'smtp' && a.mail.smtpHost) {
      del(env, 'PB_MAIL_FROM_GRAPH');
      env.set('PB_SMTP_HOST', a.mail.smtpHost);
      env.set('PB_SMTP_PORT', String(a.mail.smtpPort ?? 587));
      env.set('PB_SMTP_SECURE', a.mail.smtpSecure ? 'true' : 'false');
      if (a.mail.smtpUser) env.set('PB_SMTP_USER', a.mail.smtpUser); else del(env, 'PB_SMTP_USER');
      env.set('PB_SMTP_FROM', a.mail.smtpFrom || defaultSmtpFrom(a.mail.smtpUser));
    } else del(env, 'PB_MAIL_FROM_GRAPH', ...SMTP_KEYS);
  }

  if (a.backups) {
    env.set('PB_BACKUP_DIR', a.backups.dir);
    if (a.backups.offsiteDir) { env.set('PB_OFFSITE_DIR', a.backups.offsiteDir); env.set('PB_OFFSITE_DIR_APPEND_ONLY', a.backups.appendOnly ? 'true' : 'false'); }
    else del(env, 'PB_OFFSITE_DIR', 'PB_OFFSITE_DIR_APPEND_ONLY');
    if (a.backups.spFolder && env.get('PB_STORAGE') === 'sharepoint') {
      env.set('PB_OFFSITE_SHAREPOINT_FOLDER', a.backups.spFolder);
      if (a.backups.spDriveId) env.set('PB_OFFSITE_SHAREPOINT_DRIVE_ID', a.backups.spDriveId); else del(env, 'PB_OFFSITE_SHAREPOINT_DRIVE_ID');
    } else del(env, 'PB_OFFSITE_SHAREPOINT_FOLDER', 'PB_OFFSITE_SHAREPOINT_DRIVE_ID');
  }

  if (a.access) {
    if (a.access.signIn === 'microsoft' && env.get('PB_ENTRA_CLIENT_ID')) env.set('PB_AUTH_MODES', 'entra');
    if (a.access.signUrl && a.access.signPort) { env.set('PB_SIGN_URL', a.access.signUrl.replace(/\/+$/, '')); env.set('PB_SIGN_PORT', String(a.access.signPort)); }
    else del(env, 'PB_SIGN_URL', 'PB_SIGN_PORT');
  }

  if (a.av) { env.set('PB_AV_SCAN', a.av.mode); del(env, 'PB_AV_COMMAND'); }
  return env;
}
