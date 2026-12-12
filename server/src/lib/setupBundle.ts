// The training setup bundle: everything an admin has configured about training, as one file that another install can
// take in. Licences, certificates and training (with their tags, kinds and validity rules), the tags themselves, the
// binder layout, form templates (with their blank PDFs), reminder rules, the access levels and the training settings.
// Never people: no users, pilots, records, documents, submissions or audit entries. Never secrets or security settings.
//
// Made on the beta (Admin tools > Training setup > Export), shipped with the release as deploy/training-setup.json, and
// taken in on the first start of a fresh install (index.ts), or later by an admin (Admin tools > Training setup > Import).
// Everything is matched by name, so taking the same file in twice changes nothing the second time. Nothing is ever
// deleted: on a fresh install (no pilots yet) a reminder or form the bundle does not have is switched off or retired;
// on an install in use nothing is switched off.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { getSettings, updateSettings } from './settings.js';
import { storedLevels, setLevels } from '../security/levels.js';
import type { Role } from '../security/permissions.js';
import { setItemRule, linkRules } from './validityRules.js';
import { fillKinds } from './itemKinds.js';
import { putFormFile, getFormFile } from './forms.js';
import { syncAllPilots } from './assignment.js';
import { audit } from '../security/audit.js';

export const BUNDLE_FORMAT = 'pilot-binder-training-setup';

/** The settings that are about training. Sign-in, password, session and backup settings stay as each install has them. */
const TRAINING_SETTINGS = ['renewalWindowDays', 'autoSync', 'reminderHour', 'pilotsCanUpload', 'pilotsCanEditProfile'] as const;

const RULE = z.enum(['recurrent', 'medical', 'document', 'initial', 'evidence', 'confirm']);
const nul = <T extends z.ZodTypeAny>(t: T) => t.nullable().optional().transform((v) => v ?? null);

export const BundleSchema = z.object({
  format: z.literal(BUNDLE_FORMAT),
  version: z.literal(1),
  exportedAt: z.string(),
  source: z.string().optional(),
  settings: z.record(z.string(), z.unknown()).default({}),
  accessLevels: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  sections: z.array(z.object({ num: z.string().min(1).max(10), name: z.string().min(1).max(160), sort: nul(z.number().int()) })).default([]),
  itemKinds: z.array(z.object({
    key: nul(z.string()), name: z.string().min(1).max(120), sort: z.number().int().default(100),
    personal: nul(z.boolean()), suppliedBy: nul(z.enum(['pilot', 'office'])), rule: nul(RULE), months: nul(z.number().int()),
  })).default([]),
  validityRules: z.array(z.object({
    name: z.string().min(1).max(160), fixed: nul(z.enum(['medical', 'document', 'initial', 'evidence', 'confirm'])),
    countsFrom: z.enum(['completion', 'issue']).default('completion'), n: nul(z.number().int().positive()),
    unit: nul(z.enum(['months', 'years', 'days'])), ends: nul(z.enum(['end_of_month', 'same_day'])),
    windowDays: nul(z.number().int().min(0)), lapseMonths: z.number().int().min(0).default(24),
  })).default([]),
  tags: z.array(z.object({
    name: z.string().min(1).max(80), kind: z.enum(['independent', 'combined']).default('independent'),
    category: nul(z.string()), color: nul(z.string()), fleet: nul(z.string()), singlePilotPax: z.boolean().default(false),
    components: z.array(z.string()).default([]),
  })).default([]),
  items: z.array(z.object({
    name: z.string().min(1).max(160), section: z.string(), rule: RULE, months: nul(z.number().int()), strict: z.boolean().default(false),
    essential: z.boolean().default(true), personal: z.boolean().default(false), active: z.boolean().default(true),
    manualRef: nul(z.string()), notes: nul(z.string()), description: nul(z.string()), requiredFrom: nul(z.string()),
    suppliedBy: nul(z.enum(['pilot', 'office'])), kind: nul(z.string()), validityRule: nul(z.string()), sort: nul(z.number().int()),
    anyTags: z.array(z.string()).default([]), allTags: z.array(z.string()).default([]), alternates: z.array(z.string()).default([]),
  })).default([]),
  reminders: z.array(z.object({
    name: z.string().min(1), scopeType: z.enum(['all', 'tag', 'item', 'rule', 'assigned']), scopeValue: nul(z.string()),
    daysBefore: z.array(z.number().int()).default([]), overdueEveryDays: nul(z.number().int()),
    recipients: z.array(z.string()), channels: z.array(z.string()), message: z.string(), active: z.boolean().default(true),
  })).default([]),
  forms: z.array(z.object({
    name: z.string().min(1), item: nul(z.string()), status: z.enum(['draft', 'published', 'retired']).default('published'),
    fields: z.array(z.any()), workflow: nul(z.any()),
    pdf: nul(z.object({ filename: z.string(), pages: z.array(z.object({ w: z.number(), h: z.number() })), base64: z.string() })),
  })).default([]),
});
export type Bundle = z.infer<typeof BundleSchema>;
type BundleIn = z.input<typeof BundleSchema>;

