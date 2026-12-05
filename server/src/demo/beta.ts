// The hosted beta (PB_BETA=true): a demo copy of Pilot Binder for showing and testing, on made-up data only.
//   - Access code: every page and API call needs the beta cookie, which /beta/access gives for the right code.
//     The code is the first lock; the normal sign-in (each role's demo account) is the second.
//   - Banner: every page says "BETA – demo data", with links to the demo sign-ins and the reset.
//   - Demo data: seeded on first start (made-up pilots, sample PDF certificates marked DEMO), and reset on
//     demand by an admin at /beta/reset, which wipes everything and seeds it again.
// config.ts refuses PB_BETA with production, SharePoint, Microsoft sign-in or real email, so a beta can never
// reach real records or accounts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import type { AppContext } from '../context.js';
import { seedDefaults } from '../bootstrap.js';
import { seedDemo, DEMO_PASSWORD } from '../lib/demo.js';
import { getSession, actorFor } from '../security/auth.js';
import { audit } from '../security/audit.js';
import { fmt } from '../rules/dates.js';

export const BETA_LOGINS = [
  { email: 'admin@demo.local', role: 'Admin', what: 'everything: settings, tags, users, approvals, reminders, import, audit log' },
  { email: 'chief@demo.local', role: 'Chief Pilot', what: 'all pilots, approvals, dashboard, audit packs' },
  { email: 'tc.be20@demo.local', role: 'Training Captain (BE20)', what: 'training records for BE20 pilots only, no medical or identity documents' },
  { email: 'auditor@demo.local', role: 'Auditor', what: 'read-only view for an inspection' },
  { email: 'pilot1@demo.local', role: 'Pilot (pilot1 to pilot9)', what: 'the phone and iPad app: own expiry dates, sending documents, notifications' },
];

const GATE_COOKIE = (secure: boolean) => (secure ? '__Host-pb_beta' : 'pb_beta');
const OPEN = ['/healthz', '/beta/access', '/missinippi-logo.png', '/favicon.ico'];

// ---------- demo data ----------

/** Seeds the demo on a fresh disk. Returns false when there is already data (a restart keeps it). */
export async function prepareBeta(ctx: AppContext) {
  const n = (ctx.db.prepare('SELECT COUNT(*) AS n FROM pilots').get() as { n: number }).n;
  if (n) { m365Admin(ctx); return false; }
  await seed(ctx);
  return true;
}

/** With PB_BETA_ALLOW_M365: the Microsoft account that is the beta's admin, there on every start and after a reset.
 *  It has no password; it signs in with Microsoft only (matched by email on first sign-in). */
function m365Admin(ctx: AppContext) {
  const m = ctx.cfg.beta?.m365;
  if (!m) return;
  const ex = ctx.db.prepare('SELECT id, role, status FROM users WHERE email = ?').get(m.admin) as { id: number; role: string; status: string } | undefined;
  if (!ex) {
    ctx.db.prepare("INSERT INTO users (email, name, role, status) VALUES (?, 'Microsoft test admin', 'admin', 'active')").run(m.admin);
    audit(ctx.db, { actorLabel: 'system', action: 'beta.m365_admin', detail: { email: m.admin } });
  } else if (ex.role !== 'admin' || ex.status !== 'active') ctx.db.prepare("UPDATE users SET role = 'admin', status = 'active' WHERE id = ?").run(ex.id);
}

