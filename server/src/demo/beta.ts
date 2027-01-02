// The hosted beta (PB_BETA=true): a demo copy of PTR for showing and testing, on made-up data only.
//   - Access code: every page and API call needs the beta cookie, which /beta/access gives for the right code.
//     The code is the first lock; the normal sign-in (each role's demo account) is the second.
//   - Banner: every page says "BETA – demo data", with links to the demo sign-ins and the reset.
//   - Demo data: seeded on first start (made-up pilots, sample scanned certificates marked SAMPLE, see sampleDocs.ts), and reset on
//     demand by an admin at /beta/reset, which wipes everything and seeds it again.
//   - Two-step sign-in is on for every account, as on the real server. The demo accounts are shared, so their codes
//     are on /beta/help, past the access code.
// config.ts takes out every setting for Microsoft sign-in, SharePoint, real email and AeroStudies and refuses production,
// so a beta can never reach real records or accounts. There is no switch that allows one (IT security review, Dec 2026).
import crypto from 'node:crypto';
import { BETA_BANNER_CSS, BETA_PAGE_CSS } from '../lib/inlineCss.js';
import { seedStaff } from '../lib/departments.js';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { seedDefaults } from '../bootstrap.js';
import { seedDemo, DEMO_PASSWORD } from '../lib/demo.js';
import { addSampleDocuments } from './sampleDocs.js';
import { addSampleReading } from './sampleReading.js';
import { addSampleCalendar } from './sampleCalendar.js';
import { getSession, actorFor } from '../security/auth.js';
import { base32Encode, totpAt } from '../security/totp.js';
import { decryptText, encryptText } from '../security/crypto.js';
import { updateSettings } from '../lib/settings.js';
import { audit } from '../security/audit.js';
import { localNow } from '../jobs/scheduler.js';

export const BETA_LOGINS = [
  { email: 'admin@demo.local', role: 'Admin', what: 'everything: settings, tags, users, approvals, reminders, import, audit log' },
  { email: 'chief@demo.local', role: 'Chief Pilot', what: 'all pilots, approvals, dashboard, audit packs' },
  { email: 'tc.be20@demo.local', role: 'Training Captain (BE20)', what: 'training records for BE20 pilots only, no medical or identity documents' },
  { email: 'auditor@demo.local', role: 'Auditor', what: 'read-only view for an inspection' },
  { email: 'pilot1@demo.local', role: 'Pilot (pilot1 to pilot9; pilot10 to pilot13 are other Flight Operations staff)', what: 'the phone and iPad app: own expiry dates, sending documents, notifications' },
];

