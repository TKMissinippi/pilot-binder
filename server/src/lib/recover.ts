// Bring back one thing from a backup, without restoring the whole system (what Skyline's support did from SQL
// backups). An admin picks a snapshot; it is decrypted into a scratch file and opened read-only, compared with
// the live data, and each difference comes with the exact change that would put the backup's version back:
//
//   tags               deleted (restored with its parts, the pilots who held it and the training it drove) or changed
//   training items     changed (name, rule, months, tags, alternates...)
//   pilots' tags       a pilot whose tags differ (only for pilots still active)
//   reminder rules     changed or turned off
//   settings           each setting that differs
//
// Records, documents and approvals are not here on purpose: they are never deleted or overwritten in the app
// (each change is a new version, kept in the binder's history), so there is nothing to bring back.
//
// Every revert except a deleted tag goes through the ordinary endpoint (PUT /training/:id, PATCH /settings...),
// so it is checked, logged and synced exactly as if typed in by hand. The live data is never replaced.
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3-multiple-ciphers';
import { openCopy } from '../db/encrypt.js';
import type { DB } from '../db/db.js';
import { readManifest, listSnapshots, stampTime } from './backup.js';
import { decryptBuffer, sha256 } from '../security/crypto.js';
import { SettingsSchema } from './settings.js';

export interface Revert { method: 'POST' | 'PUT' | 'PATCH'; url: string; body?: unknown }
export interface Difference {
  kind: 'tag' | 'training' | 'pilotTags' | 'reminder' | 'setting';
  id: string | number;
  label: string;           // what it is, e.g. 'Tag "C208B Captain"'
  change: 'deleted' | 'changed';
  before: string;          // the backup's version, in words
  now: string;             // the live version, in words
  revert: Revert | null;   // null: cannot be put back automatically (reason in note)
  note?: string;
}

// ---- Opening a snapshot (read-only, cached briefly, scratch file removed afterwards) ----
const open = new Map<string, { db: Database.Database; file: string; timer: NodeJS.Timeout }>();
export function openSnapshot(o: { backupDir: string; scratchDir: string; key: Buffer; stamp: string }): Database.Database {
  if (!listSnapshots(o.backupDir).includes(o.stamp)) throw Object.assign(new Error('No such backup'), { statusCode: 404 });
  const hit = open.get(o.stamp);
  if (hit) { hit.timer.refresh(); return hit.db; }
  const m = readManifest(o.backupDir, o.stamp, o.key);
  const enc = fs.readFileSync(path.join(o.backupDir, 'snapshots', o.stamp, m.dbFile));
  if (sha256(enc) !== m.dbSha256) throw new Error(`Backup ${o.stamp} is damaged (checksum).`);
  fs.mkdirSync(o.scratchDir, { recursive: true });
  const file = path.join(o.scratchDir, `recover-${o.stamp}-${process.pid}.db`);
  const db = openCopy(decryptBuffer(o.key, enc), file, o.key);
  const timer = setTimeout(() => closeSnapshot(o.stamp), 10 * 60_000);
  timer.unref();
  open.set(o.stamp, { db, file, timer });
  return db;
}
export function closeSnapshot(stamp?: string) {
  for (const [s, v] of open) {
    if (stamp && s !== stamp) continue;
    clearTimeout(v.timer); v.db.close(); fs.rmSync(v.file, { force: true }); open.delete(s);
  }
}

export function snapshotList(backupDir: string) {
  return listSnapshots(backupDir).reverse().map((stamp) => {
    let hourly = false;
    try { hourly = !!JSON.parse(fs.readFileSync(path.join(backupDir, 'snapshots', stamp, 'manifest.json'), 'utf8')).hourly; } catch { /* listed anyway */ }
    return { stamp, at: new Date(stampTime(stamp)).toISOString(), hourly };
  });
}