/** Wipes every table and document and seeds the demo again. Everyone is signed out. */
export async function resetBeta(ctx: AppContext, by: string) {
  const { db, cfg } = ctx;
  const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_log'").all() as { sql: string }[];
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('schema_version', 'sections')").all() as { name: string }[]).map((t) => t.name);
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec("DROP TRIGGER IF EXISTS audit_no_update; DROP TRIGGER IF EXISTS audit_no_delete;");
      for (const t of tables) db.exec(`DELETE FROM "${t}"`);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get()) db.exec('DELETE FROM sqlite_sequence');
      for (const t of triggers) db.exec(t.sql);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  for (const dir of ['files', 'staging', 'mirror', 'scan', 'tmp']) {
    const p = path.join(cfg.dataDir, dir);
    fs.rmSync(p, { recursive: true, force: true });
    fs.mkdirSync(p, { recursive: true });
  }
  // Backups copy documents by id, and the new demo reuses the ids: start the backups afresh too.
  fs.rmSync(cfg.backupDir, { recursive: true, force: true });
  fs.mkdirSync(cfg.backupDir, { recursive: true });
  await seed(ctx);
  audit(db, { actorLabel: by, action: 'beta.reset', detail: {} });
}

async function seed(ctx: AppContext) {
  seedDefaults(ctx.db);
  await seedDemo(ctx.db, ctx.key);
  await addSampleDocuments(ctx);
  await ctx.docs.flushPending(1000);
  m365Admin(ctx);
  ctx.text?.kick(); // read the sample documents' text, so searching inside documents works in the demo
}

/** A sample PDF for every medical and document record, and for the uploads waiting for approval. */
async function addSampleDocuments(ctx: AppContext) {
  const { db } = ctx;
  const admin = (db.prepare("SELECT id FROM users WHERE email = 'admin@demo.local'").get() as { id: number }).id;
  const rows = db.prepare(`SELECT r.id, r.pilot_id, r.completed_on, r.expires_on, r.status, r.entered_by, ti.name AS item, ti.section_id, ti.rule, p.name AS pilot
    FROM records r JOIN training_items ti ON ti.id = r.item_id JOIN pilots p ON p.id = r.pilot_id
    WHERE r.document_id IS NULL AND (r.status = 'pending' OR ti.rule IN ('medical', 'document') OR ti.section_id IN (SELECT section_id FROM training_items WHERE rule = 'recurrent' LIMIT 3))`).all() as any[];
  const link = db.prepare('UPDATE records SET document_id = ? WHERE id = ?');
  for (const r of rows) {
    const pdf = await samplePdf(r);
    const doc = ctx.docs.stage({ pilotId: r.pilot_id, sectionId: r.section_id, filename: `${r.item} ${r.completed_on ?? ''}.pdf`, data: pdf, uploadedBy: r.status === 'pending' ? r.entered_by : admin });
    link.run(doc.id, r.id);
  }
}

async function samplePdf(r: { item: string; pilot: string; completed_on: string | null; expires_on: string | null; rule: string }) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`DEMO ${r.item} - ${r.pilot}`);
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.06, 0.13, 0.2);
  page.drawRectangle({ x: 36, y: 36, width: 540, height: 720, borderColor: ink, borderWidth: 2 });
  page.drawText('SAMPLE DOCUMENT - DEMO DATA ONLY', { x: 60, y: 720, size: 11, font: bold, color: rgb(0.75, 0.1, 0.1) });
  const title = r.rule === 'medical' ? 'Medical Certificate' : r.rule === 'document' ? r.item : 'Certificate of Completion';
  page.drawText(title, { x: 60, y: 660, size: 26, font: bold, color: ink, maxWidth: 490 });
  const lines: [string, string][] = [
    ['Name', r.pilot],
    ['Item', r.item],
    [r.rule === 'medical' ? 'Date of examination' : 'Completed', r.completed_on ? fmt(r.completed_on) : '-'],
    ['Valid until', r.expires_on ? fmt(r.expires_on) : 'No expiry'],
    ['Issued by', 'Demo Training Centre (fictitious)'],
  ];
  lines.forEach(([k, v], i) => {
    page.drawText(`${k}:`, { x: 60, y: 590 - i * 34, size: 13, font: bold, color: ink });
    page.drawText(v, { x: 220, y: 590 - i * 34, size: 13, font, color: ink, maxWidth: 330 });
  });
  page.drawText('DEMO', { x: 150, y: 220, size: 150, font: bold, color: rgb(0.85, 0.2, 0.2), opacity: 0.12, rotate: degrees(30) });
  page.drawText('Made-up person and dates for the Pilot Binder beta. Not a real certificate.', { x: 60, y: 70, size: 10, font, color: rgb(0.4, 0.4, 0.4) });
  return Buffer.from(await pdf.save());
}

