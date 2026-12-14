// Email for reminders and admin alerts, one of:
//   - Microsoft Graph sendMail (PB_MAIL_FROM_GRAPH): recommended on Microsoft 365. Uses the server's app
//     registration (certificate or secret), no mailbox password, and keeps working after Microsoft retires
//     SMTP basic authentication in Exchange Online. See docs/INSTALL.md for limiting it to one mailbox.
//   - SMTP (PB_SMTP_HOST): an on-site relay or another mail server.
// Without either, emails are recorded as "not sent" and in-app notifications still work.
import nodemailer from 'nodemailer';
import type { Config, GraphCredentials } from '../config.js';
import { appTokenSource } from '../security/oauth.js';
import { renderEmail, type EmailBrand } from './emailLayout.js';

/** demo: the hosted beta's outbox. Messages are kept and shown in the email log, never delivered.
 *  held: the beta with real email (PB_BETA_ALLOW_EMAIL): true for an address that stays in the outbox (the made-up demo
 *  accounts), false for a real person's address, which gets real email. */
export interface Mailer { enabled: boolean; demo?: boolean; held?(to: string): boolean; send(to: string, subject: string, text: string): Promise<void> }

/** True when an email to this address is kept in the beta's outbox and reaches nobody. */
export const heldBack = (m: Mailer, to: string) => !!m.demo || !!m.held?.(to);
/** Why an email was not delivered, when heldBack says so. */
export const heldWhy = (m: Mailer) => (m.demo ? 'The beta sends no real email' : 'The beta sends no real email to demo addresses');

/** Addresses that can never be a real inbox: the demo accounts (@demo.local) and other reserved names. */
export const isDemoAddress = (to: string) => /@(?:[^@\s]+\.)?(?:local|test|example|invalid|localhost)$|@example\.(?:com|org|net)$/i.test(to.trim());

/** The beta with real email switched on: real people's addresses get real email through `real`; the made-up demo
 *  accounts' email stays in the outbox, as in a beta without email, so the demo never mails a made-up address. */
export function betaMailer(real: Mailer): Mailer & { sent: { to: string; subject: string; text: string }[] } {
  const box = memoryMailer();
  return {
    enabled: true, sent: box.sent, held: isDemoAddress,
    async send(to, subject, text) { return isDemoAddress(to) ? box.send(to, subject, text) : real.send(to, subject, text); },
  };
}

/** Where the logo and company name for the HTML part come from. Without it, emails go out as plain text only. */
export type BrandSource = () => EmailBrand;

/** The HTML part for one email, or none. A failure here never stops the email: it goes out as plain text. */
function richPart(brand: BrandSource | undefined, subject: string, text: string) {
  if (!brand) return null;
  try { return renderEmail(subject, text, brand()); } catch { return null; }
}

/** One SMTP email: plain text and HTML as alternatives, the pictures attached inline (cid:) so nothing is fetched. */
export function smtpMessage(from: string, to: string, subject: string, text: string, brand?: BrandSource) {
  const rich = richPart(brand, subject, text);
  return {
    from, to, subject, text,
    ...(rich ? { html: rich.html, attachments: rich.images.map((i) => ({ filename: i.filename, content: i.content, contentType: i.contentType, cid: i.cid, contentDisposition: 'inline' as const })) } : {}),
  };
}

export function makeMailer(cfg: Config, brand?: BrandSource): Mailer {
  if (cfg.graphMail) return graphMailer(cfg.graphMail.from, cfg.graphMail.graph, brand);
  if (!cfg.smtp) return { enabled: false, async send() { throw new Error('Email is not configured (PB_MAIL_FROM_GRAPH or PB_SMTP_HOST).'); } };
  const t = nodemailer.createTransport({
    host: cfg.smtp.host, port: cfg.smtp.port, secure: cfg.smtp.secure, requireTLS: !cfg.smtp.secure,
    auth: cfg.smtp.user ? { user: cfg.smtp.user, pass: cfg.smtp.pass } : undefined,
  });
  return {
    enabled: true,
    async send(to, subject, text) { await t.sendMail(smtpMessage(cfg.smtp!.from, to, subject, text, brand)); },
  };
}

