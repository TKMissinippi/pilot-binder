// Phone notifications (Web Push) for the pilot app. Reminders are still written to the notifications table
// by reminders.ts / scheduler.ts exactly as before; this module only DELIVERS the in-app ones (channel 'app')
// to the phones a user has turned notifications on for. A sweep runs once a minute; each notification is
// pushed at most once (push_sent), and a phone whose subscription the push service reports gone is forgotten.
//
// The VAPID key pair is generated on first use and kept in the settings table as {"enc": ...}, encrypted with
// the master key (the rekey script re-encrypts it), so no extra setup is needed.
import * as webpush from 'web-push';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { encryptText, decryptText } from '../security/crypto.js';
import { audit } from '../security/audit.js';
import { makePolicy } from '../security/permissions.js';
import { actorFor } from '../security/access.js';
import { noticeAccess } from './noticeAccess.js';

// Tables: push_subscriptions and push_sent, created by migration 3 in db/schema.ts.

const KEY_SETTING = 'push.vapid';

export interface PushMessage { title: string; body: string; url?: string; tag?: string }
/** Sends one message to one subscription. Swappable in tests. */
export type PushSender = (sub: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string, vapid: { subject: string; publicKey: string; privateKey: string }) => Promise<{ statusCode: number }>;

export const webPushSender: PushSender = (sub, payload, vapid) =>
  webpush.sendNotification(sub, payload, { vapidDetails: vapid, TTL: 24 * 3600, urgency: 'high', timeout: 15_000 });

export function makePush(db: DB, key: Buffer, publicUrl: string, sender: PushSender = webPushSender) {
  let send = sender;
  const policy = makePolicy(db);

  function keys(): { publicKey: string; privateKey: string } {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY_SETTING) as { value: string } | undefined;
    if (row) {
      const v = JSON.parse(row.value) as { publicKey: string; enc: string };
      return { publicKey: v.publicKey, privateKey: decryptText(key, v.enc) };
    }
    const k = webpush.generateVAPIDKeys();
    db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(KEY_SETTING, JSON.stringify({ publicKey: k.publicKey, enc: encryptText(key, k.privateKey) }));
    return keys(); // re-read: another process may have won the race
  }
  // web-push needs an https: or mailto: subject; the binder's own address is the natural contact.
  const subject = publicUrl.startsWith('https://') ? publicUrl : 'mailto:binder-admin@localhost';

  function subscribe(userId: number, s: { endpoint: string; keys: { p256dh: string; auth: string } }, ua?: string) {
    // One endpoint belongs to one browser: if someone else signs in on that phone, it moves to them.
    db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent, failures = 0`)
      .run(userId, s.endpoint, s.keys.p256dh, s.keys.auth, ua?.slice(0, 200) ?? null, nowIso());
  }
  const unsubscribe = (userId: number, endpoint: string) => db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, endpoint).changes;
  const forgetUser = (userId: number) => db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(userId).changes;
  const count = (userId: number) => (db.prepare('SELECT COUNT(*) n FROM push_subscriptions WHERE user_id = ?').get(userId) as { n: number }).n;

  /** Pushes a message to every phone of one user. Returns how many phones accepted it. */
  async function sendTo(userId: number, msg: PushMessage): Promise<number> {
    const subs = db.prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?').all(userId) as { id: number; endpoint: string; p256dh: string; auth: string }[];
    if (!subs.length) return 0;
    const vapid = { subject, ...keys() };
    const payload = JSON.stringify({ title: msg.title.slice(0, 120), body: msg.body.slice(0, 400), url: msg.url ?? '/pilot/alerts', tag: msg.tag });
    let ok = 0;
    for (const s of subs) {
      try {
        await send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, vapid);
        db.prepare('UPDATE push_subscriptions SET last_ok_at = ?, failures = 0 WHERE id = ?').run(nowIso(), s.id);
        ok++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        // 404/410: the phone unsubscribed or the app was removed. Repeated other failures: give up after 10.
        if (code === 404 || code === 410) db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
        else db.prepare('UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?').run(s.id);
        db.prepare('DELETE FROM push_subscriptions WHERE id = ? AND failures >= 10').run(s.id);
      }
    }
    return ok;
  }

  /** Delivers every recent in-app notification not pushed yet. Safe to run repeatedly and from one process. */
  async function sweep(): Promise<{ notifications: number; phones: number }> {
    const since = new Date(Date.now() - 2 * 86_400_000).toISOString();
    // Starts after the newest notice that is already too old, so it reads two days of them and not the whole table.
    const old = (db.prepare('SELECT id FROM notifications WHERE created_at < ? ORDER BY id DESC LIMIT 1').get(since) as { id: number } | undefined)?.id ?? 0;
    const rows = db.prepare(`SELECT n.id, n.user_id, n.subject, n.body, n.link, n.rule_id, n.dedupe_key FROM notifications n JOIN users u ON u.id = n.user_id AND u.status = 'active'
      WHERE n.id > ? AND n.channel = 'app' AND n.user_id IS NOT NULL AND n.read_at IS NULL AND n.created_at >= ?
        AND NOT EXISTS (SELECT 1 FROM push_sent p WHERE p.notification_id = n.id)
        AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id = n.user_id)
      ORDER BY n.id LIMIT 500`).all(old, since) as { id: number; user_id: number; subject: string; body: string; link: string | null; rule_id: number | null; dedupe_key: string }[];
    // Checked against what each person may see now: they may have turned phone notifications on, or lost access, since.
    const access = new Map<number, ReturnType<typeof noticeAccess>>();
    for (const n of rows) if (!access.has(n.user_id)) access.set(n.user_id, noticeAccess(db, policy, actorFor(db, n.user_id)));
    const mayRead = new Map(rows.map((n) => [n.id, access.get(n.user_id)!.notice(n)]));
    let phones = 0;
    for (const n of rows) {
      // Mark first, so a crash mid-send never causes a repeat.
      db.prepare('INSERT OR IGNORE INTO push_sent (notification_id, sent_at, delivered) VALUES (?,?,0)').run(n.id, nowIso());
      if (!mayRead.get(n.id)) continue;
      // A notice with a link (an approval result, the queue) opens that page; reminders open the pilot app's list.
      const got = await sendTo(n.user_id, { title: n.subject, body: n.body, tag: `n${n.id}`, url: n.link ?? undefined });
      db.prepare('UPDATE push_sent SET delivered = ? WHERE notification_id = ?').run(got, n.id);
      phones += got;
    }
    // Counts only: message text is personal and stays out of the audit log.
    if (rows.length) audit(db, { actorId: null, actorLabel: 'system', action: 'push.sent', detail: { notifications: rows.length, phones } });
    return { notifications: rows.length, phones };
  }

  return { setSender: (f: PushSender) => { send = f; }, publicKey: () => keys().publicKey, subscribe, unsubscribe, forgetUser, count, sendTo, sweep };
}
export type Push = ReturnType<typeof makePush>;
