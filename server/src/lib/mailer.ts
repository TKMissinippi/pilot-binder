// Email through the company's SMTP relay (Microsoft 365 or on-site). Without SMTP settings, emails are
// recorded as "not sent" and in-app notifications still work.
import nodemailer from 'nodemailer';
import type { Config } from '../config.js';

export interface Mailer { enabled: boolean; send(to: string, subject: string, text: string): Promise<void> }

export function makeMailer(cfg: Config): Mailer {
  if (!cfg.smtp) return { enabled: false, async send() { throw new Error('Email is not configured (PB_SMTP_HOST).'); } };
  const t = nodemailer.createTransport({
    host: cfg.smtp.host, port: cfg.smtp.port, secure: cfg.smtp.secure, requireTLS: !cfg.smtp.secure,
    auth: cfg.smtp.user ? { user: cfg.smtp.user, pass: cfg.smtp.pass } : undefined,
  });
  return {
    enabled: true,
    async send(to, subject, text) { await t.sendMail({ from: cfg.smtp!.from, to, subject, text }); },
  };
}

/** A mailer that keeps messages in memory, for tests and the demo. */
export function memoryMailer(): Mailer & { sent: { to: string; subject: string; text: string }[] } {
  const sent: { to: string; subject: string; text: string }[] = [];
  return { enabled: true, sent, async send(to, subject, text) { sent.push({ to, subject, text }); } };
}