const GATE_COOKIE = (secure: boolean) => (secure ? '__Host-pb_beta' : 'pb_beta');
// The home-screen icons and the app manifests are open too: a phone fetches them without the access-code cookie when
// the app is added to its home screen, and a refused icon showed a plain letter "P" (for PTR) instead of the logo.
const APP_ICONS = ['/manifest.webmanifest', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/favicon.ico'];
const OPEN = ['/healthz', '/beta/access', '/missinippi-logo.png', '/robots.txt', ...APP_ICONS, ...APP_ICONS.map((f) => `/pilot${f}`)];

// ---------- demo data ----------

/** Seeds the demo on a fresh disk. Returns false when there is already data (a restart keeps it). */
export async function prepareBeta(ctx: AppContext) {
  const n = (ctx.db.prepare('SELECT COUNT(*) AS n FROM pilots').get() as { n: number }).n;
  if (!n) await seed(ctx);
  else twoStep(ctx);
  forgetAeroStudies(ctx);
  return !n;
}

/** The seeded demo accounts, whose passwords and codes are on the help page. */
const DEMO_ACCOUNT = /^(admin|chief|tc\.be20|auditor|pilot\d+)@demo\.local$/;

/** Two-step sign-in on, and an authenticator for each demo account that has none. An account's secret is made from the
 *  master key, so someone who added it to their own authenticator app keeps it through a reset. */
function twoStep(ctx: AppContext) {
  const { db, key } = ctx;
  updateSettings(db, { twoStepStaff: true, twoStepPilots: true });
  for (const u of db.prepare("SELECT id, email FROM users WHERE totp_enabled = 0 AND email LIKE '%@demo.local'").all() as { id: number; email: string }[]) {
    if (!DEMO_ACCOUNT.test(u.email)) continue;
    const secret = base32Encode(crypto.createHmac('sha256', key).update(`beta two-step ${u.email}`).digest().subarray(0, 20));
    db.prepare('UPDATE users SET totp_secret_enc = ?, totp_enabled = 1, totp_last_step = NULL WHERE id = ?').run(encryptText(key, secret), u.id);
  }
}

/** The code each demo account can sign in with now. A code works once, so after someone used the current one this is
 *  the next (accepted already), or null for the few seconds until there is one. */
function demoCodes(ctx: AppContext, now = Date.now()): Map<string, string | null> {
  const step = Math.floor(now / 30_000);
  const rows = ctx.db.prepare("SELECT email, totp_secret_enc AS enc, totp_last_step AS last FROM users WHERE totp_enabled = 1 AND totp_secret_enc IS NOT NULL AND email LIKE '%@demo.local' ORDER BY id").all() as { email: string; enc: string; last: number | null }[];
  return new Map(rows.filter((u) => DEMO_ACCOUNT.test(u.email)).map((u) => {
    const use = Math.max(step, (u.last ?? 0) + 1);
    return [u.email, use > step + 1 ? null : totpAt(decryptText(ctx.key, u.enc), use * 30_000)];
  }));
}

/** Removes an AeroStudies connection made when the beta could still have one: its keys, not the made-up courses. */
function forgetAeroStudies({ db }: AppContext) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lms_connections'").get()) return;
  const n = db.prepare("UPDATE lms_connections SET status = 'disconnected', client_enc = NULL, tokens_enc = NULL, state_hash = NULL, disconnected_at = ? WHERE status <> 'disconnected' OR client_enc IS NOT NULL OR tokens_enc IS NOT NULL").run(new Date().toISOString()).changes;
  if (n) audit(db, { actorLabel: 'system', action: 'aerostudies.disconnected', detail: { why: 'The beta has no AeroStudies connection.' } });
}

/** Wipes every table and document and seeds the demo again. Everyone is signed out. */
export async function resetBeta(ctx: AppContext, by: string) {
  const { db, cfg } = ctx;
  // The guards that refuse deletes (the audit log, records, documents) are lifted for the wipe and put back after it.
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('audit_log', 'records', 'documents', 'reading_assignments', 'reading_views')").all() as { name: string; sql: string }[];
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('schema_version', 'sections')").all() as { name: string }[]).map((t) => t.name);
  // The phone notification key survives a reset: with a new key, every phone that had notifications on could not
  // be reached again until someone switched them off and on (the app re-registers phones by itself on opening).
  const vapid = db.prepare("SELECT value FROM settings WHERE key = 'push.vapid'").get() as { value: string } | undefined;
  // Turning foreign keys off does nothing inside a transaction, and the wipe would then fail half way. Its route is
  // added before app.ts wraps state-changing routes in one, so this never happens; the check keeps it that way.
  if (db.inTransaction) throw new Error('The beta reset cannot run inside a transaction.');
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      for (const t of triggers) db.exec(`DROP TRIGGER IF EXISTS "${t.name}"`);
      for (const t of tables) db.exec(`DELETE FROM "${t}"`);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get()) db.exec('DELETE FROM sqlite_sequence');
      for (const t of triggers) db.exec(t.sql);
      if (vapid) db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('push.vapid', ?)").run(vapid.value);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  // Empty the folders but keep them: on Render the backup folder's parent (/data) belongs to root, so removing the
  // folder itself failed after the tables were wiped, and nobody could sign in until a restart.
  for (const dir of ['files', 'staging', 'mirror', 'scan', 'tmp']) emptyDir(path.join(cfg.dataDir, dir));
  // Backups copy documents by id, and the new demo reuses the ids: start the backups afresh too.
  emptyDir(cfg.backupDir);
  await seed(ctx);
  audit(db, { actorLabel: by, action: 'beta.reset', detail: {} });
}

