import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { testApp } from './helpers/app.js';
import { openMemoryDb } from '../src/db/db.js';
import { seedDefaults } from '../src/bootstrap.js';
import { seedDemo } from '../src/lib/demo.js';
import { exportBundle, importBundle, applyShippedBundle, BundleSchema } from '../src/lib/setupBundle.js';
import { useAuditKey } from '../src/security/audit.js';
import { setLevels } from '../src/security/levels.js';
import { updateSettings } from '../src/lib/settings.js';
import { setItemRule } from '../src/lib/validityRules.js';

const key = crypto.randomBytes(32);
const fresh = () => { const db = useAuditKey(openMemoryDb(), key); seedDefaults(db); return db; };
const count = (db: any, sql: string) => (db.prepare(sql).get() as { n: number }).n;

/** A beta-like install: the demo seed, then an admin's own changes on top. */
async function configuredBeta() {
  const db = fresh();
  await seedDemo(db, key, { today: '2026-12-07' });
  db.prepare("INSERT INTO tags (name, kind, category, color) VALUES ('Ramp attendant', 'independent', 'Department', '#123456')").run();
  db.prepare("INSERT INTO validity_rules (name, counts_from, n, unit, ends, window_days, lapse_months) VALUES ('Every 2 years, to the day', 'completion', 2, 'years', 'same_day', 60, 12)").run();
  const item = db.prepare("SELECT id FROM training_items WHERE name = 'CPR / First Aid'").get() as { id: number } | undefined;
  const any = db.prepare("SELECT id FROM training_items ORDER BY id LIMIT 1").get() as { id: number };
  const target = item?.id ?? any.id;
  db.prepare("UPDATE training_items SET essential = 0, description = 'Bring the wallet card', sort = 3 WHERE id = ?").run(target);
  setItemRule(db, target, (db.prepare("SELECT id FROM validity_rules WHERE name = 'Every 2 years, to the day'").get() as { id: number }).id);
  db.prepare("INSERT INTO item_any_tags (item_id, tag_id) SELECT ?, id FROM tags WHERE name = 'Ramp attendant'").run(target);
  db.prepare("UPDATE sections SET sort = 1 WHERE num = '03'").run();
  db.prepare("INSERT INTO item_kinds (name, sort) VALUES ('Ramp course', 70)").run();
  db.prepare("INSERT INTO reminder_rules (name, scope_type, scope_value, days_before, overdue_every_days, recipients, channels, message) VALUES ('Ramp', 'tag', 'Ramp attendant', '[30]', NULL, '[\"pilot\"]', '[\"app\"]', 'Ramp {item}')").run();
  db.prepare("UPDATE reminder_rules SET active = 0 WHERE name = 'Overdue'").run();
  setLevels(db, 'chief_pilot', { approveOwn: 'yes' });
  updateSettings(db, { renewalWindowDays: 60 });
  const name = (db.prepare('SELECT name FROM training_items WHERE id = ?').get(target) as { name: string }).name;
  return { db, itemName: name };
}

