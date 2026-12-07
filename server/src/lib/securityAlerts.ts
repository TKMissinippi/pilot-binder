// Security alerts: every 15 minutes the scheduler reads the audit-log entries written since the last check and
// tells the admins (in the app and by email) about anything that looks like an attack or a mistake:
//   - an account locked after wrong passwords or codes
//   - a burst of failed sign-ins (one account, or across the whole app)
//   - one person opening an unusual number of documents or exporting many audit packs (data being copied out)
//   - someone given admin rights, or security settings changed, or the emergency admin sign-in used
//   - a file blocked by the virus scan, or the virus scanner not working
//   - the audit log's tamper check failing
// Thresholds are deliberately low for an airline of ~50 pilots; tune them in THRESHOLDS if they are noisy.
import type { DB } from '../db/db.js';
import { today as companyToday } from '../rules/dates.js';
import { auditIntegrity, type BackupPlaces } from './auditCheck.js';

export const THRESHOLDS = {
  failedPerAccount: 5,     // failed sign-ins for one account within one check
  failedTotal: 20,         // failed sign-ins across all accounts within one check
  resetsPerAddress: 10,    // "Forgot password?" requests from one address within one check
  docViewsPerPerson: 40,   // documents opened by one person within one check (a binder leafed through counts as one)
  auditPacksPerPerson: 5,  // audit packs exported by one person within one check
};

const SECURITY_SETTINGS = ['idleMinutes', 'absoluteHours', 'maxFailedAttempts', 'minPasswordLength', 'twoStepStaff', 'twoStepPilots', 'pilotsCanSeeDocs', 'pilotsCurrencyOnly', 'selfServiceReset'];

interface Row { id: number; at: string; actor_label: string; action: string; entity: string | null; entity_id: string | null; detail: string | null; ip: string | null }

const KEY = 'job.security_alerts_last_id';

