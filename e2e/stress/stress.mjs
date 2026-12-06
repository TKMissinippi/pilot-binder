// Multi-user stress test. Starts a throwaway Pilot Binder with a full crew of made-up pilots and staff, then
// has them all use it at once, the way a deadline morning looks:
//   1. rush        everyone signs in within a few seconds and opens their first screens
//   2. deadline    every pilot scans and sends documents at the same time, while staff browse and approve
//   3. collisions  several admins approve the same item at the same moment; two admins change the same pilot's
//                  tags at once; a pilot double-taps Send
//   4. steady      ordinary mixed use for a while, with the nightly backup and the reminders running underneath
// Then it stops the server and checks the data: nothing approved twice, tags and training in step, every document
// stored and readable, the audit chain intact, the database file healthy.
//
//   node e2e/stress/stress.mjs [--scale 1] [--steady 90] [--shared-ip] [--uploads 3]
//     --scale      1 = the real size (50 pilots, 5 admins and chief pilots, 3 training captains); 5 = five times that
//     --shared-ip  everyone comes from one address, like a crew room on one Wi-Fi or a single gateway
//     --out-name   write to e2e/.state/stress-<name> instead of e2e/.state/stress
// Exits 1 if anything failed. Report: e2e/.state/stress/report.md (and report.json).
import { spawn, execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const dist = path.join(root, 'server', 'dist');
if (!fs.existsSync(path.join(dist, 'index.js'))) throw new Error('Build first: npm run build (from the repository root).');

// ---------- options ----------
const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i < 0 ? def : argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[i + 1]; };
const SCALE = Number(opt('scale', 1));
const STEADY_S = Number(opt('steady', 90));
const SHARED_IP = !!opt('shared-ip', false);
const UPLOADS = Number(opt('uploads', 3));
const PORT = Number(opt('port', 8566));
const N_PILOTS = Math.round(50 * SCALE);
const N_ADMINS = Math.max(2, Math.round(3 * SCALE));
const N_CHIEFS = Math.max(1, Math.round(2 * SCALE));
const N_TCS = Math.max(1, Math.round(3 * SCALE));
// What "slow" means here: a screen that takes more than this to load at the 95th percentile.
const P95_LIMIT_MS = Number(opt('p95-limit', 2000));
const STALL_LIMIT_MS = Number(opt('stall-limit', 3000));

const OUT_NAME = opt('out-name', '');
const out = path.join(root, 'e2e', '.state', OUT_NAME ? `stress-${OUT_NAME}` : 'stress');
const dataDir = path.join(out, 'data');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const BASE = `http://127.0.0.1:${PORT}`;
const PW = 'Demo-binder-2026!';
const env = {
  ...process.env,
  PB_ENV: 'test',
  PB_MASTER_KEY: crypto.randomBytes(32).toString('base64'),
  PB_DATA_DIR: dataDir,
  PB_BACKUP_DIR: path.join(out, 'backups'),
  PB_HOST: '127.0.0.1',
  PB_PORT: String(PORT),
  PB_PUBLIC_URL: BASE,
  PB_DEV_INSECURE_COOKIES: 'true',
  // Each simulated phone or PC has its own address (X-Forwarded-For through one trusted proxy), unless --shared-ip.
  PB_TRUST_PROXY: 'true',
  PB_STORAGE: 'local',
  PB_AUTH_MODES: 'local',
  PB_AV_SCAN: 'command',
  PB_AV_COMMAND: `"${process.execPath}" "${path.join(root, 'e2e', 'fake-av.mjs')}" {file}`,
};

const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => sleep(Math.random() * ms);
const pick = (a) => a[Math.floor(Math.random() * a.length)];

