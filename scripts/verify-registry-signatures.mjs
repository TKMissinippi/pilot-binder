// Checks that every package in package-lock.json is exactly what the npm registry signed, using registry keys
// pinned in this repository (scripts/npm-registry-keys.json) instead of keys and attestations fetched at run time.
//
// Why not `npm audit signatures` as the gate: it also downloads each package's provenance attestations and
// Sigstore's trusted root, and both come through caches that are sometimes stale. That failed this check on
// packages that were fine (npm/cli#10300, sigstore/sigstore-js#1752), so it now runs report-only alongside this.
//
// What this checks, for each package the lockfile installs from registry.npmjs.org:
//   1. the registry's ECDSA signature over "<name>@<version>:<integrity>" verifies with a pinned key
//      (the same signature `npm audit signatures` checks; a key that had expired when the version was
//      published does not count);
//   2. the integrity the registry signed is the one in the lockfile. `npm ci` already refuses any tarball whose
//      hash differs from the lockfile, so together a tampered tarball, a lockfile edited to point at other
//      code, or a mirror serving something the registry never published all fail here.
// Network errors are retried; a wrong or missing signature is never retried and always fails.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const REGISTRY = 'https://registry.npmjs.org';
const CONCURRENCY = 12;

const pinned = JSON.parse(fs.readFileSync(path.join(here, 'npm-registry-keys.json'), 'utf8')).keys.map((k) => {
  const der = Buffer.from(k.key, 'base64');
  // npm's keyid is the OpenSSH-style fingerprint: SHA-256 of the key in SSH wire format (type, curve, point).
  const field = (b) => { const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return [n, b]; };
  const ssh = Buffer.concat([Buffer.from('ecdsa-sha2-nistp256'), Buffer.from('nistp256'), der.subarray(der.length - 65)].flatMap(field));
  const id = 'SHA256:' + crypto.createHash('sha256').update(ssh).digest('base64').replace(/=+$/, '');
  if (id !== k.keyid) throw new Error(`Pinned key ${k.keyid} does not match its own key material (${id}).`);
  return { keyid: k.keyid, expires: k.expires ? Date.parse(k.expires) : null, key: crypto.createPublicKey({ key: der, format: 'der', type: 'spki' }) };
});
const keyById = new Map(pinned.map((k) => [k.keyid, k]));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url) {
  let last;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(60_000) });
      if (res.ok) return await res.json();
      if (res.status === 404) throw Object.assign(new Error(`${url}: 404 (not on the registry)`), { final: true });
      last = new Error(`${url}: HTTP ${res.status}`);
    } catch (e) {
      if (e.final) throw e;
      last = e;
    }
    await sleep(Math.min(30_000, 1000 * 2 ** attempt));
  }
  throw new Error(`Could not reach the registry after 6 tries: ${last?.message}`);
}
const enc = (name) => name.replace('/', '%2f');

const lock = JSON.parse(fs.readFileSync(process.argv[2] ?? path.join(root, 'package-lock.json'), 'utf8')); // a path: for testing this check
const pkgs = [];
for (const [where, p] of Object.entries(lock.packages ?? {})) {
  if (!where || p.link || !p.resolved) continue;
  if (!p.resolved.startsWith(`${REGISTRY}/`)) { pkgs.push({ where, problem: `installs from ${p.resolved}, not the npm registry` }); continue; }
  const name = p.name ?? where.slice(where.lastIndexOf('node_modules/') + 'node_modules/'.length);
  pkgs.push({ where, name, version: p.version, integrity: p.integrity });
}

const problems = [];
const unknownKeys = new Set();
const fullDocs = new Map(); // name -> promise of the full packument (only fetched for old-key signatures)
let checked = 0;

async function check(p) {
  if (p.problem) { problems.push(`${p.where}: ${p.problem}`); return; }
  if (!p.integrity) { problems.push(`${p.name}@${p.version}: no integrity hash in package-lock.json`); return; }
  const doc = await getJson(`${REGISTRY}/${enc(p.name)}/${p.version}`);
  const dist = doc.dist ?? {};
  if (dist.integrity !== p.integrity) {
    problems.push(`${p.name}@${p.version}: the lockfile's integrity (${p.integrity.slice(0, 20)}…) is not what the registry published (${String(dist.integrity).slice(0, 20)}…)`);
    return;
  }
  const sigs = dist.signatures ?? [];
  if (!sigs.length) { problems.push(`${p.name}@${p.version}: the registry has no signature for it`); return; }
  const message = Buffer.from(`${p.name}@${p.version}:${dist.integrity}`);
  for (const s of sigs) {
    const k = keyById.get(s.keyid);
    if (!k) { unknownKeys.add(s.keyid); continue; }
    if (!crypto.verify('sha256', message, k.key, Buffer.from(s.sig, 'base64'))) continue;
    if (k.expires !== null) {
      if (!fullDocs.has(p.name)) fullDocs.set(p.name, getJson(`${REGISTRY}/${enc(p.name)}`));
      const published = Date.parse((await fullDocs.get(p.name)).time?.[p.version] ?? '');
      if (!(published < k.expires)) continue; // signed with a key that had already expired: not valid
    }
    checked++;
    return;
  }
  problems.push(`${p.name}@${p.version}: no valid signature from a pinned registry key (keys on it: ${sigs.map((s) => s.keyid).join(', ')})`);
}

const queue = [...pkgs];
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let p; (p = queue.shift()); ) await check(p);
}));

if (unknownKeys.size) {
  console.log(`::warning title=Registry signatures::The registry used a signing key that is not pinned: ${[...unknownKeys].join(', ')}. If npm has published a new key (https://registry.npmjs.org/-/npm/v1/keys), add it to scripts/npm-registry-keys.json in a reviewed PR.`);
}
if (problems.length) {
  for (const m of problems) console.log(`::error title=Registry signatures::${m}`);
  console.log(`\n${problems.length} of ${pkgs.length} packages failed. Treat this as real: do not merge until it is explained.`);
  process.exit(1);
}
console.log(`${checked} of ${pkgs.length} packages in package-lock.json match a registry signature from a pinned key.`);
