// Service entry point. Started by the Windows service wrapper (or Docker); see docs/INSTALL.md.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { makeContext } from './bootstrap.js';
import { buildApp } from './app.js';
import { startScheduler } from './jobs/scheduler.js';
import { VERSION } from './version.js';
import { prepareBeta } from './demo/beta.js';
import { startTextWorker } from './lib/doctext.js';
import { startBackscanWorker } from './lib/backscan.js';
import { startAeroSync } from './integrations/aerostudies/sync.js';
import { aeroDeps } from './integrations/aerostudies/routes.js';
import { loadAeroConfig } from './integrations/aerostudies/adapter.js';

async function main() {
  const cfg = loadConfig();
  if (!cfg.tlsCert && !cfg.trustProxy && !cfg.devInsecureCookies && cfg.host !== '127.0.0.1' && cfg.host !== 'localhost')
    throw new Error('Refusing to listen on a network address without TLS. Set PB_TLS_CERT/PB_TLS_KEY, or put the reverse proxy in front (PB_TRUST_PROXY=true, PB_HOST=127.0.0.1).');
  const ctx = makeContext(cfg);
  if (cfg.beta && await prepareBeta(ctx)) console.log('Beta: demo data seeded on this fresh disk.');
  const app = await buildApp(ctx);
  const check = await ctx.docs.store.check();
  app.log.info({ version: VERSION, storage: cfg.storage.kind, storeCheck: check, auth: cfg.authModes }, 'Pilot Binder starting');
  if (!check.ok) app.log.error(check, 'Document store is not reachable. Uploads will queue on the server until it is.');
  if (ctx.scanner.mode !== 'off') {
    // Prove the virus scanner runs under this service account now, rather than at a pilot's first upload.
    await ctx.scanner.scan(Buffer.from('Pilot Binder scanner self-test'))
      .then((r) => app.log.info({ engine: r.engine, clean: r.clean }, 'virus scanner ready'))
      .catch((e) => app.log.error(e, 'Virus scanner is not working: uploads will be refused until it is fixed.'));
  }
  const pidFile = path.join(cfg.dataDir, 'server.pid');
  fs.writeFileSync(pidFile, String(process.pid));
  const jobs = startScheduler(ctx, app.log);
  if (cfg.ocr) ctx.text = startTextWorker({ db: ctx.db, key: ctx.key, read: (id) => ctx.docs.read(id), log: app.log });
  else app.log.info('Reading text in documents is off (PB_OCR=off).');
  ctx.backscan = startBackscanWorker({ db: ctx.db, key: ctx.key, files: ctx.batches, log: app.log, ocr: cfg.ocr });
  const aero = startAeroSync(() => aeroDeps(ctx), loadAeroConfig().syncMinutes, app.log); // AeroStudies training, while connected
  await app.listen({ port: cfg.port, host: cfg.host });
  const stop = async (sig: string) => {
    app.log.info(`${sig}: shutting down`);
    jobs.stop();
    aero.stop();
    await ctx.backscan?.stop();
    await ctx.text?.stop();
    await app.close();
    ctx.db.close();
    fs.rmSync(pidFile, { force: true });
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

main().catch((e) => {
  console.error(`Pilot Binder failed to start: ${e.message}`);
  process.exit(1);
});