/** Removes what is inside a folder but keeps the folder itself, so it works where the app may not write to the parent. */
function emptyDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  for (const e of fs.readdirSync(dir)) fs.rmSync(path.join(dir, e), { recursive: true, force: true });
}

async function seed(ctx: AppContext) {
  seedDefaults(ctx.db);
  seedStaff(ctx.db); // jobs and departments come from migrations, which a reset wipes
  await seedDemo(ctx.db, ctx.key);
  await addSampleDocuments(ctx);
  await addSampleReading(ctx.db, ctx.key);
  addSampleCalendar(ctx.db);
  await ctx.docs.flushPending(1000);
  twoStep(ctx);
  // The scheduler catches up on any daily job with no record of today's run, so a fresh or reset demo would send
  // today's reminders by itself seconds later, and "Send today's reminders now" (step 6 of the help) would find
  // nothing new. Mark today's reminders as done without running them: the button sends them, and tomorrow's run is
  // automatic as usual.
  ctx.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('job.reminders', ?)").run(localNow(ctx.cfg.timezone).date);
  ctx.text?.kick(); // read the sample documents' text, so searching inside documents works in the demo
}

// ---------- access code, banner, help and reset ----------

export function registerBeta(app: FastifyInstance, ctx: AppContext, o: { secureCookies: boolean; sessionCookie: string }) {
  const code = ctx.cfg.beta!.accessCode;
  const gateName = GATE_COOKIE(o.secureCookies);
  const gateValue = crypto.createHmac('sha256', code).update('pilot-binder-beta-v1').digest('base64url');
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest();
  const codeHash = hash(code);
  const BANNER = banner(true);
  const BANNER_NO_RESET = banner(false);
  const hasPass = (req: FastifyRequest) => {
    const v = req.cookies[gateName];
    return !!v && v.length === gateValue.length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(gateValue));
  };

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });

  app.addHook('onRequest', async (req, reply) => {
    const p = req.url.split('?')[0];
    if (OPEN.includes(p) || hasPass(req)) return;
    if (req.method === 'GET' && !p.startsWith('/api/')) return reply.redirect(`/beta/access?next=${encodeURIComponent(req.url)}`);
    // The header tells the apps to reload, which takes them to the access page (the cookie lapsed or the code changed).
    return reply.code(401).header('x-pb-beta-gate', '1').send({ error: 'This beta needs its access code. Open the beta link in your browser first.' });
  });

  // Banner on every page of both apps, added to the HTML as it is sent (no script, so the CSP is unchanged).
  app.addHook('onSend', async (req, reply, payload) => {
    const type = String(reply.getHeader('content-type') ?? '');
    if (!type.startsWith('text/html') || req.url.startsWith('/beta/')) return payload;
    const html = await asString(payload);
    if (html == null || !html.includes('<body')) return payload;
    reply.removeHeader('content-length');
    reply.removeHeader('etag');
    // The reset link is for the demo admin: not in the pilot app, and not for someone signed in with another role.
    const s = getSession(ctx.db, req.cookies[o.sessionCookie], { touch: false });
    const resetLink = !req.url.startsWith('/pilot') && (!s || actorFor(ctx.db, s.user_id).role === 'admin');
    return html.replace(/<body([^>]*)>/, `<body$1>${resetLink ? BANNER : BANNER_NO_RESET}`);
  });

  const strict = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
  const safeNext = (n: unknown) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : '/');

  app.get('/beta/access', async (req, reply) => {
    const next = safeNext((req.query as any)?.next);
    return page(reply, 'PTR beta', accessForm(next, ''));
  });
  app.post('/beta/access', strict, async (req, reply) => {
    const b = (req.body ?? {}) as { code?: string; next?: string };
    const next = safeNext(b.next);
    const ok = crypto.timingSafeEqual(hash(String(b.code ?? '').trim()), codeHash);
    if (!ok) return page(reply.code(401), 'PTR beta', accessForm(next, 'That code is not right. Check it and try again.'));
    reply.setCookie(gateName, gateValue, { httpOnly: true, secure: o.secureCookies, sameSite: 'lax', path: '/', maxAge: 60 * 60 * 24 * 30 });
    return reply.redirect(next);
  });

  // Search engines: the access page is public, so ask them to stay out of the whole beta.
  app.get('/robots.txt', async (_req, reply) => reply.type('text/plain; charset=utf-8').header('x-robots-tag', 'noindex, nofollow').send('User-agent: *\nDisallow: /\n'));

  app.get('/beta/help', async (_req, reply) => page(reply, 'Beta: demo sign-ins and things to try', help(demoCodes(ctx)), 20));

  const adminOf = (req: FastifyRequest) => {
    const s = getSession(ctx.db, req.cookies[o.sessionCookie]);
    if (!s) return null;
    const a = actorFor(ctx.db, s.user_id);
    return a.role === 'admin' ? a : null;
  };
  const resetToken = (req: FastifyRequest) => crypto.createHmac('sha256', gateValue).update(`reset:${req.cookies[o.sessionCookie] ?? ''}`).digest('base64url');
  app.get('/beta/reset', async (req, reply) => {
    const a = adminOf(req);
    if (!a) return page(reply, 'Reset the demo data', `<p>Only the demo admin can reset the beta. <a href="/">Sign in</a> as <b>admin@demo.local</b>, then come back to this page (or use the link in the banner).</p>`);
    return page(reply, 'Reset the demo data', `<p>This puts the beta back to the original demo data: every change, upload and sign-in made since is wiped, and everyone is signed out. It takes a few seconds.</p>
      <form method="post" action="/beta/reset"><input type="hidden" name="t" value="${resetToken(req)}"><button class="btn danger" type="submit">Reset the demo data</button> <a class="btn" href="/">Cancel</a></form>`);
  });
  app.post('/beta/reset', strict, async (req, reply) => {
    // The session cookie is SameSite=Lax (not sent on a cross-site POST), and the form carries a token tied to
    // this session. (No Origin check: with Referrer-Policy no-referrer, browsers send "Origin: null" for forms.)
    const a = adminOf(req);
    if (!a) return reply.redirect('/beta/reset');
    const t = String((req.body as any)?.t ?? '');
    const want = resetToken(req);
    if (t.length !== want.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(want))) return reply.redirect('/beta/reset');
    await resetBeta(ctx, `${a.name} (beta reset)`);
    return page(reply, 'Demo data reset', `<p>Done. The beta is back to the original demo data, and everyone has been signed out.</p><p><a class="btn primary" href="/">Sign in again</a></p>`);
  });
}