describe('the training setup file', () => {
  it('carries everything configured about training, and no people', async () => {
    const { db } = await configuredBeta();
    const b = exportBundle(db, key, 'beta');
    const text = JSON.stringify(b);
    expect(BundleSchema.parse(b).items.length).toBe(count(db, 'SELECT COUNT(*) n FROM training_items'));
    expect(text).not.toMatch(/@demo\.local|Avery Tremblay|Demo-binder/);
    for (const k of ['users', 'pilots', 'records', 'documents']) expect(b).not.toHaveProperty(k);
    expect(b.settings).toEqual(expect.objectContaining({ renewalWindowDays: 60 }));
    expect(b.settings).not.toHaveProperty('twoStepStaff');
  });

  it('gives a fresh install the same training setup, and a second import changes nothing', async () => {
    const { db: beta, itemName } = await configuredBeta();
    const file = exportBundle(beta, key, 'beta');
    const prod = fresh();
    const r = importBundle(prod, key, file, { by: null });
    expect(r.fresh).toBe(true);
    expect(r.skipped).toEqual([]);
    // Same picture on both sides, apart from the export time.
    const again = exportBundle(prod, key, 'beta');
    expect({ ...again, exportedAt: '' }).toEqual({ ...JSON.parse(JSON.stringify(file)), exportedAt: '' });
    expect(count(prod, 'SELECT COUNT(*) n FROM pilots') + count(prod, "SELECT COUNT(*) n FROM users")).toBe(0);
    const it = prod.prepare("SELECT i.essential, i.description, i.sort, i.months, i.strict, v.name rule FROM training_items i JOIN validity_rules v ON v.id = i.validity_rule_id WHERE i.name = ?").get(itemName) as any;
    expect(it).toMatchObject({ essential: 0, description: 'Bring the wallet card', sort: 3, months: 24, strict: 1, rule: 'Every 2 years, to the day' });
    // The CARs essential list from the beta comes across as it is.
    expect(count(prod, 'SELECT COUNT(*) n FROM training_items WHERE essential = 1')).toBe(count(beta, 'SELECT COUNT(*) n FROM training_items WHERE essential = 1'));
    const second = importBundle(prod, key, file, { by: null });
    expect(second.added).toEqual({});
    expect(second.changed).toEqual({});
    expect(second.switchedOff).toEqual({});
  });

  it('previews without changing anything', async () => {
    const { db: beta } = await configuredBeta();
    const prod = fresh();
    const r = importBundle(prod, key, exportBundle(beta, key), { by: null, dryRun: true });
    expect(r.added['licences, certificates and training']).toBeGreaterThan(50);
    expect(count(prod, 'SELECT COUNT(*) n FROM training_items')).toBe(0);
    expect(count(prod, "SELECT COUNT(*) n FROM tags WHERE name = 'Ramp attendant'")).toBe(0);
  });

  it('on an install in use, adds and updates but switches nothing off', async () => {
    const { db: beta } = await configuredBeta();
    const prod = fresh();
    importBundle(prod, key, exportBundle(beta, key), { by: null });
    prod.prepare("INSERT INTO pilots (name, folder) VALUES ('Real Pilot', 'Real_Pilot')").run();
    prod.prepare("INSERT INTO training_items (name, section_id, rule) VALUES ('Our own course', 1, 'initial')").run();
    const r = importBundle(prod, key, exportBundle(beta, key), { by: null });
    expect(r.fresh).toBe(false);
    expect(r.switchedOff).toEqual({});
    expect(count(prod, "SELECT COUNT(*) n FROM training_items WHERE name = 'Our own course' AND active = 1")).toBe(1);
  });

  it('is taken in once on the first start of a new install, never on the beta or an install in use', async () => {
    const { db: beta } = await configuredBeta();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-bundle-'));
    const file = path.join(dir, 'training-setup.json');
    fs.writeFileSync(file, JSON.stringify(exportBundle(beta, key)));
    const b2 = fresh();
    expect(applyShippedBundle(b2, key, { beta: true, file })).toBeNull();
    expect(count(b2, 'SELECT COUNT(*) n FROM training_items')).toBe(0);
    const prod = fresh();
    expect(applyShippedBundle(prod, key, { beta: false, file })).not.toBeNull();
    expect(count(prod, 'SELECT COUNT(*) n FROM training_items')).toBe(count(beta, 'SELECT COUNT(*) n FROM training_items'));
    prod.prepare('UPDATE training_items SET active = 0').run();
    expect(applyShippedBundle(prod, key, { beta: false, file })).toBeNull(); // once only: an admin's later changes stay
    expect(count(prod, 'SELECT COUNT(*) n FROM training_items WHERE active = 1')).toBe(0);
    expect(count(prod, "SELECT COUNT(*) n FROM audit_log WHERE action = 'training_setup.imported'")).toBe(1);
  });

  it('the shipped file is a valid training setup with no demo people in it', () => {
    const file = path.resolve(__dirname, '../../deploy/training-setup.json');
    if (!fs.existsSync(file)) return;
    const text = fs.readFileSync(file, 'utf8');
    const b = BundleSchema.parse(JSON.parse(text));
    expect(b.items.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/@demo\.local|Demo-binder/);
    // A fresh install takes all of it in, with the CARs essential list, and no people.
    const prod = fresh();
    const r = applyShippedBundle(prod, key, { beta: false, file })!;
    expect(r.skipped).toEqual([]);
    expect(count(prod, 'SELECT COUNT(*) n FROM training_items WHERE active = 1')).toBe(b.items.length);
    expect(count(prod, 'SELECT COUNT(*) n FROM training_items WHERE essential = 1')).toBe(b.items.filter((i) => i.essential).length);
    expect(count(prod, 'SELECT COUNT(*) n FROM users') + count(prod, 'SELECT COUNT(*) n FROM pilots') + count(prod, 'SELECT COUNT(*) n FROM records')).toBe(0);
    // The 12 pilot training forms (11.7 to 11.19) come with it, ready to fill in.
    const forms = (prod.prepare("SELECT name FROM form_templates WHERE status = 'published' AND name LIKE '11.%'").all() as { name: string }[]).map((f) => f.name);
    expect(forms).toHaveLength(12);
    expect(forms).toEqual(expect.arrayContaining(['11.16 Pilot Competency Check Report', '11.13 De-Icing Training Checklist']));
  });
});

describe('Admin tools > Training setup', () => {
  type T = Awaited<ReturnType<typeof testApp>>;
  let t: T;
  beforeEach(async () => { t = await testApp(); });
  afterEach(async () => { await t.close(); });

  it('exports, previews and imports for an admin only', async () => {
    t.addUser('admin@x.ca', 'admin');
    t.addUser('chief@x.ca', 'chief_pilot');
    t.addItem('Annual CRM', { section: '23', any: ['BE20 Captain'] });
    const admin = await t.login('admin@x.ca');
    const chief = await t.login('chief@x.ca');
    expect((await chief.get('/api/training-setup/export')).status).toBe(403);
    const ex = await admin.get('/api/training-setup/export');
    expect(ex.status).toBe(200);
    expect(ex.raw.headers['content-disposition']).toMatch(/training-setup-\d{4}-\d\d-\d\d\.json/);
    const file = JSON.parse(ex.raw.body);
    file.items[0].description = 'Changed on the beta';
    const pv = await admin.post('/api/training-setup/preview', file);
    expect(pv.status).toBe(200);
    expect(pv.body.result.changed).toEqual({ 'licences, certificates and training': 1 });
    expect(t.db.prepare("SELECT description FROM training_items WHERE name = 'Annual CRM'").get()).toEqual({ description: null });
    const im = await admin.post('/api/training-setup/import', file);
    expect(im.status).toBe(200);
    expect(t.db.prepare("SELECT description FROM training_items WHERE name = 'Annual CRM'").get()).toEqual({ description: 'Changed on the beta' });
    expect((await admin.post('/api/training-setup/import', { hello: 1 })).status).toBe(400);
  });
});
