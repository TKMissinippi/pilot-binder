// Prepares the configuration folder for the guided setup. Run by the Windows installer (and pb.ps1), never by hand
// in normal use:
//
//   setup-init --config D:\PilotBinder\config --data D:\PilotBinder\data --backups D:\PilotBinder\backups --port 8443 --fqdn server.company.local
//       first install: makes the master key, a temporary HTTPS certificate, a starting pilot-binder.env, and opens
//       the setup wizard with a one-time setup code. On an upgrade it changes nothing that exists.
//   setup-init --config <dir> --new-code     a new setup code while setup is still open (the old one stops working)
//   setup-init --config <dir> --reopen       opens the setup wizard again on a working install (to change settings)
//
// The last line printed is machine-readable for the installer: SETUP_CODE=XXXX-XXXX-XXXX, or SETUP=complete.
import { initConfig } from '../setup/init.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const flag = (n: string) => process.argv.includes(`--${n}`);
try {
  const code = initConfig({
    configDir: arg('config') ?? process.env.PB_CONFIG_DIR ?? './config', dataDir: arg('data'), backupDir: arg('backups'),
    port: arg('port') ? Number(arg('port')) : undefined, fqdn: arg('fqdn'), newCode: flag('new-code'), reopen: flag('reopen'), log: console.log,
  });
  console.log(code ? `SETUP_CODE=${code}` : 'SETUP=complete');
} catch (e) {
  console.error((e as Error).message);
  process.exit(3);
}
