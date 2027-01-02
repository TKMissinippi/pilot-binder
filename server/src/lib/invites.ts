// The "your account is ready" email, for staff (routes/admin/users.ts) and for pilots onboarded in the Library
// (routes/pilots.ts). When Microsoft accounts are the only way in, there is no password to set: the email says
// to open the binder and sign in with the company Microsoft account, and carries the binder's address, not a link.
import type { Config } from '../config.js';

export const microsoftOnly = (cfg: Pick<Config, 'authModes'>) => !cfg.authModes.includes('local');

export function accountReadyEmail(cfg: Pick<Config, 'authModes' | 'publicUrl'>, o: { name: string; email: string; link: string; pilot: boolean }): { text: string; link: string } {
  const phone = o.pilot ? '\n\nAfter that, add the app to your phone\'s home screen to scan and send documents.' : '';
  if (microsoftOnly(cfg)) {
    const url = cfg.publicUrl.replace(/\/$/, '');
    return { link: url, text: `Hello ${o.name},\n\nYour Missinippi Airways Portal account is ready. Open ${url} and sign in with your company Microsoft account (${o.email}). There is no separate password to set.${phone}` };
  }
  const also = cfg.authModes.includes('entra') ? '\n\nYou can also sign in with your Microsoft work account.' : '';
  return { link: o.link, text: `Hello ${o.name},\n\nYour Missinippi Airways Portal account is ready. Set your password here (link works for 7 days):\n${o.link}${also}${phone}` };
}
