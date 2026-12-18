// Database upgrades on a database that holds data, not only on an empty one. A binder from the first version, with
// people, tags, items, records in every state, documents, forms, reminders and an audit log, is upgraded through
// every migration to today's schema. Nothing may be lost or changed, and the app must work on the result.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { openDb } from '../src/db/db.js';
import { MIGRATIONS } from '../src/db/schema.js';
import { SECTIONS } from '../src/lib/sections.js';
import { seedDefaults } from '../src/bootstrap.js';
import { verifyAuditChain, useAuditKey, audit } from '../src/security/audit.js';
import { sha256 } from '../src/security/crypto.js';
import { binderFor } from '../src/lib/binder.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** A database file as the first version left it: schema version 1, filled the way the app of the time filled it. */
function firstVersionBinder(): { dir: string; snapshot: Record<string, unknown[]> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-mig-'));
  dirs.push(dir);
  const db = new Database(path.join(dir, 'binder.db'));
  db.pragma('foreign_keys = ON');
  db.exec(MIGRATIONS[0]);
  db.exec('CREATE TABLE schema_version (v INTEGER NOT NULL); INSERT INTO schema_version VALUES (1);');
  const ins = (sql: string, ...a: unknown[]) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  for (const s of SECTIONS) ins('INSERT INTO sections (num, name) VALUES (?, ?)', s.num, s.name);
  const sec = (num: string) => (db.prepare('SELECT id FROM sections WHERE num = ?').get(num) as { id: number }).id;

  ins("INSERT INTO settings (key, value) VALUES ('app', ?)", JSON.stringify({ idleMinutes: 30, twoStepStaff: true }));
  const admin = ins("INSERT INTO users (email, name, role, status, password_hash, created_at) VALUES ('ops@x.ca', 'Ops Admin', 'admin', 'active', 'h', '2026-01-02T00:00:00.000Z')");
  const tc = ins("INSERT INTO users (email, name, role, fleet, status) VALUES ('tc@x.ca', 'Train Cap', 'training_captain', 'BE20', 'active')");
  const auditor = ins("INSERT INTO users (email, name, role, status, access_expires_at) VALUES ('tc-inspector@x.ca', 'Inspector', 'auditor', 'active', '2027-01-01T00:00:00.000Z')");
  const pu = ins("INSERT INTO users (email, name, role, status, totp_enabled) VALUES ('sam@x.ca', 'Sam Okafor', 'pilot', 'active', 0)");
  const gone = ins("INSERT INTO users (email, name, role, status) VALUES ('left@x.ca', 'Left Co', 'pilot', 'disabled')");
  ins("INSERT INTO sessions (id, user_id, stage, created_at, last_seen_at, expires_at) VALUES ('s1', ?, 'full', '2026-01-01', '2026-01-01', '2026-01-02')", admin);

  const be20 = ins("INSERT INTO tags (name, kind, category, fleet) VALUES ('BE20', 'independent', 'Aircraft', 'BE20')");
  const capt = ins("INSERT INTO tags (name, kind, category) VALUES ('Captain', 'independent', 'Seat')");
  const pos = ins("INSERT INTO tags (name, kind, category) VALUES ('BE20 Captain', 'combined', 'Position')");
  ins('INSERT INTO tag_components VALUES (?, ?), (?, ?)', pos, be20, pos, capt);

  const p1 = ins("INSERT INTO pilots (user_id, name, folder, licence_type, profile_enc, onboarded_at) VALUES (?, 'Sam Okafor', 'Sam_Okafor', 'ATPL', NULL, '2026-01-05')", pu);
  const p2 = ins("INSERT INTO pilots (user_id, name, folder, status, onboarded_at, offboarded_at) VALUES (?, 'Left Co', 'Left_Co', 'offboarded', '2025-03-01', '2026-02-01')", gone);
  ins('INSERT INTO pilot_tags VALUES (?, ?), (?, ?)', p1, be20, p1, capt);

  const ppc = ins("INSERT INTO training_items (name, section_id, rule, months, strict) VALUES ('BE20 PPC', ?, 'recurrent', 12, 0)", sec('15'));
  const med = ins("INSERT INTO training_items (name, section_id, rule, personal) VALUES ('Medical', ?, 'medical', 1)", sec('03'));
  const pass = ins("INSERT INTO training_items (name, section_id, rule, personal) VALUES ('Passport', ?, 'document', 1)", sec('01'));
  const old = ins("INSERT INTO training_items (name, section_id, rule, active) VALUES ('Retired course', ?, 'initial', 0)", sec('15'));
  ins('INSERT INTO item_any_tags VALUES (?, ?)', ppc, be20);
  for (const i of [ppc, med, pass]) ins("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', '2026-01-05')", p1, i);
  ins("INSERT INTO assignments (pilot_id, item_id, status, assigned_at, archived_at, reason) VALUES (?, ?, 'archived', '2025-03-01', '2026-02-01', 'Offboarded')", p2, old);

  const doc = ins("INSERT INTO documents (pilot_id, section_id, filename, mime, size, sha256, store, state, storage_ref, uploaded_by, created_at, stored_at) VALUES (?, ?, 'ppc.pdf', 'application/pdf', 1234, ?, 'local', 'stored', 'x/1.pbe', ?, '2026-03-01T10:00:00.000Z', '2026-03-01T10:00:01.000Z')", p1, sec('15'), 'a'.repeat(64), admin);
  ins("INSERT INTO storage_issues (document_id, kind, detail, found_at) VALUES (?, 'missing_mirror', 'test', '2026-03-02')", doc);
  const r1 = ins("INSERT INTO records (pilot_id, item_id, completed_on, expires_on, explanation, status, version, document_id, entered_by, decided_by, decided_at, created_at) VALUES (?, ?, '2025-03-01', '2026-03-31', 'old', 'superseded', 1, NULL, ?, ?, '2025-03-02', '2025-03-01')", p1, ppc, admin, tc);
  const r2 = ins("INSERT INTO records (pilot_id, item_id, completed_on, expires_on, explanation, status, version, replaces_id, document_id, entered_by, decided_by, decided_at, created_at) VALUES (?, ?, '2026-03-01', '2027-03-31', 'Completed 2026-03-01 + 12 months', 'approved', 2, NULL, ?, ?, ?, '2026-03-02', '2026-03-01')", p1, ppc, doc, tc, admin);
  ins("INSERT INTO records (pilot_id, item_id, completed_on, expires_on, status, version, entered_by, created_at, override_reason) VALUES (?, ?, '2026-06-01', '2027-06-30', 'pending', 1, ?, '2026-06-01', NULL)", p1, med, pu);
  ins("INSERT INTO records (pilot_id, item_id, completed_on, expires_on, status, version, entered_by, decided_by, decided_at, decision_note, created_at) VALUES (?, ?, '2026-05-01', '2036-04-30', 'rejected', 1, ?, ?, '2026-05-02', 'Blurry scan', '2026-05-01')", p1, pass, pu, admin);
  ins("INSERT INTO profile_changes (pilot_id, field, new_value_enc, requested_by, requested_at) VALUES (?, 'phone', 'enc', ?, '2026-04-01')", p1, pu);
  const rule = ins("INSERT INTO reminder_rules (name, scope_type, days_before, recipients, channels, message) VALUES ('Expiring', 'all', '[60,30,0]', '[\"pilot\"]', '[\"email\"]', 'Renew {item}')");
  ins("INSERT INTO notifications (rule_id, user_id, recipient, channel, subject, body, dedupe_key, created_at, status) VALUES (?, ?, 'sam@x.ca', 'email', 's', 'b', 'k1', '2026-04-01', 'sent')", rule, pu);
  const ft = ins("INSERT INTO form_templates (name, item_id, fields) VALUES ('PPC form', ?, ?)", ppc, JSON.stringify([{ key: 'remarks', label: 'Remarks', type: 'text' }]));
  ins("INSERT INTO form_submissions (template_id, pilot_id, data, status, signed_by, signed_at, signature_name, record_id, created_by, created_at) VALUES (?, ?, '{\"remarks\":\"good\"}', 'approved', ?, '2026-03-01', 'Train Cap', ?, ?, '2026-03-01')", ft, p1, tc, r2, tc);
  void r1; void auditor;

  // An audit log written the way the first version wrote it (no seals).
  let prev = '0'.repeat(64);
  for (const [i, action] of ['auth.signin', 'record.approved', 'pilot.offboarded'].entries()) {
    const at = `2026-03-0${i + 1}T00:00:00.000Z`;
    const hash = sha256([prev, at, admin, 'Ops Admin', action, 'record', String(i), '{"n":1}', '10.0.0.1'].join('\u001f'));
    ins("INSERT INTO audit_log (at, actor_id, actor_label, action, entity, entity_id, detail, ip, prev_hash, hash) VALUES (?, ?, 'Ops Admin', ?, 'record', ?, '{\"n\":1}', '10.0.0.1', ?, ?)", at, admin, action, String(i), prev, hash);
    prev = hash;
  }
  const snapshot: Record<string, unknown[]> = {};
  for (const t of ['users', 'pilots', 'tags', 'tag_components', 'pilot_tags', 'records', 'documents', 'assignments', 'audit_log', 'form_submissions', 'notifications', 'profile_changes']) {
    snapshot[t] = db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all();
  }
  db.close();
  return { dir, snapshot };
}

