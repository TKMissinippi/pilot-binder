import type { DB } from '../db/db.js';
import { z } from 'zod';

export const SettingsSchema = z.object({
  renewalWindowDays: z.number().int().min(0).max(365).default(90),
  autoSync: z.boolean().default(true),
  // No longer used: a pilot always opens the documents they supply and never the ones the office files
  // (security/permissions.ts). Kept so older saved settings still read.
  pilotsCanSeeDocs: z.boolean().default(false),
  // Company policy: of their binder, a pilot sees only how current they are (each item's status and dates). They
  // keep their own personal details, send documents to the approval queue and sign the check forms they are asked
  // to, but cannot open documents, records or anything else filed in their binder. Enforced in
  // security/permissions.ts. Off: the older rule, where a pilot also opens the documents they supply.
  pilotsCurrencyOnly: z.boolean().default(true),
  pilotsCanUpload: z.boolean().default(true),
  pilotsCanEditProfile: z.boolean().default(true),
  idleMinutes: z.number().int().min(5).max(240).default(30),
  absoluteHours: z.number().int().min(1).max(72).default(12),
  maxFailedAttempts: z.number().int().min(3).max(20).default(5),
  minPasswordLength: z.number().int().min(10).max(128).default(12),
  twoStepStaff: z.boolean().default(true),
  twoStepPilots: z.boolean().default(false),
  selfServiceReset: z.boolean().default(true),   // "Forgot password?" on the sign-in page (needs email set up)
  reminderHour: z.number().int().min(0).max(23).default(7),
  backupHour: z.number().int().min(0).max(23).default(2),
  backupKeepDays: z.number().int().min(7).max(3650).default(35),
  backupEveryHours: z.number().int().min(0).max(12).default(1),   // database snapshots between nightly backups; 0 = nightly only
  backupKeepMonths: z.number().int().min(0).max(240).default(36), // one snapshot per month kept this long (TC records: 3 years)
  // The company's staff portal on the website: PTR links to it. Empty until it is online. Web addresses only.
  staffPortalUrl: z.string().trim().max(300).refine((v) => v === '' || /^https:\/\/[^\s/]+\.[^\s/]+(\/\S*)?$/i.test(v), 'Write the whole address, starting with https://.').default(''),
  retentionNote: z.string().default(''),
  // Notices about the approval queue (lib/approvalNotices.ts) always show in the app; these add an email.
  emailApproversQueue: z.boolean().default(true),   // approvers: something new is waiting for them
  emailSendersResults: z.boolean().default(true),   // the sender and the pilot: approved, or sent back with the reason
});
export type Settings = z.infer<typeof SettingsSchema>;

export function getSettings(db: DB): Settings {
  const row = db.prepare(`SELECT value FROM settings WHERE key = 'app'`).get() as { value: string } | undefined;
  return SettingsSchema.parse(row ? JSON.parse(row.value) : {});
}

export function updateSettings(db: DB, patch: Partial<Settings>): Settings {
  const next = SettingsSchema.parse({ ...getSettings(db), ...patch });
  db.prepare(`INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(next));
  return next;
}