// ---------- set up and start ----------
log(`Seeding ${N_PILOTS} pilots, ${N_ADMINS} admins, ${N_CHIEFS} chief pilots, ${N_TCS} training captains...`);
const seeded = JSON.parse(execFileSync(process.execPath, [path.join(here, 'setup.mjs'), N_PILOTS, N_ADMINS, N_CHIEFS, N_TCS], { env, encoding: 'utf8' }).trim().split('\n').pop());
log('Seeded', seeded);

const serverLog = fs.createWriteStream(path.join(out, 'server.log'));
const server = spawn(process.execPath, [path.join(dist, 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stdout.pipe(serverLog);
let serverErr = '';
server.stderr.on('data', (d) => { serverErr += d; serverLog.write(d); });
let serverExit = null;
server.on('exit', (code, sig) => { serverExit = { code, sig, at: Date.now() }; });
for (let i = 0; ; i++) {
  try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch {}
  if (serverExit || i > 120) throw new Error(`Server did not start: ${serverErr}`);
  await sleep(250);
}
// Let the first scheduler pass (5 s after start) finish, so the jobs can be re-armed during the load.
await sleep(6000);

// ---------- measurement ----------
const stats = new Map(); // op -> { ms: [], status: {} }
const failures = [];     // unexpected results, with detail
function note(op, ms, status) {
  let s = stats.get(op);
  if (!s) stats.set(op, (s = { ms: [], status: {} }));
  s.ms.push(ms);
  s.status[status] = (s.status[status] ?? 0) + 1;
}
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

let ipSeq = 0;
const SHARED = '10.20.30.40';
class Client {
  constructor(email, role) { this.email = email; this.role = role; this.ip = SHARED_IP ? SHARED : `10.${(++ipSeq >> 8) & 255}.${ipSeq & 255}.7`; this.cookie = ''; }
  async call(op, method, url, body, { form, expect = [200], timeout = 60_000 } = {}) {
    const headers = { 'x-pb-request': '1', 'x-forwarded-for': this.ip };
    if (this.cookie) headers.cookie = this.cookie;
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const t0 = performance.now();
    let status = 'error'; let json = null;
    try {
      const r = await fetch(`${BASE}/api${url}`, { method, headers, body: payload, signal: AbortSignal.timeout(timeout) });
      status = r.status;
      const set = r.headers.getSetCookie?.() ?? [];
      for (const c of set) { const v = c.split(';')[0]; if (v.startsWith('pb_session=')) this.cookie = v.endsWith('=') ? '' : v; }
      const ct = r.headers.get('content-type') ?? '';
      json = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
    } catch (e) {
      status = e.name === 'TimeoutError' ? 'timeout' : 'network';
      json = { error: e.message };
    }
    const ms = performance.now() - t0;
    note(op, ms, status);
    if (!expect.includes(status)) failures.push({ op, method, url, who: this.email, status, body: typeof json?.error === 'string' ? json.error : undefined });
    return { status, body: json, ms };
  }
  async signIn() {
    const r = await this.call('sign in', 'POST', '/auth/signin', { email: this.email, password: PW });
    return r.status === 200;
  }
}

// Documents as the phone sends them: a camera scan (JPEG, 1 to 2.5 MB) or a multi-page PDF.
const pdfLib = await import(pathToFileURL(createRequire(path.join(root, 'server', 'package.json')).resolve('pdf-lib')).href);
async function makePdf() {
  const doc = await pdfLib.PDFDocument.create();
  for (let i = 0; i < 3; i++) doc.addPage([612, 792]).drawText(`Stress test certificate ${crypto.randomUUID()} page ${i + 1}`, { x: 50, y: 700, size: 12 });
  return Buffer.from(await doc.save());
}
function makeJpeg() {
  const b = crypto.randomBytes(1_000_000 + Math.floor(Math.random() * 1_500_000));
  b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xe0;
  return b;
}
const today = (off = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Winnipeg', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + off * 86_400_000));

// Made once and varied per send (a different tail, so each is a different file), to keep the load generator's
// own work small: it shares the machine with the server.
const POOL = { pdf: await Promise.all([...Array(8)].map(makePdf)), jpeg: [...Array(12)].map(makeJpeg) };
async function makeScan() {
  const isPdf = Math.random() < 0.4;
  const src = pick(isPdf ? POOL.pdf : POOL.jpeg);
  const data = Buffer.concat([src, Buffer.from(isPdf ? `\n%${crypto.randomUUID()}\n` : crypto.randomBytes(16))]);
  return { isPdf, data };
}
async function submit(c, item, opName = 'send document', scan) {
  const fd = new FormData();
  const { isPdf, data } = scan ?? await makeScan();
  fd.set('itemId', String(item.itemId));
  if (item.rule === 'document') fd.set('documentExpiry', today(700));
  else fd.set('completedOn', today(-(scan ? 1 : Math.floor(Math.random() * 10))));
  fd.set('file', new Blob([data], { type: isPdf ? 'application/pdf' : 'image/jpeg' }), isPdf ? 'scan.pdf' : 'scan.jpg');
  return c.call(opName, 'POST', '/my/submit', undefined, { form: fd, timeout: 120_000 });
}

// The event loop probe: if the server is busy with one request, everyone waits. Measures how long.
// It runs in a worker thread with its own event loop. On the test's main thread a reading also counted the time
// the load generator itself was busy (building multi-megabyte uploads, reading 50-binder library answers), and on a
// two-core runner that alone came to 3 s while the server answered other health checks in under 300 ms.
const stalls = [];
const stallLog = [];
const probe = new Worker(`
  const { parentPort } = require('node:worker_threads');
  let probing = true;
  parentPort.on('message', () => { probing = false; });
  (async () => {
    while (probing) {
      const t0 = performance.now();
      try { await fetch(${JSON.stringify(`${BASE}/healthz`)}, { signal: AbortSignal.timeout(30_000) }); } catch {}
      parentPort.postMessage({ at: Date.now(), ms: performance.now() - t0 });
      await new Promise((r) => setTimeout(r, 200));
    }
    parentPort.close();
  })();
`, { eval: true });
probe.on('message', (x) => { stalls.push(x.ms); stallLog.push(x); });
const probeDone = new Promise((r) => probe.once('exit', r));
const rss = [];
const rssTimer = setInterval(() => {
  try { const m = /VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${server.pid}/status`, 'utf8')); if (m) rss.push(Number(m[1]) / 1024); } catch {}
}, 1000);

// ---------- the people ----------
const pilots = [...Array(Math.min(9, N_PILOTS))].map((_, i) => new Client(`pilot${i + 1}@demo.local`, 'pilot'))
  .concat([...Array(Math.max(0, N_PILOTS - 9))].map((_, i) => new Client(`load${i + 1}@stress.local`, 'pilot')));
const admins = [new Client('admin@demo.local', 'admin'), ...[...Array(N_ADMINS)].map((_, i) => new Client(`admin${i + 1}@stress.local`, 'admin'))];
const chiefs = [new Client('chief@demo.local', 'chief_pilot'), ...[...Array(N_CHIEFS)].map((_, i) => new Client(`chief${i + 1}@stress.local`, 'chief_pilot'))];
const tcs = [new Client('tc.be20@demo.local', 'training_captain'), ...[...Array(N_TCS)].map((_, i) => new Client(`tc${i + 1}@stress.local`, 'training_captain'))];
const staff = [...admins, ...chiefs, ...tcs];
const everyone = [...pilots, ...staff];
const phases = [];
let rearmedAt = new Date().toISOString();
async function phase(name, fn) {
  log(`Phase: ${name}`);
  const t0 = Date.now(); const before = failures.length;
  const detail = await fn();
  const longest = Math.round(Math.max(0, ...stallLog.filter((x) => x.at >= t0).map((x) => x.ms)));
  phases.push({ name, seconds: Math.round((Date.now() - t0) / 100) / 10, newFailures: failures.length - before, longestFreezeMs: longest, detail });
  log(`  done in ${phases.at(-1).seconds}s, ${phases.at(-1).newFailures} unexpected results`);
}

async function staffBrowse(c) {
  if (c.role !== 'training_captain') await c.call('dashboard', 'GET', '/dashboard');
  const list = await c.call('library (pilot list)', 'GET', '/pilots');
  if (Array.isArray(list.body) && list.body.length) {
    const p = pick(list.body);
    await c.call('open a binder', 'GET', `/pilots/${p.id}`);
  }
}
async function staffApprove(c, max = 3) {
  const q = await c.call('approval queue', 'GET', '/approvals');
  if (!Array.isArray(q.body)) return 0;
  const mine = q.body.filter((r) => r.canApprove).sort(() => Math.random() - 0.5).slice(0, max);
  let n = 0;
  for (const r of mine) {
    if (r.document_id && Math.random() < 0.5) await c.call('view a document', 'GET', `/documents/${r.document_id}`);
    // Someone else may have just approved it: that is a normal 400 "already decided", not a failure.
    const d = await c.call('approve', 'POST', `/records/${r.id}/decide`, { approve: true }, { expect: [200, 400] });
    if (d.status === 400 && !/already been decided/.test(d.body?.error ?? '')) failures.push({ op: 'approve', status: 400, body: d.body?.error, who: c.email });
    if (d.status === 200) n++;
  }
  return n;
}

// ---------- phases ----------
await phase('1. rush: everyone signs in at once', async () => {
  const ok = await Promise.all(everyone.map(async (c) => {
    await jitter(3000);
    if (!(await c.signIn())) return false;
    if (c.role === 'pilot') {
      await Promise.all([c.call('me', 'GET', '/me'), c.call('my binder', 'GET', '/my/binder'), c.call('my notifications', 'GET', '/my/notifications'), c.call('my submissions', 'GET', '/my/submissions')]);
    } else {
      await c.call('me', 'GET', '/me');
      await staffBrowse(c);
      await c.call('approval queue', 'GET', '/approvals');
    }
    return true;
  }));
  return { signedIn: ok.filter(Boolean).length, of: everyone.length };
});

await phase(`2. deadline: every pilot sends ${UPLOADS} documents at once while staff approve`, async () => {
  let uploading = true; let approved = 0; let sent = 0;
  const staffLoops = staff.map(async (c) => {
    while (uploading) { await staffBrowse(c); approved += await staffApprove(c); await jitter(1500); }
  });
  await Promise.all(pilots.map(async (c) => {
    if (!c.cookie) return;
    await jitter(5000);
    const b = await c.call('my binder', 'GET', '/my/binder');
    const items = (b.body?.items ?? []).slice(0, UPLOADS);
    for (const it of items) { const r = await submit(c, it); if (r.status === 200) sent++; await jitter(1500); }
    await c.call('my submissions', 'GET', '/my/submissions');
  }));
  uploading = false;
  await Promise.all(staffLoops);
  return { sent, approvedDuringUploads: approved };
});

await phase('3. collisions: same item, same pilot, same moment', async () => {
  const deciders = [...admins, ...chiefs];
  const q = await deciders[0].call('approval queue', 'GET', '/approvals');
  const targets = (Array.isArray(q.body) ? q.body : []).filter((r) => r.canApprove).slice(0, 20);
  let doubleApproved = 0; let noneApproved = 0; let lost500 = 0;
  await Promise.all(targets.map(async (r) => {
    const four = [deciders[0], deciders[1 % deciders.length], deciders[2 % deciders.length]];
    const res = await Promise.all([
      ...four.map((c) => c.call('approve (collision)', 'POST', `/records/${r.id}/decide`, { approve: true }, { expect: [200, 400, 403] })),
      deciders[3 % deciders.length].call('approve batch (collision)', 'POST', '/records/approve-batch', { ids: [r.id] }),
    ]);
    const wins = res.slice(0, 3).filter((x) => x.status === 200).length + (res[3].body?.approved ?? 0);
    lost500 += res.filter((x) => typeof x.status !== 'number' || x.status >= 500).length;
    if (wins > 1) doubleApproved++;
    if (wins === 0) noneApproved++;
  }));
  if (doubleApproved) failures.push({ op: 'approve (collision)', status: 'double', body: `${doubleApproved} records approved more than once` });
  if (noneApproved) failures.push({ op: 'approve (collision)', status: 'none', body: `${noneApproved} records approved by nobody` });

  // Two admins change the same pilot's tags at the same moment, and a third presses Sync.
  const tagList = (await admins[0].call('tags', 'GET', '/tags')).body ?? [];
  const tagId = (n) => tagList.find((t) => t.name === n)?.id;
  const list = (await admins[0].call('library (pilot list)', 'GET', '/pilots')).body ?? [];
  const victims = list.slice(0, 10);
  let tagMismatch = 0;
  await Promise.all(victims.map(async (p) => {
    const base = p.tags.map((t) => t.id);
    const a = [...new Set([...base, tagId('Medevac')].filter(Boolean))];
    const b = [...new Set([...base.filter((id) => id !== tagId('Medevac')), tagId('Right seat')].filter(Boolean))];
    const c2 = admins[1 % admins.length];
    await Promise.all([
      admins[0].call('change tags (collision)', 'PUT', `/pilots/${p.id}/tags`, { tagIds: a }),
      c2.call('change tags (collision)', 'PUT', `/pilots/${p.id}/tags`, { tagIds: b }),
      chiefs[0].call('sync training (collision)', 'POST', `/pilots/${p.id}/sync`, {}, { expect: [200, 403] }),
    ]);
    const after = (await admins[0].call('open a binder', 'GET', `/pilots/${p.id}`)).body;
    const now = (after?.tags ?? []).filter((t) => t.how === 'given').map((t) => t.id).sort((x, y) => x - y);
    const same = (x) => JSON.stringify([...x].sort((m, n) => m - n)) === JSON.stringify(now);
    if (!same(a) && !same(b)) tagMismatch++;   // a mix of the two edits would be a torn write
    const preview = (await admins[0].call('tags preview', 'POST', `/pilots/${p.id}/tags/preview`, { tagIds: now })).body;
    if (Array.isArray(preview) && preview.length) tagMismatch++;
  }));
  if (tagMismatch) failures.push({ op: 'change tags (collision)', status: 'drift', body: `${tagMismatch} pilots' training out of step with their tags` });

  // A pilot double-taps Send: the same item twice, at the same moment.
  const tappers = pilots.filter((c) => c.cookie).slice(0, 10);
  let duplicates = 0;
  await Promise.all(tappers.map(async (c) => {
    const items = (await c.call('my binder', 'GET', '/my/binder')).body?.items ?? [];
    const it = items.find((i) => !i.pending) ?? items[0];
    if (!it) return;
    const scan = await makeScan();
    const [x, y] = await Promise.all([submit(c, it, 'send document (double tap)', scan), submit(c, it, 'send document (double tap)', scan)]);
    if (x.status === 200 && y.status === 200 && x.body.recordId !== y.body.recordId) duplicates++;
  }));
  if (duplicates) failures.push({ op: 'send document (double tap)', status: 'duplicate', body: `${duplicates} double taps filed twice` });
  return { approvalTargets: targets.length, doubleApproved, noneApproved, serverErrors: lost500, tagPilots: victims.length, tagMismatch, doubleTapDuplicates: duplicates };
});

await phase(`4. steady: ${STEADY_S}s of ordinary use, with the nightly backup and reminders running`, async () => {
  // Re-arm the daily jobs: the server's next once-a-minute check runs the backup and the reminders mid-load.
  const Database = createRequire(path.join(root, 'server', 'package.json'))('better-sqlite3');
  const side = new Database(path.join(dataDir, 'binder.db'));
  side.pragma('busy_timeout = 5000');
  const hour = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Winnipeg', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  const s = JSON.parse(side.prepare("SELECT value FROM settings WHERE key = 'app'").get()?.value ?? '{}');
  side.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify({ ...s, backupHour: hour, reminderHour: hour }));
  side.prepare("DELETE FROM settings WHERE key IN ('job.nightly', 'job.reminders')").run();
  side.close();
  rearmedAt = new Date().toISOString();
  const until = Date.now() + STEADY_S * 1000;
  let sent = 0;
  await Promise.all([
    ...pilots.filter((c) => c.cookie).map(async (c) => {
      await jitter(5000);
      while (Date.now() < until) {
        const roll = Math.random();
        if (roll < 0.5) await c.call('my binder', 'GET', '/my/binder');
        else if (roll < 0.7) await c.call('my notifications', 'GET', '/my/notifications');
        else if (roll < 0.8) await c.call('my profile', 'GET', '/my/profile');
        else if (roll < 0.9) await c.call('my submissions', 'GET', '/my/submissions');
        else {
          const items = (await c.call('my binder', 'GET', '/my/binder')).body?.items ?? [];
          if (items.length && (await submit(c, pick(items))).status === 200) sent++;
        }
        await sleep(2000 + Math.random() * 6000);
      }
    }),
    ...staff.map(async (c) => {
      while (Date.now() < until) {
        await staffBrowse(c);
        if (Math.random() < 0.5) await staffApprove(c, 2);
        if (c.role === 'admin' && Math.random() < 0.1) await c.call('audit log', 'GET', '/audit');
        await sleep(1000 + Math.random() * 3000);
      }
    }),
  ]);
  return { sent };
});

// Wait for the scheduled jobs if they are still going (backups take a moment).
const Database = createRequire(path.join(root, 'server', 'package.json'))('better-sqlite3');
for (let i = 0; i < 90; i++) {
  const db = new Database(path.join(dataDir, 'binder.db'), { readonly: true });
  const marks = db.prepare("SELECT key FROM settings WHERE key IN ('job.nightly', 'job.reminders')").all().length;
  const backup = db.prepare("SELECT value FROM settings WHERE key = 'backup.last'").get();
  db.close();
  if (marks === 2 && backup && JSON.parse(backup.value).at > rearmedAt) break;
  await sleep(2000);
}
probe.postMessage('stop');
await probeDone;
clearInterval(rssTimer);
const aliveAtEnd = !serverExit && (await fetch(`${BASE}/healthz`).then((r) => r.ok, () => false));
server.kill('SIGTERM');
await new Promise((r) => (serverExit ? r() : server.on('exit', r)));
await new Promise((r) => serverLog.end(r));

// ---------- data checks ----------
const load = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { verifyAuditChain } = await load('security/audit.js');
const { previewSync } = await load('lib/assignment.js');
const { makeDocuments } = await load('lib/documents.js');
const { makeStore } = await load('storage/index.js');
const { loadConfig } = await load('config.js');
Object.assign(process.env, env);
const cfg = loadConfig();
const db = new Database(path.join(dataDir, 'binder.db'));
const checks = [];
const check = (name, ok, detail = '') => checks.push({ name, ok: !!ok, detail: String(detail) });
check('Database file is healthy (PRAGMA integrity_check)', db.pragma('integrity_check', { simple: true }) === 'ok', db.pragma('integrity_check', { simple: true }));
check('No broken links between tables (PRAGMA foreign_key_check)', db.pragma('foreign_key_check').length === 0, `${db.pragma('foreign_key_check').length} rows`);
const twice = db.prepare("SELECT pilot_id, item_id, COUNT(*) n FROM records WHERE status = 'approved' GROUP BY pilot_id, item_id HAVING n > 1").all();
check('At most one current (approved) record per pilot and item', twice.length === 0, `${twice.length} pilot/item pairs with two`);
const selfApproved = db.prepare('SELECT COUNT(*) n FROM records WHERE decided_by = entered_by').get().n;
check('Nobody approved their own record', selfApproved === 0, `${selfApproved}`);
const decidedTwice = db.prepare("SELECT entity_id, COUNT(*) n FROM audit_log WHERE action IN ('record.approved','record.rejected') GROUP BY entity_id HAVING n > 1").all();
check('Each record decided once in the audit log', decidedTwice.length === 0, decidedTwice.slice(0, 5).map((r) => `record ${r.entity_id} x${r.n}`).join(', '));
const drift = db.prepare("SELECT id FROM pilots WHERE status = 'active'").all().filter((p) => previewSync(db, p.id).length > 0);
check("Every pilot's training matches their tags", drift.length === 0, `${drift.length} pilots out of step`);
const chain = verifyAuditChain(db);
check('Audit log chain intact', chain.ok, `${chain.checked} entries${chain.brokenAt ? `, broken at ${chain.brokenAt}` : ''}`);
const staged = db.prepare("SELECT COUNT(*) n FROM documents WHERE state = 'staged'").get().n;
check('Every document reached the store', staged === 0, `${staged} still staged`);
const orphans = db.prepare('SELECT COUNT(*) n FROM records r LEFT JOIN documents d ON d.id = r.document_id WHERE r.document_id IS NOT NULL AND d.id IS NULL').get().n;
check('Every record points at a real document', orphans === 0, `${orphans}`);
const docs = makeDocuments({ db, dataDir, key: cfg.masterKey, store: makeStore(cfg) });
const ids = db.prepare('SELECT id FROM documents ORDER BY id').all().map((r) => r.id);
let unreadable = 0;
for (const id of ids) { try { await docs.read(id); } catch { unreadable++; } }
check('Every document reads back and matches its checksum', unreadable === 0, `${ids.length} documents, ${unreadable} unreadable`);
const backup = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'backup.last'").get()?.value ?? '{}');
check('Nightly backup ran under load and passed its trial restore', backup.ok === true && backup.verified === true, backup.error ?? (backup.checks ?? []).filter((c) => !c.ok).map((c) => c.name).join(', '));
const reminders = db.prepare("SELECT value FROM settings WHERE key = 'job.reminders'").get();
const notices = db.prepare('SELECT COUNT(*) n FROM notifications').get().n;
const dupNotices = db.prepare('SELECT dedupe_key, COUNT(*) n FROM notifications WHERE dedupe_key IS NOT NULL GROUP BY dedupe_key HAVING n > 1').all().length;
check('Reminders ran under load, none sent twice', !!reminders && dupNotices === 0, `${notices} notifications, ${dupNotices} duplicated`);
db.close();

const logLines = fs.readFileSync(path.join(out, 'server.log'), 'utf8').split('\n');
const serverErrors = logLines.filter((l) => /"level":(50|60)/.test(l));
check('Server stayed up the whole time', aliveAtEnd, serverExit ? `exited ${JSON.stringify(serverExit)}` : '');
check('Server logged no errors', serverErrors.length === 0, serverErrors.slice(0, 3).map((l) => { try { const j = JSON.parse(l); return `${j.msg} ${j.err?.message ?? ''}`; } catch { return l.slice(0, 200); } }).join(' | '));

// ---------- results ----------
const all = [...stats.values()].flatMap((s) => s.ms);
const interactive = [...stats.entries()].filter(([op]) => !op.startsWith('send document') && op !== 'sign in').flatMap(([, s]) => s.ms);
const statusTotals = {};
for (const s of stats.values()) for (const [k, v] of Object.entries(s.status)) statusTotals[k] = (statusTotals[k] ?? 0) + v;
const fiveHundreds = Object.entries(statusTotals).filter(([k]) => /^5/.test(k) || k === 'timeout' || k === 'network').reduce((n, [, v]) => n + v, 0);
const tooMany = statusTotals['429'] ?? 0;
check('No server errors, timeouts or dropped connections', fiveHundreds === 0, `${fiveHundreds}`);
check('Nobody was turned away by the rate limits (429)', tooMany === 0, `${tooMany}`);
check(`Screens load quickly (95% under ${P95_LIMIT_MS} ms)`, pct(interactive, 95) <= P95_LIMIT_MS, `p95 ${Math.round(pct(interactive, 95))} ms`);
check(`Server never froze for more than ${STALL_LIMIT_MS / 1000} s`, Math.max(0, ...stalls) <= STALL_LIMIT_MS, `longest wait for a health check ${Math.round(Math.max(0, ...stalls))} ms`);
check('No other unexpected answers', failures.length === 0, failures.slice(0, 5).map((f) => `${f.op} ${f.status} ${f.body ?? ''}`).join(' | '));

const rows = [...stats.entries()].sort((a, b) => b[1].ms.length - a[1].ms.length).map(([op, s]) => ({
  op, n: s.ms.length, p50: Math.round(pct(s.ms, 50)), p95: Math.round(pct(s.ms, 95)), max: Math.round(Math.max(...s.ms)),
  statuses: Object.entries(s.status).map(([k, v]) => `${k}×${v}`).join(' '),
}));
const ok = checks.every((c) => c.ok);
const report = {
  ok, at: new Date().toISOString(), scale: SCALE, sharedIp: SHARED_IP,
  people: { pilots: pilots.length, admins: admins.length, chiefs: chiefs.length, trainingCaptains: tcs.length },
  seeded, phases, requests: all.length, statusTotals,
  latency: { p50: Math.round(pct(interactive, 50)), p95: Math.round(pct(interactive, 95)), p99: Math.round(pct(interactive, 99)), max: Math.round(Math.max(0, ...interactive)) },
  stallMs: { p95: Math.round(pct(stalls, 95)), max: Math.round(Math.max(0, ...stalls)) },
  serverMemoryMb: { peak: Math.round(Math.max(0, ...rss)), end: Math.round(rss.at(-1) ?? 0) },
  checks, endpoints: rows, failures: failures.slice(0, 200),
};
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
const md = [
  `# Stress test: ${ok ? 'PASSED' : 'FAILED'}`, '',
  `${report.people.pilots} pilots, ${report.people.admins} admins, ${report.people.chiefs} chief pilots, ${report.people.trainingCaptains} training captains (scale ${SCALE}${SHARED_IP ? ', all from one network address' : ''}). ${all.length} requests.`, '',
  `Screens: half load in ${report.latency.p50} ms, 95% in ${report.latency.p95} ms, slowest ${report.latency.max} ms. Longest server freeze: ${report.stallMs.max} ms. Server memory peak: ${report.serverMemoryMb.peak} MB.`, '',
  '| Check | Result | Detail |', '|---|---|---|',
  ...checks.map((c) => `| ${c.name} | ${c.ok ? 'ok' : '**FAILED**'} | ${c.detail.replace(/\|/g, '/')} |`), '',
  '| Phase | Seconds | Unexpected | Longest freeze ms | Detail |', '|---|---|---|---|---|',
  ...phases.map((p) => `| ${p.name} | ${p.seconds} | ${p.newFailures} | ${p.longestFreezeMs} | ${JSON.stringify(p.detail).replace(/\|/g, '/')} |`), '',
  '| Action | Count | Median ms | 95% ms | Max ms | Answers |', '|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.op} | ${r.n} | ${r.p50} | ${r.p95} | ${r.max} | ${r.statuses} |`), '',
].join('\n');
fs.writeFileSync(path.join(out, 'report.md'), md);
console.log(`\n${md}`);
process.exit(ok ? 0 : 1);
