// Small real-world tests the setup wizard and the health page share. Each runs as the service's own account
// (the wizard lives inside the service), so a pass means the service itself can do it, not just the person
// clicking.
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import https from 'node:https';
import crypto from 'node:crypto';
import { describeCertificate, certCoversHost } from './x509.js';
import { postToken, type ClientCreds } from '../security/oauth.js';

export interface ProbeResult { ok: boolean; detail: string; warn?: boolean }

/**
 * Writes, reads back and (unless appendOnly) deletes a small file in a folder: local disk or a \\server\share.
 * With appendOnly, a refused delete is the right answer (the share should not let this server delete backups).
 */
export function probeFolder(dir: string, opts: { appendOnly?: boolean } = {}): ProbeResult {
  if (!dir) return { ok: false, detail: 'No folder given.' };
  if (!path.isAbsolute(dir) && !dir.startsWith('\\\\')) return { ok: false, detail: 'Use a full path, such as E:\\PilotBinderBackups or \\\\nas01\\PilotBinderBackups.' };
  const name = `.pilot-binder-write-test-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const file = path.join(dir, name);
  const body = Buffer.from(`Pilot Binder write test ${new Date().toISOString()}\n`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, body, { flag: 'wx' });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const why = code === 'EACCES' || code === 'EPERM' ? 'the service account is not allowed to write there'
      : code === 'ENOENT' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' ? 'the folder or share cannot be reached' : (e as Error).message;
    return { ok: false, detail: `Could not write to ${dir}: ${why}.` };
  }
  try {
    if (!fs.readFileSync(file).equals(body)) return { ok: false, detail: `Wrote to ${dir} but read back something different.` };
  } catch (e) { return { ok: false, detail: `Wrote to ${dir} but could not read it back: ${(e as Error).message}` }; }
  try {
    fs.rmSync(file);
    if (opts.appendOnly) return { ok: true, warn: true, detail: `Writing works. But this server could also delete files there: for append-only, take away the service account's delete right on the share (the test file ${name} was removed).` };
    return { ok: true, detail: `Wrote, read back and removed a test file in ${dir}.` };
  } catch {
    if (opts.appendOnly) return { ok: true, detail: `Writing works and deleting is refused, as it should be for append-only (a small test file ${name} stays there).` };
    return { ok: true, warn: true, detail: `Writing works, but the test file ${name} could not be removed. That is fine for append-only; otherwise give the service account modify rights.` };
  }
}

/** Free space on the disk that holds a folder. */
export function freeSpace(dir: string): { freeBytes: number; totalBytes: number } | null {
  try { const s = fs.statfsSync(dir); return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize }; } catch { return null; }
}

/** Whether two folders are on the same disk (drive letter on Windows, device elsewhere). */
export function sameDisk(a: string, b: string): boolean {
  if (/^[a-z]:/i.test(a) && /^[a-z]:/i.test(b)) return a[0].toLowerCase() === b[0].toLowerCase();
  if (a.startsWith('\\\\') || b.startsWith('\\\\')) return false;
  try { return fs.statSync(a).dev === fs.statSync(firstExisting(b)).dev; } catch { return false; }
}
function firstExisting(p: string): string { let d = p; while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d); return d; }

/** The certificate this server really presents on its port (whatever the files say). */
export function servedCertificate(port: number, servername: string): Promise<ReturnType<typeof describeCertificate> | null> {
  return new Promise((resolve) => {
    const sock = tls.connect({ host: '127.0.0.1', port, servername: /^[\d.]+$|:/.test(servername) ? undefined : servername, rejectUnauthorized: false, timeout: 5_000 }, () => {
      const raw = sock.getPeerCertificate(false)?.raw;
      sock.end();
      resolve(raw ? describeCertificate(`-----BEGIN CERTIFICATE-----\n${raw.toString('base64')}\n-----END CERTIFICATE-----\n`) : null);
    });
    sock.on('error', () => resolve(null));
    sock.on('timeout', () => { sock.destroy(); resolve(null); });
  });
}

/** What a certificate means for people opening publicUrl. */
export function judgeCertificate(c: ReturnType<typeof describeCertificate>, publicUrl: string): ProbeResult {
  const host = new URL(publicUrl).hostname;
  const days = Math.floor((Date.parse(c.validTo) - Date.now()) / 86_400_000);
  if (days < 0) return { ok: false, detail: `The certificate expired on ${c.validTo.slice(0, 10)}.` };
  if (!certCoversHost(c.names, host)) return { ok: false, detail: `The certificate is for ${c.names.join(', ') || c.subject}, not ${host}. Browsers will refuse it.` };
  if (c.selfSigned) return { ok: true, warn: true, detail: `A temporary self-signed certificate for ${host} (until ${c.validTo.slice(0, 10)}). Browsers warn about it, and Entra application proxy needs backend certificate checks off. Install the company's certificate when you can.` };
  if (days < 30) return { ok: true, warn: true, detail: `Issued by ${c.issuer}. It expires in ${days} days (${c.validTo.slice(0, 10)}): renew it soon.` };
  return { ok: true, detail: `Issued by ${c.issuer} for ${host}, valid until ${c.validTo.slice(0, 10)}.` };
}