/** The address in a From header: "PTR <ptr@company.ca>" gives ptr@company.ca. */
export const senderAddress = (from: string) => (/<([^<>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
const domainOf = (address: string) => address.split('@')[1] ?? '';

/** Why SMTP email from this sender is likely to land in junk, or null. Mail filters junk a made-up sender, and
 *  a company domain's DMARC record junks mail that says it is from that domain but was sent through another
 *  server's account (for example a Gmail or mail-service login sending as @missinippiair.ca). */
export function junkRisk(from: string, user?: string): string | null {
  const addr = senderAddress(from); const domain = domainOf(addr);
  if (!domain || /(^|\.)(localhost|local|example|invalid|test)$/.test(domain)) return `Emails say they are from ${addr || 'nobody'}, which is not a real address, so they will land in junk.`;
  const login = user?.includes('@') ? domainOf(user.trim().toLowerCase()) : '';
  if (login && login !== domain) return `Emails say they are from ${addr} but are sent with the ${user!.trim()} login, so mail filters may put them in junk.`;
  return null;
}

/** The beta's outbox: like memoryMailer, but marked so nothing claims an email was delivered. */
export function demoOutbox(): Mailer & { sent: { to: string; subject: string; text: string }[] } {
  return { ...memoryMailer(), demo: true };
}

/** A mailer that keeps messages in memory, for tests. */
export function memoryMailer(): Mailer & { sent: { to: string; subject: string; text: string }[] } {
  const sent: { to: string; subject: string; text: string }[] = [];
  return { enabled: true, sent, async send(to, subject, text) { sent.push({ to, subject, text }); } };
}

/** Sends as one mailbox with Graph's sendMail. Failures throw with Graph's reason; reminders retry them hourly. */
export function graphMailer(from: string, graph: GraphCredentials, brand?: BrandSource): Mailer {
  const token = appTokenSource(graph, 'https://graph.microsoft.com/.default');
  const url = `${graph.graphBase.replace(/\/$/, '')}/users/${encodeURIComponent(from)}/sendMail`;
  return {
    enabled: true,
    async send(to, subject, text) {
      // With a brand: the HTML part, its pictures attached inline (Exchange adds the plain-text alternative).
      const rich = richPart(brand, subject, text);
      const body = JSON.stringify({
        message: {
          subject, toRecipients: [{ emailAddress: { address: to } }],
          body: rich ? { contentType: 'HTML', content: rich.html } : { contentType: 'Text', content: text },
          ...(rich?.images.length ? { attachments: rich.images.map((i) => ({
            '@odata.type': '#microsoft.graph.fileAttachment', name: i.filename, contentType: i.contentType,
            contentBytes: i.content.toString('base64'), contentId: i.cid, isInline: true,
          })) } : {}),
        },
        saveToSentItems: false,
      });
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, {
          method: 'POST', body, signal: AbortSignal.timeout(30_000),
          headers: { authorization: `Bearer ${await token.get()}`, 'content-type': 'application/json' },
        });
        if (res.status === 202 || res.ok) return;
        if (res.status === 401 && attempt === 0) { token.clear(); continue; }
        const err = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
        const hint = res.status === 403 ? ' The app registration needs the Mail.Send application permission, allowed for this mailbox (docs/INSTALL.md).'
          : res.status === 404 ? ` Check that ${from} is a real mailbox.` : '';
        throw new Error(`Microsoft Graph refused the email (${res.status} ${err.error?.code ?? ''}): ${err.error?.message ?? res.statusText}.${hint}`.replace(/\s+/g, ' ').trim());
      }
    },
  };
}
