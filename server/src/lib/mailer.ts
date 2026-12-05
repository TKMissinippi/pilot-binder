// Email for reminders and admin alerts, one of:
//   - Microsoft Graph sendMail (PB_MAIL_FROM_GRAPH): recommended on Microsoft 365. Uses the server's app
//     registration (certificate or secret), no mailbox password, and keeps working after Microsoft retires
//     SMTP basic authentication in Exchange Online. See docs/INSTALL.md for limiting it to one mailbox.
//   - SMTP (PB_SMTP_HOST): an on-site relay or another mail server.
// Without either, emails are recorded as "not sent" and in-app notifications still work.
import nodemailer from 'nodemailer';
import type { Config, GraphCredentials } from '../config.js';
import { appTokenSource } from '../security/oauth.js';

/** demo: the hosted beta's outbox. Messages are kept and shown in the email log, never delivered. */
export interface Mailer { enabled: boolean; demo?: boolean; send(to: string, subject: string, text: string): Promise<void> }

export function makeMailer(cfg: Config): Mailer {
  if (cfg.graphMail) return graphMailer(cfg.graphMail.from, cfg.graphMail.graph);
  if (!cfg.smtp) return { enabled: false, async send() { throw new Error('Email is not configured (PB_MAIL_FROM_GRAPH or PB_SMTP_HOST).'); } };
  const t = nodemailer.createTransport({
    host: cfg.smtp.host, port: cfg.smtp.port, secure: cfg.smtp.secure, requireTLS: !cfg.smtp.secure,
    auth: cfg.smtp.user ? { user: cfg.smtp.user, pass: cfg.smtp.pass } : undefined,
  });
  return {
    enabled: true,
    async send(to, subject, text) { await t.sendMail({ from: cfg.smtp!.from, to, subject, text }); },
  };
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
export function graphMailer(from: string, graph: GraphCredentials): Mailer {
  const token = appTokenSource(graph, 'https://graph.microsoft.com/.default');
  const url = `${graph.graphBase.replace(/\/$/, '')}/users/${encodeURIComponent(from)}/sendMail`;
  return {
    enabled: true,
    async send(to, subject, text) {
      const body = JSON.stringify({
        message: { subject, body: { contentType: 'Text', content: text }, toRecipients: [{ emailAddress: { address: to } }] },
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
