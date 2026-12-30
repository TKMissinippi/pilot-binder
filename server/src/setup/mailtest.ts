// The last "Send a test email" result, shown on the health page.
import type { DB } from '../db/db.js';

export interface MailTest { at: string; to: string; ok: boolean; detail: string }
export function getMailTest(db: DB): MailTest | null {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'mail.test'").get() as { value: string } | undefined;
  return r ? JSON.parse(r.value) : null;
}
export function saveMailTest(db: DB, t: MailTest) {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('mail.test', ?)").run(JSON.stringify(t));
}
export async function sendTestEmail(db: DB, mailer: { enabled: boolean; send(to: string, s: string, t: string): Promise<void> }, to: string, company = 'PTR'): Promise<MailTest> {
  const at = new Date().toISOString();
  if (!mailer.enabled) { const t = { at, to, ok: false, detail: 'No email is set up.' }; saveMailTest(db, t); return t; }
  try {
    await mailer.send(to, `${company}: test email from the portal`, `This is a test from the Missinippi Airways Portal server, sent ${at.slice(0, 16).replace('T', ' ')} UTC.\n\nIf you can read it, reminders and invitations will reach people. Nothing else to do.`);
    const t = { at, to, ok: true, detail: 'Accepted for delivery.' }; saveMailTest(db, t); return t;
  } catch (e) {
    const t = { at, to, ok: false, detail: (e as Error).message }; saveMailTest(db, t); return t;
  }
}
