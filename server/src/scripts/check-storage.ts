// Tests the SharePoint (or local) connection with the configured credentials.
//   npm run check-storage                 read-only checks
//   npm run check-storage -- --write-test also writes and reads back a small file in "<root>/_healthcheck"
import { loadConfig } from '../config.js';
import { makeStore } from '../storage/index.js';

const cfg = loadConfig();
const store = makeStore(cfg);
const c = await store.check();
console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${cfg.storage.kind}: ${c.detail}`);
if (c.ok && process.argv.includes('--write-test')) {
  const body = Buffer.from(`Pilot Binder write test ${new Date().toISOString()}\n`);
  const r = await store.put({ folder: ['_healthcheck'], filename: `write-test-${Date.now()}.txt`, data: body, mime: 'text/plain' });
  const back = await store.get(r.ref);
  console.log(back.equals(body) ? `OK   wrote and read back ${r.remotePath}` : 'FAIL read-back did not match');
}
process.exit(c.ok ? 0 : 2);
