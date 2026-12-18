// Memory test of a running beta: the heavy jobs at once, as one person testing them would start them, on the hosted
// beta's memory (512 MB on Render, render.yaml). Used by the beta-image job in .github/workflows/ci.yml, where the
// container runs with --memory=512m exactly like the hosting service.
//
//   node deploy/beta/memory.mjs <base url> <access code> --container <name> [--limit <MB>] [--scan <pdf>] [--form <pdf>]
//   node deploy/beta/memory.mjs <base url> <access code> --pid <server pid> ...       (a server run without Docker)
//
// It uploads a scanned binder as a back-scan, a scanned blank form (and asks for its answer boxes, which reads it
// with OCR) and the same scan as a document of a pilot (whose text the server reads in the background), all at once,
// and waits until the back-scan has been read. It fails if the server restarted or went past --limit MB at its peak.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const [base, code] = args;
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const here = new URL('.', import.meta.url).pathname;
const scanPath = opt('scan', `${here}../../server/test/fixtures/memory/scanned-binder.pdf`);
const formPath = opt('form', `${here}../../server/test/fixtures/memory/scanned-form.pdf`);
const limit = Number(opt('limit', 430));
const container = opt('container');
const pid = opt('pid');

let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'OK  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const cookieOf = (res, name) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The server's memory now and at its peak, in MB. */
function memory() {
  if (container) {
    // cgroup v2: the container's own memory (anon: what the processes hold; the disk cache is left out, since the
    // kernel gives it back before it would stop anything). Sampled four times a second.
    const stat = execFileSync('docker', ['exec', container, 'cat', '/sys/fs/cgroup/memory.stat']).toString();
    return { now: Number(/^anon (\d+)/m.exec(stat)[1]) / 1048576, peak: NaN };
  }
  const s = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  return { now: Number(/VmRSS:\s+(\d+)/.exec(s)[1]) / 1024, peak: Number(/VmHWM:\s+(\d+)/.exec(s)[1]) / 1024 };
}
let sampled = 0;
const sampler = setInterval(() => { try { sampled = Math.max(sampled, memory().now); } catch { /* the server is gone: caught below */ } }, 250);
// A container that ran out of memory is stopped (or restarted, with a restart policy) and marked OOMKilled.
const restarts = () => (container ? execFileSync('docker', ['inspect', '-f', '{{.RestartCount}} {{.State.OOMKilled}} {{.State.Running}}', container]).toString().trim() : '0 false true');
const before = restarts();
const atStart = memory();
console.log(`memory at the start: ${atStart.now.toFixed(0)} MB`);

let r = await fetch(`${base}/beta/access`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `code=${encodeURIComponent(code)}&next=%2F` });
const gate = cookieOf(r, '__Host-pb_beta');
const H = { cookie: gate, 'x-pb-request': '1' };
r = await fetch(`${base}/api/auth/signin`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@demo.local', password: process.env.PB_DEMO_PASSWORD || 'Demo-binder-2026!' }) });
const S = { ...H, cookie: `${gate}; ${cookieOf(r, '__Host-pb_session')}` };
check(r.ok, 'the demo admin signs in');
const pilots = await (await fetch(`${base}/api/pilots`, { headers: S })).json();
const pilot = (Array.isArray(pilots) ? pilots : pilots.pilots)[0];

const upload = (url, file, name, fields = {}) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append('file', new Blob([fs.readFileSync(file)], { type: 'application/pdf' }), name);
  return fetch(`${base}${url}`, { method: 'POST', headers: S, body: fd });
};
const t0 = Date.now();
const [scan, form, doc] = await Promise.all([
  upload('/api/backscan', scanPath, 'binder.pdf').then(async (x) => ({ ok: x.ok, body: await x.json().catch(() => null) })),
  upload('/api/forms/templates/upload', formPath, 'form.pdf', { name: `Memory test ${Date.now()}` }).then(async (x) => {
    const body = await x.json().catch(() => null);
    if (!x.ok) return { ok: false, body };
    const d = await fetch(`${base}/api/forms/templates/${body.id}/detect`, { method: 'POST', headers: { ...S, 'content-type': 'application/json' }, body: '{}' });
    return { ok: d.ok, body: await d.json().catch(() => null) };
  }),
  upload(`/api/pilots/${pilot.id}/documents`, scanPath, 'binder.pdf').then(async (x) => ({ ok: x.ok, body: await x.json().catch(() => null) })),
]);
check(scan.ok, 'the back-scan uploads');
check(form.ok && Array.isArray(form.body?.fields), `the scanned form's answer boxes are found (${form.body?.fields?.length ?? 'none'})`);
check(doc.ok, 'the scan uploads as a pilot document');

let state = 'reading';
for (let i = 0; i < 600 && state === 'reading' && scan.ok; i++) {
  await sleep(1000);
  const b = await fetch(`${base}/api/backscan/${scan.body.id}`, { headers: S }).then((x) => x.json()).catch(() => null);
  state = b?.batch?.state ?? b?.state ?? 'reading';
}
check(state === 'ready', `the back-scan is read (${state}, ${((Date.now() - t0) / 1000).toFixed(0)} s)`);
await sleep(3000); // the pilot document's text is read in the background meanwhile
clearInterval(sampler);
const end = memory();
const peak = Number.isFinite(end.peak) ? Math.max(end.peak, sampled) : sampled;
console.log(`memory: ${atStart.now.toFixed(0)} MB at the start, ${peak.toFixed(0)} MB at the peak, ${end.now.toFixed(0)} MB at the end`);
check((await fetch(`${base}/healthz`).catch(() => ({ ok: false }))).ok, 'the server still answers');
check(restarts() === before && /true$/.test(before), `the server did not run out of memory or restart (${restarts()})`);
check(peak <= limit, `the peak stays within ${limit} MB (the beta has 512 MB in all)`);
if (failed) { console.log(`${failed} check(s) failed`); process.exit(1); }
console.log('Memory test passed.');