// ---- Comparing ----
const cols = (db: Database.Database, table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
const ids = (db: Database.Database, sql: string, ...a: unknown[]) => (db.prepare(sql).all(...a) as { v: number }[]).map((r) => r.v).sort((x, y) => x - y);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const list = (names: string[]) => (names.length ? names.join(', ') : 'none');

/** Each setting as Admin settings and Reminders name it, and its unit. */
const SETTING: Record<string, [label: string, unit?: string]> = {
  renewalWindowDays: ['Early renewal keeps the date', 'days'], autoSync: ['Update binders when tags change'],
  pilotsCanSeeDocs: ['Pilots can see documents'], pilotsCurrencyOnly: ['Pilots see only what is current'], pilotsCanUpload: ['Pilots can send documents from their phone'],
  pilotsCanEditProfile: ['Pilots can edit their personal details'], idleMinutes: ['Sign out after idle', 'minutes'], absoluteHours: ['Longest session', 'hours'],
  maxFailedAttempts: ['Wrong passwords allowed from one place', 'tries'], minPasswordLength: ['Shortest password', 'characters'], twoStepStaff: ['Two-step sign-in for staff'],
  twoStepPilots: ['Two-step sign-in for pilots'], selfServiceReset: ['Let people reset their own password by email'], reminderHour: ['Reminders go out at', ':00'],
  backupHour: ['Nightly backup at', ':00'], backupKeepDays: ['Keep daily backups', 'days'], backupEveryHours: ['Extra backup during the day, every', 'hours'], backupKeepMonths: ['Keep one backup a month for', 'months'],
  staffPortalUrl: ['Staff portal address'], retentionNote: ['How long records are kept'], emailApproversQueue: ['Email approvers when something is waiting'], emailSendersResults: ['Email the sender when it is approved or sent back'],
};
function settingText(k: string, v: unknown): string {
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  const unit = SETTING[k]?.[1];
  if (typeof v === 'number' && unit) return unit.startsWith(':') ? `${v}${unit}` : `${v} ${unit}`;
  return v == null || v === '' ? 'Empty' : String(v);
}

export function compareWithSnapshot(live: DB, snap: Database.Database, stamp: string): Difference[] {
  const out: Difference[] = [];
  const liveTagIds = new Set(ids(live, 'SELECT id v FROM tags'));
  const liveItemIds = new Set(ids(live, 'SELECT id v FROM training_items'));
  const tagName = new Map([...(snap.prepare('SELECT id, name FROM tags').all() as any[]), ...(live.prepare('SELECT id, name FROM tags').all() as any[])].map((t) => [t.id, t.name]));
  const itemName = new Map([...(snap.prepare('SELECT id, name FROM training_items').all() as any[]), ...(live.prepare('SELECT id, name FROM training_items').all() as any[])].map((t) => [t.id, t.name]));
  const tagNames = (xs: number[]) => xs.map((x) => tagName.get(x) ?? `#${x}`).sort();
  const sppSnap = cols(snap, 'tags').has('single_pilot_pax');

  // Tags
  for (const t of snap.prepare('SELECT * FROM tags ORDER BY name').all() as any[]) {
    const comps = ids(snap, 'SELECT component_id v FROM tag_components WHERE tag_id = ?', t.id);
    const describe = (x: any, c: number[]) => [x.kind === 'combined' ? `combined: ${list(tagNames(c))}` : 'independent', x.category && `category ${x.category}`, x.fleet && `fleet ${x.fleet}`, x.single_pilot_pax ? 'single-pilot with passengers' : null].filter(Boolean).join('; ');
    const now = live.prepare('SELECT * FROM tags WHERE id = ?').get(t.id) as any;
    if (!now) {
      const pilots = (snap.prepare("SELECT COUNT(*) n FROM pilot_tags pt JOIN pilots p ON p.id = pt.pilot_id WHERE pt.tag_id = ? AND p.status = 'active'").get(t.id) as { n: number }).n;
      const items = ids(snap, 'SELECT item_id v FROM item_any_tags WHERE tag_id = ? UNION SELECT item_id v FROM item_all_tags WHERE tag_id = ?', t.id, t.id).length;
      const clash = live.prepare('SELECT 1 FROM tags WHERE name = ? COLLATE NOCASE').get(t.name);
      const missingParts = comps.filter((c) => !liveTagIds.has(c));
      out.push({
        kind: 'tag', id: t.id, label: `Tag "${t.name}"`, change: 'deleted',
        before: `${describe(t, comps)}. Held by ${pilots} active pilot${pilots === 1 ? '' : 's'}; used by ${items} training item${items === 1 ? '' : 's'}.`, now: 'Deleted',
        revert: clash || missingParts.length ? null : { method: 'POST', url: `/recover/${stamp}/tags/${t.id}` },
        note: clash ? `A tag named "${t.name}" exists again; rename it first.` : missingParts.length ? `Its parts ${list(tagNames(missingParts))} are deleted too; bring those back first.` : undefined,
      });
      continue;
    }
    const nowComps = ids(live, 'SELECT component_id v FROM tag_components WHERE tag_id = ?', t.id);
    const a = { name: t.name, kind: t.kind, category: t.category, color: t.color, fleet: t.fleet, spp: sppSnap ? !!t.single_pilot_pax : !!now.single_pilot_pax, comps };
    const b = { name: now.name, kind: now.kind, category: now.category, color: now.color, fleet: now.fleet, spp: !!now.single_pilot_pax, comps: nowComps };
    if (same(a, b)) continue;
    const usable = comps.every((c) => liveTagIds.has(c));
    out.push({
      kind: 'tag', id: t.id, label: `Tag "${now.name}"`, change: 'changed',
      before: `${t.name}: ${describe({ ...t, single_pilot_pax: a.spp }, comps)}${t.color !== now.color ? `; colour ${t.color ?? 'none'}` : ''}`, now: `${now.name}: ${describe(now, nowComps)}${t.color !== now.color ? `; colour ${now.color ?? 'none'}` : ''}`,
      revert: usable ? { method: 'PATCH', url: `/tags/${t.id}`, body: { name: t.name, kind: t.kind, category: t.category, color: t.color, fleet: t.fleet, components: comps, singlePilotPax: a.spp } } : null,
      note: usable ? undefined : 'A tag it combined has been deleted; bring that back first.',
    });
  }

  // Training items (they can be turned off but not deleted)
  for (const i of snap.prepare('SELECT * FROM training_items ORDER BY name').all() as any[]) {
    const now = live.prepare('SELECT * FROM training_items WHERE id = ?').get(i.id) as any;
    if (!now) continue;
    const links = (db: Database.Database) => ({
      anyTags: ids(db, 'SELECT tag_id v FROM item_any_tags WHERE item_id = ?', i.id), allTags: ids(db, 'SELECT tag_id v FROM item_all_tags WHERE item_id = ?', i.id),
      alternates: ids(db, 'SELECT alt_item_id v FROM item_alternates WHERE item_id = ?', i.id),
    });
    const fields = (x: any) => ({ name: x.name, sectionId: x.section_id, rule: x.rule, months: x.months, strict: !!x.strict, essential: !!x.essential, personal: !!x.personal, manualRef: x.manual_ref, notes: x.notes, active: !!x.active });
    const A = { ...fields(i), ...links(snap) }, B = { ...fields(now), ...links(live) };
    if (same(A, B)) continue;
    const words = (x: typeof A) => [`${x.rule}${x.months ? ` ${x.months} months` : ''}${x.strict ? ', strict' : ''}`, x.essential ? 'essential' : 'not essential', x.active ? null : 'turned off',
      `any of: ${list(tagNames(x.anyTags))}`, x.allTags.length ? `all of: ${list(tagNames(x.allTags))}` : null, x.alternates.length ? `alternates: ${list(x.alternates.map((y) => itemName.get(y) ?? `#${y}`))}` : null].filter(Boolean).join('; ');
    const gone = [...A.anyTags, ...A.allTags].filter((x) => !liveTagIds.has(x));
    const body = { ...A, anyTags: A.anyTags.filter((x) => liveTagIds.has(x)), allTags: A.allTags.filter((x) => liveTagIds.has(x)), alternates: A.alternates.filter((x) => liveItemIds.has(x)), months: A.months ?? null, manualRef: A.manualRef ?? null, notes: A.notes ?? null };
    out.push({
      kind: 'training', id: i.id, label: `Training item "${now.name}"`, change: 'changed', before: `${i.name}: ${words(A)}`, now: `${now.name}: ${words(B)}`,
      revert: { method: 'PUT', url: `/training/${i.id}`, body },
      note: gone.length ? `It also used ${list(tagNames(gone))}, now deleted: bring ${gone.length > 1 ? 'those' : 'that'} back first to include ${gone.length > 1 ? 'them' : 'it'}.` : undefined,
    });
  }

  // Pilots' tags (active pilots only: an offboarded binder is frozen)
  for (const p of live.prepare("SELECT id, name FROM pilots WHERE status = 'active' ORDER BY name").all() as { id: number; name: string }[]) {
    if (!snap.prepare('SELECT 1 FROM pilots WHERE id = ?').get(p.id)) continue;
    const A = ids(snap, 'SELECT tag_id v FROM pilot_tags WHERE pilot_id = ?', p.id), B = ids(live, 'SELECT tag_id v FROM pilot_tags WHERE pilot_id = ?', p.id);
    if (same(A, B)) continue;
    const gone = A.filter((x) => !liveTagIds.has(x));
    out.push({
      kind: 'pilotTags', id: p.id, label: `${p.name}'s tags`, change: 'changed', before: list(tagNames(A)), now: list(tagNames(B)),
      revert: { method: 'PUT', url: `/pilots/${p.id}/tags`, body: { tagIds: A.filter((x) => liveTagIds.has(x)) } },
      note: gone.length ? `${list(tagNames(gone))} ${gone.length > 1 ? 'are' : 'is'} deleted: bring ${gone.length > 1 ? 'those' : 'it'} back first to include ${gone.length > 1 ? 'them' : 'it'}.` : undefined,
    });
  }

  // Reminder rules ("delete" turns one off)
  for (const r of snap.prepare('SELECT * FROM reminder_rules ORDER BY name').all() as any[]) {
    const now = live.prepare('SELECT * FROM reminder_rules WHERE id = ?').get(r.id) as any;
    if (!now) continue;
    const f = (x: any) => ({ name: x.name, scopeType: x.scope_type, scopeValue: x.scope_value, daysBefore: JSON.parse(x.days_before), overdueEveryDays: x.overdue_every_days, recipients: JSON.parse(x.recipients), channels: JSON.parse(x.channels), message: x.message, active: !!x.active });
    const A = f(r), B = f(now);
    if (same(A, B)) continue;
    const words = (x: typeof A) => `${x.active ? '' : 'off; '}${x.daysBefore.join(', ')} days before; to ${x.recipients.join(', ')} by ${x.channels.join(', ')}`;
    out.push({ kind: 'reminder', id: r.id, label: `Reminder "${now.name}"`, change: now.active || !r.active ? 'changed' : 'deleted', before: words(A), now: words(B), revert: { method: 'PUT', url: `/reminders/${r.id}`, body: A } });
  }

  // Settings
  const get = (db: Database.Database) => { const r = db.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value: string } | undefined; return SettingsSchema.parse(r ? JSON.parse(r.value) : {}); };
  const A = get(snap) as Record<string, unknown>, B = get(live) as Record<string, unknown>;
  for (const k of Object.keys(A)) {
    if (same(A[k], B[k])) continue;
    out.push({ kind: 'setting', id: k, label: SETTING[k]?.[0] ?? k, change: 'changed', before: settingText(k, A[k]), now: settingText(k, B[k]), revert: { method: 'PATCH', url: '/settings', body: { [k]: A[k] } } });
  }
  return out;
}

/** Puts a deleted tag back as it was: same id, its parts, the active pilots who held it, the training items it drove. */
export function restoreDeletedTag(live: DB, snap: Database.Database, id: number) {
  const t = snap.prepare('SELECT * FROM tags WHERE id = ?').get(id) as any;
  if (!t) throw Object.assign(new Error('That tag is not in this backup.'), { statusCode: 404 });
  if (live.prepare('SELECT 1 FROM tags WHERE id = ?').get(id)) throw Object.assign(new Error('That tag exists; it was not deleted.'), { statusCode: 409 });
  if (live.prepare('SELECT 1 FROM tags WHERE name = ? COLLATE NOCASE').get(t.name)) throw Object.assign(new Error(`A tag named "${t.name}" exists again; rename it first.`), { statusCode: 409 });
  const comps = ids(snap, 'SELECT component_id v FROM tag_components WHERE tag_id = ?', id);
  if (comps.some((c) => !live.prepare('SELECT 1 FROM tags WHERE id = ?').get(c))) throw Object.assign(new Error('A tag it combines is deleted too; bring that back first.'), { statusCode: 409 });
  const pilots = ids(snap, 'SELECT pilot_id v FROM pilot_tags WHERE tag_id = ?', id).filter((p) => live.prepare("SELECT 1 FROM pilots WHERE id = ? AND status = 'active'").get(p));
  const anyItems = ids(snap, 'SELECT item_id v FROM item_any_tags WHERE tag_id = ?', id).filter((i) => live.prepare('SELECT 1 FROM training_items WHERE id = ?').get(i));
  const allItems = ids(snap, 'SELECT item_id v FROM item_all_tags WHERE tag_id = ?', id).filter((i) => live.prepare('SELECT 1 FROM training_items WHERE id = ?').get(i));
  live.prepare('INSERT INTO tags (id, name, kind, category, color, fleet, single_pilot_pax) VALUES (?,?,?,?,?,?,?)').run(id, t.name, t.kind, t.category, t.color, t.fleet, t.single_pilot_pax ? 1 : 0);
  for (const c of comps) live.prepare('INSERT INTO tag_components (tag_id, component_id) VALUES (?, ?)').run(id, c);
  for (const p of pilots) live.prepare('INSERT OR IGNORE INTO pilot_tags (pilot_id, tag_id) VALUES (?, ?)').run(p, id);
  for (const i of anyItems) live.prepare('INSERT OR IGNORE INTO item_any_tags (item_id, tag_id) VALUES (?, ?)').run(i, id);
  for (const i of allItems) live.prepare('INSERT OR IGNORE INTO item_all_tags (item_id, tag_id) VALUES (?, ?)').run(i, id);
  return { name: t.name as string, pilots, items: anyItems.length + allItems.length, components: comps.length };
}