// ---------- export ----------

export function exportBundle(db: DB, key: Buffer, source?: string): BundleIn {
  const tagName = new Map((db.prepare('SELECT id, name FROM tags').all() as { id: number; name: string }[]).map((t) => [t.id, t.name]));
  const itemName = new Map((db.prepare('SELECT id, name FROM training_items').all() as { id: number; name: string }[]).map((t) => [t.id, t.name]));
  const names = (sql: string, id: number, m: Map<number, string>) => (db.prepare(sql).all(id) as { t: number }[]).map((r) => m.get(r.t)!).filter(Boolean).sort();
  const s = getSettings(db) as Record<string, unknown>;

  return {
    format: BUNDLE_FORMAT, version: 1, exportedAt: nowIso(), source,
    settings: Object.fromEntries(TRAINING_SETTINGS.map((k) => [k, s[k]])),
    accessLevels: storedLevels(db) as Record<string, Record<string, string>>,
    sections: (db.prepare('SELECT num, name, sort FROM sections ORDER BY num').all() as any[]).map((r) => ({ num: r.num, name: r.name, sort: r.sort })),
    itemKinds: (db.prepare('SELECT * FROM item_kinds ORDER BY sort, name').all() as any[]).map((k) => ({
      key: k.key, name: k.name, sort: k.sort, personal: k.personal == null ? null : !!k.personal, suppliedBy: k.supplied_by, rule: k.rule, months: k.months,
    })),
    validityRules: (db.prepare('SELECT * FROM validity_rules ORDER BY id').all() as any[]).map((r) => ({
      name: r.name, fixed: r.fixed, countsFrom: r.counts_from, n: r.n, unit: r.unit, ends: r.ends, windowDays: r.window_days, lapseMonths: r.lapse_months,
    })),
    tags: (db.prepare('SELECT * FROM tags ORDER BY name').all() as any[]).map((t) => ({
      name: t.name, kind: t.kind, category: t.category, color: t.color, fleet: t.fleet, singlePilotPax: !!t.single_pilot_pax,
      components: names('SELECT component_id t FROM tag_components WHERE tag_id = ?', t.id, tagName),
    })),
    items: (db.prepare(`SELECT i.*, s.num, k.name AS kind_name, v.name AS rule_name FROM training_items i JOIN sections s ON s.id = i.section_id
        LEFT JOIN item_kinds k ON k.id = i.kind_id LEFT JOIN validity_rules v ON v.id = i.validity_rule_id ORDER BY s.num, i.name`).all() as any[]).map((i) => ({
      name: i.name, section: i.num, rule: i.rule, months: i.months, strict: !!i.strict, essential: !!i.essential, personal: !!i.personal, active: !!i.active,
      manualRef: i.manual_ref, notes: i.notes, description: i.description, requiredFrom: i.required_from, suppliedBy: i.supplied_by,
      kind: i.kind_name, validityRule: i.rule_name, sort: i.sort,
      anyTags: names('SELECT tag_id t FROM item_any_tags WHERE item_id = ?', i.id, tagName),
      allTags: names('SELECT tag_id t FROM item_all_tags WHERE item_id = ?', i.id, tagName),
      alternates: names('SELECT alt_item_id t FROM item_alternates WHERE item_id = ?', i.id, itemName),
    })),
    reminders: (db.prepare('SELECT * FROM reminder_rules ORDER BY id').all() as any[]).map((r) => ({
      name: r.name, scopeType: r.scope_type,
      // Tags and items are saved by id in older rules: carried as names, which mean the same on the other install.
      scopeValue: r.scope_type === 'item' ? (itemName.get(Number(r.scope_value)) ?? r.scope_value)
        : r.scope_type === 'tag' && /^\d+$/.test(String(r.scope_value)) ? (tagName.get(Number(r.scope_value)) ?? r.scope_value) : r.scope_value,
      daysBefore: JSON.parse(r.days_before), overdueEveryDays: r.overdue_every_days, recipients: JSON.parse(r.recipients), channels: JSON.parse(r.channels),
      message: r.message, active: !!r.active,
    })),
    // The working copy of each form: what an admin last saved, published or not.
    forms: (db.prepare('SELECT * FROM form_templates ORDER BY name').all() as any[]).map((t) => {
      const file = t.pdf_sha256 ? getFormFile(db, key, t.pdf_sha256) : null;
      return {
        name: t.name, item: t.item_id ? itemName.get(t.item_id) ?? null : null, status: t.status,
        fields: JSON.parse(t.fields), workflow: t.workflow ? JSON.parse(t.workflow) : null,
        pdf: file ? { filename: file.filename, pages: file.pages, base64: file.pdf.toString('base64') } : null,
      };
    }),
  };
}

