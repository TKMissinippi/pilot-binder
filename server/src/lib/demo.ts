// Demo and staging data: the real catalogue of training items with made-up pilots and dates.
// Never run against production (the script refuses when PB_ENV=production).
import { fillKinds } from './itemKinds.js';
import { linkRules } from './validityRules.js';
import { carsEssential } from './cars.js';
import catalog from '../demo/catalog.json' with { type: 'json' };
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { hashPassword } from '../security/auth.js';
import { folderName, setPilotTags, setProfile } from './pilots.js';
import { tagsForPositions } from './tags.js';
import { syncAllPilots } from './assignment.js';
import { createRecord, decideRecord } from './records.js';
import { binderFor } from './binder.js';
import { iso, parse, today as todayFn } from '../rules/dates.js';
import { updateSettings } from './settings.js';
import type { RuleKind } from '../rules/engine.js';

// The demo accounts' password. The hosted beta sets its own, secret one (PB_DEMO_PASSWORD, made by Render and shown
// on /beta/help behind the access code), so the password in this public repository opens nothing on the internet
// (IT security review, Dec 2026). Local development and the tests use the default.
export const DEMO_PASSWORD = process.env.PB_DEMO_PASSWORD || 'Demo-binder-2026!';
const PILOTS: [string, string[], string][] = [
  ['Avery Tremblay', ['BE20 Captain', 'Medevac'], '1968-04-12'],
  ['Jordan Beaulieu', ['BE20 F/O', 'C208B F/O'], '1991-09-03'],
  ['Sam Okafor', ['C550 Captain', 'Garmin'], '1979-01-22'],
  ['Riley Desjarlais', ['C208B Captain', 'BE20 F/O', 'Right seat'], '1985-06-30'],
  ['Morgan Lavallee', ['BE20 F/O', 'Medevac'], '1996-11-17'],
  ['Casey Nakamura', ['C550 F/O', 'Pro Line'], '1993-02-08'],
  ['Devon McKay', ['C550 Captain', 'Pro Line', 'Right seat'], '1972-07-25'],
  ['Taylor Fontaine', ['C208B F/O'], '1998-03-14'],
  ['Alex Gauthier', ['BE20 Captain'], '1983-12-01'],
  // Flight Operations staff who are not (only) pilots, so the Library's shelves have more than pilots on them.
  ['Jamie Cook', ['Pilot'], '2000-05-09'],
  ['Pat Linklater', ['Ramp Attendant'], '1994-08-21'],
  ['Robin Bear', ['Flight Follower'], '1988-10-02'],
  ['Quinn Harper', ['C208B F/O', 'Ramp Attendant'], '1997-01-30'],
  ['Kerry Spence', ['Flight Ops Staff'], '1990-04-18'],
];

function rng(seed: number) { return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648); }
const addDays = (d: string, n: number) => iso(new Date(parse(d).getTime() + n * 86_400_000));

