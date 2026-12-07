// The signing door (INSTALL.md, D2): a second port, published without Microsoft sign-in in front, that answers only
// an outside examiner's emailed signing link. Everything else of the app must be unreachable through it.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { testApp } from './helpers/app.js';
import { fillablePdf } from './helpers/fillable.js';
import { buildApp, signDoorAllows } from '../src/app.js';
import { loadSignDoor } from '../src/config.js';
import { grayPng } from '../src/lib/png.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let door: FastifyInstance;
const SIGN = 'https://sign.binder.test';
beforeEach(async () => {
  t = await testApp({ signDoor: { port: 9444, url: SIGN } });
  const web = path.join(t.dir, 'web');
  fs.mkdirSync(path.join(web, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><div id="root"></div>');
  fs.writeFileSync(path.join(web, 'assets', 'index-abc123.js'), 'console.log(1)');
  door = await buildApp(t.ctx, { door: 'sign', logger: false, webDir: web });
});
afterEach(async () => { await door.close(); await t.close(); });

const signature = () => {
  const w = 300, h = 100, g = Buffer.alloc(w * h, 255);
  for (let x = 20; x < 280; x++) { const y = Math.round(50 + 25 * Math.sin(x / 15)); for (let d = -2; d <= 2; d++) g[(y + d) * w + x] = 0; }
  return `data:image/png;base64,${grayPng(g, w, h).toString('base64')}`;
};
const at = (method: string, url: string, o: { payload?: unknown; headers?: Record<string, string> } = {}) =>
  door.inject({ method: method as any, url, headers: { 'x-pb-request': '1', ...o.headers }, payload: o.payload as any });

/** A two-step form whose second step is an outside examiner's, waiting for them, with the emailed link's token. */
async function invited() {
  t.addUser('admin@x.ca', 'admin'); t.addUser('tc@x.ca', 'training_captain', 'BE20');
  const ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  const p = t.addPilot('Pat Example', ['BE20 Captain']);
  t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, ppc);
  const admin = await t.login('admin@x.ca');
  const id = (await admin.upload('/api/forms/templates/upload', await fillablePdf(), 'ppc.pdf', { name: 'DEMO PPC' })).body.id;
  const tpl = (await admin.get(`/api/forms/templates/${id}`)).body;
  const none = { roles: [], tags: [], users: [] };
  const r = await admin.put(`/api/forms/templates/${id}`, { name: tpl.name, itemId: ppc, fields: tpl.fields, workflow: {
    steps: [{ name: 'Examiner', who: { ...none, roles: ['training_captain'] } }, { name: 'Outside examiner', who: { ...none, outside: true } }],
    view: { ...none, roles: ['admin'] }, rules: { notAboutSelf: true, differentPeople: true } } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect((await admin.post(`/api/forms/templates/${id}/publish`)).status).toBe(200);
  const tc = await t.login('tc@x.ca');
  const sid = (await tc.post('/api/forms/submissions', { templateId: id, version: 1, pilotId: p.pid,
    data: { cand_name: 'Pat Example', check_date: '2026-11-28', aircraft: 'BE20 C-DEMO', seat: 'Left (PIC)', briefing_ok: true, overall_result_pass: true },
    examinerSignature: signature(), candidateSignature: signature() })).body.submissionId;
  expect((await tc.post(`/api/forms/submissions/${sid}/invite`, { name: 'Ina Spector', email: 'ina@examiner.example' })).body).toMatchObject({ emailed: true });
  const mail = t.mailer.sent.find((m) => m.to === 'ina@examiner.example')!;
  return { admin, mail, sid };
}

describe('signing door', () => {
  it('the emailed link points at the signing address, and the whole signing works through the door', async () => {
    const { mail, sid } = await invited();
    expect(mail.text).toContain(`${SIGN}/outside-sign#`);
    expect(mail.text).not.toContain('https://binder.test');
    const token = mail.text.match(/outside-sign#([\w-]+)/)![1];

    expect((await at('GET', '/outside-sign')).statusCode).toBe(200);              // the page and its files
    expect((await at('GET', '/assets/index-abc123.js')).statusCode).toBe(200);
    expect((await at('GET', '/healthz')).json()).toEqual({ ok: true, door: 'sign' });   // no version number for strangers

    const post = (u: string, payload: unknown) => at('POST', `/api/outside/${u}`, { payload, headers: { origin: SIGN } });
    expect((await post('form', { token })).json()).toMatchObject({ verified: false, name: 'Ina Spector' });
    expect((await post('code', { token })).json()).toEqual({ sent: true });
    const code = t.mailer.sent.filter((m) => m.to === 'ina@examiner.example').at(-1)!.text.match(/Your code is (\d{6})/)![1];
    expect((await post('verify', { token, code })).json()).toEqual({ ok: true });
    expect((await post('sign', { token, data: {}, signature: signature() })).json()).toEqual({ final: true, waitingFor: null });
    expect(t.db.prepare('SELECT step FROM form_submissions WHERE id = ?').get(sid)).toEqual({ step: null });
  });

  it('answers nothing else: no sign-in, no app, no API, even with a staff session cookie', async () => {
    const { admin } = await invited();
    const cookie = { cookie: admin.cookie };
    for (const [m, u] of [['GET', '/'], ['GET', '/signin'], ['GET', '/pilot/'], ['GET', '/api/me'], ['GET', '/api/users'], ['GET', '/api/auth/config'],
      ['POST', '/api/auth/signin'], ['POST', '/api/auth/forgot'], ['GET', '/api/auth/entra/start'], ['GET', '/healthz/backup'], ['GET', '/api/pilots'],
      ['GET', '/api/forms/inbox'], ['POST', '/api/forms/submissions/1/invite'], ['GET', '/sw.js'], ['GET', '/assets/../index.html'], ['GET', '/assets/%2e%2e/x']] as const) {
      const r = await at(m, u, { headers: cookie, payload: m === 'POST' ? {} : undefined });
      expect(r.statusCode, `${m} ${u}`).toBe(404);
      expect(r.body, `${m} ${u}`).toMatch(/only for signing links/);
    }
    // The main address still works as before.
    expect((await admin.get('/api/users')).status).toBe(200);
  });

  it('refuses calls from another site, and from the main address', async () => {
    const { mail } = await invited();
    const token = mail.text.match(/outside-sign#([\w-]+)/)![1];
    for (const origin of ['https://evil.example', 'https://binder.test']) {
      expect((await at('POST', '/api/outside/form', { payload: { token }, headers: { origin } })).statusCode).toBe(403);
    }
    expect((await door.inject({ method: 'POST', url: '/api/outside/form', payload: { token } })).statusCode).toBe(403); // no CSRF header
  });

  it('the allow list is exact', () => {
    expect(signDoorAllows('GET', '/outside-sign')).toBe(true);
    expect(signDoorAllows('GET', '/outside-sign?x=1')).toBe(true);
    expect(signDoorAllows('GET', '/outside-sign/more')).toBe(false);
    expect(signDoorAllows('POST', '/outside-sign')).toBe(false);
    expect(signDoorAllows('POST', '/api/outside/sign')).toBe(true);
    expect(signDoorAllows('GET', '/api/outside/sign')).toBe(false);
    expect(signDoorAllows('POST', '/api/outside/other')).toBe(false);
    expect(signDoorAllows('GET', '/assets/sub/x.js')).toBe(false);
  });

  it('settings: both or neither, a different port and address, https', () => {
    const base = { port: 8443, publicUrl: 'https://binder.example.ca' };
    const withEnv = (e: Record<string, string | undefined>, f: () => unknown) => {
      const old = { u: process.env.PB_SIGN_URL, p: process.env.PB_SIGN_PORT };
      Object.assign(process.env, e); for (const [k, v] of Object.entries(e)) if (v === undefined) delete process.env[k];
      try { return f(); } finally { for (const [k, v] of [['PB_SIGN_URL', old.u], ['PB_SIGN_PORT', old.p]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    };
    expect(withEnv({ PB_SIGN_URL: undefined, PB_SIGN_PORT: undefined }, () => loadSignDoor(base))).toBeUndefined();
    expect(withEnv({ PB_SIGN_URL: 'https://sign.example.ca/', PB_SIGN_PORT: '8444' }, () => loadSignDoor(base))).toEqual({ port: 8444, url: 'https://sign.example.ca' });
    expect(() => withEnv({ PB_SIGN_URL: 'https://sign.example.ca', PB_SIGN_PORT: undefined }, () => loadSignDoor(base))).toThrow(/both/);
    expect(() => withEnv({ PB_SIGN_URL: 'https://sign.example.ca', PB_SIGN_PORT: '8443' }, () => loadSignDoor(base))).toThrow(/differ/);
    expect(() => withEnv({ PB_SIGN_URL: 'https://binder.example.ca', PB_SIGN_PORT: '8444' }, () => loadSignDoor(base))).toThrow(/different address/);
    expect(() => withEnv({ PB_SIGN_URL: 'http://sign.example.ca', PB_SIGN_PORT: '8444' }, () => loadSignDoor(base))).toThrow(/https/);
  });
});