/** Checks that an app registration's credential works: asks Entra for an app-only token, retrying while a new
 *  app or certificate is still spreading through Entra (it can take a minute or two). */
export async function probeAppCredential(c: ClientCreds, opts: { waitMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<ProbeResult> {
  const until = Date.now() + (opts.waitMs ?? 0);
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (;;) {
    try {
      await postToken(c, { grant_type: 'client_credentials', scope: 'https://graph.microsoft.com/.default' });
      return { ok: true, detail: `Entra accepted the app's ${c.certPath ? 'certificate' : 'client secret'}.` };
    } catch (e) {
      const msg = (e as Error).message;
      const spreading = /AADSTS700016|AADSTS700027|AADSTS7000215|AADSTS700024|AADSTS50034/.test(msg);
      if (spreading && Date.now() < until) { await sleep(10_000); continue; }
      const hint = /AADSTS700016/.test(msg) ? ' The client ID is not an app in this tenant (or it was created moments ago: try again in a minute).'
        : /AADSTS7000215/.test(msg) ? ' The client secret is wrong or has expired.'
        : /AADSTS700027|AADSTS700024/.test(msg) ? ' Entra does not have this certificate for the app: upload the .cer file under Certificates & secrets.'
        : /AADSTS90002/.test(msg) ? ' The tenant ID is wrong.' : '';
      return { ok: false, detail: `${msg}${hint}` };
    }
  }
}

/**
 * Opens the public address from this server. Behind Entra application proxy with pre-authentication, an
 * answer that sends the browser to Microsoft sign-in is the right one.
 */
export function probePublicUrl(publicUrl: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = new URL('/healthz', publicUrl); } catch { return resolve({ ok: false, detail: 'The address is not a valid URL.' }); }
    const req = https.get(u, { timeout: 10_000, rejectUnauthorized: false }, (res) => {
      const loc = String(res.headers.location ?? '');
      let body = '';
      res.on('data', (c) => { if (body.length < 2000) body += c; });
      res.on('end', () => {
        if (res.statusCode === 200 && body.includes('"ok":true')) return resolve({ ok: true, detail: `${u.origin} answers from this server.` });
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && /login\.microsoftonline\.com|login\.microsoft\.com/.test(loc))
          return resolve({ ok: true, detail: `${u.origin} answers and sends visitors to Microsoft sign-in first (application proxy pre-authentication).` });
        resolve({ ok: false, detail: `${u.origin} answered ${res.statusCode}${loc ? ` (to ${loc.slice(0, 80)})` : ''}, not Pilot Binder.` });
      });
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 10 seconds')));
    req.on('error', (e) => resolve({ ok: false, warn: true, detail: `This server cannot open ${u.origin}: ${(e as Error).message}. That can be normal if the address only works from outside or from people's computers; check it from one.` }));
  });
}

/**
 * Opens the signing address (INSTALL.md, D2) from this server. It must reach the signing door itself, with no
 * Microsoft sign-in in front: an outside examiner has no company account.
 */
export function probeSignDoor(signUrl: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = new URL('/healthz', signUrl); } catch { return resolve({ ok: false, detail: 'The signing address is not a valid URL.' }); }
    const req = https.get(u, { timeout: 10_000, rejectUnauthorized: false }, (res) => {
      const loc = String(res.headers.location ?? '');
      let body = '';
      res.on('data', (c) => { if (body.length < 2000) body += c; });
      res.on('end', () => {
        if (res.statusCode === 200 && body.includes('"door":"sign"')) return resolve({ ok: true, detail: `${u.origin} reaches the signing door, with no Microsoft sign-in in front.` });
        if (/login\.microsoftonline\.com|login\.microsoft\.com/.test(loc))
          return resolve({ ok: false, detail: `${u.origin} sends visitors to Microsoft sign-in, so an outside examiner cannot open their link. In Entra, set this application's Pre-authentication to Passthrough.` });
        if (res.statusCode === 200 && body.includes('"ok":true'))
          return resolve({ ok: false, detail: `${u.origin} reaches the main app, not the signing door. In Entra, its Internal URL must end in the signing port.` });
        resolve({ ok: false, detail: `${u.origin} answered ${res.statusCode}${loc ? ` (to ${loc.slice(0, 80)})` : ''}, not the signing door.` });
      });
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 10 seconds')));
    req.on('error', (e) => resolve({ ok: false, warn: true, detail: `This server cannot open ${u.origin}: ${(e as Error).message}. That can be normal if the address only works from outside; open ${u.origin}/healthz on a phone on mobile data instead.` }));
  });
}
