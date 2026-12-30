// Fills a throwaway database for the stress test: the demo data plus extra made-up pilots and staff, so the
// test can run at 1x (about 50 pilots, the real size) or several times that. Uses the built server code
// (server/dist), so it seeds exactly what the app would. Never touches a real install.
//   node setup.mjs <pilots> <admins> <chiefs> <trainingCaptains>   (environment as for the server)
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '..', '..', 'server', 'dist');
const load = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { loadConfig } = await load('config.js');
const { openDb } = await load('db/db.js');
const { seedDefaults } = await load('bootstrap.js');
const { seedDemo, DEMO_PASSWORD } = await load('lib/demo.js');
const { hashPassword } = await load('security/auth.js');
const { folderName, setPilotTags, setProfile } = await load('lib/pilots.js');
const { tagsForPositions } = await load('lib/tags.js');

const [pilots = 50, admins = 3, chiefs = 2, tcs = 3] = process.argv.slice(2).map(Number);
const cfg = loadConfig();
const db = openDb(cfg.dataDir, cfg.masterKey);
seedDefaults(db);
if (db.prepare('SELECT COUNT(*) n FROM pilots').get().n) throw new Error('The stress database must start empty.');

// The crew mixes the demo data uses, so binders have the real catalogue's size and shape.
const MIXES = [
  ['BE20 Captain', 'Medevac'], ['BE20 F/O', 'C208B F/O'], ['C550 Garmin Captain'], ['C208B Captain', 'BE20 F/O', 'Right seat'],
  ['BE20 F/O', 'Medevac'], ['C550 Proline F/O'], ['C550 Proline Captain', 'C550 Garmin F/O', 'Right seat'], ['C208B F/O'], ['BE20 Captain'],
];
const FLEETS = ['BE20', 'C208B', 'C550'];
const pw = await hashPassword(DEMO_PASSWORD);
const addUser = db.prepare("INSERT INTO users (email, name, role, fleet, status, password_hash) VALUES (?,?,?,?, 'active', ?)");
db.transaction(() => {
  // The demo's own 9 pilots come from seedDemo; the rest are added here first so seedDemo gives them history too.
  for (let n = 1; n <= Math.max(0, pilots - 9); n++) {
    const name = `Load Pilot ${String(n).padStart(3, '0')}`;
    const uid = Number(addUser.run(`load${n}@stress.local`, name, 'pilot', null, pw).lastInsertRowid);
    const mix = MIXES[n % MIXES.length];
    const pid = Number(db.prepare('INSERT INTO pilots (user_id, name, folder, licence_type, single_pilot_pax, onboarded_at) VALUES (?,?,?,?,?,?)')
      .run(uid, name, folderName(db, name), n % 3 ? 'CPL' : 'ATPL', mix.includes('C208B Captain') ? 1 : 0, '2022-01-01').lastInsertRowid);
    setProfile(db, cfg.masterKey, pid, { dob: `19${60 + (n % 38)}-0${1 + (n % 9)}-1${n % 10}`, base: n % 2 ? 'Winnipeg' : 'Thompson' });
    const positions = mix.filter((t) => / (Captain|F\/O)$/.test(t));
    setPilotTags(db, pid, tagsForPositions(db, positions, mix.filter((t) => !positions.includes(t))));
  }
  for (let n = 1; n <= admins; n++) addUser.run(`admin${n}@stress.local`, `Load Admin ${n}`, 'admin', null, pw);
  for (let n = 1; n <= chiefs; n++) addUser.run(`chief${n}@stress.local`, `Load Chief ${n}`, 'chief_pilot', null, pw);
  for (let n = 1; n <= tcs; n++) addUser.run(`tc${n}@stress.local`, `Load TC ${n}`, 'training_captain', FLEETS[n % FLEETS.length], pw);
})();
const r = await seedDemo(db, cfg.masterKey);
const counts = {
  pilots: r.pilots,
  staff: db.prepare("SELECT COUNT(*) n FROM users WHERE role != 'pilot'").get().n,
  assignments: db.prepare("SELECT COUNT(*) n FROM assignments WHERE status = 'active'").get().n,
  records: db.prepare('SELECT COUNT(*) n FROM records').get().n,
};
db.close();
console.log(JSON.stringify(counts));
