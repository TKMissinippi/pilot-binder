// Access levels: what each kind of access can do, where that is a choice. An admin sets them on the Access
// levels page; security/permissions.ts reads them on every check. A rule that protects personal documents, or
// keeps an admin from being locked out, is fixed: it has one value for that role and a reason, and no setting
// changes it. Only the choices that differ from the defaults are stored (settings key 'access.levels').
import type { DB } from '../db/db.js';
import type { Role } from './permissions.js';

export const LEVEL_ROLES: Role[] = ['admin', 'pilot', 'auditor', 'chief_pilot', 'training_captain'];
/** Roles with nothing to choose are "built in"; the page lists them apart. */
export const AREAS = ['Approving', 'Binders and documents', 'Running the binder'] as const;

interface Option { value: string; label: string; says: string }
interface RoleRule { def: string; choices?: string[]; why?: string }
export interface Rule { key: string; area: (typeof AREAS)[number]; label: string; options: Option[]; roles: Record<Role, RoleRule> }

const ADMIN_WHY = 'Fixed. An admin can always do this, so the binder can always be run.';
const PERSONAL_WHY = 'Fixed to protect personal documents.';
const fixed = (def: string, why = 'Fixed for this access.'): RoleRule => ({ def, why });

export const RULES: Rule[] = [
  { key: 'approveOthers', area: 'Approving', label: 'Records other people entered',
    options: [
      { value: 'none', label: 'Cannot approve', says: 'Cannot approve records.' },
      { value: 'fleet', label: 'Pilots on their aircraft', says: 'Can approve records someone else entered, for pilots and items on their aircraft. Never medicals or other personal items.' },
      { value: 'all', label: "Everyone's", says: 'Can approve records entered by someone else, for any pilot.' }],
    roles: { admin: fixed('all', ADMIN_WHY), chief_pilot: { def: 'all', choices: ['none', 'all'] }, training_captain: { def: 'fleet', choices: ['none', 'fleet'] }, pilot: fixed('none', 'Fixed. Pilots send records in; someone else approves them.'), auditor: fixed('none', 'Fixed. An auditor only reads.') } },
  { key: 'approveOwn', area: 'Approving', label: 'Records they entered themselves',
    options: [
      { value: 'no', label: 'Needs someone else', says: 'A record they entered waits for another person to approve it.' },
      { value: 'yes', label: 'Can approve', says: 'Can approve a record they entered. The audit pack marks it "entered and approved by the same person".' }],
    roles: { admin: { def: 'yes', choices: ['no', 'yes'] }, chief_pilot: { def: 'no', choices: ['no', 'yes'] }, training_captain: fixed('no', "Fixed. A training captain's entries always need a second person."), pilot: fixed('no', "Fixed. A pilot's entries always need a second person."), auditor: fixed('no', 'Fixed. An auditor only reads.') } },
  { key: 'approveSelf', area: 'Approving', label: 'Records about themselves',
    options: [
      { value: 'never', label: 'Needs someone else', says: 'Their own medical, check ride or other record always needs someone else.' },
      { value: 'yes', label: 'Can approve', says: 'Can approve a record about themselves, such as a document they sent in from their own binder. The audit log and audit pack mark it "approved by the pilot it is about".' }],
    roles: { admin: { def: 'yes', choices: ['never', 'yes'] }, chief_pilot: fixed('never', 'Fixed. Their own medical or check ride always needs someone else.'), training_captain: fixed('never', 'Fixed. Their own medical or check ride always needs someone else.'), pilot: fixed('never', 'Fixed. Their own records always need someone else.'), auditor: fixed('never', 'Fixed. An auditor only reads.') } },
  { key: 'checkForms', area: 'Approving', label: 'Check forms',
    options: [
      { value: 'no', label: 'No', says: 'Cannot fill or sign check forms.' },
      { value: 'own', label: 'Their own step', says: 'Signs the candidate step of a form about them, in the pilot app.' },
      { value: 'sign', label: 'Fill and sign', says: 'Can fill and sign the check-form steps given to them, for the pilots they see.' }],
    roles: { admin: fixed('sign', ADMIN_WHY), chief_pilot: { def: 'sign', choices: ['no', 'sign'] }, training_captain: { def: 'sign', choices: ['no', 'sign'] }, pilot: fixed('own'), auditor: fixed('no', 'Fixed. An auditor only reads.') } },
  { key: 'profileApprove', area: 'Approving', label: 'Date of birth changes',
    options: [
      { value: 'no', label: 'Cannot approve', says: "Cannot approve a pilot's change to their date of birth." },
      { value: 'yes', label: 'Can approve', says: "Can approve a pilot's change to their date of birth." }],
    roles: { admin: fixed('yes', ADMIN_WHY), chief_pilot: { def: 'yes', choices: ['no', 'yes'] }, training_captain: fixed('no', PERSONAL_WHY), pilot: fixed('no'), auditor: fixed('no', 'Fixed. An auditor only reads.') } },

  { key: 'whichPilots', area: 'Binders and documents', label: 'Which pilots',
    options: [
      { value: 'own', label: 'Only themselves', says: 'Sees their own binder only.' },
      { value: 'fleet', label: 'Pilots on their aircraft', says: 'Sees pilots who fly an aircraft they are a training captain on.' },
      { value: 'all', label: 'Everyone', says: "Sees every pilot's binder." }],
    roles: { admin: fixed('all', ADMIN_WHY), chief_pilot: fixed('all', 'Fixed. A chief pilot sees every pilot.'), training_captain: fixed('fleet', 'Fixed. Set by the aircraft on each training captain (Users and access).'), pilot: fixed('own', PERSONAL_WHY), auditor: fixed('all', 'Fixed. An auditor reads every binder, until their end date.') } },
  { key: 'personalDocs', area: 'Binders and documents', label: 'Personal documents',
    options: [
      { value: 'no', label: 'Never', says: "Never opens anyone else's medical, passport or other personal document." },
      { value: 'own', label: 'Their own', says: 'Opens their own personal documents only.' },
      { value: 'yes', label: 'Can open', says: 'Can open personal documents for the pilots they see.' }],
    roles: { admin: fixed('yes', ADMIN_WHY), chief_pilot: fixed('yes', 'Fixed. A chief pilot is responsible for medicals and licences.'), training_captain: fixed('no', PERSONAL_WHY), pilot: fixed('own', PERSONAL_WHY), auditor: fixed('yes', 'Fixed. An auditor reads every binder, until their end date.') } },
  { key: 'enterRecords', area: 'Binders and documents', label: 'Enter records',
    options: [
      { value: 'no', label: 'No', says: 'Cannot enter records or file documents for pilots.' },
      { value: 'own', label: 'Their own documents', says: 'Sends in their own documents, which someone else approves.' },
      { value: 'fleet', label: 'Pilots on their aircraft', says: 'Can enter training and checks for pilots on their aircraft. Never medicals or other personal items.' },
      { value: 'all', label: 'Everyone', says: 'Can enter records and file documents for any pilot.' }],
    roles: { admin: fixed('all', ADMIN_WHY), chief_pilot: { def: 'all', choices: ['no', 'all'] }, training_captain: { def: 'fleet', choices: ['no', 'fleet'] }, pilot: fixed('own'), auditor: fixed('no', 'Fixed. An auditor only reads.') } },
  { key: 'naOverride', area: 'Binders and documents', label: 'Not applicable and expiry overrides',
    options: [
      { value: 'no', label: 'No', says: 'Cannot mark an item not applicable or override an expiry date.' },
      { value: 'yes', label: 'Yes, with a reason', says: 'Can mark an item not applicable for a pilot, or set a different expiry date, giving a reason each time.' }],
    roles: { admin: fixed('yes', ADMIN_WHY), chief_pilot: { def: 'no', choices: ['no', 'yes'] }, training_captain: fixed('no'), pilot: fixed('no'), auditor: fixed('no', 'Fixed. An auditor only reads.') } },
  { key: 'auditPacks', area: 'Binders and documents', label: 'Audit packs',
    options: [
      { value: 'no', label: 'No', says: 'Cannot export audit packs.' },
      { value: 'yes', label: 'Can export', says: "Can export a pilot's audit pack." }],
    roles: { admin: fixed('yes', ADMIN_WHY), chief_pilot: { def: 'yes', choices: ['no', 'yes'] }, training_captain: fixed('no', PERSONAL_WHY), pilot: fixed('no'), auditor: fixed('yes', 'Fixed. Audit packs are what an auditor is here for.') } },
  { key: 'profileView', area: 'Binders and documents', label: 'Personal profile details',
    options: [
      { value: 'no', label: 'No', says: "Does not see pilots' personal profile details." },
      { value: 'own', label: 'Their own, in full', says: 'Sees and changes their own details.' },
      { value: 'masked', label: 'View, numbers hidden', says: 'Sees profiles with licence and passport numbers partly hidden.' },
      { value: 'full', label: 'View and change', says: 'Sees profiles in full and can change them.' }],
    roles: { admin: fixed('full', ADMIN_WHY), chief_pilot: { def: 'masked', choices: ['no', 'masked'] }, training_captain: fixed('no', PERSONAL_WHY), pilot: fixed('own', PERSONAL_WHY), auditor: fixed('no', PERSONAL_WHY) } },

  { key: 'onboard', area: 'Running the binder', label: 'Add and remove pilots',
    options: [
      { value: 'no', label: 'No', says: 'Cannot add, offboard or reinstate pilots.' },
      { value: 'yes', label: 'Yes', says: 'Can onboard new pilots, and offboard or reinstate them.' }],
    roles: { admin: fixed('yes', ADMIN_WHY), chief_pilot: { def: 'no', choices: ['no', 'yes'] }, training_captain: fixed('no'), pilot: fixed('no'), auditor: fixed('no', 'Fixed. An auditor only reads.') } },
  { key: 'calendar', area: 'Running the binder', label: 'Book training on the calendar',
    options: [
      { value: 'none', label: 'See only', says: 'Sees the training calendar but cannot book or change training.' },
      { value: 'fleet', label: 'Pilots on their aircraft', says: 'Can book and change training for pilots on their aircraft. Never medicals or other personal items.' },
      { value: 'all', label: 'Anyone', says: 'Can book and change training for any pilot.' }],
    roles: { admin: fixed('all', ADMIN_WHY), chief_pilot: { def: 'all', choices: ['none', 'all'] }, training_captain: { def: 'fleet', choices: ['none', 'fleet'] }, pilot: fixed('none', 'Fixed. Pilots see the training they are booked on in the PTR app.'), auditor: fixed('none', 'Fixed. An auditor only reads.') } },
  { key: 'rotations', area: 'Running the binder', label: "Crew schedule",
    options: [
      { value: 'no', label: 'No', says: 'Has no Crew schedule page. As a pilot, still sees the published schedule in the PTR app.' },
      { value: 'yes', label: 'Yes', says: "Can open Rotations: build and publish the pilots' schedule, and see the flights booked for it." }],
    roles: { admin: fixed('yes', ADMIN_WHY), chief_pilot: { def: 'yes', choices: ['no', 'yes'] }, training_captain: fixed('no', 'Fixed. Pilots see the published schedule in the PTR app.'), pilot: fixed('no', 'Fixed. Pilots see the published schedule in the PTR app.'), auditor: fixed('no', 'Fixed. An auditor only reads.') } },
  { key: 'manage', area: 'Running the binder', label: 'Training setup',
    options: [
      { value: 'no', label: 'Admin only', says: 'Cannot change tags, training rules or reminders.' },
      { value: 'yes', label: 'Yes', says: 'Can change tags, training rules and reminders.' }],
    roles: { admin: fixed('yes', ADMIN_WHY), chief_pilot: fixed('no', 'Fixed. These decide what every pilot needs, so only an admin changes them.'), training_captain: fixed('no', 'Fixed. These decide what every pilot needs, so only an admin changes them.'), pilot: fixed('no'), auditor: fixed('no', 'Fixed. An auditor only reads.') } },
  { key: 'users', area: 'Running the binder', label: 'Users and settings',
    options: [
      { value: 'no', label: 'Admin only', says: 'Cannot change who has access or how the binder is set up.' },
      { value: 'yes', label: 'Yes', says: 'Can change who has access, these access levels, and the settings.' }],
    roles: { admin: fixed('yes', ADMIN_WHY), chief_pilot: fixed('no', 'Fixed. Only an admin changes who has access.'), training_captain: fixed('no', 'Fixed. Only an admin changes who has access.'), pilot: fixed('no', 'Fixed. Only an admin changes who has access.'), auditor: fixed('no', 'Fixed. An auditor only reads.') } },
];