export async function seedDemo(db: DB, key: Buffer, o: { today?: string } = {}) {
  const today = o.today ?? todayFn();
  const tag = (n: string) => (db.prepare('SELECT id FROM tags WHERE name = ?').get(n) as { id: number }).id;
  const section = (num: string) => (db.prepare('SELECT id FROM sections WHERE num = ?').get(num) as { id: number }).id;
  const pw = await hashPassword(DEMO_PASSWORD);
  const user = (email: string, name: string, role: string, fleet: string | null = null) => {
    const ex = db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number } | undefined;
    if (ex) return ex.id;
    return Number(db.prepare("INSERT INTO users (email, name, role, fleet, status, password_hash) VALUES (?,?,?,?, 'active', ?)").run(email, name, role, fleet, pw).lastInsertRowid);
  };
  return db.transaction(() => {
    for (const it of catalog as { name: string; section: string; rule: RuleKind; months: number | null; strict: boolean; any: string[]; all: string[]; personal: boolean }[]) {
      if (db.prepare('SELECT 1 FROM training_items WHERE name = ?').get(it.name)) continue;
      const id = Number(db.prepare('INSERT INTO training_items (name, section_id, rule, months, strict, essential, personal) VALUES (?,?,?,?,?,?,?)').run(it.name, section(it.section), it.rule, it.months, +it.strict, +!!carsEssential(it.name), +it.personal).lastInsertRowid);
      for (const t of it.any) db.prepare('INSERT OR IGNORE INTO item_any_tags VALUES (?,?)').run(id, tag(t));
      for (const t of it.all) db.prepare('INSERT OR IGNORE INTO item_all_tags VALUES (?,?)').run(id, tag(t));
    }
    fillKinds(db);
    linkRules(db);
    const admin = user('admin@demo.local', 'Demo Admin', 'admin');
    const chief = user('chief@demo.local', 'Demo Chief Pilot', 'chief_pilot');
    user('tc.be20@demo.local', 'Demo Training Captain (BE20)', 'training_captain', 'BE20');
    const aud = user('auditor@demo.local', 'Demo Inspector', 'auditor');
    db.prepare('UPDATE users SET access_expires_at = ? WHERE id = ?').run(`${addDays(today, 30)}T23:59:59.000Z`, aud);
    const r = rng(7);
    let n = 0;
    for (const [name, tags, dob] of PILOTS) {
      if (db.prepare('SELECT 1 FROM pilots WHERE name = ?').get(name)) continue;
      n++;
      const uid = user(`pilot${n}@demo.local`, name, 'pilot');
      const pid = Number(db.prepare('INSERT INTO pilots (user_id, name, folder, licence_type, single_pilot_pax, onboarded_at) VALUES (?,?,?,?,?,?)')
        .run(uid, name, folderName(db, name), n % 3 === 0 ? 'ATPL' : 'CPL', tags.some((t) => t.startsWith('C208B Captain')) ? 1 : 0, addDays(today, -400 - Math.floor(r() * 2000))).lastInsertRowid);
      setProfile(db, key, pid, { dob, phone: `204-555-01${String(n).padStart(2, '0')}`, base: n % 2 ? 'Winnipeg' : 'Thompson', emergencyName: 'Emergency Contact', emergencyPhone: '204-555-0199' });
      const positions = tags.filter((t) => / (Captain|F\/O)$/.test(t));
      setPilotTags(db, pid, tagsForPositions(db, positions, tags.filter((t) => !positions.includes(t))));
    }
    syncAllPilots(db, 'Demo data');
    // Approved history for every assigned item, with a few coming due, expired or missing so the dashboard is realistic.
    const pilots = db.prepare('SELECT id FROM pilots').all() as { id: number }[];
    for (const p of pilots) {
      for (const it of binderFor(db, p.id, today)) {
        if (it.record || it.pending) continue;
        const roll = r();
        if (roll < 0.04 && it.rule !== 'medical') continue; // missing
        let completedOn: string | undefined; let documentExpiry: string | undefined;
        const near = roll > 0.93 ? Math.floor(r() * 75) - 10 : null;
        if (it.rule === 'recurrent') completedOn = near != null ? addDays(today, near - (it.months ?? 12) * 30) : addDays(today, -Math.floor(r() * ((it.months ?? 12) * 30 - 150)) - 20);
        else if (it.rule === 'medical') completedOn = addDays(today, near != null ? near - 330 : -Math.floor(r() * 200) - 20);
        else if (it.rule === 'document') { completedOn = addDays(today, -Math.floor(r() * 2000) - 100); documentExpiry = addDays(today, near ?? Math.floor(r() * 1500) + 120); }
        else completedOn = addDays(today, -Math.floor(r() * 2400) - 30);
        try {
          const rec = createRecord(db, key, { pilotId: p.id, itemId: it.itemId, completedOn, documentExpiry, note: 'Demo data' }, chief);
          decideRecord(db, rec.id, admin, true);
        } catch { /* e.g. a rule that needs more facts; leave it missing */ }
      }
    }
    // Two submissions waiting for approval, as if sent from the phone.
    const first = pilots[1];
    const due = binderFor(db, first.id, today).filter((i) => i.rule === 'recurrent').slice(0, 2);
    const pilotUser = (db.prepare('SELECT user_id FROM pilots WHERE id = ?').get(first.id) as { user_id: number }).user_id;
    for (const it of due) createRecord(db, key, { pilotId: first.id, itemId: it.itemId, completedOn: addDays(today, -3), note: 'Sent from phone' }, pilotUser);
    updateSettings(db, { twoStepStaff: false });
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('demo', ?)").run(JSON.stringify({ at: nowIso(), today }));
    return { pilots: pilots.length, password: DEMO_PASSWORD };
  })();
}
