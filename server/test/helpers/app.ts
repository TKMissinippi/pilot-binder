import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openMemoryDb } from '../../src/db/db.js';
import { loadConfig, type Config } from '../../src/config.js';
import { makeContext } from '../../src/bootstrap.js';
import { buildApp } from '../../src/app.js';
import { memoryMailer, type Mailer } from '../../src/lib/mailer.js';
import { LocalStore } from '../../src/storage/local.js';
import { hashPassword } from '../../src/security/auth.js';
import { updateSettings } from '../../src/lib/settings.js';
import { tagsForPositions } from '../../src/lib/tags.js';
import { setLevels } from '../../src/security/levels.js';

export const PW = 'correct horse battery staple';

export async function testApp(over: Partial<Config> = {}, opts: { mailer?: Mailer } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-api-'));
  const cfg = loadConfig({ dataDir: dir, backupDir: path.join(dir, 'backups'), masterKey: crypto.randomBytes(32), publicUrl: 'https://binder.test', storage: { kind: 'local' }, authModes: ['local'], entra: undefined, ...over });
  const mailer = (opts.mailer ?? memoryMailer()) as ReturnType<typeof memoryMailer>;
  const db = openMemoryDb();
  const ctx = makeContext(cfg, { db, mailer, store: new LocalStore(dir) });
  updateSettings(db, { twoStepStaff: false });
  const app = await buildApp(ctx, { logger: false, webDir: path.join(dir, 'no-web') });
  const hash = await hashPassword(PW);
  const tagId = (n: string) => (db.prepare('SELECT id FROM tags WHERE name = ?').get(n) as { id: number }).id;
  const sectionId = (num: string) => (db.prepare('SELECT id FROM sections WHERE num = ?').get(num) as { id: number }).id;

  function addUser(email: string, role: string, fleet: string | null = null) {
    return Number(db.prepare("INSERT INTO users (email, name, role, fleet, status, password_hash) VALUES (?,?,?,?, 'active', ?)").run(email, email.split('@')[0], role, fleet, hash).lastInsertRowid);
  }
  function addPilot(name: string, tags: string[], email = `${name.toLowerCase().replace(/\W/g, '')}@x.ca`) {
    const uid = addUser(email, 'pilot');
    const pid = Number(db.prepare('INSERT INTO pilots (user_id, name, folder) VALUES (?,?,?)').run(uid, name, name.replace(/\W/g, '_')).lastInsertRowid);
    // Positions ("BE20 Captain") are given as their parts when that is exact, like the importer does.
    const positions = tags.filter((t) => / (Captain|F\/O)$/.test(t));
    for (const t of tagsForPositions(db, positions, tags.filter((t) => !positions.includes(t)))) db.prepare('INSERT INTO pilot_tags VALUES (?,?)').run(pid, t);
    return { uid, pid, email };
  }
  function addItem(name: string, o: { section?: string; rule?: string; months?: number | null; any?: string[]; all?: string[]; personal?: boolean } = {}) {
    const id = Number(db.prepare('INSERT INTO training_items (name, section_id, rule, months, personal) VALUES (?,?,?,?,?)').run(name, sectionId(o.section ?? '15'), o.rule ?? 'recurrent', o.rule && o.rule !== 'recurrent' ? null : o.months ?? 12, o.personal ? 1 : 0).lastInsertRowid);
    for (const t of o.any ?? []) db.prepare('INSERT INTO item_any_tags VALUES (?,?)').run(id, tagId(t));
    for (const t of o.all ?? []) db.prepare('INSERT INTO item_all_tags VALUES (?,?)').run(id, tagId(t));
    return id;
  }

  /** Signs in and returns a client that sends the cookie and the CSRF header. */
  async function login(email: string) {
    const res = await app.inject({ method: 'POST', url: '/api/auth/signin', headers: { 'x-pb-request': '1' }, payload: { email, password: PW } });
    if (res.statusCode !== 200) throw new Error(`login ${email}: ${res.statusCode} ${res.body}`);
    const cookie = res.cookies.find((c) => c.name.endsWith('pb_session'))!;
    const h = { cookie: `${cookie.name}=${cookie.value}`, 'x-pb-request': '1' };
    const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
      const r = await app.inject({ method: method as any, url, headers: { ...h, ...headers }, payload: payload as any });
      return { status: r.statusCode, body: r.headers['content-type']?.toString().includes('json') ? r.json() : r.rawPayload, raw: r };
    };
    return {
      cookie: h.cookie,
      get: (u: string) => call('GET', u), post: (u: string, b?: unknown) => call('POST', u, b ?? {}), put: (u: string, b: unknown) => call('PUT', u, b),
      patch: (u: string, b: unknown) => call('PATCH', u, b), del: (u: string) => call('DELETE', u),
      upload: (u: string, file: Buffer, filename: string, fields: Record<string, string> = {}, method = 'POST', more: { field: string; filename: string; data: Buffer }[] = []) => {
        const boundary = `----pb${crypto.randomBytes(8).toString('hex')}`;
        const parts: Buffer[] = [];
        for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), file);
        for (const x of more) parts.push(Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="${x.field}"; filename="${x.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), x.data);
        parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
        return call(method, u, Buffer.concat(parts), { 'content-type': `multipart/form-data; boundary=${boundary}` });
      },
    };
  }
  /** Admins approve their own entries by default (Access levels). This sets "needs someone else" for a test of that. */
  const twoPeopleForAdmins = () => { setLevels(db, 'admin', { approveOwn: 'no' }); };
  return { app, ctx, db, cfg, dir, mailer, addUser, addPilot, addItem, login, tagId, twoPeopleForAdmins, close: async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

export const pdfBytes = (n = 500) => Buffer.concat([Buffer.from('%PDF-1.4\n'), crypto.randomBytes(n)]);
