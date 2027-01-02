// The server health page (Admin > Server health, and the last page of the setup wizard): every part of the
// install checked for real, each green, amber or red with what to do about it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { VERSION } from '../version.js';
import { readSetupState } from './configfiles.js';
import { canLock, isLockedFile } from '../security/keyLock.js';
import { servedCertificate, judgeCertificate, probeFolder, freeSpace, sameDisk, probeAppCredential, probePublicUrl, probeSignDoor } from './probes.js';
import { getMailTest } from './mailtest.js';
import { writeAndReadBack } from '../storage/writeTest.js';
import { junkRisk, senderAddress } from '../lib/mailer.js';

export type HealthStatus = 'ok' | 'warn' | 'fail' | 'off';
export interface HealthCheck { id: string; label: string; status: HealthStatus; detail: string; fix?: string }

const GB = 1024 ** 3;

/** deep = also the slower checks that touch other systems (write tests, Entra, the public address). */
export async function runHealthChecks(ctx: AppContext, opts: { deep?: boolean } = {}): Promise<HealthCheck[]> {
  const { cfg, db } = ctx;
  const out: HealthCheck[] = [];
  const add = (c: HealthCheck) => out.push(c);
  const guard = async (id: string, label: string, f: () => Promise<Omit<HealthCheck, 'id' | 'label'>> | Omit<HealthCheck, 'id' | 'label'>) => {
    try { add({ id, label, ...(await f()) }); } catch (e) { add({ id, label, status: 'fail', detail: (e as Error).message }); }
  };
  const configDir = process.env.PB_CONFIG_DIR;
  const setup = configDir ? readSetupState(configDir) : null;

  await guard('service', 'Pilot Binder service', () => ({
    status: 'ok',
    detail: `Version ${VERSION}, running as ${safeUser()} on ${os.hostname()} (${process.platform}, Node.js ${process.versions.node}), up ${Math.round(process.uptime() / 60)} minutes.`,
  }));

  await guard('key', 'Master key', () => {
    if (!setup) return { status: 'ok', detail: 'Loaded. Keep a copy in the company password vault: without it the data and every backup are unreadable.' };
    const file = process.env.PB_MASTER_KEY_FILE;
    if (setup.keyBackedUpAt && canLock() && file && !isLockedFile(file)) return { status: 'warn', detail: 'Loaded, but its file is not locked to this server: anyone who copies the file has the key.', fix: 'On the server, as administrator, run: .\\pb.cmd protect-key --yes' };
    return setup.keyBackedUpAt
      ? { status: 'ok', detail: `Loaded${file && isLockedFile(file) ? ', and its file is locked to this server' : ''}. A copy was confirmed in the vault on ${setup.keyBackedUpAt.slice(0, 10)}.` }
      : { status: 'warn', detail: 'Loaded, but nobody has confirmed a copy is in the company password vault.', fix: 'On the server, as administrator, run .\\pb.cmd protect-key --save-copy <file>, put that file in the vault and delete it from the server, then run the setup again to confirm it.' };
  });

  await guard('https', 'HTTPS certificate', async () => {
    if (!cfg.tlsCert && !cfg.tlsPfx) {
      return cfg.trustProxy ? { status: 'ok', detail: 'HTTPS is handled by the reverse proxy in front of the app.' } : { status: 'warn', detail: 'This server is not using HTTPS itself.', fix: 'Set a certificate in the setup wizard.' };
    }
    const c = await servedCertificate(cfg.port, new URL(cfg.publicUrl).hostname);
    if (!c) return { status: 'fail', detail: `Could not read the certificate on port ${cfg.port}.` };
    const j = judgeCertificate(c, cfg.publicUrl);
    return { status: j.ok ? (j.warn ? 'warn' : 'ok') : 'fail', detail: j.detail, fix: j.ok && !j.warn ? undefined : 'Run the setup again (Start menu: PTR setup) and choose the company certificate.' };
  });

  await guard('database', 'Database', () => {
    const r = db.prepare('PRAGMA quick_check').get() as Record<string, string>;
    const v = (db.prepare('SELECT v FROM schema_version').get() as { v: number }).v;
    const ok = Object.values(r)[0] === 'ok';
    return { status: ok ? 'ok' : 'fail', detail: ok ? `Healthy (schema version ${v}) at ${cfg.dataDir}.` : `Integrity check failed: ${Object.values(r)[0]}`, fix: ok ? undefined : 'Restore the latest backup (docs/OPERATIONS.md).' };
  });

  await guard('admin', 'Administrator account', () => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status IN ('active','invited')").get() as { n: number }).n;
    return n > 0 ? { status: 'ok', detail: `${n} administrator account${n === 1 ? '' : 's'}.` } : { status: 'fail', detail: 'There is no administrator account.', fix: 'Run .\\pb.cmd create-admin --email you@company.ca --name "Your Name".' };
  });

  await guard('storage', 'Document storage', async () => {
    const c = await ctx.docs.store.check();
    if (!c.ok) return { status: 'fail', detail: c.detail, fix: cfg.storage.kind === 'sharepoint' ? 'A 403 means the site has not been granted to the storage app: run the Microsoft 365 step of the setup again.' : undefined };
    if (cfg.storage.kind === 'local' && cfg.beta) return { status: 'ok', detail: `Demo documents are kept on the beta's own disk (${c.detail}).` };
    if (cfg.storage.kind === 'local') return { status: 'warn', detail: `Documents are kept on this server only (${c.detail}).`, fix: 'Connect SharePoint in the setup wizard for production.' };
    if (opts.deep) {
      const t = await writeAndReadBack(ctx.docs.store, 'health-check.txt', 'PTR health check');
      if (!t.ok) return { status: 'fail', detail: 'SharePoint accepted a test file but gave back something different.' };
      return { status: 'ok', detail: `${c.detail}. Wrote and read back a test file.` };
    }
    return { status: 'ok', detail: c.detail };
  });

  await guard('signin', 'Microsoft sign-in', async () => {
    if (!cfg.entra || !cfg.authModes.includes('entra')) return { status: 'off', detail: 'Off: people sign in with an email, password and authenticator code.' };
    if (!opts.deep) return { status: 'ok', detail: `Set up (app ${cfg.entra.clientId}). Run the full check to test it with Entra.` };
    const r = await probeAppCredential(cfg.entra);
    return { status: r.ok ? 'ok' : 'fail', detail: r.ok ? `${r.detail} Redirect address: ${cfg.entra.redirectUri}` : r.detail };
  });

  await guard('email', 'Email', () => {
    if (cfg.beta || ctx.mailer.demo) return { status: 'off', detail: 'Not used in the beta: it sends no real email. Every email it would send is kept in Reminders, Email log, so you can read it.' };
    if (!ctx.mailer.enabled) return { status: 'warn', detail: 'No email is set up: reminders and invitations are not sent.', fix: 'Set up email in the setup wizard.' };
    const how = cfg.graphMail ? `as ${cfg.graphMail.from} through Microsoft Graph` : cfg.smtp ? `as ${senderAddress(cfg.smtp.from)} through ${cfg.smtp.host}` : 'configured';
    const t = getMailTest(db);
    const junk = cfg.smtp && junkRisk(cfg.smtp.from, cfg.smtp.user);
    if (junk && (!t || t.ok)) return { status: 'warn', detail: `Sending ${how}. ${junk}`, fix: 'Send through Microsoft 365 with PB_MAIL_FROM_GRAPH (docs/INSTALL.md), or set PB_SMTP_FROM to the mailbox that signs in to the mail server.' };
    if (!t) return { status: 'warn', detail: `Sending ${how}. No test email has been sent yet.`, fix: 'Use "Send a test email".' };
    return t.ok ? { status: 'ok', detail: `Sending ${how}. Test email to ${t.to} accepted on ${t.at.slice(0, 16).replace('T', ' ')} UTC.` }
      : { status: 'fail', detail: `Sending ${how}. The last test failed: ${t.detail}`, fix: 'A 403 from Graph means the Exchange step is not done or not applied yet (it can take up to 2 hours).' };
  });

  await guard('backup', 'Backups', () => {
    const notes: string[] = [];
    let status: HealthStatus = 'ok';
    if (opts.deep) {
      const p = probeFolder(cfg.backupDir);
      if (!p.ok) return { status: 'fail', detail: p.detail, fix: 'Give the service account modify rights on the backup folder.' };
    }
    if (!cfg.beta && sameDisk(cfg.backupDir, cfg.dataDir)) { status = 'warn'; notes.push(`The backup folder ${cfg.backupDir} is on the same disk as the data.`); }
    const row = db.prepare("SELECT value FROM settings WHERE key = 'backup.last'").get() as { value: string } | undefined;
    const last = row ? JSON.parse(row.value) as { at: string; ok: boolean; error?: string } : null;
    if (!last) { if (status === 'ok') status = 'warn'; notes.push('No backup has run yet (the first runs tonight, or run .\\pb.cmd backup now).'); }
    else if (!last.ok) { status = 'fail'; notes.push(`The last backup on ${last.at.slice(0, 10)} failed${last.error ? `: ${last.error}` : ''}.`); }
    else if (Date.now() - Date.parse(last.at) > 36 * 3600_000) { status = 'fail'; notes.push(`The last good backup was on ${last.at.slice(0, 10)}.`); }
    else notes.push(`Last backup ${last.at.slice(0, 16).replace('T', ' ')} UTC, checked by a trial restore.`);
    const off = process.env.PB_OFFSITE_DIR, offSp = process.env.PB_OFFSITE_SHAREPOINT_FOLDER;
    if (!off && !offSp) { if (!cfg.beta) { if (status === 'ok') status = 'warn'; notes.push('Backups stay on this server: add an off-site copy in the setup wizard.'); } else notes.push('The beta keeps no off-site copy.'); }
    else if (off && opts.deep) {
      const p = probeFolder(off, { appendOnly: process.env.PB_OFFSITE_DIR_APPEND_ONLY === 'true' });
      if (!p.ok) { status = 'fail'; notes.push(`Off-site folder: ${p.detail}`); } else notes.push(`Off-site folder ${off} reachable.`);
    } else notes.push(`Off-site copy to ${[off, offSp && `SharePoint "${offSp}"`].filter(Boolean).join(' and ')}.`);
    return { status, detail: notes.join(' ') };
  });

  await guard('av', 'Virus scan of uploads', async () => {
    if (ctx.scanner.mode === 'off' && cfg.beta) return { status: 'off', detail: 'Not used in the beta: uploads are not scanned.' };
    if (ctx.scanner.mode === 'off') return { status: 'warn', detail: 'Off: uploads are not scanned.', fix: 'Turn on Microsoft Defender scanning in the setup wizard.' };
    if (!opts.deep) return { status: 'ok', detail: `On (${ctx.scanner.mode}).` };
    const r = await ctx.scanner.scan(Buffer.from('PTR scanner self-test'));
    return { status: r.clean ? 'ok' : 'fail', detail: r.clean ? `On, and ${r.engine} scanned a test file as this service.` : 'The scanner flagged a harmless test file.' };
  });

  await guard('public', 'Outside access', async () => {
    if (!opts.deep) return { status: 'ok', detail: `People use ${cfg.publicUrl}.` };
    const r = await probePublicUrl(cfg.publicUrl);
    return { status: r.ok ? 'ok' : 'warn', detail: r.detail };
  });

  await guard('signdoor', 'Signing links for outside examiners', async () => {
    if (!cfg.signDoor) {
      if (cfg.beta) return { status: 'off', detail: 'Not used in the beta: a signing link opens the beta itself, behind its access code.' };
      if (!ctx.mailer.enabled) return { status: 'off', detail: 'Off: email is not set up, so outside examiners sign in person on a staff tablet.' };
      return { status: 'warn', detail: 'There is no separate signing address. An emailed signing link opens the main address, which asks for a company Microsoft account an outside examiner does not have (unless outside access is by VPN only, where they cannot reach it at all). Signing in person on a staff tablet still works.', fix: 'Set up the signing address: the setup wizard, Outside access step (docs/INSTALL.md, D2).' };
    }
    if (!opts.deep) return { status: 'ok', detail: `Emailed links use ${cfg.signDoor.url} (port ${cfg.signDoor.port} on this server, signing links only).` };
    const r = await probeSignDoor(cfg.signDoor.url);
    return { status: r.ok ? 'ok' : r.warn ? 'warn' : 'fail', detail: r.ok ? `${r.detail} It answers signing links only (port ${cfg.signDoor.port}).` : r.detail };
  });

  await guard('disk', 'Disk space', () => {
    const f = freeSpace(cfg.dataDir);
    if (!f) return { status: 'off', detail: 'Could not read the free space.' };
    return judgeDisk(f.freeBytes, f.totalBytes, cfg.dataDir);
  });

  if (configDir) await guard('config', 'Configuration folder', () => {
    const plain = ['PB_GRAPH_CLIENT_SECRET', 'PB_ENTRA_CLIENT_SECRET', 'PB_SMTP_PASS'].filter((k) => fs.existsSync(path.join(configDir, 'pilot-binder.env')) && new RegExp(`^${k}=.+`, 'm').test(fs.readFileSync(path.join(configDir, 'pilot-binder.env'), 'utf8')));
    if (plain.length) return { status: 'warn', detail: `${plain.join(', ')} ${plain.length === 1 ? 'is' : 'are'} written in plain text in pilot-binder.env.`, fix: 'Enter it in the setup wizard instead: it is then kept encrypted in secrets.pbe.' };
    return { status: 'ok', detail: `${configDir}. Passwords and secrets are encrypted (secrets.pbe).` };
  });
  return out;
}

/** Low on space by both measures: little left in GB and a small share of the disk. A small disk that is mostly
 *  free (the hosted beta's 1 GB) is fine; a big server disk is judged by what is left on it. */
export function judgeDisk(freeBytes: number, totalBytes: number, dataDir: string): Omit<HealthCheck, 'id' | 'label'> {
  const gb = freeBytes / GB;
  const share = totalBytes > 0 ? freeBytes / totalBytes : 0;
  const total = totalBytes / GB;
  const detail = `${gb.toFixed(1)} GB free of ${total < 10 ? total.toFixed(1) : total.toFixed(0)} GB on the disk holding the data (${dataDir}).`;
  if (gb < 1 && share < 0.1) return { status: 'fail', detail, fix: 'Free space or grow the disk now: the database stops at a full disk.' };
  if (gb < 5 && share < 0.2) return { status: 'warn', detail, fix: 'Free some space or grow the disk soon.' };
  return { status: 'ok', detail };
}

function safeUser() { try { return os.userInfo().username; } catch { return 'the service account'; } }
