// Service entry point. Started by the Windows service wrapper (or Docker); see docs/INSTALL.md.
import { stopOffthread } from './lib/offthread.js';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { makeContext } from './bootstrap.js';
import { buildApp } from './app.js';
import { startScheduler } from './jobs/scheduler.js';
import { clearLeftovers } from './lib/diskRoom.js';
import { VERSION } from './version.js';
import { prepareBeta } from './demo/beta.js';
import { applyShippedBundle } from './lib/setupBundle.js';
import { startTextWorker } from './lib/doctext.js';
import { startBackscanWorker } from './lib/backscan.js';
import { startAeroSync } from './integrations/aerostudies/sync.js';
import { aeroDeps } from './integrations/aerostudies/routes.js';
import { loadAeroConfig } from './integrations/aerostudies/adapter.js';
import { readEnvFile, loadEnvIntoProcess, readSetupState, writeSetupState } from './setup/configfiles.js';
import { runSetupMode } from './setup/server.js';

// PB_CONFIG_DIR (set by the Windows service definition the installer writes): the folder with pilot-binder.env,
// secrets.pbe and setup.json. Its settings are loaded here, and while setup is pending the setup wizard runs
// instead of the app (setup/server.ts). Without PB_CONFIG_DIR everything comes from the environment, as before.
const configDir = process.env.PB_CONFIG_DIR ? path.resolve(process.env.PB_CONFIG_DIR) : undefined;

async function main() {
  if (configDir) {
    const fromFile = readEnvFile(configDir);
    const outside = new Set(Object.keys(process.env).filter((k) => !fromFile.has(k)));
    loadEnvIntoProcess(configDir, outside);
    if (readSetupState(configDir)?.pending) {
      await runSetupMode(configDir);
      loadEnvIntoProcess(configDir, outside);
    }
  }
  const cfg = loadConfig();
  if (!cfg.tlsCert && !cfg.tlsPfx && !cfg.trustProxy && !cfg.devInsecureCookies && cfg.host !== '127.0.0.1' && cfg.host !== 'localhost')
    throw new Error('Refusing to listen on a network address without TLS. Set PB_TLS_CERT/PB_TLS_KEY, or put the reverse proxy in front (PB_TRUST_PROXY=true, PB_HOST=127.0.0.1).');
  const ctx = makeContext(cfg);
  if (cfg.beta && await prepareBeta(ctx)) console.log('Beta: demo data seeded on this fresh disk.');
  // A new install starts with the training setup made on the beta (deploy/training-setup.json), once, before anyone signs in.
  applyShippedBundle(ctx.db, ctx.key, { beta: !!cfg.beta, log: (m) => console.log(m) });
  const app = await buildApp(ctx);
  const check = await ctx.docs.store.check();
  app.log.info({ version: VERSION, storage: cfg.storage.kind, storeCheck: check, auth: cfg.authModes }, 'PTR starting');
  if (!check.ok) app.log.error(check, 'Document store is not reachable. Uploads will queue on the server until it is.');
  if (ctx.scanner.mode !== 'off') {
    // Prove the virus scanner runs under this service account now, rather than at a pilot's first upload.
    await ctx.scanner.scan(Buffer.from('PTR scanner self-test'))
      .then((r) => app.log.info({ engine: r.engine, clean: r.clean }, 'virus scanner ready'))
      .catch((e) => app.log.error(e, 'Virus scanner is not working: uploads will be refused until it is fixed.'));
  }
  const pidFile = path.join(cfg.dataDir, 'server.pid');
  fs.writeFileSync(pidFile, String(process.pid));
  // Scratch files and half-written snapshots from a backup that a restart cut short (lib/diskRoom.ts).
  const freed = clearLeftovers({ dataDir: cfg.dataDir, backupDir: cfg.backupDir, all: true });
  if (freed) app.log.info({ freed }, 'removed leftovers of an unfinished backup');
  const jobs = startScheduler(ctx, app.log);
  if (cfg.ocr) ctx.text = startTextWorker({ db: ctx.db, key: ctx.key, read: (id) => ctx.docs.read(id), log: app.log });
  else app.log.info('Reading text in documents is off (PB_OCR=off).');
  ctx.backscan = startBackscanWorker({ db: ctx.db, key: ctx.key, files: ctx.batches, log: app.log, ocr: cfg.ocr });
  const aero = startAeroSync(() => aeroDeps(ctx), loadAeroConfig().syncMinutes, app.log); // AeroStudies training, while connected
  await app.listen({ port: cfg.port, host: cfg.host });
  // The signing door (INSTALL.md, D2): outside examiners' emailed links only, on its own port.
  const signDoor = cfg.signDoor ? await buildApp(ctx, { door: 'sign' }) : null;
  if (signDoor) {
    await signDoor.listen({ port: cfg.signDoor!.port, host: cfg.host });
    app.log.info({ port: cfg.signDoor!.port, url: cfg.signDoor!.url }, 'signing door open (outside-signing links only)');
  }
  const stop = async (sig: string) => {
    app.log.info(`${sig}: shutting down`);
    jobs.stop();
    aero.stop();
    await ctx.backscan?.stop();
    await ctx.text?.stop();
    await signDoor?.close();
    await app.close();
    await stopOffthread();
    ctx.db.close();
    fs.rmSync(pidFile, { force: true });
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

main().catch((e) => {
  console.error(`PTR failed to start: ${e.message}`);
  // Straight after the setup wizard's Finish, a setting that stops the app from starting reopens the wizard (locked:
  // a new code is needed, .\pb.cmd setup-code) showing the error, instead of the service failing in a loop.
  try {
    const s = configDir ? readSetupState(configDir) : null;
    if (s && !s.pending && s.completedAt && Date.now() - Date.parse(s.completedAt) < 30 * 60_000) {
      s.pending = true;
      s.lastStartError = String(e.message ?? e).slice(0, 1000);
      writeSetupState(configDir!, s);
      console.error('The setup wizard is open again to fix this. Get a setup code on the server with: .\\pb.cmd setup-code');
    }
  } catch { /* keep the original error */ }
  process.exit(1);
});