async function asString(payload: unknown): Promise<string | null> {
  if (typeof payload === 'string') return payload;
  if (Buffer.isBuffer(payload)) return payload.toString('utf8');
  if (payload && typeof (payload as any).pipe === 'function') {
    const chunks: Buffer[] = [];
    for await (const c of payload as AsyncIterable<Buffer | string>) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    return Buffer.concat(chunks).toString('utf8');
  }
  return null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

// On a phone the banner is one short line (the long sentence is on the help page), so it doesn't take two lines on
// every screen. The CSP allows this <style> block by its hash (lib/inlineCss.ts), and no scripts.
export const banner = (resetLink = true) => `<style>${BETA_BANNER_CSS}</style><div role="note" style="background:#b42318;color:#fff;font:600 13px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;padding:calc(6px + env(safe-area-inset-top)) 12px 6px;text-align:center;position:relative;z-index:50">BETA – demo data.<span class="pb-beta-long"> Made-up pilots only; please don't enter real records.</span> <a href="/beta/help" style="color:#fff;text-decoration:underline">Demo sign-ins</a>${resetLink ? ' · <a href="/beta/reset" style="color:#fff;text-decoration:underline">Reset demo data</a>' : ''}</div>`;

function accessForm(next: string, error: string) {
  return `<p>This is the <b>beta</b> of Missinippi Airways' PTR, with made-up demo data. Enter the access code you were given.</p>
    ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
    <!-- No action: the form posts to this page's own address, #fragment included, so an invite link's token
         (/welcome#token) survives the code step: the redirect after it has no fragment, and browsers keep the old one. -->
    <form method="post">
      <input type="hidden" name="next" value="${esc(next)}">
      <label>Access code<br><input name="code" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus></label>
      <button class="btn primary" type="submit">Open the beta</button>
    </form>`;
}

const code = (c: string | null | undefined) => (c === undefined ? 'none: set one up when asked' : c === null ? 'wait a moment' : `${c.slice(0, 3)} ${c.slice(3)}`);
const help = (codes: Map<string, string | null>) => `
  <p>Every account below uses the password <b>${esc(DEMO_PASSWORD)}</b>. All pilots, dates and documents are made up. After the password PTR asks for a 6-digit code, as the real one does: use the one beside the account. This page shows a new code every 30 seconds (it reloads by itself), and each works once.</p>
  <table><thead><tr><th>Sign in as</th><th>Code now</th><th>Role</th><th>What they see</th></tr></thead><tbody>
  ${BETA_LOGINS.map((l) => `<tr><td><b>${esc(l.email)}</b></td><td data-code="${esc(l.email)}"><b>${code(codes.get(l.email))}</b></td><td>${esc(l.role)}</td><td>${esc(l.what)}</td></tr>`).join('')}
  </tbody></table>
  <p>Codes for the other pilot and Flight Operations accounts: ${[...codes].filter(([e]) => !BETA_LOGINS.some((l) => l.email === e)).map(([e, c]) => `<span data-code="${esc(e)}">${esc(e.split('@')[0])} <b>${code(c)}</b></span>`).join(', ')}.</p>
  <h2>Things to try</h2>
  <ol>
    <li><b>Dashboard</b> (admin or chief): who is current, what expires in the next 30 days up to a year, and what is overdue.</li>
    <li><b>A pilot's binder</b>: open a pilot, see the 25 PTR sections, each item's status, how its expiry was worked out, and the sample documents.</li>
    <li><b>Phone app</b>: on your phone or iPad, open this same link and sign in as <b>pilot1@demo.local</b>. The pilot sees only their expiry dates. Send a document with the scanner, then approve it as the admin under <b>Approvals</b>.</li>
    <li><b>Approvals</b>: a few uploads are already waiting. Approve one, reject the other with a reason, and see the pilot's dates change.</li>
    <li><b>Tags and training sync</b>: under <b>Admin tools</b>, <b>Tags and positions</b>, give a pilot a new position (for example C208B Captain) and watch the training items they need appear in their binder.</li>
    <li><b>Reminders</b>: preview who would be reminded about what, and when, then press <b>Send today's reminders now</b>. The beta doesn't send real email: each email is kept in the <b>Email log</b> on that page so you can read it, and in-app reminders reach the pilots' phones.</li>
    <li><b>Crew currency and audit pack</b>: export an audit pack for a pilot as an inspector would ask for it.</li>
    <li><b>Training captain view</b>: sign in as <b>tc.be20@demo.local</b> and check you see only BE20 pilots and no medical documents.</li>
    <li><b>Audit log</b> (admin): every sign-in, view, approval and change is there.</li>
  </ol>
  <p>Finished, or made a mess? The admin can <a href="/beta/reset">reset the demo data</a> at any time.</p>
  <p><a class="btn primary" href="/">Go to the beta</a></p>`;

function page(reply: FastifyReply, title: string, body: string, reloadSeconds = 0) {
  return reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').header('x-robots-tag', 'noindex, nofollow').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">${reloadSeconds ? `<meta http-equiv="refresh" content="${reloadSeconds}">` : ''}<title>${esc(title)}</title>
<style>${BETA_PAGE_CSS}</style></head>
<body><div class="beta">BETA – demo data</div><main><div class="card"><img src="/missinippi-logo.png" alt="Missinippi Airways"><h1>${esc(title)}</h1>${body}</div></main></body></html>`);
}