const BY_KEY = new Map(RULES.map((r) => [r.key, r]));
export type Stored = Partial<Record<Role, Record<string, string>>>;
const KEY = 'access.levels';
const choicesOf = (rule: Rule, role: Role) => rule.roles[role].choices ?? [];

/** Only what is a real choice for that role and differs from nothing we don't know: anything else is dropped,
 *  so a hand-edited or restored setting can never unlock a fixed rule. */
function clean(raw: unknown): Stored {
  const out: Stored = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const role of LEVEL_ROLES) {
    const got = (raw as Record<string, unknown>)[role];
    if (!got || typeof got !== 'object') continue;
    for (const [k, v] of Object.entries(got as Record<string, unknown>)) {
      const rule = BY_KEY.get(k);
      if (rule && typeof v === 'string' && choicesOf(rule, role).includes(v)) (out[role] ??= {})[k] = v;
    }
  }
  return out;
}

export function storedLevels(db: DB): Stored {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY) as { value: string } | undefined;
  try { return clean(row ? JSON.parse(row.value) : {}); } catch { return {}; }
}

/** A reader for permission checks: the level a role has for a rule, kept in step with the saved setting. */
export function levelReader(db: DB): (role: Role, key: string) => string {
  const q = db.prepare('SELECT value FROM settings WHERE key = ?');
  let seen: string | null | undefined; let stored: Stored = {};
  return (role, key) => {
    const raw = (q.get(KEY) as { value: string } | undefined)?.value ?? null;
    if (raw !== seen) { seen = raw; try { stored = clean(raw ? JSON.parse(raw) : {}); } catch { stored = {}; } }
    return stored[role]?.[key] ?? BY_KEY.get(key)!.roles[role].def;
  };
}

