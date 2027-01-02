// The app's own files go out compressed when the browser asks for that (scripts/precompress.mjs writes a .br copy
// beside each built file), and exactly as before when it does not or when a file has no compressed copy.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { testApp } from './helpers/app.js';
import { buildApp } from '../src/app.js';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/precompress.mjs');
const JS = `console.log(${JSON.stringify('the same line of the app, again and again. '.repeat(200))})`;
const PAGE = `<!doctype html><div id="root"></div><!-- ${'padding '.repeat(300)} -->`;

type T = Awaited<ReturnType<typeof testApp>>;
let t: T; let app: FastifyInstance; let web: string; let pilot: string;
beforeEach(async () => {
  t = await testApp();
  web = path.join(t.dir, 'web'); pilot = path.join(t.dir, 'pilot');
  for (const d of [web, pilot]) {
    fs.mkdirSync(path.join(d, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(d, 'index.html'), PAGE);
    fs.writeFileSync(path.join(d, 'assets', 'index-abc123.js'), JS);
    fs.writeFileSync(path.join(d, 'assets', 'tiny-abc123.js'), 'console.log(1)'); // too small to be worth a copy
    fs.writeFileSync(path.join(d, 'logo.png'), Buffer.alloc(4000, 7));            // pictures are left alone
    execFileSync(process.execPath, [SCRIPT, d]);
  }
  app = await buildApp(t.ctx, { logger: false, webDir: web, pilotDir: pilot });
});
afterEach(async () => { await app.close(); await t.close(); });

const get = (url: string, enc?: string) => app.inject({ method: 'GET', url, headers: enc ? { 'accept-encoding': enc } : {} });

describe('the app\'s files, compressed', () => {
  it('the build step writes a copy only where it helps', () => {
    expect(fs.existsSync(path.join(web, 'assets', 'index-abc123.js.br'))).toBe(true);
    expect(fs.existsSync(path.join(web, 'index.html.br'))).toBe(true);
    expect(fs.existsSync(path.join(web, 'assets', 'tiny-abc123.js.br'))).toBe(false);
    expect(fs.existsSync(path.join(web, 'logo.png.br'))).toBe(false);
  });

  for (const prefix of ['', '/pilot']) {
    it(`${prefix || '/'}: a browser that asks gets the small copy, and it unpacks to the same file`, async () => {
      const r = await get(`${prefix}/assets/index-abc123.js`, 'gzip, deflate, br');
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-encoding']).toBe('br');
      expect(String(r.headers['content-type'])).toMatch(/javascript/);
      expect(String(r.headers.vary)).toMatch(/accept-encoding/i);
      expect(r.rawPayload.length).toBeLessThan(JS.length / 5);
      expect(zlib.brotliDecompressSync(r.rawPayload).toString()).toBe(JS);
    });

    it(`${prefix || '/'}: without asking, or for a file with no copy, the answer is the file as before`, async () => {
      for (const enc of [undefined, 'gzip, deflate']) {
        const r = await get(`${prefix}/assets/index-abc123.js`, enc);
        expect(r.headers['content-encoding']).toBeUndefined();
        expect(r.body).toBe(JS);
      }
      const tiny = await get(`${prefix}/assets/tiny-abc123.js`, 'br');
      expect(tiny.headers['content-encoding']).toBeUndefined();
      expect(tiny.body).toBe('console.log(1)');
    });

    it(`${prefix || '/'}: the page itself, at its address and at any screen's address`, async () => {
      for (const url of [`${prefix}/`, `${prefix}/some/screen`]) {
        const small = await get(url, 'br');
        expect(small.statusCode).toBe(200);
        expect(String(small.headers['content-type'])).toMatch(/text\/html/);
        expect(small.headers['content-encoding']).toBe('br');
        expect(zlib.brotliDecompressSync(small.rawPayload).toString()).toBe(PAGE);
        const plain = await get(url);
        expect(plain.headers['content-encoding']).toBeUndefined();
        expect(plain.body).toBe(PAGE);
      }
    });

    it(`${prefix || '/'}: the compressed copy has no address of its own`, async () => {
      const r = await get(`${prefix}/assets/index-abc123.js.br`);
      expect(r.statusCode).toBe(404);
    });

    it(`${prefix || '/'}: a built file is kept by the browser for good; the page itself is always checked`, async () => {
      for (const enc of [undefined, 'br']) {
        const r = await get(`${prefix}/assets/index-abc123.js`, enc);
        expect(r.headers['cache-control']).toBe('private, max-age=31536000, immutable');
      }
      for (const url of [`${prefix}/`, `${prefix}/some/screen`, `${prefix}/logo.png`]) expect(String((await get(url)).headers['cache-control'])).not.toMatch(/immutable/);
    });

    // A page left open during an update asks for a screen's old file. It must be told the file is gone, not given the
    // app's page: that is how it knows to ask the person to reload (web/src/screen.tsx).
    it(`${prefix || '/'}: a built file from an older version is "not found", never the page, and is not remembered`, async () => {
      const r = await get(`${prefix}/assets/Library-old00000.js`);
      expect(r.statusCode).toBe(404);
      expect(String(r.headers['content-type'])).not.toMatch(/text\/html/);
      expect(r.headers['cache-control']).toBe('no-store');
    });
  }

  it('answers from the API are not touched', async () => {
    const r = await get('/healthz', 'br');
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.json().ok).toBe(true);
  });
});