// ---------- access code, banner, help and reset ----------

export function registerBeta(app: FastifyInstance, ctx: AppContext, o: { secureCookies: boolean; sessionCookie: string }) {
  const code = ctx.cfg.beta!.accessCode;
  const gateName = GATE_COOKIE(o.secureCookies);
  const gateValue = crypto.createHmac('sha256', code).update('pilot-binder-beta-v1').digest('base64url');
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest();
  const codeHash = hash(code);
  const BANNER = banner(!!ctx.cfg.beta!.m365);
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
    return reply.code(401).send({ error: 'This beta needs its access code. Open the beta link in your browser first.' });
  });

  // Banner on every page of both apps, added to the HTML as it is sent (no script, so the CSP is unchanged).
  app.addHook('onSend', async (req, reply, payload) => {
    const type = String(reply.getHeader('content-type') ?? '');
    if (!type.startsWith('text/html') || req.url.startsWith('/beta/')) return payload;
    const html = await asString(payload);
    if (html == null || !html.includes('<body')) return payload;
    reply.removeHeader('content-length');
    reply.removeHeader('etag');
    return html.replace(/<body([^>]*)>/, `<body$1>${BANNER}`);
  });

  const strict = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
  const safeNext = (n: unknown) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : '/');

  app.get('/beta/access', async (req, reply) => {
    const next = safeNext((req.query as any)?.next);
    return page(reply, 'Pilot Binder beta', accessForm(next, ''));
  });
  app.post('/beta/access', strict, async (req, reply) => {
    const b = (req.body ?? {}) as { code?: string; next?: string };
    const next = safeNext(b.next);
    const ok = crypto.timingSafeEqual(hash(String(b.code ?? '').trim()), codeHash);
    if (!ok) return page(reply.code(401), 'Pilot Binder beta', accessForm(next, 'That code is not right. Check it and try again.'));
    reply.setCookie(gateName, gateValue, { httpOnly: true, secure: o.secureCookies, sameSite: 'lax', path: '/', maxAge: 60 * 60 * 24 * 30 });
    return reply.redirect(next);
  });

  app.get('/beta/help', async (_req, reply) => page(reply, 'Beta: demo sign-ins and things to try', HELP));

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
    return page(reply, 'Reset the demo data', `<p>This puts the beta back to the original demo data: every change, upload and sign-in made since is wiped, and everyone is signed out. It takes a few seconds.</p>${ctx.cfg.beta!.m365 ? `
      <p>Microsoft 365 test settings: the Microsoft admin account (${ctx.cfg.beta!.m365.admin}) is kept. Files already in the SharePoint test folder are not deleted: empty that folder in SharePoint if you want it clean.</p>` : ''}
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

export const banner = (m365: boolean) => `<div role="note" style="background:#b42318;color:#fff;font:600 13px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;padding:calc(6px + env(safe-area-inset-top)) 12px 6px;text-align:center;position:relative;z-index:50">BETA – demo data. Made-up pilots only; please don't enter real records.${m365 ? ' Connected to Microsoft 365 for testing (sign-in and a SharePoint test folder).' : ''} <a href="/beta/help" style="color:#fff;text-decoration:underline">Demo sign-ins</a> · <a href="/beta/reset" style="color:#fff;text-decoration:underline">Reset demo data</a></div>`;

function accessForm(next: string, error: string) {
  return `<p>This is the <b>beta</b> of Missinippi Airways' Pilot Binder, with made-up demo data. Enter the access code you were given.</p>
    ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
    <form method="post" action="/beta/access">
      <input type="hidden" name="next" value="${esc(next)}">
      <label>Access code<br><input name="code" type="password" autocomplete="current-password" required autofocus></label>
      <button class="btn primary" type="submit">Open the beta</button>
    </form>`;
}

const HELP = `
  <p>Every account below uses the password <b>${esc(DEMO_PASSWORD)}</b>. All pilots, dates and documents are made up. Two-step sign-in is off in the beta so you can switch roles quickly; in the real binder it is on for staff.</p>
  <table><thead><tr><th>Sign in as</th><th>Role</th><th>What they see</th></tr></thead><tbody>
  ${BETA_LOGINS.map((l) => `<tr><td><b>${esc(l.email)}</b></td><td>${esc(l.role)}</td><td>${esc(l.what)}</td></tr>`).join('')}
  </tbody></table>
  <h2>Things to try</h2>
  <ol>
    <li><b>Dashboard</b> (admin or chief): who is current, what expires in the next 30, 60 and 90 days, and what is overdue.</li>
    <li><b>A pilot's binder</b>: open a pilot, see the 25 PTR sections, each item's status, how its expiry was worked out, and the sample documents.</li>
    <li><b>Phone app</b>: on your phone or iPad, open this same link and sign in as <b>pilot1@demo.local</b>. The pilot sees only their expiry dates. Send a document with the scanner, then approve it as the admin under <b>Approvals</b>.</li>
    <li><b>Approvals</b>: two uploads are already waiting. Approve one, reject the other with a reason, and see the pilot's dates change.</li>
    <li><b>Tags and training sync</b>: under <b>Tags</b>, give a pilot a new position (for example C208B Captain) and watch the training items they need appear in their binder.</li>
    <li><b>Reminders</b>: preview who would be reminded about what, and when, then press <b>Send today's reminders now</b>. The beta doesn't send real email: each email is kept in the <b>Email log</b> on that page so you can read it, and in-app reminders reach the pilots' phones.</li>
    <li><b>Crew currency and audit pack</b>: export an audit pack for a pilot as an inspector would ask for it.</li>
    <li><b>Training captain view</b>: sign in as <b>tc.be20@demo.local</b> and check you see only BE20 pilots and no medical documents.</li>
    <li><b>Audit log</b> (admin): every sign-in, view, approval and change is there.</li>
  </ol>
  <p>Finished, or made a mess? The admin can <a href="/beta/reset">reset the demo data</a> at any time.</p>
  <p><a class="btn primary" href="/">Go to the beta</a></p>`;

function page(reply: FastifyReply, title: string, body: string) {
  return reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>
body{margin:0;background:#0f2233;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#1b2733}
main{max-width:760px;margin:0 auto;padding:24px 16px}
.card{background:#fff;border-radius:12px;padding:24px;box-shadow:0 8px 30px rgba(0,0,0,.25)}
.beta{background:#b42318;color:#fff;font-weight:600;font-size:13px;text-align:center;padding:calc(6px + env(safe-area-inset-top)) 12px 6px}
img{display:block;max-width:260px;width:100%;margin:0 auto 8px}
h1{font-size:22px;margin:8px 0 12px}h2{font-size:17px;margin:20px 0 8px}
input{font:inherit;padding:10px;border:1px solid #c7d0d9;border-radius:8px;width:100%;max-width:340px;box-sizing:border-box;margin:4px 0 12px}
.btn{display:inline-block;font:inherit;font-weight:600;padding:10px 16px;border-radius:8px;border:1px solid #c7d0d9;background:#fff;color:#1b2733;text-decoration:none;cursor:pointer}
.btn.primary{background:#0b5cad;border-color:#0b5cad;color:#fff}.btn.danger{background:#b42318;border-color:#b42318;color:#fff}
.err{color:#b42318;font-weight:600}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;border-bottom:1px solid #e3e8ee;padding:8px 6px;vertical-align:top}
li{margin:6px 0}
</style></head>
<body><div class="beta">BETA – demo data</div><main><div class="card"><img src="/missinippi-logo.png" alt="Missinippi Airways"><h1>${esc(title)}</h1>${body}</div></main></body></html>`);
}