describe('database upgrades', () => {
  it('upgrade a first-version binder full of data through every migration, keeping everything', () => {
    const { dir, snapshot } = firstVersionBinder();
    const key = crypto.randomBytes(32);
    const db = useAuditKey(openDb(dir), key);
    expect((db.prepare('SELECT v FROM schema_version').get() as { v: number }).v).toBe(MIGRATIONS.length);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.pragma('foreign_key_check')).toEqual([]);

    // Every row that was there is still there, with every value it had (new columns aside).
    for (const [t, rows] of Object.entries(snapshot)) {
      // Migration 33 adds the six jobs (Pilot, Medic, ...) as new tags; every tag that was there is kept as it was.
      const all = db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as Record<string, unknown>[];
      // Migration 40 adds the combined jobs (Pilot + Ramp Attendant...), made of two jobs each.
      const combos = new Set((db.prepare("SELECT id FROM tags WHERE kind = 'combined' AND category = 'Job'").all() as { id: number }[]).map((r) => r.id));
      const now = t === 'tags' ? all.filter((r) => r.category !== 'Job' || rows.some((w: any) => w.id === r.id))
        : t === 'tag_components' ? all.filter((r) => !combos.has(r.tag_id as number)) : all;
      if (t === 'tags') expect(all.filter((r) => r.category === 'Job').map((r) => r.name)).toEqual(['Pilot', 'Ramp Attendant', 'Flight Follower',
        'Pilot + Flight Follower', 'Pilot + Ramp Attendant', 'Flight Ops Staff']); // 34 and 39 add jobs, 40 combines two with Pilot, 42 keeps Flight Operations' four
      expect(now.length, t).toBe(rows.length);
      now.forEach((r, i) => {
        const was = rows[i] as Record<string, unknown>;
        for (const k of Object.keys(was)) expect(r[k], `${t}.${k} row ${i}`).toEqual(was[k]);
      });
    }
    // The upgrades that change data did their part.
    expect((db.prepare('SELECT current_version FROM form_templates').get() as any).current_version).toBe(1);
    expect((db.prepare('SELECT template_version FROM form_submissions').get() as any).template_version).toBe(1);
    expect(db.prepare('SELECT COUNT(*) n FROM user_roles').get()).toEqual({ n: expect.any(Number) });

    // The app runs on it: defaults seeded, the audit log intact (old entries unsealed, new ones sealed), a binder read.
    seedDefaults(db);
    audit(db, { actorLabel: 'system', action: 'upgrade.checked' });
    expect(verifyAuditChain(db)).toMatchObject({ ok: true, unsealed: 3, sealsChecked: true });
    const sam = (db.prepare("SELECT id FROM pilots WHERE name = 'Sam Okafor'").get() as { id: number }).id;
    const ppc = binderFor(db, sam).find((i) => i.name === 'BE20 PPC')!;
    expect(ppc.record?.expiresOn).toBe('2027-03-31');
    // Opening it again changes nothing more.
    db.close();
    const again = openDb(dir);
    expect((again.prepare('SELECT v FROM schema_version').get() as { v: number }).v).toBe(MIGRATIONS.length);
    again.close();
    // Usually 2-5 s, but a busy Windows runner once took 23 s and tripped the 20 s default.
  }, 120_000);

  it('a migration that fails leaves the database as it was, at the version before', () => {
    const { dir, snapshot } = firstVersionBinder();
    MIGRATIONS.push('CREATE TABLE upgrade_probe (x INTEGER); INSERT INTO no_such_table VALUES (1);');
    try {
      expect(() => openDb(dir)).toThrow(/no_such_table/);
    } finally { MIGRATIONS.pop(); }
    const db = new Database(path.join(dir, 'binder.db'));
    expect((db.prepare('SELECT v FROM schema_version').get() as { v: number }).v).toBe(MIGRATIONS.length); // every good one applied
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'upgrade_probe'").get()).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) n FROM records').get()).toEqual({ n: snapshot.records.length });
    db.close();
    expect(() => openDb(dir).close()).not.toThrow(); // and the fixed version upgrades it later
    // Upgrades the same first-version binder as the test above, so it gets the same room on a slow Windows runner.
  }, 120_000);

  it('40: one C550 with Garmin and Pro Line add-ons; everyone keeps what they had and Proline requirements are added to C550', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-mig-'));
    dirs.push(dir);
    const db = new Database(path.join(dir, 'binder.db'));
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE schema_version (v INTEGER NOT NULL); INSERT INTO schema_version VALUES (0);');
    for (const m of MIGRATIONS.slice(0, 39)) db.exec(m);
    db.prepare('UPDATE schema_version SET v = 39').run();
    for (const s of SECTIONS) db.prepare('INSERT OR IGNORE INTO sections (num, name) VALUES (?, ?)').run(s.num, s.name);
    const ins = (sql: string, ...a: unknown[]) => Number(db.prepare(sql).run(...a).lastInsertRowid);
    const tag = (name: string, kind: string, category: string, fleet: string | null) => ins('INSERT INTO tags (name, kind, category, fleet) VALUES (?, ?, ?, ?)', name, kind, category, fleet);
    const capt = tag('Captain', 'independent', 'Seat', null), fo = tag('F/O', 'independent', 'Seat', null);
    const garmin = tag('C550 Garmin', 'independent', 'Aircraft', 'C550'), proline = tag('C550 Proline', 'independent', 'Aircraft', 'C550');
    const pos: Record<string, number> = {};
    for (const [a, aid] of [['C550 Garmin', garmin], ['C550 Proline', proline]] as const) for (const [s, sid] of [['Captain', capt], ['F/O', fo]] as const) {
      pos[`${a} ${s}`] = tag(`${a} ${s}`, 'combined', 'Position', 'C550');
      ins('INSERT INTO tag_components VALUES (?, ?), (?, ?)', pos[`${a} ${s}`], aid, pos[`${a} ${s}`], sid);
    }
    const pilot = (name: string, ...tags: number[]) => { const id = ins("INSERT INTO pilots (name, folder) VALUES (?, ?)", name, name); for (const t of tags) ins('INSERT INTO pilot_tags VALUES (?, ?)', id, t); return id; };
    const g = pilot('Gar Min', garmin, capt), p = pilot('Pro Line', proline, fo), direct = pilot('Direct Pro', pos['C550 Proline Captain']);
    const item = (name: string, ...any: number[]) => { const id = ins("INSERT INTO training_items (name, section_id, rule) VALUES (?, (SELECT id FROM sections WHERE num = '17'), 'initial')", name); for (const t of any) ins('INSERT INTO item_any_tags VALUES (?, ?)', id, t); return id; };
    const ppc = item('C550 PPC', pos['C550 Garmin Captain'], pos['C550 Garmin F/O'], pos['C550 Proline Captain'], pos['C550 Proline F/O']);
    const proOnly = item('Pro Line 21 course', pos['C550 Proline F/O']);
    ins("INSERT INTO reminder_rules (name, scope_type, scope_value, recipients, channels, message) VALUES ('Jets', 'tag', 'C550 Proline Captain', '[]', '[]', 'x')");
    db.close();

    const up = openDb(dir);
    expect(up.pragma('foreign_key_check')).toEqual([]);
    const names = (sql: string, ...a: unknown[]) => (up.prepare(sql).all(...a) as { name: string }[]).map((r) => r.name).sort();
    expect(names("SELECT name FROM tags WHERE name LIKE 'C550%'")).toEqual(['C550', 'C550 Captain', 'C550 F/O']);
    // Renamed, not replaced: the Garmin tags keep their ids.
    expect(up.prepare("SELECT id FROM tags WHERE name = 'C550'").get()).toEqual({ id: garmin });
    expect(names("SELECT name FROM tags WHERE category = 'Avionics'")).toEqual(['Garmin', 'Pro Line']);
    const held = (id: number) => names('SELECT t.name FROM pilot_tags x JOIN tags t ON t.id = x.tag_id WHERE x.pilot_id = ?', id);
    expect(held(g)).toEqual(['C550', 'Captain', 'Garmin']);
    expect(held(p)).toEqual(['C550', 'F/O', 'Pro Line']);
    expect(held(direct)).toEqual(['C550 Captain', 'Pro Line']);
    const any = (id: number) => names('SELECT t.name FROM item_any_tags x JOIN tags t ON t.id = x.tag_id WHERE x.item_id = ?', id);
    expect(any(ppc)).toEqual(['C550 Captain', 'C550 F/O']);
    expect(any(proOnly)).toEqual(['C550 F/O']); // never taken from anyone
    expect(names('SELECT t.name FROM tag_components x JOIN tags t ON t.id = x.component_id WHERE x.tag_id = (SELECT id FROM tags WHERE name = ?)', 'C550 Captain')).toEqual(['C550', 'Captain']);
    expect(up.prepare("SELECT scope_value FROM reminder_rules WHERE name = 'Jets'").get()).toEqual({ scope_value: 'C550 Captain' });
    // The combined jobs, made of their two jobs.
    expect(names("SELECT t.name FROM tag_components x JOIN tags t ON t.id = x.component_id WHERE x.tag_id = (SELECT id FROM tags WHERE name = 'Pilot + Ramp Attendant')")).toEqual(['Pilot', 'Ramp Attendant']);
    up.close();
  });

  it('42: Flight Operations only; office jobs fold into Flight Ops Staff, a job someone holds is kept, empty departments go', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-mig-'));
    dirs.push(dir);
    const db = new Database(path.join(dir, 'binder.db'));
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE schema_version (v INTEGER NOT NULL); INSERT INTO schema_version VALUES (0);');
    for (const m of MIGRATIONS.slice(0, 41)) db.exec(m);
    db.prepare('UPDATE schema_version SET v = 41').run();
    for (const s of SECTIONS) db.prepare('INSERT OR IGNORE INTO sections (num, name) VALUES (?, ?)').run(s.num, s.name);
    const ins = (sql: string, ...a: unknown[]) => Number(db.prepare(sql).run(...a).lastInsertRowid);
    const tag = (n: string) => (db.prepare('SELECT id FROM tags WHERE name = ?').get(n) as { id: number }).id;
    const csr = ins("INSERT INTO pilots (name, folder) VALUES ('Desk One', 'Desk One')");
    const mech = ins("INSERT INTO pilots (name, folder) VALUES ('Wrench One', 'Wrench One')");
    ins('INSERT INTO pilot_tags VALUES (?, ?)', csr, tag('CSR'));
    ins('INSERT INTO pilot_tags VALUES (?, ?)', mech, tag('Mechanic'));
    const whmis = ins("INSERT INTO training_items (name, section_id, rule) VALUES ('WHMIS', (SELECT id FROM sections WHERE num = '02'), 'initial')");
    ins('INSERT INTO item_any_tags VALUES (?, ?)', whmis, tag('Training Records'));
    ins("INSERT INTO reminder_rules (name, scope_type, scope_value, recipients, channels, message) VALUES ('Office', 'tag', 'HR', '[]', '[]', 'x')");
    db.close();

    const up = openDb(dir);
    expect(up.pragma('foreign_key_check')).toEqual([]);
    const names = (sql: string, ...a: unknown[]) => (up.prepare(sql).all(...a) as { name: string }[]).map((r) => r.name).sort();
    expect(names("SELECT name FROM tags WHERE kind = 'independent' AND category = 'Job'")).toEqual(['Flight Follower', 'Flight Ops Staff', 'Mechanic', 'Pilot', 'Ramp Attendant']);
    const held = (id: number) => names('SELECT t.name FROM pilot_tags x JOIN tags t ON t.id = x.tag_id WHERE x.pilot_id = ?', id);
    expect(held(csr)).toEqual(['Flight Ops Staff']);
    expect(held(mech)).toEqual(['Mechanic']); // someone holds it: kept, for an admin to sort out
    expect(names('SELECT t.name FROM item_any_tags x JOIN tags t ON t.id = x.tag_id WHERE x.item_id = ?', whmis)).toEqual(['Flight Ops Staff']);
    expect(up.prepare("SELECT scope_value FROM reminder_rules WHERE name = 'Office'").get()).toEqual({ scope_value: 'Flight Ops Staff' });
    // Maintenance keeps the Mechanic job, so it stays; Medical and Administration are empty and go.
    expect(names('SELECT name FROM departments')).toEqual(['Flight Operations', 'Maintenance']);
    expect(names("SELECT t.name FROM department_jobs j JOIN tags t ON t.id = j.job_id JOIN departments d ON d.id = j.department_id WHERE d.name = 'Flight Operations'")).toEqual(['Flight Follower', 'Flight Ops Staff', 'Pilot', 'Ramp Attendant']);
    up.close();
  });
});

