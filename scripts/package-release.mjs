// Makes the Windows release package: pilot-binder-<version>-win-x64.zip and a .sha256 file next to it.
// Run after `npm ci && npm run build && npm prune --omit=dev` on a Windows machine (see .github/workflows/release.yml).
//   node scripts/package-release.mjs --node v22.23.5 --winsw v2.12.0 --winsw-sha256 <hash> --out release
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const out = path.resolve(arg('out') ?? 'release');
const nodeV = arg('node'), winswV = arg('winsw'), winswSha = arg('winsw-sha256');
if (!nodeV || !winswV || !winswSha) throw new Error('Give --node, --winsw and --winsw-sha256.');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
async function get(url) { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: ${r.status}`); return Buffer.from(await r.arrayBuffer()); }

const name = `pilot-binder-${version}-win-x64`;
const stage = path.join(out, name);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });

// Node.js for Windows, checked against the official SHASUMS256.txt.
const zipName = `node-${nodeV}-win-x64.zip`;
const sums = (await get(`https://nodejs.org/dist/${nodeV}/SHASUMS256.txt`)).toString();
const want = sums.split('\n').find((l) => l.endsWith(`  ${zipName}`))?.split(' ')[0];
const nodeZip = await get(`https://nodejs.org/dist/${nodeV}/${zipName}`);
if (!want || sha(nodeZip) !== want) throw new Error('Node.js download does not match SHASUMS256.txt');
fs.writeFileSync(path.join(out, zipName), nodeZip);
execFileSync('tar', ['-xf', path.join(out, zipName), '-C', out]);
fs.renameSync(path.join(out, `node-${nodeV}-win-x64`), path.join(stage, 'node'));

// WinSW service wrapper, pinned by hash.
const winsw = await get(`https://github.com/winsw/winsw/releases/download/${winswV}/WinSW-x64.exe`);
if (sha(winsw) !== winswSha) throw new Error('WinSW download does not match the pinned SHA-256');

const copy = (rel) => fs.cpSync(path.join(root, rel), path.join(stage, rel), { recursive: true });
for (const rel of ['package.json', 'node_modules', 'server/package.json', 'server/dist', 'web/dist', 'deploy', 'docs', 'README.md', 'SECURITY.md', 'CHANGELOG.md']) if (fs.existsSync(path.join(root, rel))) copy(rel);
if (fs.existsSync(path.join(root, 'pilot/dist'))) copy('pilot/dist');
fs.writeFileSync(path.join(stage, 'deploy/windows/pilot-binder.exe'), winsw);
fs.writeFileSync(path.join(stage, 'VERSION.txt'), `Pilot Binder ${version}\nBuilt ${new Date().toISOString()}\nNode.js ${nodeV}\nWinSW ${winswV} (sha256 ${winswSha})\nCommit ${process.env.GITHUB_SHA ?? 'local'}\n`);

const zip = path.join(out, `${name}.zip`);
// Windows' own tar.exe crashes (access violation) zipping a folder this size, so .NET's ZipFile makes it there.
if (process.platform === 'win32') {
  const ps = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:PB_ZIP_SRC, $env:PB_ZIP_DST, [IO.Compression.CompressionLevel]::Optimal, $true)`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit', env: { ...process.env, PB_ZIP_SRC: stage, PB_ZIP_DST: zip } });
} else execFileSync('zip', ['-qr', zip, name], { cwd: out });
const digest = sha(fs.readFileSync(zip));
fs.writeFileSync(`${zip}.sha256`, `${digest}  ${name}.zip\n`);
console.log(`${zip}\nSHA-256 ${digest}`);