/** Finds what needs an admin's attention since the last check. Returns plain-language lines (empty if none). */
export function collectSecurityAlerts(db: DB, places?: BackupPlaces): { alerts: string[]; checkedTo: number } {
  const lastRow = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY) as { value: string } | undefined;
  const maxId = (db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM audit_log').get() as { m: number }).m;
  const save = (id: number) => db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(KEY, String(id));
  const alerts: string[] = [];

  const chain = auditIntegrity(db, places);
  const today = companyToday(); // the company's day, like every other date in the app
  const chainKey = 'job.security_chain_alerted';
  const chainAlerted = (db.prepare('SELECT value FROM settings WHERE key = ?').get(chainKey) as { value: string } | undefined)?.value;
  if (!chain.ok && chainAlerted !== today) db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(chainKey, today);
  if (!chain.ok && chainAlerted !== today) alerts.push(`The audit log's tamper check FAILED at entry ${chain.brokenAt}${chain.reason ? ` (${chain.reason})` : ''}. Someone may have edited the database directly. Follow the incident response plan (docs/INCIDENT-RESPONSE.md) now.`);

  // First run: start from now, do not alert on history.
  if (!lastRow) { save(maxId); return { alerts, checkedTo: maxId }; }
  const since = Number(lastRow.value);
  const rows = db.prepare('SELECT id, at, actor_label, action, entity, entity_id, detail, ip FROM audit_log WHERE id > ? ORDER BY id').all(since) as Row[];
  const detail = (r: Row) => { try { return r.detail ? JSON.parse(r.detail) : {}; } catch { return {}; } };
  const count = (pred: (r: Row) => boolean, key: (r: Row) => string) => {
    const m = new Map<string, { n: number; ips: Set<string> }>();
    for (const r of rows) if (pred(r)) { const k = key(r); const e = m.get(k) ?? { n: 0, ips: new Set() }; e.n++; if (r.ip) e.ips.add(r.ip); m.set(k, e); }
    return m;
  };
  const ips = (s: Set<string>) => (s.size ? ` from ${[...s].slice(0, 5).join(', ')}${s.size > 5 ? ` and ${s.size - 5} more` : ''}` : '');

  for (const r of rows) {
    const d = detail(r);
    if (r.action === 'auth.locked') alerts.push(`Account locked after too many wrong passwords or codes: ${r.actor_label}${r.ip ? ` (last try from ${r.ip})` : ''}. If that person did not do it, someone may be guessing their password. It opens again by itself after 15 minutes; check with them, and unlock it sooner in Users if it was them.`);
    if (r.action === 'security.malware_blocked') alerts.push(`The virus scan blocked a file uploaded by ${r.actor_label} (${d.filename ?? 'file'}${d.threat ? `, ${d.threat}` : ''}). Check that person's phone or computer.`);
    if (r.action === 'security.scan_failed') alerts.push(`The virus scanner could not run, so an upload by ${r.actor_label} was refused: ${d.error ?? ''}. Ask IT to check Microsoft Defender on the server.`);
    if ((r.action === 'user.updated' && d.role === 'admin') || (r.action === 'user.invited' && d.role === 'admin')) alerts.push(`${r.actor_label} gave admin rights to user #${r.entity_id}. If you did not expect this, check Users now.`);
    if (r.action === 'access.levels_changed' && Array.isArray(d.changes)) alerts.push(`${r.actor_label} changed what ${d.roleLabel ?? d.role} can do: ${d.changes.map((c: any) => `${c.label} from "${c.from}" to "${c.to}"`).join('; ')}. If you did not expect this, check Access levels now.`);
    if (r.action === 'settings.updated') {
      const changed = Object.keys(d).filter((k) => SECURITY_SETTINGS.includes(k));
      if (changed.length) alerts.push(`${r.actor_label} changed security settings: ${changed.map((k) => `${k} ${JSON.stringify(d[k]?.from)} -> ${JSON.stringify(d[k]?.to)}`).join(', ')}.`);
    }
    if (r.action === 'auth.password_ok' && d.breakGlass) alerts.push(`The emergency administrator sign-in (password instead of Microsoft) was used by ${r.actor_label}${r.ip ? ` from ${r.ip}` : ''}. It is only for when Microsoft sign-in is down: check with them.`);
    if (r.action === 'user.two_step_reset') alerts.push(`${r.actor_label} reset the authenticator of user #${r.entity_id}. Make sure that person asked for it.`);
  }

  const failed = (r: Row) => r.action === 'auth.signin_failed' || r.action === 'auth.code_failed';
  let total = 0;
  for (const [who, e] of count(failed, (r) => r.actor_label.toLowerCase())) {
    total += e.n;
    if (e.n >= THRESHOLDS.failedPerAccount) alerts.push(`${e.n} failed sign-ins for ${who}${ips(e.ips)} in the last check period.`);
  }
  const resets = (r: Row) => r.action === 'auth.reset_requested' || r.action === 'auth.reset_suppressed';
  for (const [ip, e] of count((r) => resets(r) && !!r.ip, (r) => r.ip!)) {
    if (e.n >= THRESHOLDS.resetsPerAddress) alerts.push(`${e.n} "Forgot password?" requests from ${ip} in the last check period. Someone may be probing for accounts or flooding mailboxes.`);
  }
  const capped = rows.filter((r) => r.action === 'auth.reset_suppressed' && detail(r).why === 'cap').length;
  if (capped) alerts.push(`"Forgot password?" reached its daily limit of reset emails, so ${capped} request${capped === 1 ? ' was' : 's were'} not sent. Someone may be using it to flood mailboxes; check the audit log for auth.reset entries.`);
  if (total >= THRESHOLDS.failedTotal) alerts.push(`${total} failed sign-ins across the app in the last check period. Someone may be trying passwords against many accounts.`);
  // Documents opened one by one each count; a binder leafed through in the flip-through view counts once, however
  // many of its documents were shown (the server marks those views via=book only after a binder.flipped entry).
  const opened = new Map<string, { units: Set<string>; docs: number; binders: Set<string>; ips: Set<string> }>();
  for (const r of rows) {
    if (r.action !== 'document.viewed' && r.action !== 'binder.flipped') continue;
    const d = detail(r);
    const e = opened.get(r.actor_label) ?? { units: new Set(), docs: 0, binders: new Set(), ips: new Set() };
    if (r.action === 'binder.flipped' || d.via === 'book') {
      const pilot = r.action === 'binder.flipped' ? String(r.entity_id) : String(d.pilotId);
      e.units.add(`binder:${pilot}`); e.binders.add(pilot);
    } else { e.units.add(`doc:${r.id}`); e.docs++; }
    if (r.ip) e.ips.add(r.ip);
    opened.set(r.actor_label, e);
  }
  for (const [who, e] of opened) {
    if (e.units.size < THRESHOLDS.docViewsPerPerson) continue;
    const what = [e.docs ? `${e.docs} documents` : '', e.binders.size ? `${e.binders.size} binders in the flip-through view` : ''].filter(Boolean).join(' and ');
    alerts.push(`${who} opened ${what} in the last check period${ips(e.ips)}. If that is not expected, sign them out everywhere (Users) and check with them.`);
  }
  for (const [who, e] of count((r) => r.action === 'auditpack.exported', (r) => r.actor_label)) {
    if (e.n >= THRESHOLDS.auditPacksPerPerson) alerts.push(`${who} exported ${e.n} audit packs in the last check period. Each holds a pilot's full records.`);
  }

  save(rows.length ? rows[rows.length - 1].id : maxId);
  return { alerts, checkedTo: rows.length ? rows[rows.length - 1].id : maxId };
}
