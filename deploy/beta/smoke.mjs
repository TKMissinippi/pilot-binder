// Smoke test of a running beta: node deploy/beta/smoke.mjs <base url> <access code> [docker container name]
// Checks the access code gate, the banner, the demo sign-in (with its code) and data, the sample documents, and that the
// server process does not run as root. Used by the beta-image job in .github/workflows/ci.yml.
import { execFileSync } from 'node:child_process';
import { cookieOf, signIn } from './signin.mjs';

const [base, code, container] = process.argv.slice(2);
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'OK  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

let r = await fetch(`${base}/`, { redirect: 'manual' });
check(r.status === 302 && r.headers.get('location')?.startsWith('/beta/access'), 'a visitor without the code is sent to the access page');
r = await fetch(`${base}/api/dashboard`);
check(r.status === 401, 'the API refuses calls without the code');
r = await fetch(`${base}/beta/access`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=wrong-code&next=%2F' });
check(r.status === 401, 'a wrong code is refused');
r = await fetch(`${base}/beta/access`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `code=${encodeURIComponent(code)}&next=%2F` });
const gate = cookieOf(r, '__Host-pb_beta');
check(r.status === 302 && !!gate, 'the right code gives the beta cookie');
const H = { cookie: gate, 'x-pb-request': '1', 'content-type': 'application/json' };
r = await fetch(`${base}/`, { headers: { cookie: gate } });
const html = await r.text();
check(r.status === 200 && html.includes('BETA – demo data'), 'pages carry the BETA banner');
r = await fetch(`${base}/api/auth/signin`, { method: 'POST', headers: H, body: JSON.stringify({ email: 'admin@demo.local', password: process.env.PB_DEMO_PASSWORD || 'Demo-binder-2026!' }) });
check(r.ok, 'the demo admin\'s password is accepted');
r = await fetch(`${base}/api/pilots`, { headers: { ...H, cookie: `${gate}; ${cookieOf(r, '__Host-pb_session')}` } });
check(r.status === 401, 'the password alone opens nothing: two-step sign-in is on');
const session = await signIn(base, gate, 'admin@demo.local');
check(!!session, 'the demo admin signs in with the code from the help page');
const S = { ...H, cookie: session ?? gate };
r = await fetch(`${base}/api/pilots`, { headers: S });
const pilots = r.ok ? await r.json() : null;
const list = Array.isArray(pilots) ? pilots : pilots?.pilots ?? [];
check(list.length === 14, `fourteen demo staff: nine pilots and five Flight Operations staff (got ${list.length})`);
r = await fetch(`${base}/api/approvals`, { headers: S });
const approvals = r.ok ? await r.json() : null;
const queue = Array.isArray(approvals) ? approvals : approvals?.records ?? approvals?.items ?? [];
check(queue.length >= 2 && queue.some((q) => q.document_id), 'uploads waiting for approval, with sample documents');
const doc = queue.find((q) => q.document_id);
if (doc) {
  r = await fetch(`${base}/api/documents/${doc.document_id}`, { headers: S });
  const bytes = Buffer.from(await r.arrayBuffer());
  check(r.ok && bytes.subarray(0, 5).toString() === '%PDF-', 'a sample document opens as a PDF');
}
if (container) {
  const user = execFileSync('docker', ['exec', container, 'sh', '-c', 'cat /proc/1/status | grep Uid']).toString().trim();
  check(!/^root$/m.test(user) && !/Uid:\s+0\s/.test(user), `the server does not run as root (${user.replace(/\s+/g, ' ')})`);
}
if (failed) { console.log(`${failed} check(s) failed`); process.exit(1); }
console.log('Beta smoke test passed.');