/** The same, read once: for the checks of one request (security/permissions.ts, gather). */
export function levelsNow(db: DB): (role: Role, key: string) => string {
  const stored = storedLevels(db);
  return (role, key) => stored[role]?.[key] ?? BY_KEY.get(key)!.roles[role].def;
}

/** Sets the choices for one role. Returns what changed, or throws with the reason in words. */
export function setLevels(db: DB, role: Role, values: Record<string, string>): { key: string; label: string; from: string; to: string }[] {
  const stored = storedLevels(db);
  const changes: { key: string; label: string; from: string; to: string }[] = [];
  const mine = { ...(stored[role] ?? {}) };
  const labelOf = (rule: Rule, v: string) => rule.options.find((o) => o.value === v)?.label ?? v;
  for (const [k, v] of Object.entries(values)) {
    const rule = BY_KEY.get(k);
    if (!rule) throw new Error(`There is no access rule called ${k}.`);
    const now = mine[k] ?? rule.roles[role].def;
    if (v === now) continue;
    if (!choicesOf(rule, role).includes(v)) throw new Error(`"${rule.label}" cannot be changed for this access. ${rule.roles[role].why ?? ''}`.trim());
    changes.push({ key: k, label: rule.label, from: labelOf(rule, now), to: labelOf(rule, v) });
    if (v === rule.roles[role].def) delete mine[k]; else mine[k] = v;
  }
  if (changes.length) {
    const next = { ...stored, [role]: mine };
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KEY, JSON.stringify(next));
  }
  return changes;
}

