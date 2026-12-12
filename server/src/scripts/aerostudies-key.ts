// Stores AeroStudies' API Access ID in the server's secret settings (secrets.pbe, encrypted with the master key), so
// the AeroStudies training page can register this server. On Windows: .\pb.cmd aerostudies-key, which asks for it
// with the typing hidden and passes it here on standard input, then restarts the service. Empty input removes it.
import { loadConfig } from '../config.js';
import { readSecrets, writeSecrets, secretsFile } from '../setup/configfiles.js';

const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const value = Buffer.concat(chunks).toString('utf8').trim();
const cfg = loadConfig();
const file = secretsFile();
if (!file) { console.error('PB_CONFIG_DIR is not set: run this through pb.cmd on the server.'); process.exit(1); }
const cur = readSecrets(cfg.masterKey, file);
if (value) cur.PB_AEROSTUDIES_API_ID = value; else delete cur.PB_AEROSTUDIES_API_ID;
writeSecrets(cfg.masterKey, cur, file);
console.log(value ? 'AeroStudies API Access ID saved (encrypted). It is never shown again.' : 'AeroStudies API Access ID removed.');