// ---------- import ----------

export interface ImportResult {
  added: Record<string, number>;
  changed: Record<string, number>;
  switchedOff: Record<string, number>;
  /** What could not be taken in, in words (a tag an item names that the file does not have, and so on). */
  skipped: string[];
  fresh: boolean;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Takes a bundle in. With dryRun, works out what would change and changes nothing. */
export function importBundle(db: DB, key: Buffer, raw: unknown, o: { by: number | null; dryRun?: boolean; keepAll?: boolean } = { by: null }): ImportResult {
  const b = BundleSchema.parse(raw);
  // keepAll: never switch anything off, even on a fresh install (the move from the beta, lib/moveBundle.ts: the
  // install already has what it shipped with, such as the training forms, and the beta's file may not).
  const fresh = !o.keepAll && !(db.prepare('SELECT 1 FROM pilots LIMIT 1').get());
  const res: ImportResult = { added: {}, changed: {}, switchedOff: {}, skipped: [], fresh };
  const add = (k: string) => { res.added[k] = (res.added[k] ?? 0) + 1; };
  const chg = (k: string) => { res.changed[k] = (res.changed[k] ?? 0) + 1; };
  const off = (k: string) => { res.switchedOff[k] = (res.switchedOff[k] ?? 0) + 1; };

  const run = () => {
    // Settings that are about training.
    const cur = getSettings(db) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const k of TRAINING_SETTINGS) if (k in b.settings && b.settings[k] !== undefined && !same(cur[k], b.settings[k])) patch[k] = b.settings[k];
    if (Object.keys(patch).length) { updateSettings(db, patch as any); chg('settings'); }

    // Access levels, role by role. A choice this version does not offer is skipped, not fatal.
    for (const [role, values] of Object.entries(b.accessLevels)) {
      for (const [k, v] of Object.entries(values)) {
        try { if (setLevels(db, role as Role, { [k]: v }).length) chg('access levels'); } catch (e) { res.skipped.push(`Access level ${role} ${k}: ${(e as Error).message}`); }
      }
    }

    // Sections, by number.
    for (const s of b.sections) {
      const ex = db.prepare('SELECT id, name, sort FROM sections WHERE num = ?').get(s.num) as { id: number; name: string; sort: number | null } | undefined;
      if (!ex) { db.prepare('INSERT INTO sections (num, name, sort) VALUES (?,?,?)').run(s.num, s.name, s.sort); add('sections'); }
      else if (ex.name !== s.name || ex.sort !== s.sort) { db.prepare('UPDATE sections SET name = ?, sort = ? WHERE id = ?').run(s.name, s.sort, ex.id); chg('sections'); }
    }

    // Kinds of item, by key (the built-in ones) or by name.
    for (const k of b.itemKinds) {
      const ex = (k.key ? db.prepare('SELECT * FROM item_kinds WHERE key = ?').get(k.key) : undefined) as any ?? db.prepare('SELECT * FROM item_kinds WHERE name = ?').get(k.name) as any;
      const vals = [k.name, k.sort, k.personal == null ? null : +k.personal, k.suppliedBy, k.rule, k.months];
      if (!ex) { db.prepare('INSERT INTO item_kinds (key, name, sort, personal, supplied_by, rule, months) VALUES (?,?,?,?,?,?,?)').run(k.key, ...vals); add('kinds of item'); }
      else if (!same([ex.name, ex.sort, ex.personal, ex.supplied_by, ex.rule, ex.months], vals)) {
        db.prepare('UPDATE item_kinds SET name = ?, sort = ?, personal = ?, supplied_by = ?, rule = ?, months = ? WHERE id = ?').run(...vals, ex.id); chg('kinds of item');
      }
    }

    // Validity rules: the fixed ones by what they are, company rules by name.
    for (const r of b.validityRules) {
      const ex = (r.fixed ? db.prepare('SELECT * FROM validity_rules WHERE fixed = ?').get(r.fixed) : db.prepare('SELECT * FROM validity_rules WHERE name = ? AND fixed IS NULL').get(r.name)) as any;
      if (r.fixed) { if (ex && ex.name !== r.name) { db.prepare('UPDATE validity_rules SET name = ? WHERE id = ?').run(r.name, ex.id); chg('validity rules'); } continue; }
      const vals = [r.countsFrom, r.n, r.unit, r.ends, r.windowDays, r.lapseMonths];
      if (!ex) {
        if (db.prepare('SELECT 1 FROM validity_rules WHERE name = ?').get(r.name)) { res.skipped.push(`Validity rule "${r.name}": the name is taken by a fixed rule here.`); continue; }
        db.prepare('INSERT INTO validity_rules (name, counts_from, n, unit, ends, window_days, lapse_months, created_at) VALUES (?,?,?,?,?,?,?,?)').run(r.name, ...vals, nowIso()); add('validity rules');
      } else if (!same([ex.counts_from, ex.n, ex.unit, ex.ends, ex.window_days, ex.lapse_months], vals)) {
        db.prepare('UPDATE validity_rules SET counts_from = ?, n = ?, unit = ?, ends = ?, window_days = ?, lapse_months = ?, updated_at = ? WHERE id = ?').run(...vals, nowIso(), ex.id); chg('validity rules');
      }
    }

    // Tags, then what each combined tag is made of.
    for (const t of b.tags) {
      const ex = db.prepare('SELECT * FROM tags WHERE name = ?').get(t.name) as any;
      const vals = [t.kind, t.category, t.color, t.fleet, +t.singlePilotPax];
      if (!ex) { db.prepare('INSERT INTO tags (name, kind, category, color, fleet, single_pilot_pax) VALUES (?,?,?,?,?,?)').run(t.name, ...vals); add('tags'); }
      else if (!same([ex.kind, ex.category, ex.color, ex.fleet, ex.single_pilot_pax], vals)) {
        db.prepare('UPDATE tags SET kind = ?, category = ?, color = ?, fleet = ?, single_pilot_pax = ? WHERE id = ?').run(...vals, ex.id); chg('tags');
      }
    }
    const tagId = (n: string) => (db.prepare('SELECT id FROM tags WHERE name = ?').get(n) as { id: number } | undefined)?.id;
    for (const t of b.tags) {
      const id = tagId(t.name)!;
      const want = t.components.map((c) => { const x = tagId(c); if (!x) res.skipped.push(`Tag "${t.name}": no tag called "${c}".`); return x; }).filter((x): x is number => !!x).sort((x, y) => x - y);
      const have = (db.prepare('SELECT component_id c FROM tag_components WHERE tag_id = ? ORDER BY component_id').all(id) as { c: number }[]).map((r) => r.c);
      if (!same(want, have)) {
        db.prepare('DELETE FROM tag_components WHERE tag_id = ?').run(id);
        for (const c of want) db.prepare('INSERT INTO tag_components (tag_id, component_id) VALUES (?, ?)').run(id, c);
        if (have.length || want.length) chg('tags');
      }
    }

    // Licences, certificates and training. Fields first, then the links between items (alternates need both ends).
    const sectionId = (num: string) => (db.prepare('SELECT id FROM sections WHERE num = ?').get(num) as { id: number } | undefined)?.id;
    const kindId = (n: string | null) => n ? (db.prepare('SELECT id FROM item_kinds WHERE name = ?').get(n) as { id: number } | undefined)?.id ?? null : null;
    const ruleId = (n: string | null) => n ? (db.prepare('SELECT id FROM validity_rules WHERE name = ?').get(n) as { id: number } | undefined)?.id ?? null : null;
    const itemId = (n: string) => (db.prepare('SELECT id FROM training_items WHERE name = ?').get(n) as { id: number } | undefined)?.id;
    const touched = new Set<number>();
    for (const it of b.items) {
      const sec = sectionId(it.section);
      if (!sec) { res.skipped.push(`"${it.name}": there is no section ${it.section}.`); continue; }
      const rid = ruleId(it.validityRule);
      if (it.validityRule && !rid) res.skipped.push(`"${it.name}": no validity rule called "${it.validityRule}"; its own cycle is used.`);
      const vals = [sec, it.rule, it.months, +it.strict, +it.essential, +it.personal, it.manualRef, it.notes, +it.active, it.suppliedBy, kindId(it.kind), it.description, rid, it.requiredFrom, it.sort];
      const ex = db.prepare('SELECT * FROM training_items WHERE name = ?').get(it.name) as any;
      const cols = 'section_id, rule, months, strict, essential, personal, manual_ref, notes, active, supplied_by, kind_id, description, validity_rule_id, required_from, sort';
      let id: number;
      if (!ex) { id = Number(db.prepare(`INSERT INTO training_items (name, ${cols}) VALUES (?,${cols.split(',').map(() => '?').join(',')})`).run(it.name, ...vals).lastInsertRowid); add('licences, certificates and training'); }
      else {
        id = ex.id;
        if (!same([ex.section_id, ex.rule, ex.months, ex.strict, ex.essential, ex.personal, ex.manual_ref, ex.notes, ex.active, ex.supplied_by, ex.kind_id, ex.description, ex.validity_rule_id, ex.required_from, ex.sort], vals)) {
          db.prepare(`UPDATE training_items SET ${cols.split(', ').map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...vals, id); chg('licences, certificates and training');
        }
      }
      if (rid) setItemRule(db, id, rid);
      touched.add(id);
    }
    for (const it of b.items) {
      const id = itemId(it.name);
      if (!id) continue;
      let moved = false;
      const sync = (table: string, col: string, names: string[], lookup: (n: string) => number | undefined, what: string) => {
        const want = names.map((n) => { const x = lookup(n); if (!x) res.skipped.push(`"${it.name}": no ${what} called "${n}".`); return x; }).filter((x): x is number => !!x).sort((x, y) => x - y);
        const have = (db.prepare(`SELECT ${col} c FROM ${table} WHERE item_id = ? ORDER BY ${col}`).all(id) as { c: number }[]).map((r) => r.c);
        if (same(want, have)) return;
        db.prepare(`DELETE FROM ${table} WHERE item_id = ?`).run(id);
        for (const x of want) db.prepare(`INSERT INTO ${table} (item_id, ${col}) VALUES (?, ?)`).run(id, x);
        moved = true;
      };
      sync('item_any_tags', 'tag_id', it.anyTags, tagId, 'tag');
      sync('item_all_tags', 'tag_id', it.allTags, tagId, 'tag');
      sync('item_alternates', 'alt_item_id', it.alternates, itemId, 'item');
      if (moved) chg('who needs what');
    }
    // On a fresh install, items the beta does not have (none, unless the Training Master was imported first) are switched off.
    if (fresh && b.items.length) {
      for (const r of db.prepare('SELECT id FROM training_items WHERE active = 1').all() as { id: number }[]) {
        if (!touched.has(r.id)) { db.prepare('UPDATE training_items SET active = 0 WHERE id = ?').run(r.id); off('licences, certificates and training'); }
      }
    }
    fillKinds(db);
    linkRules(db);

    // Reminder rules, by name.
    const reminderNames = new Set<string>();
    for (const r of b.reminders) {
      reminderNames.add(r.name);
      let scope = r.scopeValue;
      if (r.scopeType === 'item' && scope != null) { const x = itemId(scope); if (!x) { res.skipped.push(`Reminder "${r.name}": no item called "${scope}".`); continue; } scope = String(x); }
      const vals = [r.scopeType, scope, JSON.stringify(r.daysBefore), r.overdueEveryDays, JSON.stringify(r.recipients), JSON.stringify(r.channels), r.message, +r.active];
      const ex = db.prepare('SELECT * FROM reminder_rules WHERE name = ? ORDER BY id LIMIT 1').get(r.name) as any;
      if (!ex) { db.prepare('INSERT INTO reminder_rules (name, scope_type, scope_value, days_before, overdue_every_days, recipients, channels, message, active) VALUES (?,?,?,?,?,?,?,?,?)').run(r.name, ...vals); add('reminders'); }
      else if (!same([ex.scope_type, ex.scope_value, ex.days_before, ex.overdue_every_days, ex.recipients, ex.channels, ex.message, ex.active], vals)) {
        db.prepare('UPDATE reminder_rules SET scope_type = ?, scope_value = ?, days_before = ?, overdue_every_days = ?, recipients = ?, channels = ?, message = ?, active = ? WHERE id = ?').run(...vals, ex.id); chg('reminders');
      }
    }
    if (fresh && b.reminders.length) {
      for (const r of db.prepare('SELECT id, name FROM reminder_rules WHERE active = 1').all() as { id: number; name: string }[]) {
        if (!reminderNames.has(r.name)) { db.prepare('UPDATE reminder_rules SET active = 0 WHERE id = ?').run(r.id); off('reminders'); }
      }
    }

    // Form templates, by name. A form whose content differs gets a new published version, so forms already filled keep theirs.
    const formNames = new Set<string>();
    for (const f of b.forms) {
      formNames.add(f.name);
      const iid = f.item ? itemId(f.item) ?? null : null;
      if (f.item && !iid) res.skipped.push(`Form "${f.name}": no item called "${f.item}"; it is not linked to an item.`);
      let sha: string | null = null;
      if (f.pdf) sha = putFormFile(db, key, { pdf: Buffer.from(f.pdf.base64, 'base64'), pages: f.pdf.pages, filename: f.pdf.filename, by: o.by as number });
      const fields = JSON.stringify(f.fields), workflow = f.workflow == null ? null : JSON.stringify(f.workflow);
      const ex = db.prepare('SELECT * FROM form_templates WHERE name = ?').get(f.name) as any;
      const now = nowIso();
      const publish = (id: number, v: number, note: string | null) => {
        db.prepare('INSERT INTO form_template_versions (template_id, version, name, item_id, fields, pdf_sha256, published_by, published_at, workflow, note) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(id, v, f.name, iid, fields, sha, o.by, now, workflow, note);
        db.prepare('UPDATE form_templates SET current_version = ?, changed = 0 WHERE id = ?').run(v, id);
      };
      if (!ex) {
        const id = Number(db.prepare("INSERT INTO form_templates (name, item_id, fields, status, pdf_sha256, current_version, changed, updated_at, workflow) VALUES (?,?,?,?,?,NULL,0,?,?)")
          .run(f.name, iid, fields, f.status, sha, now, workflow).lastInsertRowid);
        if (f.status !== 'draft') publish(id, 1, null);
        else db.prepare('UPDATE form_templates SET changed = 1 WHERE id = ?').run(id);
        add('forms');
        continue;
      }
      const differs = !same([ex.item_id, ex.fields, ex.workflow, ex.pdf_sha256], [iid, fields, workflow, sha]);
      if (!differs && ex.status === f.status) continue;
      if (differs) {
        db.prepare('UPDATE form_templates SET item_id = ?, fields = ?, workflow = ?, pdf_sha256 = ?, updated_at = ? WHERE id = ?').run(iid, fields, workflow, sha, now, ex.id);
        if (f.status !== 'draft') publish(ex.id, (ex.current_version ?? 0) + 1, 'Brought over from the training setup file.');
        else db.prepare('UPDATE form_templates SET changed = 1 WHERE id = ?').run(ex.id);
      }
      if (ex.status !== f.status && !(f.status === 'draft' && ex.current_version)) db.prepare('UPDATE form_templates SET status = ? WHERE id = ?').run(f.status, ex.id);
      chg('forms');
    }
    if (fresh && b.forms.length) {
      for (const t of db.prepare("SELECT id, name FROM form_templates WHERE status <> 'retired'").all() as { id: number; name: string }[]) {
        if (!formNames.has(t.name)) { db.prepare("UPDATE form_templates SET status = 'retired' WHERE id = ?").run(t.id); off('forms'); }
      }
    }

    if (!o.dryRun && getSettings(db).autoSync && !fresh) syncAllPilots(db, 'Training setup brought in');
  };

  if (o.dryRun) {
    // Run it for real inside a transaction and roll it back: the preview is exactly what Import would do.
    const ROLLBACK = new Error('dry run');
    try { db.transaction(() => { run(); throw ROLLBACK; })(); } catch (e) { if (e !== ROLLBACK) throw e; }
  } else db.transaction(run)();
  return res;
}

/** Counts in a bundle, for the preview screen and the audit log. */
export function bundleSummary(raw: unknown) {
  const b = BundleSchema.parse(raw);
  return {
    exportedAt: b.exportedAt, source: b.source ?? null,
    items: b.items.length, tags: b.tags.length, validityRules: b.validityRules.filter((r) => !r.fixed).length, kinds: b.itemKinds.length,
    forms: b.forms.length, reminders: b.reminders.length, sections: b.sections.length, essential: b.items.filter((i) => i.essential && i.active).length,
  };
}

// ---------- the bundle shipped with the release ----------

/** deploy/training-setup.json next to the program (server/dist/lib -> ../../../deploy), or PB_TRAINING_SETUP_FILE. */
export function shippedBundlePath(): string {
  if (process.env.PB_TRAINING_SETUP_FILE) return path.resolve(process.env.PB_TRAINING_SETUP_FILE);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../deploy/training-setup.json');
}

const SHIPPED_KEY = 'training_setup.shipped';

/** On the first start of a new install: takes in the training setup shipped with the release, once. Does nothing on
 *  the beta, on an install that already has pilots or training items, or once it has run (even if an admin later
 *  changes everything). Returns what it did, or null. */
export function applyShippedBundle(db: DB, key: Buffer, o: { beta: boolean; file?: string; log?: (s: string) => void }): ImportResult | null {
  if (o.beta) return null;
  if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(SHIPPED_KEY)) return null;
  const mark = (detail: object) => db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(SHIPPED_KEY, JSON.stringify({ at: nowIso(), ...detail }));
  const inUse = db.prepare('SELECT 1 FROM pilots LIMIT 1').get() || db.prepare('SELECT 1 FROM training_items LIMIT 1').get();
  if (inUse) { mark({ skipped: 'install already had pilots or training items' }); return null; }
  const file = o.file ?? shippedBundlePath();
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const res = importBundle(db, key, raw, { by: null });
  const summary = bundleSummary(raw);
  mark({ file: path.basename(file), exportedAt: summary.exportedAt });
  audit(db, { actorLabel: 'system', action: 'training_setup.imported', entity: 'settings', entityId: 'training-setup', detail: { file: summary, firstStart: true, ...res } });
  o.log?.(`Training setup taken in from ${file}: ${summary.items} licences, certificates and training items, ${summary.tags} tags, ${summary.forms} forms.`);
  return res;
}