/** Everything the Access levels page shows. */
export function describeLevels(db: DB) {
  const stored = storedLevels(db);
  return RULES.map((rule) => ({
    key: rule.key, area: rule.area, label: rule.label, options: rule.options,
    byRole: Object.fromEntries(LEVEL_ROLES.map((role) => {
      const r = rule.roles[role];
      return [role, { value: stored[role]?.[rule.key] ?? r.def, def: r.def, choices: r.choices ?? [], why: r.choices ? null : (r.why ?? 'Fixed for this access.') }];
    })),
  }));
}

/** What one person can do, rule by rule: for each rule the most permissive level any of their roles gives
 *  (options are listed from least to most), and which role gives it. `roles` is every role they hold, with
 *  'pilot' when they have a binder. Auditor access is never combined, so it never mixes with another role. */
export function personLevels(level: (role: Role, key: string) => string, roles: Role[]) {
  return RULES.map((rule) => {
    let best: { value: string; role: Role; at: number } | null = null;
    for (const role of roles) {
      if (!LEVEL_ROLES.includes(role)) continue;
      const value = level(role, rule.key);
      const at = rule.options.findIndex((o) => o.value === value);
      if (!best || at > best.at) best = { value, role, at };
    }
    const opt = best ? rule.options[best.at] : null;
    return { key: rule.key, value: best?.value ?? null, label: opt?.label ?? 'No', says: opt?.says ?? '', from: best?.role ?? null };
  });
}
